#!/usr/bin/env python3
"""Batch-owned maintenance worker. Persistent pause markers never expire."""
import argparse
import fcntl
import json
import hashlib
import os
from pathlib import Path
import socket
import subprocess
import sys
import uuid
from codex_app_server import Rpc, RpcError
import importlib.util

spec = importlib.util.spec_from_file_location('handoff_controller', Path(__file__).with_name('mcodex-handoff.py'))
controller = importlib.util.module_from_spec(spec)
spec.loader.exec_module(controller)
store_spec = importlib.util.spec_from_file_location('handoff_store', Path(__file__).with_name('mcodex-handoff-store.py'))
store_module = importlib.util.module_from_spec(store_spec)
store_spec.loader.exec_module(store_module)


def installed_guard(home, require_proof=False):
    root = Path.home().resolve()
    wrapper = controller.private(root / '.local/bin/codex')
    original = controller.private(root / '.local/bin/codex-without-handoff-guard')
    reference = controller.private(Path(__file__).resolve().with_name('mcodex-client-guard.py'))
    fingerprint = hashlib.sha256(wrapper.read_bytes()).hexdigest()
    if wrapper.read_bytes() != reference.read_bytes() or b'MCODEX_HANDOFF_GUARD_V1 = True' not in wrapper.read_bytes():
        raise RuntimeError('normal Codex admission guard is not installed')
    if not os.access(wrapper, os.X_OK) or not os.access(original, os.X_OK):
        raise RuntimeError('Codex guard and original launcher must be executable')
    if require_proof:
        proof = json.loads(controller.private(home / '.handoff-client-guard.json').read_text())
        expected = dict(version=1, jobId=os.environ.get('SLURM_JOB_ID'), node=socket.gethostname().split('.')[0], wrapperSha256=fingerprint)
        if not expected['jobId'] or proof != expected:
            raise RuntimeError('fresh allocation admission guard attestation is required')
    return str(original), fingerprint


def admission_lock(home):
    path = home / '.handoff-clients.lock'
    fd = os.open(path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
    try:
        controller.private(path)
        info, current = os.fstat(fd), path.stat()
        if (info.st_dev, info.st_ino) != (current.st_dev, current.st_ino):
            raise RuntimeError('client admission lock changed')
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as error:
            raise RuntimeError('close native Codex clients before handoff') from error
        return fd
    except BaseException:
        os.close(fd)
        raise


def attest():
    node = socket.gethostname().split('.')[0]
    if not controller.valid_node(node) or not os.environ.get('SLURM_JOB_ID', '').isdigit():
        raise RuntimeError('guard attestation requires compute batch allocation')
    home = controller.private(Path.home().resolve() / '.codex/nodes' / node, True)
    store_module.run('check', home, maintenance_fd=7)
    fd = admission_lock(home)
    try:
        _, fingerprint = installed_guard(home)
        controller.save(home / '.handoff-client-guard.json', dict(version=1, jobId=os.environ['SLURM_JOB_ID'], node=node, wrapperSha256=fingerprint))
        return dict(ok=True)
    finally:
        os.close(fd)


def idle(codex):
    data = controller.command([codex, 'app-server', 'daemon', 'version'])
    rpc = Rpc([data['managedCodexPath'], 'app-server', 'proxy', '--sock', data['socketPath']], websocket=True)
    try:
        rpc.initialize()
        cursor = None
        seen = set()
        while True:
            params = {'limit': 100}
            if cursor:
                params['cursor'] = cursor
            loaded = rpc.call('thread/loaded/list', params)
            ids = loaded.get('data')
            if not isinstance(ids, list) or not all(isinstance(x, str) for x in ids):
                raise RuntimeError('unrecognized loaded thread schema')
            for thread in ids:
                try:
                    value = rpc.call('thread/read', dict(threadId=thread, includeTurns=True))['thread']
                except RpcError as error:
                    # Older managed daemons cannot list turns for paginated
                    # terminal threads. Here we only prove daemon idleness;
                    # selected-thread migration validation still requires full
                    # history below and fails closed on this same error.
                    try:
                        detail = json.loads(str(error))
                    except (TypeError, ValueError):
                        raise error
                    if detail != {'code': -32601, 'message': 'list_turns is not supported yet'}:
                        raise
                    value = rpc.call('thread/read', dict(threadId=thread, includeTurns=False))['thread']
                if value.get('status', {}).get('type') != 'idle' or any(t.get('status') == 'inProgress' for t in value.get('turns', [])):
                    raise RuntimeError('loaded thread is busy or its state is unknown')
                queue = rpc.call('thread/queue/list', dict(threadId=thread))
                entries = next((queue[k] for k in ('data', 'submissions', 'items') if k in queue), None)
                if entries != []:
                    raise RuntimeError('loaded thread queue is busy or unknown')
            cursor = loaded.get('nextCursor')
            if not cursor:
                break
            if cursor in seen:
                raise RuntimeError('loaded thread pagination repeated')
            seen.add(cursor)
    finally:
        rpc.close()


def source_preflight(home, thread):
    # Validation resumes the thread and writes native bookkeeping. Reject aliases
    # before starting it, including homes linked by a prior manual copy.
    store_module.run('check', home, maintenance_fd=7)
    data = store_module.selected(home, thread)
    transcript = store_module.rollout(home, data['threads'][0])
    for path in (transcript, *(home / name for name in store_module.DATABASES)):
        if path.stat().st_nlink != 1:
            raise RuntimeError('source validation refuses a hardlinked native store file')


def native_validate(home, thread):
    store_module.run('check', home, maintenance_fd=7)
    binary = home / 'packages' / 'app-server-daemon' / 'current' / 'bin' / 'codex'
    env = dict(os.environ, CODEX_HOME=str(home), CODEX_SQLITE_HOME=str(home))
    rpc = Rpc([str(binary), '-c', 'sqlite_home=' + json.dumps(str(home)), 'app-server'], env=env)
    try:
        initialized = rpc.initialize()
        if Path(initialized.get('codexHome', '')).resolve() != home.resolve():
            raise RuntimeError('private validation home mismatch')
        resumed = rpc.call('thread/resume', dict(threadId=thread, excludeTurns=True))
        value = rpc.call('thread/read', dict(threadId=thread, includeTurns=True))['thread']
        if value.get('id') != thread or resumed.get('thread', {}).get('id') != thread:
            raise RuntimeError('native validation thread mismatch')
        status = value.get('status', {})
        if status.get('type') != 'idle' or any(t.get('status') == 'inProgress' for t in value.get('turns', [])):
            raise RuntimeError('native validation found busy thread')
        if value.get('turns') and value['turns'][-1].get('status') not in ('completed', 'failed'):
            raise RuntimeError('latest turn was interrupted or unresolved')
        queue = rpc.call('thread/queue/list', dict(threadId=thread))
        entries = next((queue[k] for k in ('data', 'submissions', 'items') if k in queue), None)
        if entries != []:
            raise RuntimeError('native validation queue is not empty')
        fields = ('model', 'reasoningEffort', 'approvalPolicy', 'sandbox')
        if any(field not in resumed for field in fields):
            raise RuntimeError('native validation did not resolve all conversation settings')
        return dict(threadId=thread, **{field: resumed[field] for field in fields})
    finally:
        rpc.close()


def transaction_journal(bundle, transaction, thread, node, operation):
    value = json.loads(controller.private(bundle.parent / 'journal.json').read_text())
    if (value.get('transaction') != transaction or value.get('threadId') != thread or
            not controller.valid_node(value.get('source')) or not controller.valid_node(value.get('target')) or
            value['source'] == value['target'] or node not in (value['source'], value['target'])):
        raise RuntimeError('maintenance transaction identity mismatch')
    phases = {'pause-export': ('EXPORTING',), 'pause-import': ('IMPORTING',),
              'verify': ('IMPORTING', 'PREPARED'), 'commit': ('COMMITTING', 'COMMITTED'),
              'rollback': ('ROLLING_BACK',), 'release': ('COMMITTED', 'ROLLED_BACK')}
    if operation not in phases or value.get('status') not in phases[operation]:
        raise RuntimeError('stale maintenance request for transaction phase')
    if operation == 'pause-export' and value['source'] != node or operation in ('pause-import', 'verify') and value['target'] != node:
        raise RuntimeError('maintenance transaction role mismatch')
    return value


def execute(payload, offline=False):
    node = socket.gethostname().split('.')[0]
    if not controller.valid_node(node) or payload['node'] != node:
        raise RuntimeError('maintenance request is on wrong compute node')
    transaction = str(uuid.UUID(payload['transaction']))
    thread = str(uuid.UUID(payload['thread']))
    home = controller.private(Path.home().resolve() / '.codex' / 'nodes' / node, True)
    bundle = Path.home().resolve() / '.agent-remote' / 'handoffs' / transaction / 'bundle'
    if payload['bundle'] != str(bundle):
        raise RuntimeError('uncontrolled bundle path')
    controller.private(bundle.parent, True)
    lockpath = home / '.persistent-job.lock'
    if offline:
        fd = os.open(lockpath, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
        if fd != 7:
            os.dup2(fd, 7)
            os.close(fd)
        fcntl.flock(7, fcntl.LOCK_EX | fcntl.LOCK_NB)
    controller.private(lockpath)
    store_module.maintenance_lock(home, 7)
    lockfd = os.open(home / '.handoff-worker.lock', os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    controller.private(home / '.handoff-worker.lock')
    with os.fdopen(lockfd, 'a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        marker = home / '.handoff-maintenance.json'
        op = payload['operation']
        existing = json.loads(controller.private(marker).read_text()) if marker.exists() or marker.is_symlink() else None
        if existing and (existing.get('transaction') != transaction or existing.get('thread') != thread):
            raise RuntimeError('node already paused for another transaction or thread')
        def phase():
            return transaction_journal(bundle, transaction, thread, node, op)
        phase()
        pending = home / '.handoff-pending.json'
        if not existing and op in ('rollback', 'release') and not pending.exists() and not pending.is_symlink():
            return dict(ok=True, noStorageChanges=True)
        codex, _ = installed_guard(home, require_proof=not offline)
        clientfd = admission_lock(home)
        with os.fdopen(clientfd, 'a'):
            return execute_locked(op, existing, marker, home, bundle, thread, transaction, node, codex, offline, phase)


def execute_locked(op, existing, marker, home, bundle, thread, transaction, node, codex, offline, phase):
    def store(operation):
        result = json.loads(subprocess.check_output([sys.executable, str(Path(__file__).with_name('mcodex-handoff-store.py')), '--operation', operation, '--home', str(home), '--thread', thread, '--bundle', str(bundle), '--maintenance-fd', '7'], pass_fds=(7,), text=True, timeout=120))
        if not result.get('ok'):
            raise RuntimeError(result.get('error', 'store operation failed'))
        return result
    if op in ('pause-export', 'pause-import'):
        if existing:
            raise RuntimeError('already paused; inspect transaction and explicitly roll back')
        # The exclusive admission lock excludes guarded clients throughout
        # the idle->stop boundary. Fresh-allocation proof excludes old wrappers.
        store_module.Policy().paths(home)
        stopped = False
        try:
            store_module.run('check', home, maintenance_fd=7)
            stopped = True
        except Exception:
            if offline:
                raise
            idle(codex)
        phase()
        controller.save(marker, dict(transaction=transaction, thread=thread, phase='pausing', offline=offline))
        if not stopped:
            subprocess.run([codex, '-c', 'sqlite_home=' + json.dumps(str(home)), 'app-server', 'daemon', 'stop'], check=True, timeout=90, capture_output=True)
        store_module.run('check', home, maintenance_fd=7)
        phase()
        if op == 'pause-export':
            source_preflight(home, thread)
            source_validation = native_validate(home, thread)
        else:
            source_validation = None
        phase()
        result = store('export' if op == 'pause-export' else 'import')
        if source_validation is not None:
            result['nativeValidation'] = source_validation
        if op == 'pause-import':
            phase()
            result['nativeValidation'] = native_validate(home, thread)
            store('seal-validation')
            store('verify')
        phase()
        controller.save(marker, dict(transaction=transaction, thread=thread, phase='paused', offline=offline))
        return result
    if not existing:
        if op in ('release', 'rollback') and not (home / '.handoff-pending.json').exists():
            return dict(ok=True)
        raise RuntimeError('node is not paused for this transaction')
    if op == 'release':
        if existing.get('phase') != 'resolved':
            raise RuntimeError('unresolved maintenance cannot be released')
        if not offline:
            subprocess.run([codex, '-c', 'sqlite_home=' + json.dumps(str(home)), 'app-server', 'daemon', 'start'], check=True, timeout=120, capture_output=True)
        marker.unlink()
        return dict(ok=True)
    if op not in ('verify', 'commit', 'rollback'):
        raise RuntimeError('invalid maintenance operation')
    if existing.get('phase') == 'resolved' and op in ('commit', 'rollback'):
        return dict(ok=True)
    # Source export has no import receipt to commit/restore.
    journal = phase()
    if journal['source'] == node and op in ('commit', 'rollback'):
        result = dict(ok=True)
    else:
        result = store(op)
    if op in ('commit', 'rollback'):
        existing['phase'] = 'resolved'
        controller.save(marker, existing)
    return result


def request_path(value):
    path = Path(value)
    # Cluster login homes may have a trusted /home -> /beegfs/home alias.
    # Resolve that configured prefix only; resolving the full request would
    # conceal symlinks inside the private home from the normal path checks.
    home = Path.home()
    try:
        relative = path.relative_to(home)
    except ValueError:
        pass
    else:
        if '..' in relative.parts:
            raise RuntimeError('request path escapes login home')
        path = home.resolve() / relative
    return controller.private(path)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--payload')
    parser.add_argument('--request')
    parser.add_argument('--offline', action='store_true')
    parser.add_argument('--attest', action='store_true')
    args = parser.parse_args()
    try:
        if args.attest:
            print(json.dumps(attest()))
            return 0
        payload = json.loads(args.payload) if args.payload else json.loads(request_path(args.request).read_text())
        print(json.dumps(execute(payload, args.offline)))
        return 0
    except Exception as error:
        print(json.dumps(dict(ok=False, error=str(error))))
        return 1


if __name__ == '__main__':
    sys.exit(main())
