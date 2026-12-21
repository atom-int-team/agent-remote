#!/usr/bin/env python3
"""Offline, node-local Codex 0.162.1 handoff storage.

Caller MUST own .persistent-job.lock throughout daemon stop, recover, transfer,
commit/rollback and restart. This worker never stops/starts processes. A pending
.handoff-pending.json MUST be recovered before any daemon starts. No DB is shared
between nodes. Bundles live at ~/.agent-remote/handoffs/<transaction UUID>/bundle.
"""
import argparse
import datetime
import fcntl
import hashlib
import json
import os
from pathlib import Path
import shutil
import socket
import sqlite3
import subprocess
import sys
import tempfile
import stat
import uuid

VERSION = '0.162.1'
DATABASES = ('state_5.sqlite', 'thread_history_1.sqlite')
HISTORY = ('thread_turns', 'thread_items', 'thread_history_projection_state', 'thread_realtime_items')
DEPENDENCIES = ('thread_dynamic_tools', 'thread_attachments', 'thread_spawn_edges')
MARKER = '.handoff-pending.json'


class Policy:
    """Inject roots/node/version reader in tests only; CLI always uses defaults."""
    def __init__(self, nodes=None, bundles=None, node=None, version_reader=None):
        self.nodes = Path(nodes or Path.home() / '.codex/nodes').resolve()
        self.bundles = Path(bundles or Path.home() / '.agent-remote/handoffs').resolve()
        self.node = node or socket.gethostname().split('.')[0]
        self.version_reader = version_reader or self._version

    def _version(self, home):
        binary = home / 'packages/app-server-daemon/current/bin/codex'
        result = subprocess.run([str(binary), '--version'], capture_output=True, text=True,
                                timeout=15, check=True)
        return result.stdout.strip().removeprefix('codex-cli ')

    def paths(self, home, thread=None, bundle=None):
        home = Path(home)
        if not home.is_absolute() or home.is_symlink() or home.resolve() != self.nodes / self.node:
            raise ValueError('home must be the canonical private home of this compute node')
        home = home.resolve(strict=True)
        self.private(home)
        if self.version_reader(home) != VERSION:
            raise ValueError('handoff supports managed Codex 0.162.1 only')
        if thread is not None and str(uuid.UUID(thread)) != thread:
            raise ValueError('thread must be a canonical UUID')
        if bundle is not None:
            bundle = Path(bundle)
            if (not bundle.is_absolute() or bundle.is_symlink() or bundle.name != 'bundle'
                    or bundle.parent.parent != self.bundles
                    or str(uuid.UUID(bundle.parent.name)) != bundle.parent.name
                    or bundle.resolve() != bundle):
                raise ValueError('bundle must be the canonical controlled handoff directory for thread')
            if bundle.exists():
                self.private(bundle)
        return home, bundle

    @staticmethod
    def private(path):
        st = path.stat()
        if st.st_uid != os.getuid() or st.st_mode & 0o077:
            raise ValueError('path must be private and owned by current user: ' + str(path))


def maintenance_lock(home, fd):
    if fd is None:
        raise ValueError('inherited --maintenance-fd is required')
    path = home / '.persistent-job.lock'
    if path.is_symlink():
        raise ValueError('maintenance lock must not be a symlink')
    held, expected = os.fstat(fd), path.stat()
    if (held.st_dev, held.st_ino) != (expected.st_dev, expected.st_ino):
        raise ValueError('maintenance fd does not identify this node home lock')
    if held.st_uid != os.getuid() or held.st_mode & 0o077 or not stat.S_ISREG(held.st_mode):
        raise ValueError('maintenance lock must be private and owned')
    # A distinct open-file description must conflict with the inherited lock.
    with path.open('a') as probe:
        try:
            fcntl.flock(probe, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            pass
        else:
            fcntl.flock(probe, fcntl.LOCK_UN)
            raise ValueError('maintenance lock is not held')
    # Upgrade/check the inherited descriptor itself. If somebody else holds
    # the lock while the caller merely opened the inode, this fails.
    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)


def stopped(home):
    pidfile = home / 'app-server-daemon/daemon.pid'
    if pidfile.exists():
        data = json.loads(pidfile.read_text())
        pid = data.get('pid')
        if not isinstance(pid, int) or pid <= 0:
            raise ValueError('invalid daemon pid metadata')
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            pass
        else:
            raise ValueError('daemon PID is still alive; maintenance must stop it first')
    for path in (home / 'app-server-control/app-server-control.sock',
                 home / 'app-server-daemon/daemon-updater.sock'):
        if path.exists():
            with socket.socket(socket.AF_UNIX) as conn:
                conn.settimeout(.3)
                try:
                    conn.connect(str(path))
                except ConnectionRefusedError:
                    pass
                except FileNotFoundError:
                    pass
                else:
                    raise ValueError('native daemon control socket still responds')


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def sync_dir(path):
    fd = os.open(path, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def write_json(path, data):
    fd, name = tempfile.mkstemp(prefix='.' + path.name + '-', dir=path.parent)
    tmp = Path(name)
    try:
        with os.fdopen(fd, 'w') as stream:
            json.dump(data, stream, sort_keys=True)
            stream.flush()
            os.fsync(stream.fileno())
        tmp.replace(path)
        sync_dir(path.parent)
    finally:
        tmp.unlink(missing_ok=True)


class ClosingConnection(sqlite3.Connection):
    def __exit__(self, *args):
        try:
            return super().__exit__(*args)
        finally:
            self.close()


def connect(path, readonly=False):
    conn = sqlite3.connect(path.as_uri() + ('?mode=ro' if readonly else ''),
                           uri=True, factory=ClosingConnection)
    conn.row_factory = sqlite3.Row
    return conn


def snapshot(source, target):
    with connect(source, True) as src, connect(target) as dst:
        src.backup(dst)
        if dst.execute('PRAGMA quick_check').fetchone()[0] != 'ok':
            raise ValueError('invalid SQLite snapshot')
    with target.open('rb') as stream:
        os.fsync(stream.fileno())



def atomic_copy(source, destination):
    fd, name = tempfile.mkstemp(prefix='.handoff-rollout-', dir=destination.parent)
    temporary = Path(name)
    try:
        with os.fdopen(fd, 'wb') as stream, source.open('rb') as original:
            shutil.copyfileobj(original, stream)
            stream.flush()
            os.fsync(stream.fileno())
        temporary.replace(destination)
        sync_dir(destination.parent)
    finally:
        temporary.unlink(missing_ok=True)


def tables(conn):
    return {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")}


def rows(conn, table, thread):
    if table not in tables(conn):
        return []
    field = 'id' if table == 'threads' else 'thread_id'
    return [dict(r) for r in conn.execute('SELECT * FROM "' + table + '" WHERE "' + field + '"=?', (thread,))]


def reject_external(root, thread):
    # Goals, queues and memories have independent lifecycle semantics. Until
    # explicitly supported, never silently drop per-thread auxiliary state.
    for path in root.glob('*_[0-9]*.sqlite'):
        if path.name in DATABASES:
            continue
        if path.is_symlink():
            raise ValueError('auxiliary database symlink')
        with connect(path, True) as conn:
            for table in tables(conn):
                # Exact 0.162.1 diagnostic-log table has no continuation state.
                if (path.name, table) == ('logs_2.sqlite', 'logs'):
                    continue
                quoted = '"' + table.replace('"', '""') + '"'
                columns = [r['name'] for r in conn.execute('PRAGMA table_info(' + quoted + ')')]
                for column in columns:
                    if column == 'thread_id' or column.endswith('_thread_id'):
                        field = '"' + column.replace('"', '""') + '"'
                        if conn.execute('SELECT 1 FROM ' + quoted + ' WHERE ' + field + '=? LIMIT 1', (thread,)).fetchone():
                            raise ValueError('unsupported auxiliary thread dependency: ' + path.name + '/' + table)


def selected(root, thread):
    reject_external(root, thread)
    with connect(root / DATABASES[0], True) as state:
        result = {'threads': rows(state, 'threads', thread)}
        if len(result['threads']) != 1:
            raise ValueError('thread missing or ambiguous')
        row = result['threads'][0]
        if row.get('cli_version') != VERSION:
            raise ValueError('thread is not managed version 0.162.1')
        if row.get('project_id') or row.get('thread_section_id'):
            raise ValueError('project/section dependencies are not supported')
        for table in DEPENDENCIES:
            if table not in tables(state):
                continue
            if table == 'thread_spawn_edges':
                values = state.execute('SELECT * FROM thread_spawn_edges WHERE parent_thread_id=? OR child_thread_id=?', (thread, thread)).fetchall()
            else:
                values = rows(state, table, thread)
            if values:
                raise ValueError('unsupported thread dependencies: ' + table)
    with connect(root / DATABASES[1], True) as history:
        for table in HISTORY:
            if table not in tables(history):
                raise ValueError('unsupported history schema: ' + table)
            result[table] = rows(history, table, thread)
    return result


def schema(path):
    with connect(path, True) as conn:
        return [tuple(r) for r in conn.execute("SELECT type,name,tbl_name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name")]


def load_bundle(bundle, thread):
    manifest = json.loads((bundle / 'manifest.json').read_text())
    if manifest.get('version') != VERSION or manifest.get('threadId') != thread:
        raise ValueError('bundle version/thread mismatch')
    for name in (*DATABASES, 'rollout.jsonl'):
        path = bundle / name
        if path.is_symlink() or not path.is_file() or digest(path) != manifest['files'][name]:
            raise ValueError('bundle integrity failed: ' + name)
    identity = hashlib.sha256(json.dumps(manifest, sort_keys=True).encode()).hexdigest()
    return manifest, identity


def rollout(home, row):
    path = Path(row['rollout_path'])
    if not path.is_absolute() or path.is_symlink() or not path.is_file():
        raise ValueError('invalid rollout path')
    path = path.resolve()
    if not path.is_relative_to(home / 'sessions'):
        raise ValueError('rollout outside node sessions')
    return path


def export(home, thread, bundle):
    if bundle.exists():
        raise ValueError('immutable bundle already exists')
    data = selected(home, thread)
    source = rollout(home, data['threads'][0])
    if source.stat().st_nlink != 1:
        raise ValueError('source rollout has hardlinked aliases; handoff requires a private inode')
    # Validate UUID from raw native transcript; never synthesize history.
    with source.open() as stream:
        first = json.loads(stream.readline())
    if first.get('type') != 'session_meta' or first.get('payload', {}).get('id') != thread:
        raise ValueError('rollout identity mismatch')
    bundle.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    Policy.private(bundle.parent)
    pending = Path(tempfile.mkdtemp(prefix='.' + thread + '-', dir=bundle.parent))
    try:
        for name in DATABASES:
            snapshot(home / name, pending / name)
        shutil.copyfile(source, pending / 'rollout.jsonl')
        with (pending / 'rollout.jsonl').open('rb') as stream:
            os.fsync(stream.fileno())
        captured = selected(pending, thread)
        manifest = {'version': VERSION, 'threadId': thread, 'sourceHome': str(home),
                    'threadSettings': captured['threads'][0],
                    'rolloutName': source.name,
                    'files': {n: digest(pending / n) for n in (*DATABASES, 'rollout.jsonl')}}
        # Read back snapshots, not a possibly different source view.
        selected(pending, thread)
        write_json(pending / 'manifest.json', manifest)
        pending.rename(bundle)
        sync_dir(bundle.parent)
    except BaseException:
        shutil.rmtree(pending, ignore_errors=True)
        raise
    return load_bundle(bundle, thread)


def normalize(data, destination=None):
    data = json.loads(json.dumps(data))
    if destination is not None:
        data['threads'][0]['rollout_path'] = str(destination)
    return {key: sorted(value, key=lambda r: json.dumps(r, sort_keys=True)) for key, value in data.items()}


def pending_record(home):
    marker = home / MARKER
    return json.loads(marker.read_text()) if marker.exists() else None


def restore(home):
    record = pending_record(home)
    if not record:
        return False
    backup = Path(record['backup'])
    if (not backup.is_relative_to(home / '.handoff-backups') or backup.is_symlink()
            or backup.resolve() != backup):
        raise ValueError('invalid rollback backup')
    for name, expected in record['backupHashes'].items():
        if name not in (*DATABASES, 'rollout.jsonl') or (backup / name).is_symlink() or digest(backup / name) != expected:
            raise ValueError('rollback backup integrity failure')
    path = Path(record['rollout'])
    if (not path.is_relative_to(home / 'sessions') or path.is_symlink()
            or path.resolve() != path):
        raise ValueError('invalid rollback rollout path')
    # Stopped daemon means no SQLite connections remain. Drop WAL/SHM before
    # atomic restore; durable marker survives until every file is restored.
    for name in DATABASES:
        for suffix in ('-wal', '-shm'):
            (home / (name + suffix)).unlink(missing_ok=True)
        if record['existed'][name]:
            tmp = home / (name + '.handoff-restore')
            shutil.copyfile(backup / name, tmp)
            with tmp.open('rb') as stream:
                os.fsync(stream.fileno())
            tmp.replace(home / name)
        else:
            (home / name).unlink(missing_ok=True)
    if record['rolloutExisted']:
        atomic_copy(backup / 'rollout.jsonl', path)
    else:
        path.unlink(missing_ok=True)
    sync_dir(home)
    (home / MARKER).unlink()
    sync_dir(home)
    return True


def import_bundle(home, thread, bundle, manifest, identity):
    incoming = selected(bundle, thread)
    reject_external(home, thread)
    # Same canonical basename is required for native resume-by-ID discovery.
    name = manifest['rolloutName']
    if Path(name).name != name or thread not in name or not name.startswith('rollout-') or not name.endswith('.jsonl'):
        raise ValueError('invalid native rollout basename')
    destination = home / 'sessions/handoffs' / name
    if destination.exists() or destination.is_symlink():
        if destination.is_symlink():
            raise ValueError('destination rollout symlink')
    for name_db in DATABASES:
        if not (home / name_db).is_file() or schema(home / name_db) != schema(bundle / name_db):
            raise ValueError('source/destination database schema mismatch')
    with connect(home / DATABASES[0], True) as conn:
        existing = rows(conn, 'threads', thread)
    if existing:
        old_data = selected(home, thread)  # rejects unsupported target dependencies too
        old = rollout(home, existing[0])
        destination = old
        old_bytes = old.read_bytes()
        incoming_bytes = (bundle / 'rollout.jsonl').read_bytes()
        if not incoming_bytes.startswith(old_bytes):
            raise ValueError('target history diverges; refusing overwrite')
        if incoming_bytes == old_bytes:
            previous = dict(existing[0])
            expected = dict(incoming['threads'][0])
            for key in ('rollout_path', 'updated_at', 'updated_at_ms', 'recency_at', 'recency_at_ms'):
                previous.pop(key, None)
                expected.pop(key, None)
            if previous != expected:
                raise ValueError('target settings diverge without additional source history')
        # Every existing persisted history item must match the source item.
        for table in HISTORY:
            for row in old_data[table]:
                if row not in incoming[table] and table != 'thread_history_projection_state':
                    raise ValueError('target substantive history diverges')
    elif destination.exists():
        raise ValueError('unindexed target rollout already exists')
    backup_root = home / '.handoff-backups'
    backup_root.mkdir(mode=0o700, exist_ok=True)
    backup = Path(tempfile.mkdtemp(prefix=thread + '-', dir=backup_root))
    record = {'threadId': thread, 'digest': identity, 'sourceHome': manifest['sourceHome'],
              'backup': str(backup), 'rollout': str(destination),
              'rolloutExisted': destination.exists(), 'existed': {}}
    for name_db in DATABASES:
        record['existed'][name_db] = (home / name_db).exists()
        snapshot(home / name_db, backup / name_db)
    if destination.exists():
        shutil.copyfile(destination, backup / 'rollout.jsonl')
    record['backupHashes'] = {p.name: digest(p) for p in backup.iterdir() if p.is_file()}
    write_json(backup / 'receipt.json', record)
    sync_dir(backup)
    write_json(home / MARKER, record)
    try:
        destination.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        atomic_copy(bundle / 'rollout.jsonl', destination)
        for name_db, table_names in ((DATABASES[0], ('threads',)), (DATABASES[1], HISTORY)):
            with connect(home / name_db) as conn:
                for table in table_names:
                    field = 'id' if table == 'threads' else 'thread_id'
                    conn.execute('DELETE FROM "' + table + '" WHERE "' + field + '"=?', (thread,))
                    for row in incoming[table]:
                        row = dict(row)
                        if table == 'threads':
                            row['rollout_path'] = str(destination)
                        columns = list(row)
                        quoted = ','.join('"' + c.replace('"', '""') + '"' for c in columns)
                        conn.execute('INSERT INTO "' + table + '" (' + quoted + ') VALUES (' + ','.join('?' for _ in columns) + ')', [row[c] for c in columns])
                if conn.execute('PRAGMA foreign_key_check').fetchall():
                    raise ValueError('foreign key check failed')
        verify(home, thread, bundle, manifest, identity)
    except BaseException:
        restore(home)
        raise
    return record



SEAL_BOOKKEEPING = frozenset(('created_at_ms', 'updated_at', 'updated_at_ms'))
MAX_VALIDATION_SUFFIX = 1024 * 1024
MAX_VALIDATION_EVENTS = 32


def validation_suffix(data, thread):
    if len(data) > MAX_VALIDATION_SUFFIX:
        raise ValueError('native validation suffix exceeds limit')
    if not data:
        return
    if not data.endswith(b'\n'):
        raise ValueError('native validation suffix is not complete JSONL')
    lines = data.splitlines()
    if len(lines) > MAX_VALIDATION_EVENTS:
        raise ValueError('too many native validation events')
    def unique(pairs):
        result = {}
        for key, value in pairs:
            if key in result:
                raise ValueError('duplicate validation event key')
            result[key] = value
        return result
    for line in lines:
        try:
            event = json.loads(line.decode('utf-8'), object_pairs_hook=unique,
                               parse_constant=lambda _: (_ for _ in ()).throw(ValueError('non-finite JSON')))
            if (not isinstance(event, dict) or set(event) != {'timestamp', 'type', 'payload'}
                    or event['type'] != 'event_msg' or not isinstance(event['timestamp'], str)):
                raise ValueError('unsupported validation event envelope')
            timestamp = datetime.datetime.fromisoformat(event['timestamp'].replace('Z', '+00:00'))
            if timestamp.tzinfo is None:
                raise ValueError('validation timestamp must include timezone')
            payload = event['payload']
            if (not isinstance(payload, dict) or set(payload) != {'type', 'thread_id', 'thread_settings'}
                    or payload.get('type') != 'thread_settings_applied' or payload.get('thread_id') != thread):
                raise ValueError('unexpected native validation event')
            settings = payload['thread_settings']
            keys = {'model', 'model_provider_id', 'service_tier', 'approval_policy',
                    'approvals_reviewer', 'permission_profile', 'active_permission_profile',
                    'cwd', 'runtime_workspace_roots', 'reasoning_effort', 'collaboration_mode',
                    'disabled_plugin_ids'}
            if not isinstance(settings, dict) or set(settings) != keys:
                raise ValueError('unsupported native validation settings shape')
            for key in ('model', 'model_provider_id', 'cwd', 'approvals_reviewer'):
                if not isinstance(settings[key], str):
                    raise ValueError('invalid native validation setting ' + key)
            for key in ('service_tier', 'reasoning_effort'):
                if settings[key] is not None and not isinstance(settings[key], str):
                    raise ValueError('invalid optional native validation setting ' + key)
            if (not isinstance(settings['approval_policy'], (str, dict))
                    or not isinstance(settings['permission_profile'], dict)
                    or settings['active_permission_profile'] is not None and not isinstance(settings['active_permission_profile'], dict)
                    or not isinstance(settings['collaboration_mode'], dict)):
                raise ValueError('invalid native validation policy settings')
            for key in ('runtime_workspace_roots', 'disabled_plugin_ids'):
                if not isinstance(settings[key], list) or not all(isinstance(x, str) for x in settings[key]):
                    raise ValueError('invalid native validation list ' + key)
        except (UnicodeError, TypeError, KeyError, ValueError) as exc:
            raise ValueError('invalid native validation suffix: ' + str(exc)) from exc


def seal_validation(home, thread, bundle, manifest, identity):
    record = pending_record(home)
    if not record or record.get('threadId') != thread or record.get('digest') != identity:
        raise ValueError('seal-validation requires matching pending handoff receipt')
    actual = selected(home, thread)
    expected = selected(bundle, thread)
    path = rollout(home, actual['threads'][0])
    if record.get('rollout') != str(path):
        raise ValueError('validation rollout differs from pending receipt')
    compared_actual = normalize(actual)
    compared_expected = normalize(expected, path)
    for value in (compared_actual, compared_expected):
        for key in SEAL_BOOKKEEPING:
            value['threads'][0].pop(key, None)
    if compared_actual != compared_expected:
        raise ValueError('native validation changed substantive settings/history')
    prefix = (bundle / 'rollout.jsonl').read_bytes()
    if path.stat().st_size > len(prefix) + MAX_VALIDATION_SUFFIX:
        raise ValueError('native validation suffix exceeds limit')
    native = path.read_bytes()
    if not native.startswith(prefix):
        raise ValueError('native validation rewrote source rollout')
    suffix = native[len(prefix):]
    if suffix and not prefix.endswith(b'\n'):
        raise ValueError('source rollout lacks JSONL record boundary')
    validation_suffix(suffix, thread)
    # Everything unexpected has been rejected before any write. The original
    # import rollback marker remains durable across both restoration steps.
    columns = sorted(SEAL_BOOKKEEPING.intersection(expected['threads'][0]))
    if columns:
        with connect(home / DATABASES[0]) as conn:
            conn.execute('UPDATE threads SET ' + ','.join('"' + key + '"=?' for key in columns)
                         + ' WHERE id=?', [expected['threads'][0][key] for key in columns] + [thread])
    fd, name = tempfile.mkstemp(prefix='.seal-validation-', dir=path.parent)
    temp = Path(name)
    try:
        with os.fdopen(fd, 'wb') as stream:
            stream.write(prefix)
            stream.flush()
            os.fsync(stream.fileno())
        temp.replace(path)
        sync_dir(path.parent)
    finally:
        temp.unlink(missing_ok=True)
    verify(home, thread, bundle, manifest, identity)


def verify(home, thread, bundle, manifest, identity):
    data = selected(home, thread)
    path = rollout(home, data['threads'][0])
    if digest(path) != manifest['files']['rollout.jsonl']:
        raise ValueError('imported rollout differs')
    if normalize(data) != normalize(selected(bundle, thread), path):
        raise ValueError('imported settings/history differs')
    record = pending_record(home)
    if record and (record['threadId'] != thread or record['digest'] != identity):
        raise ValueError('pending receipt mismatch')


def run(operation, home, thread=None, bundle=None, policy=None, maintenance_fd=None):
    policy = policy or Policy()
    home, bundle = policy.paths(home, thread, bundle)
    maintenance_lock(home, maintenance_fd)
    for path in (home / '.handoff.lock', home / MARKER, home / '.handoff-backups', home / 'sessions', home / 'sessions/handoffs', *(home / n for n in DATABASES)):
        if path.is_symlink():
            raise ValueError('handoff paths must not be symlinks: ' + str(path))
        if path.name in DATABASES and path.exists() and path.stat().st_nlink != 1:
            raise ValueError('node databases must have private inodes')
    for path in home.glob('*.sqlite'):
        if path.is_symlink() or path.stat().st_nlink != 1:
            raise ValueError('node databases must have private inodes')
    with (home / '.handoff.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        stopped(home)
        if operation == 'check':
            return {'ok': True, 'stopped': True}
        if operation == 'recover':
            return {'ok': True, 'recovered': restore(home)}
        if operation == 'rollback':
            record = pending_record(home)
            if record and record['threadId'] != thread:
                raise ValueError('pending transfer belongs to another thread')
            return {'ok': True, 'threadId': thread, 'rolledBack': restore(home)}
        if operation in ('export', 'import') and pending_record(home):
            raise ValueError('pending handoff requires commit or recovery before further transfers')
        if operation == 'export':
            manifest, identity = export(home, thread, bundle)
            receipt = None
        else:
            manifest, identity = load_bundle(bundle, thread)
            receipt = None
            if operation == 'import':
                receipt = import_bundle(home, thread, bundle, manifest, identity)
            elif operation == 'seal-validation':
                seal_validation(home, thread, bundle, manifest, identity)
            elif operation in ('verify', 'commit'):
                verify(home, thread, bundle, manifest, identity)
                if operation == 'commit':
                    receipts = home / '.handoff-committed'
                    if receipts.is_symlink():
                        raise ValueError('commit receipts directory must not be symlink')
                    receipts.mkdir(mode=0o700, exist_ok=True)
                    Policy.private(receipts)
                    receipt_path = receipts / (identity + '.json')
                    if receipt_path.is_symlink():
                        raise ValueError('commit receipt must not be symlink')
                    if receipt_path.exists():
                        Policy.private(receipt_path)
                        if not receipt_path.is_file():
                            raise ValueError('commit receipt must be regular file')
                    prior = json.loads(receipt_path.read_text()) if receipt_path.exists() else None
                    expected = {'threadId': thread, 'digest': identity, 'home': str(home)}
                    if not pending_record(home) and prior != expected:
                        raise ValueError('no pending handoff or matching committed receipt')
                    write_json(receipt_path, expected)
                    (home / MARKER).unlink(missing_ok=True)
                    sync_dir(home)
            else:
                raise ValueError('unknown operation')
        return {'ok': True, 'threadId': thread, 'sourceHome': manifest['sourceHome'],
                'digest': identity, 'receipt': receipt}


def recover(home, *, policy=None, maintenance_fd=None):
    """Recover interrupted import before daemon startup, under maintenance lock."""
    return run('recover', home, policy=policy, maintenance_fd=maintenance_fd)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--operation', required=True, choices=('export', 'import', 'verify', 'commit', 'rollback', 'recover', 'check', 'seal-validation'))
    parser.add_argument('--home', required=True)
    parser.add_argument('--maintenance-fd', required=True, type=int)
    parser.add_argument('--thread')
    parser.add_argument('--bundle')
    args = parser.parse_args()
    if args.operation not in ('recover', 'check') and (not args.thread or not args.bundle):
        parser.error('--thread and --bundle are required except for recover/check')
    os.umask(0o077)
    try:
        result = run(args.operation, args.home, args.thread, args.bundle, maintenance_fd=args.maintenance_fd)
    except Exception as exc:
        print(json.dumps({'ok': False, 'error': str(exc)}))
        return 1
    print(json.dumps(result, sort_keys=True))
    return 0


if __name__ == '__main__':
    sys.exit(main())
