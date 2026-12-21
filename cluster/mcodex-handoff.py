#!/usr/bin/env python3
"""Login-host coordinator. No scheduler mutations and no SQLite access."""
import argparse
import fcntl
import json
import hashlib
import os
import re
from pathlib import Path
import shlex
import socket
import stat
import subprocess
import sys
import time
import tempfile
import uuid

NODE_RE = re.compile(r'^[A-Za-z0-9][A-Za-z0-9_.-]*$')


def configured_nodes(raw=None):
    source = raw if raw is not None else os.environ.get('MCODEX_NODES', '')
    if not source:
        return ()
    values = [item.strip() for item in (source.split(',') if isinstance(source, str) else source) if item and item.strip()]
    for name in values:
        if name == 'base' or not NODE_RE.fullmatch(name):
            raise RuntimeError('invalid compute node: ' + name)
    return tuple(dict.fromkeys(values))


def valid_node(name, allowed=None):
    if not isinstance(name, str) or name == 'base' or not NODE_RE.fullmatch(name):
        return False
    login_host = os.environ.get('MCODEX_LOGIN_HOST', '').strip()
    if login_host and name == login_host:
        return False
    nodes = configured_nodes(allowed) if allowed is not None else configured_nodes()
    return not nodes or name in nodes


def require_login_host(args):
    current = socket.gethostname().split('.')[0]
    expected = (getattr(args, 'login_host', None) or os.environ.get('MCODEX_LOGIN_HOST') or '').strip()
    if expected:
        if not NODE_RE.fullmatch(expected):
            raise RuntimeError('invalid login host: ' + expected)
        if current != expected:
            raise RuntimeError('handoff must run on ' + expected)
        return
    compute = set(configured_nodes(getattr(args, 'nodes', None)))
    if args is not None:
        for attr in ('source', 'target'):
            val = getattr(args, attr, None)
            if isinstance(val, str) and val:
                compute.add(val)
    if os.environ.get('SLURM_JOB_ID') or os.environ.get('SLURMD_NODENAME') or current in compute:
        raise RuntimeError('handoff must run on the cluster login host, not a compute node (set --login-host or MCODEX_LOGIN_HOST)')


def private(path, directory=False):
    path = Path(path)
    for part in (path, *path.parents):
        if part.is_symlink():
            raise RuntimeError('symlink in controlled path')
    info = path.stat()
    if info.st_uid != os.getuid() or info.st_mode & 0o077 or (directory and not stat.S_ISDIR(info.st_mode)) or (not directory and not stat.S_ISREG(info.st_mode)):
        raise RuntimeError('controlled path must be private and owned')
    return path


def save(path, value):
    private(path.parent, True)
    if path.exists() or path.is_symlink():
        private(path)
    fd, name = tempfile.mkstemp(prefix='.' + path.name + '-', dir=path.parent)
    temp = Path(name)
    try:
        with os.fdopen(fd, 'w') as out:
            json.dump(value, out)
            out.flush()
            os.fsync(out.fileno())
        os.replace(temp, path)
        parentfd = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(parentfd)
        finally:
            os.close(parentfd)
    finally:
        temp.unlink(missing_ok=True)


def command(argv):
    return json.loads(subprocess.check_output(argv, text=True, timeout=180))


def probe(node, login_host=None, partition=None, job_name=None):
    argv = [sys.executable, str(Path(__file__).with_name('mcodex-ensure.py')), '--node', node, '--probe']
    if login_host:
        argv += ['--login-host', login_host]
    if partition:
        argv += ['--partition', partition]
    if job_name:
        argv += ['--job-name', job_name]
    return command(argv)


def request(node, job, payload, root):
    if job['status'] == 'absent':
        if payload['operation'] not in ('pause-export', 'verify', 'commit', 'rollback', 'release'):
            raise RuntimeError('target must already have an active allocation')
        argv = [sys.executable, str(Path(__file__).with_name('mcodex-node-maintenance.py')), '--offline', '--payload', json.dumps(payload)]
        return command(['ssh', '-T', '-oBatchMode=yes', node, shlex.join(argv)])
    if job['status'] not in ('ready', 'starting'):
        raise RuntimeError('allocation is not ready')
    jid = str(job['jobId'])
    if not jid.isdigit():
        raise RuntimeError('invalid allocation identity')
    state = Path(os.environ.get('CODEX_CLUSTER_BASE_HOME', str(Path.home().resolve() / '.codex'))) / 'slurm'
    mailbox = private(state / ('job-' + jid + '.requests'), True)
    stem = mailbox / str(uuid.uuid4())
    save(stem.with_suffix('.handoff.json'), payload)
    trigger = stem.with_suffix('.request')
    fd = os.open(trigger, os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, 'w') as out:
        out.write('handoff\n')
    deadline = time.monotonic() + 150
    done = stem.with_suffix('.done')
    while not done.exists():
        if time.monotonic() > deadline:
            raise RuntimeError('maintenance request timed out; inspect status or explicitly retry')
        time.sleep(0.2)
    private(done)
    result = json.loads(private(stem.with_suffix('.log')).read_text())
    if done.read_text().strip() != '0' or not result.get('ok'):
        raise RuntimeError(result.get('error', 'maintenance request failed'))
    return result


def allocation_attested(node, job):
    if job.get('status') == 'absent':
        return
    message = 'allocation predates safe handoff; restart mcodex with guard enabled'
    try:
        if job.get('status') not in ('ready', 'starting') or not str(job.get('jobId', '')).isdigit():
            raise RuntimeError('allocation is not active')
        root = Path.home().resolve()
        home = private(root / '.codex/nodes' / node, True)
        proof = json.loads(private(home / '.handoff-client-guard.json').read_text())
        wrapper = private(root / '.local/bin/codex')
        original = private(root / '.local/bin/codex-without-handoff-guard')
        reference = private(Path(__file__).resolve().with_name('mcodex-client-guard.py'))
        payload = wrapper.read_bytes()
        fingerprint = hashlib.sha256(payload).hexdigest()
        if payload != reference.read_bytes() or b'MCODEX_HANDOFF_GUARD_V1 = True' not in payload:
            raise RuntimeError('guard content mismatch')
        if not os.access(wrapper, os.X_OK) or not os.access(original, os.X_OK):
            raise RuntimeError('guard launcher is not executable')
        if proof != dict(version=1, node=node, jobId=str(job['jobId']), wrapperSha256=fingerprint):
            raise RuntimeError('guard attestation is stale')
    except Exception as error:
        raise RuntimeError(message + ': ' + str(error)) from error


def read_owner(root, thread):
    owners = root / 'owners'
    if owners.exists() or owners.is_symlink():
        private(owners, True)
    path = owners / (thread + '.json')
    if not path.exists() and not path.is_symlink():
        return None
    owner = json.loads(private(path).read_text())
    if owner.get('threadId') != thread:
        raise RuntimeError('ownership record thread mismatch')
    return owner


def untouched(root, thread, transaction, source, target, directory):
    owner = read_owner(root, thread)
    if owner and owner.get('transactionId') == transaction:
        return False
    if directory.exists() and ((directory / 'bundle').exists() or (directory / 'bundle').is_symlink()):
        return False
    for node in (source, target):
        home = Path.home().resolve() / '.codex/nodes' / node
        if home.exists() or home.is_symlink():
            private(home, True)
        for filename in ('.handoff-maintenance.json', '.handoff-pending.json'):
            path = home / filename
            if path.exists() or path.is_symlink():
                marker = json.loads(private(path).read_text())
                if marker.get('transaction') == transaction or marker.get('thread') == thread or marker.get('threadId') == thread:
                    return False
    return True


def require_owner(root, journal, operation):
    owner = read_owner(root, journal['threadId'])
    same = owner and owner.get('transactionId') == journal['transaction']
    source, target = journal['source'], journal['target']
    allowed = same and ((owner.get('status') == 'moving' and owner.get('node') == source) or
                       (owner.get('status') == 'committed' and owner.get('node') == (target if operation == 'ack' else source)))
    if allowed and owner.get('codexHome') != str(Path.home().resolve() / '.codex/nodes' / owner['node']):
        allowed = False
    if not allowed:
        raise RuntimeError('ownership fence no longer belongs to this transaction')
    return owner


def coordinate(args):
    require_login_host(args)
    allowed = configured_nodes(getattr(args, 'nodes', None))
    if not valid_node(args.source, allowed) or not valid_node(args.target, allowed):
        raise RuntimeError('invalid source or target compute node')
    if args.source == args.target:
        raise RuntimeError('source and target must differ')
    thread = str(uuid.UUID(args.thread))
    root = Path.home().resolve() / '.agent-remote' / 'handoffs'
    for part in (root, *root.parents):
        if part.is_symlink():
            raise RuntimeError('symlink in controlled path')
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    private(root, True)
    fd = os.open(root / 'controller.lock', os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, 'a') as lock:
        private(root / 'controller.lock')
        fcntl.flock(lock, fcntl.LOCK_EX)
        transaction = str(uuid.UUID(args.transaction)) if args.transaction else str(uuid.uuid4())
        if args.operation != 'transfer' and not args.transaction:
            raise RuntimeError('transaction is required')
        directory = root / transaction
        if directory.exists() or directory.is_symlink():
            private(directory, True)
        journalpath = directory / 'journal.json'
        if not directory.exists() or (args.operation == 'rollback' and not journalpath.exists() and not journalpath.is_symlink()):
            cancelled = args.operation == 'rollback' and untouched(root, thread, transaction, args.source, args.target, directory)
            if args.operation != 'transfer' and not cancelled:
                raise RuntimeError('unknown transaction with possible maintenance evidence; manual recovery required')
            directory.mkdir(mode=0o700, exist_ok=True)
            journal = dict(transaction=transaction, threadId=thread, source=args.source, target=args.target, status='ROLLED_BACK' if cancelled else 'CREATED', digest=None)
            if cancelled:
                journal.update(noStorageChanges=True, released=True)
            save(directory / 'journal.json', journal)
        private(directory, True)
        journal = json.loads(private(directory / 'journal.json').read_text())
        if any(journal[key] != value for key, value in [('threadId', thread), ('source', args.source), ('target', args.target)]):
            raise RuntimeError('transaction identity mismatch')
        if args.operation == 'status':
            return dict(journal, ok=True, transactionId=transaction, status=journal['status'].lower())
        if args.operation == 'rollback' and journal['status'] == 'CREATED':
            if journal.get('digest') is None and untouched(root, thread, transaction, args.source, args.target, directory):
                journal.update(status='ROLLED_BACK', noStorageChanges=True, released=True)
                save(directory / 'journal.json', journal)
        if journal.get('released') and ((args.operation == 'rollback' and journal['status'] == 'ROLLED_BACK') or (args.operation == 'ack' and journal['status'] == 'COMMITTED')):
            return dict(journal, ok=True, transactionId=transaction, status=journal['status'].lower())
        if args.operation == 'transfer' and journal['status'] == 'PREPARED':
            return dict(journal, ok=True, transactionId=transaction, status=journal['status'].lower())
        def probe_node(target_node):
            kwargs = {}
            if getattr(args, 'login_host', None):
                kwargs['login_host'] = args.login_host
            if getattr(args, 'partition', None):
                kwargs['partition'] = args.partition
            if getattr(args, 'job_name', None):
                kwargs['job_name'] = args.job_name
            return probe(target_node, **kwargs) if kwargs else probe(target_node)
        if 'allocations' in journal:
            source, target = journal['allocations']['source'], journal['allocations']['target']
        else:
            source, target = probe_node(args.source), probe_node(args.target)
            journal['allocations'] = dict(source=source, target=target)
            save(directory / 'journal.json', journal)
        def node(which, operation):
            payload = dict(operation=operation, node=journal[which], thread=thread, transaction=transaction, bundle=str(directory / 'bundle'))
            original = source if which == 'source' else target
            current = probe_node(journal[which])
            if current['status'] != 'absent' and (not original.get('jobId') or current.get('jobId') != original.get('jobId')):
                raise RuntimeError('allocation changed during transaction; manual recovery required')
            if current['status'] == 'absent' and operation == 'pause-import':
                raise RuntimeError('target allocation expired before import')
            result = request(journal[which], current, payload, root)
            if operation in ('pause-import', 'verify') and result.get('digest') != journal.get('digest'):
                raise RuntimeError('target verification digest differs from source export')
            return result
        def stage(value):
            journal['status'] = value
            save(directory / 'journal.json', journal)
        if args.operation == 'transfer':
            if target['status'] not in ('ready', 'starting') or not target.get('jobId'):
                raise RuntimeError('target must already be active')
            if journal['status'] != 'CREATED':
                raise RuntimeError('partial transaction requires explicit rollback; no automatic retry')
            allocation_attested(args.source, source)
            allocation_attested(args.target, target)
            owners = root / 'owners'
            owners.mkdir(mode=0o700, exist_ok=True)
            private(owners, True)
            ownerpath = owners / (thread + '.json')
            if ownerpath.exists():
                owner = json.loads(private(ownerpath).read_text())
                if owner.get('status') == 'moving' or owner.get('node') != args.source:
                    raise RuntimeError('thread already moving or source is not its owner')
            save(ownerpath, dict(threadId=thread, node=args.source, codexHome=str(Path.home().resolve() / '.codex' / 'nodes' / args.source), transactionId=transaction, status='moving'))
            stage('EXPORTING')
            exported = node('source', 'pause-export')
            journal['sourceNativeValidation'] = exported.get('nativeValidation')
            journal['digest'] = exported.get('digest')
            if not isinstance(journal['digest'], str) or not re.fullmatch(r'[0-9a-f]{64}', journal['digest']):
                raise RuntimeError('source export did not return a valid immutable digest')
            stage('IMPORTING')
            imported = node('target', 'pause-import')
            journal['nativeValidation'] = imported.get('nativeValidation')
            save(directory / 'journal.json', journal)
            source_settings = journal['sourceNativeValidation']
            target_settings = journal['nativeValidation']
            fields = ('threadId', 'model', 'reasoningEffort', 'approvalPolicy', 'sandbox')
            if not isinstance(source_settings, dict) or not isinstance(target_settings, dict) or any(field not in source_settings or field not in target_settings for field in fields):
                raise RuntimeError('native resolved conversation settings are incomplete')
            if source_settings['threadId'] != thread or any(source_settings[field] != target_settings[field] for field in fields):
                raise RuntimeError('native resolved conversation settings differ between source and target')
            node('target', 'verify')
            journal['validation'] = 'private native resume/read/queue and offline settings/history verification'
            stage('PREPARED')
        elif args.operation == 'ack':
            require_owner(root, journal, 'ack')
            if journal['status'] not in ('PREPARED', 'COMMITTING', 'COMMITTED'):
                raise RuntimeError('transaction has not been prepared')
            if journal['status'] != 'COMMITTED':
                stage('COMMITTING')
                node('target', 'commit')
                node('source', 'commit')
            owners = private(root / 'owners', True)
            save(owners / (thread + '.json'), dict(threadId=thread, node=args.target, codexHome=str(Path.home().resolve() / '.codex' / 'nodes' / args.target), transactionId=transaction, status='committed'))
            stage('COMMITTED')
            node('target', 'release')
            node('source', 'release')
            journal['released'] = True
            save(directory / 'journal.json', journal)
        elif args.operation == 'rollback':
            require_owner(root, journal, 'rollback')
            if journal['status'] in ('COMMITTED', 'COMMITTING'):
                raise RuntimeError('ownership acknowledgement cannot be rolled back')
            stage('ROLLING_BACK')
            node('target', 'rollback')
            node('source', 'rollback')
            owners = private(root / 'owners', True)
            save(owners / (thread + '.json'), dict(threadId=thread, node=args.source, codexHome=str(Path.home().resolve() / '.codex' / 'nodes' / args.source), transactionId=transaction, status='committed'))
            stage('ROLLED_BACK')
            node('target', 'release')
            node('source', 'release')
            journal['released'] = True
            save(directory / 'journal.json', journal)
        return dict(journal, ok=True, transactionId=transaction, status=journal['status'].lower())


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('--thread', required=True)
    p.add_argument('--source', required=True)
    p.add_argument('--target', required=True)
    p.add_argument('--operation', choices=('transfer', 'status', 'ack', 'rollback'), required=True)
    p.add_argument('--transaction')
    p.add_argument('--nodes', help='comma-separated allowed compute nodes (fallback: MCODEX_NODES)')
    p.add_argument('--login-host', help='required login hostname (fallback: MCODEX_LOGIN_HOST)')
    p.add_argument('--partition')
    p.add_argument('--job-name')
    try:
        print(json.dumps(coordinate(p.parse_args())))
        return 0
    except Exception as error:
        print(json.dumps(dict(status='error', error=str(error))))
        return 1


if __name__ == '__main__':
    sys.exit(main())
