import importlib.util
import json
from types import SimpleNamespace
import uuid
import sys
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import tempfile
import unittest
from unittest.mock import patch, MagicMock

SPEC = importlib.util.spec_from_file_location('handoff', Path(__file__).resolve().parents[1] / 'mcodex-handoff.py')
handoff = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(handoff)


class ControllerTests(unittest.TestCase):
    def test_symlink_rejected(self):
        with tempfile.TemporaryDirectory() as base:
            target = Path(base) / 'target'
            target.mkdir(mode=0o700)
            link = Path(base) / 'link'
            link.symlink_to(target)
            with self.assertRaisesRegex(RuntimeError, 'symlink'):
                handoff.private(link, True)

    def test_public_file_rejected(self):
        with tempfile.TemporaryDirectory() as base:
            file = Path(base).resolve() / 'file'
            file.write_text('{}')
            file.chmod(0o644)
            with self.assertRaisesRegex(RuntimeError, 'private'):
                handoff.private(file)

    def test_wrong_host_rejected_before_probe(self):
        with patch.dict(handoff.os.environ, {'MCODEX_LOGIN_HOST': 'login01'}), patch.object(handoff.socket, 'gethostname', return_value='cnode05'), patch.object(handoff, 'probe') as probe:
            with self.assertRaisesRegex(RuntimeError, 'login01'):
                handoff.coordinate(None)
            probe.assert_not_called()
        with patch.dict(handoff.os.environ, {'MCODEX_LOGIN_HOST': '', 'SLURM_JOB_ID': '99'}), patch.object(handoff.socket, 'gethostname', return_value='cnode05'), patch.object(handoff, 'probe') as probe:
            with self.assertRaisesRegex(RuntimeError, 'cluster login host'):
                handoff.coordinate(None)
            probe.assert_not_called()

    def test_offline_target_never_ssh_imported(self):
        with patch.object(handoff, 'command') as command:
            with self.assertRaisesRegex(RuntimeError, 'active allocation'):
                handoff.request('cnode04', {'status': 'absent'}, {'operation': 'pause-import'}, None)
            command.assert_not_called()

    def test_probe_is_read_only(self):
        with patch.object(handoff, 'command', return_value={}) as command:
            handoff.probe('cnode04')
            self.assertIn('--probe', command.call_args.args[0])

    def test_transfer_and_ack_keep_pause_until_commit(self):
        with tempfile.TemporaryDirectory() as base:
            home = Path(base).resolve()
            thread, transaction = str(uuid.uuid4()), str(uuid.uuid4())
            args = SimpleNamespace(thread=thread, transaction=transaction, source='cnode05', target='cnode04', operation='transfer')
            calls = []
            def request(node, job, payload, root):
                calls.append((node, payload['operation']))
                return {'ok': True, 'digest': 'a' * 64, 'nativeValidation': {'threadId': thread, 'model': 'm', 'reasoningEffort': 'medium', 'approvalPolicy': 'on-request', 'sandbox': {'type': 'workspaceWrite'}}}
            with patch.dict(handoff.os.environ, {'MCODEX_LOGIN_HOST': 'login01'}), patch.object(handoff.Path, 'home', return_value=home), patch.object(handoff.socket, 'gethostname', return_value='login01'), patch.object(handoff, 'probe', side_effect=lambda node: {'status': 'ready', 'jobId': '123', 'node': node}), patch.object(handoff, 'request', side_effect=request), patch.object(handoff, 'allocation_attested'):
                result = handoff.coordinate(args)
                self.assertEqual(result['status'], 'prepared')
                self.assertFalse(any(op == 'release' for _, op in calls))
                args.operation = 'ack'
                handoff.coordinate(args)
                self.assertEqual(calls[-4:], [('cnode04', 'commit'), ('cnode05', 'commit'), ('cnode04', 'release'), ('cnode05', 'release')])
                owner = json.loads((home / '.agent-remote/handoffs/owners' / (thread + '.json')).read_text())
                self.assertEqual(owner['node'], 'cnode04')
                self.assertEqual(owner['status'], 'committed')

    def test_digest_mismatch_never_prepares(self):
        with tempfile.TemporaryDirectory() as base:
            home = Path(base).resolve()
            args = SimpleNamespace(thread=str(uuid.uuid4()), transaction=str(uuid.uuid4()), source='cnode05', target='cnode04', operation='transfer')
            def request(node, job, payload, root):
                return {'ok': True, 'digest': ('a' if node == 'cnode05' else 'b') * 64}
            with patch.dict(handoff.os.environ, {'MCODEX_LOGIN_HOST': 'login01'}), patch.object(handoff.Path, 'home', return_value=home), patch.object(handoff.socket, 'gethostname', return_value='login01'), patch.object(handoff, 'probe', side_effect=lambda node: {'status': 'ready', 'jobId': '123', 'node': node}), patch.object(handoff, 'request', side_effect=request), patch.object(handoff, 'allocation_attested'):
                with self.assertRaisesRegex(RuntimeError, 'digest differs'):
                    handoff.coordinate(args)
                journal = json.loads((home / '.agent-remote/handoffs' / args.transaction / 'journal.json').read_text())
                self.assertEqual(journal['status'], 'IMPORTING')

    def test_created_inactive_target_can_cancel_without_owner_directory(self):
        with tempfile.TemporaryDirectory() as base:
            home = Path(base).resolve()
            args = SimpleNamespace(thread=str(uuid.uuid4()), transaction=str(uuid.uuid4()), source='cnode05', target='cnode04', operation='transfer')
            with patch.dict(handoff.os.environ, {'MCODEX_LOGIN_HOST': 'login01'}), patch.object(handoff.Path, 'home', return_value=home), patch.object(handoff.socket, 'gethostname', return_value='login01'), patch.object(handoff, 'probe', return_value={'status': 'absent'}), patch.object(handoff, 'request') as request:
                with self.assertRaisesRegex(RuntimeError, 'target must already be active'):
                    handoff.coordinate(args)
                args.operation = 'rollback'
                result = handoff.coordinate(args)
                self.assertEqual(result['status'], 'rolled_back')
                self.assertTrue(result['noStorageChanges'])
                request.assert_not_called()
                self.assertFalse((home / '.agent-remote/handoffs/owners').exists())

    def test_cancel_unknown_transaction_with_no_changes(self):
        with tempfile.TemporaryDirectory() as base:
            home = Path(base).resolve()
            args = SimpleNamespace(thread=str(uuid.uuid4()), transaction=str(uuid.uuid4()), source='cnode05', target='cnode04', operation='rollback')
            with patch.dict(handoff.os.environ, {'MCODEX_LOGIN_HOST': 'login01'}), patch.object(handoff.Path, 'home', return_value=home), patch.object(handoff.socket, 'gethostname', return_value='login01'), patch.object(handoff, 'probe') as probe:
                result = handoff.coordinate(args)
                self.assertEqual(result['status'], 'rolled_back')
                self.assertTrue(result['released'])
                probe.assert_not_called()

    def test_created_failed_owner_check_preserves_other_owner(self):
        with tempfile.TemporaryDirectory() as base:
            home = Path(base).resolve()
            root = home / '.agent-remote/handoffs'
            owners = root / 'owners'
            owners.mkdir(parents=True, mode=0o700)
            root.chmod(0o700)
            thread = str(uuid.uuid4())
            owner = dict(threadId=thread, node='cnode04', codexHome='other-home', status='committed', transactionId=str(uuid.uuid4()))
            path = owners / (thread + '.json')
            handoff.save(path, owner)
            original = path.read_bytes()
            args = SimpleNamespace(thread=thread, transaction=str(uuid.uuid4()), source='cnode05', target='cnode04', operation='transfer')
            with patch.dict(handoff.os.environ, {'MCODEX_LOGIN_HOST': 'login01'}), patch.object(handoff.Path, 'home', return_value=home), patch.object(handoff.socket, 'gethostname', return_value='login01'), patch.object(handoff, 'probe', return_value={'status': 'ready', 'jobId': '123'}), patch.object(handoff, 'request') as request, patch.object(handoff, 'allocation_attested'):
                with self.assertRaisesRegex(RuntimeError, 'source is not its owner'):
                    handoff.coordinate(args)
                args.operation = 'rollback'
                self.assertEqual(handoff.coordinate(args)['status'], 'rolled_back')
                self.assertEqual(path.read_bytes(), original)
                request.assert_not_called()

    def test_stale_ack_cannot_overwrite_new_owner(self):
        with tempfile.TemporaryDirectory() as base:
            home = Path(base).resolve()
            root = home / '.agent-remote/handoffs'
            owners = root / 'owners'
            owners.mkdir(parents=True, mode=0o700)
            root.chmod(0o700)
            thread, transaction = str(uuid.uuid4()), str(uuid.uuid4())
            journaldir = root / transaction
            journaldir.mkdir(mode=0o700)
            handoff.save(journaldir / 'journal.json', dict(transaction=transaction, threadId=thread, source='cnode05', target='cnode04', status='COMMITTED', digest='a' * 64, allocations={'source': {'status': 'absent'}, 'target': {'status': 'absent'}}))
            ownerpath = owners / (thread + '.json')
            handoff.save(ownerpath, dict(threadId=thread, node='cnode05', status='committed', transactionId=str(uuid.uuid4())))
            original = ownerpath.read_bytes()
            args = SimpleNamespace(thread=thread, transaction=transaction, source='cnode05', target='cnode04', operation='ack')
            with patch.dict(handoff.os.environ, {'MCODEX_LOGIN_HOST': 'login01'}), patch.object(handoff.Path, 'home', return_value=home), patch.object(handoff.socket, 'gethostname', return_value='login01'), patch.object(handoff, 'request') as request:
                with self.assertRaisesRegex(RuntimeError, 'no longer belongs'):
                    handoff.coordinate(args)
                request.assert_not_called()
                self.assertEqual(ownerpath.read_bytes(), original)

    def test_native_resolved_permission_mismatch_never_prepares(self):
        for changed in ('approvalPolicy', 'sandbox'):
            with self.subTest(changed=changed), tempfile.TemporaryDirectory() as base:
                home = Path(base).resolve()
                thread = str(uuid.uuid4())
                args = SimpleNamespace(thread=thread, transaction=str(uuid.uuid4()), source='cnode05', target='cnode04', operation='transfer')
                calls = []
                def request(node, job, payload, root):
                    calls.append(payload['operation'])
                    settings = dict(threadId=thread, model='m', reasoningEffort='medium', approvalPolicy='on-request', sandbox={'type': 'workspaceWrite'})
                    if node == 'cnode04':
                        settings[changed] = 'different-permissions'
                    return dict(ok=True, digest='a' * 64, nativeValidation=settings)
                with patch.dict(handoff.os.environ, {'MCODEX_LOGIN_HOST': 'login01'}), patch.object(handoff.Path, 'home', return_value=home), patch.object(handoff.socket, 'gethostname', return_value='login01'), patch.object(handoff, 'probe', side_effect=lambda node: dict(status='ready', jobId='123', node=node)), patch.object(handoff, 'request', side_effect=request), patch.object(handoff, 'allocation_attested'):
                    with self.assertRaisesRegex(RuntimeError, 'settings differ'):
                        handoff.coordinate(args)
                    journal = json.loads((home / '.agent-remote/handoffs' / args.transaction / 'journal.json').read_text())
                    self.assertEqual(journal['status'], 'IMPORTING')
                    self.assertNotIn('release', calls)
                    self.assertNotIn('commit', calls)
                    self.assertNotEqual(journal['sourceNativeValidation'][changed], journal['nativeValidation'][changed])

    def test_allocation_attestation_missing_stale_current(self):
        with tempfile.TemporaryDirectory() as base:
            root = Path(base).resolve()
            binaries = root / '.local/bin'
            binaries.mkdir(parents=True, mode=0o700)
            nodehome = root / '.codex/nodes/cnode04'
            nodehome.mkdir(parents=True, mode=0o700)
            reference = root / 'mcodex-client-guard.py'
            payload = b'MCODEX_HANDOFF_GUARD_V1 = True\n'
            for path in (reference, binaries / 'codex', binaries / 'codex-without-handoff-guard'):
                path.write_bytes(payload)
                path.chmod(0o700)
            job = dict(status='ready', jobId='123', node='cnode04')
            proof = dict(version=1, jobId='123', node='cnode04', wrapperSha256=handoff.hashlib.sha256(payload).hexdigest())
            with patch.object(handoff.Path, 'home', return_value=root), patch.object(handoff, '__file__', str(root / 'mcodex-handoff.py')):
                with self.assertRaisesRegex(RuntimeError, 'allocation predates safe handoff'):
                    handoff.allocation_attested('cnode04', job)
                handoff.save(nodehome / '.handoff-client-guard.json', dict(proof, jobId='122'))
                with self.assertRaisesRegex(RuntimeError, 'attestation is stale'):
                    handoff.allocation_attested('cnode04', job)
                handoff.save(nodehome / '.handoff-client-guard.json', proof)
                handoff.allocation_attested('cnode04', job)
                handoff.allocation_attested('cnode05', dict(status='absent'))
                (binaries / 'codex').write_bytes(payload + b'changed')
                with self.assertRaisesRegex(RuntimeError, 'guard content mismatch'):
                    handoff.allocation_attested('cnode04', job)

    def test_transfer_missing_guard_proof_stays_created_without_requests(self):
        with tempfile.TemporaryDirectory() as base:
            home = Path(base).resolve()
            args = SimpleNamespace(thread=str(uuid.uuid4()), transaction=str(uuid.uuid4()), source='cnode05', target='cnode04', operation='transfer')
            with patch.dict(handoff.os.environ, {'MCODEX_LOGIN_HOST': 'login01'}), patch.object(handoff.Path, 'home', return_value=home), patch.object(handoff.socket, 'gethostname', return_value='login01'), patch.object(handoff, 'probe', return_value=dict(status='ready', jobId='123')), patch.object(handoff, 'request') as request:
                with self.assertRaisesRegex(RuntimeError, 'allocation predates safe handoff'):
                    handoff.coordinate(args)
                request.assert_not_called()
                journalpath = home / '.agent-remote/handoffs' / args.transaction / 'journal.json'
                self.assertEqual(json.loads(journalpath.read_text())['status'], 'CREATED')
                self.assertFalse((journalpath.parent.parent / 'owners').exists())
                args.operation = 'rollback'
                self.assertEqual(handoff.coordinate(args)['status'], 'rolled_back')
                request.assert_not_called()


WORKER_SPEC = importlib.util.spec_from_file_location('maintenance', Path(__file__).resolve().parents[1] / 'mcodex-node-maintenance.py')
worker = importlib.util.module_from_spec(WORKER_SPEC)
WORKER_SPEC.loader.exec_module(worker)


class MaintenanceTests(unittest.TestCase):
    def test_request_normalizes_only_trusted_login_home_alias(self):
        with tempfile.TemporaryDirectory() as base:
            root = Path(base).resolve()
            real = root / 'real-home'; real.mkdir(mode=0o700)
            alias = root / 'login-home'; alias.symlink_to(real, target_is_directory=True)
            private = real / 'requests'; private.mkdir(mode=0o700)
            request = private / 'request.json'; request.write_text('{}'); request.chmod(0o600)
            with patch.object(worker.Path, 'home', return_value=alias):
                self.assertEqual(worker.request_path(alias / 'requests/request.json'), request)
                self.assertEqual(worker.request_path(request), request)
                (real / 'linked').symlink_to(private, target_is_directory=True)
                with self.assertRaisesRegex(RuntimeError, 'symlink'):
                    worker.request_path(alias / 'linked/request.json')
                with self.assertRaisesRegex(RuntimeError, 'escapes'):
                    worker.request_path(alias / '../real-home/requests/request.json')
            with patch.object(worker.Path, 'home', return_value=real):
                with self.assertRaisesRegex(RuntimeError, 'symlink'):
                    worker.request_path(alias / 'requests/request.json')

    def test_idle_paginated_history_fallback_still_requires_idle_and_empty_queue(self):
        unsupported = worker.RpcError(json.dumps({'code': -32601, 'message': 'list_turns is not supported yet'}))
        for status, queue, allowed in [('idle', [], True), ('active', [], False), ('idle', [{}], False), ('unknown', [], False)]:
            with self.subTest(status=status, queue=queue):
                rpc = MagicMock()
                rpc.call.side_effect = [{'data': ['terminal-thread']}, unsupported,
                                        {'thread': {'status': {'type': status}}}, {'data': queue}]
                with patch.object(worker.controller, 'command', return_value={'managedCodexPath': '/codex', 'socketPath': '/socket'}), patch.object(worker, 'Rpc', return_value=rpc):
                    if allowed:
                        worker.idle('/launcher')
                    else:
                        with self.assertRaisesRegex(RuntimeError, 'busy|unknown'):
                            worker.idle('/launcher')
                self.assertEqual(rpc.call.call_args_list[2].args, ('thread/read', {'threadId': 'terminal-thread', 'includeTurns': False}))
                rpc.close.assert_called_once()

    def test_idle_other_rpc_errors_never_fall_back(self):
        for detail in ({'code': -32601, 'message': 'another method unsupported'},
                       {'code': -32000, 'message': 'list_turns is not supported yet'}, 'list_turns unsupported'):
            with self.subTest(detail=detail):
                rpc = MagicMock()
                error = worker.RpcError(json.dumps(detail))
                rpc.call.side_effect = [{'data': ['terminal-thread']}, error]
                with patch.object(worker.controller, 'command', return_value={'managedCodexPath': '/codex', 'socketPath': '/socket'}), patch.object(worker, 'Rpc', return_value=rpc):
                    with self.assertRaises(worker.RpcError):
                        worker.idle('/launcher')
                self.assertEqual(rpc.call.call_count, 2)
                rpc.close.assert_called_once()

    def test_native_validation_never_falls_back_to_status_only(self):
        home, thread = Path('/controlled/home'), str(uuid.uuid4())
        rpc = MagicMock()
        rpc.initialize.return_value = {'codexHome': str(home)}
        rpc.call.side_effect = [{'thread': {'id': thread}}, worker.RpcError(json.dumps({'code': -32601, 'message': 'list_turns is not supported yet'}))]
        with patch.object(worker.store_module, 'run'), patch.object(worker, 'Rpc', return_value=rpc):
            with self.assertRaises(worker.RpcError):
                worker.native_validate(home, thread)
        self.assertEqual(rpc.call.call_count, 2)
        self.assertTrue(rpc.call.call_args.kwargs == {})
        self.assertEqual(rpc.call.call_args.args, ('thread/read', {'threadId': thread, 'includeTurns': True}))
        rpc.close.assert_called_once()

    def test_live_daemon_never_opens_native_store(self):
        with patch.object(worker.store_module, 'run', side_effect=ValueError('daemon PID alive')), patch.object(worker, 'Rpc') as rpc:
            with self.assertRaisesRegex(ValueError, 'alive'):
                worker.native_validate(Path('/controlled/home'), str(uuid.uuid4()))
            rpc.assert_not_called()

    def test_running_daemon_pause_refuses_without_marker_or_stop(self):
        with tempfile.TemporaryDirectory() as base:
            home = Path(base).resolve()
            transaction, thread = str(uuid.uuid4()), str(uuid.uuid4())
            nodehome = home / '.codex/nodes/cnode04'
            nodehome.mkdir(parents=True, mode=0o700)
            lock = nodehome / '.persistent-job.lock'
            lock.touch(mode=0o600)
            bundle = home / '.agent-remote/handoffs' / transaction / 'bundle'
            bundle.parent.mkdir(parents=True, mode=0o700)
            payload = dict(node='cnode04', transaction=transaction, thread=thread, bundle=str(bundle), operation='pause-import')
            handoff.save(bundle.parent / 'journal.json', dict(transaction=transaction, threadId=thread, source='cnode05', target='cnode04', status='IMPORTING'))
            with patch.object(worker.Path, 'home', return_value=home), patch.object(worker.socket, 'gethostname', return_value='cnode04'), patch.object(worker.store_module, 'maintenance_lock'), patch.object(worker, 'installed_guard', side_effect=RuntimeError('fresh allocation admission guard attestation is required')), patch.object(worker.subprocess, 'run') as process:
                with self.assertRaisesRegex(RuntimeError, 'fresh allocation admission guard'):
                    worker.execute(payload)
                process.assert_not_called()
                self.assertFalse((nodehome / '.handoff-maintenance.json').exists())

    def test_resolved_commit_retry_does_not_recommit_store(self):
        with tempfile.TemporaryDirectory() as base:
            home = Path(base).resolve()
            transaction, thread = str(uuid.uuid4()), str(uuid.uuid4())
            nodehome = home / '.codex/nodes/cnode04'
            nodehome.mkdir(parents=True, mode=0o700)
            (nodehome / '.persistent-job.lock').touch(mode=0o600)
            bundle = home / '.agent-remote/handoffs' / transaction / 'bundle'
            bundle.parent.mkdir(parents=True, mode=0o700)
            handoff.save(nodehome / '.handoff-maintenance.json', dict(transaction=transaction, thread=thread, phase='resolved'))
            payload = dict(node='cnode04', transaction=transaction, thread=thread, bundle=str(bundle), operation='commit')
            handoff.save(bundle.parent / 'journal.json', dict(transaction=transaction, threadId=thread, source='cnode05', target='cnode04', status='COMMITTING'))
            with patch.object(worker.Path, 'home', return_value=home), patch.object(worker.socket, 'gethostname', return_value='cnode04'), patch.object(worker.store_module, 'maintenance_lock'), patch.object(worker, 'installed_guard', return_value=('/original/codex', 'hash')), patch.object(worker.subprocess, 'check_output') as process:
                self.assertTrue(worker.execute(payload)['ok'])
                process.assert_not_called()

    def test_admission_lock_refuses_existing_native_client(self):
        import fcntl
        import os
        with tempfile.TemporaryDirectory() as base:
            home = Path(base).resolve()
            path = home / '.handoff-clients.lock'
            shared = os.open(path, os.O_CREAT | os.O_RDWR, 0o600)
            try:
                fcntl.flock(shared, fcntl.LOCK_SH)
                with self.assertRaisesRegex(RuntimeError, 'close native Codex clients'):
                    worker.admission_lock(home)
            finally:
                os.close(shared)

    def test_guard_proof_requires_current_allocation_and_hash(self):
        with tempfile.TemporaryDirectory() as base:
            root = Path(base).resolve()
            binaries = root / '.local/bin'
            binaries.mkdir(parents=True, mode=0o700)
            reference = root / 'mcodex-client-guard.py'
            payload = b'MCODEX_HANDOFF_GUARD_V1 = True\n'
            for path in (reference, binaries / 'codex', binaries / 'codex-without-handoff-guard'):
                path.write_bytes(payload)
                path.chmod(0o700)
            nodehome = root / 'node'
            nodehome.mkdir(mode=0o700)
            handoff.save(nodehome / '.handoff-client-guard.json', dict(version=1, jobId='old-job', node='cnode04', wrapperSha256=worker.hashlib.sha256(payload).hexdigest()))
            with patch.object(worker, '__file__', str(root / 'worker.py')), patch.object(worker.Path, 'home', return_value=root), patch.object(worker.socket, 'gethostname', return_value='cnode04'), patch.dict(worker.os.environ, {'SLURM_JOB_ID': '123'}):
                with self.assertRaisesRegex(RuntimeError, 'fresh allocation'):
                    worker.installed_guard(nodehome, require_proof=True)

    def test_target_native_validation_seals_before_exact_verification(self):
        with tempfile.TemporaryDirectory() as base:
            home = Path(base).resolve()
            transaction, thread = str(uuid.uuid4()), str(uuid.uuid4())
            nodehome = home / '.codex/nodes/cnode04'
            nodehome.mkdir(parents=True, mode=0o700)
            (nodehome / '.persistent-job.lock').touch(mode=0o600)
            bundle = home / '.agent-remote/handoffs' / transaction / 'bundle'
            bundle.parent.mkdir(parents=True, mode=0o700)
            payload = dict(node='cnode04', transaction=transaction, thread=thread, bundle=str(bundle), operation='pause-import')
            handoff.save(bundle.parent / 'journal.json', dict(transaction=transaction, threadId=thread, source='cnode05', target='cnode04', status='IMPORTING'))
            with patch.object(worker.Path, 'home', return_value=home), patch.object(worker.socket, 'gethostname', return_value='cnode04'), patch.object(worker.store_module, 'maintenance_lock'), patch.object(worker.store_module, 'Policy'), patch.object(worker.store_module, 'run'), patch.object(worker, 'installed_guard', return_value=('/original/codex', 'hash')), patch.object(worker, 'native_validate', return_value={'threadId': thread}), patch.object(worker.subprocess, 'check_output', return_value='{"ok":true,"digest":"test"}') as process:
                self.assertTrue(worker.execute(payload)['ok'])
                operations = [call.args[0][call.args[0].index('--operation') + 1] for call in process.call_args_list]
                self.assertEqual(operations, ['import', 'seal-validation', 'verify'])

    def test_source_preflight_rejects_hardlinked_rollout_before_native_open(self):
        with tempfile.TemporaryDirectory() as base:
            home = Path(base).resolve()
            transcript = home / 'rollout.jsonl'
            transcript.write_text('native history')
            (home / 'alias.jsonl').hardlink_to(transcript)
            with patch.object(worker.store_module, 'run'), patch.object(worker.store_module, 'selected', return_value={'threads': [{}]}), patch.object(worker.store_module, 'rollout', return_value=transcript), patch.object(worker, 'Rpc') as rpc:
                with self.assertRaisesRegex(RuntimeError, 'hardlinked'):
                    worker.source_preflight(home, str(uuid.uuid4()))
                rpc.assert_not_called()

    def test_cancel_without_local_evidence_needs_no_guard_or_client_lock(self):
        with tempfile.TemporaryDirectory() as base:
            home = Path(base).resolve()
            transaction, thread = str(uuid.uuid4()), str(uuid.uuid4())
            nodehome = home / '.codex/nodes/cnode04'
            nodehome.mkdir(parents=True, mode=0o700)
            (nodehome / '.persistent-job.lock').touch(mode=0o600)
            bundle = home / '.agent-remote/handoffs' / transaction / 'bundle'
            bundle.parent.mkdir(parents=True, mode=0o700)
            handoff.save(bundle.parent / 'journal.json', dict(transaction=transaction, threadId=thread, source='cnode05', target='cnode04', status='ROLLING_BACK'))
            payload = dict(node='cnode04', transaction=transaction, thread=thread, bundle=str(bundle), operation='rollback')
            with patch.object(worker.Path, 'home', return_value=home), patch.object(worker.socket, 'gethostname', return_value='cnode04'), patch.object(worker.store_module, 'maintenance_lock'), patch.object(worker, 'installed_guard', side_effect=RuntimeError('guard missing')) as guard, patch.object(worker, 'admission_lock', side_effect=RuntimeError('client active')) as admission, patch.object(worker.subprocess, 'check_output') as process:
                result = worker.execute(payload)
                self.assertTrue(result['ok'])
                self.assertTrue(result['noStorageChanges'])
                self.assertTrue((nodehome / '.handoff-worker.lock').exists())
                guard.assert_not_called()
                admission.assert_not_called()
                process.assert_not_called()

    def test_late_queued_pause_rejected_after_rollback(self):
        for node, operation in [('cnode05', 'pause-export'), ('cnode04', 'pause-import')]:
            with self.subTest(operation=operation), tempfile.TemporaryDirectory() as base:
                home = Path(base).resolve()
                transaction, thread = str(uuid.uuid4()), str(uuid.uuid4())
                nodehome = home / '.codex/nodes' / node
                nodehome.mkdir(parents=True, mode=0o700)
                (nodehome / '.persistent-job.lock').touch(mode=0o600)
                bundle = home / '.agent-remote/handoffs' / transaction / 'bundle'
                bundle.parent.mkdir(parents=True, mode=0o700)
                handoff.save(bundle.parent / 'journal.json', dict(transaction=transaction, threadId=thread, source='cnode05', target='cnode04', status='ROLLED_BACK', released=True))
                payload = dict(node=node, transaction=transaction, thread=thread, bundle=str(bundle), operation=operation)
                with patch.object(worker.Path, 'home', return_value=home), patch.object(worker.socket, 'gethostname', return_value=node), patch.object(worker.store_module, 'maintenance_lock'), patch.object(worker, 'installed_guard') as guard, patch.object(worker.subprocess, 'check_output') as process:
                    with self.assertRaisesRegex(RuntimeError, 'stale maintenance request'):
                        worker.execute(payload)
                    self.assertFalse((nodehome / '.handoff-maintenance.json').exists())
                    guard.assert_not_called()
                    process.assert_not_called()

    def test_native_validation_forces_both_sqlite_controls(self):
        home, thread = Path('/controlled/home'), str(uuid.uuid4())
        rpc = MagicMock()
        rpc.initialize.return_value = {'codexHome': str(home)}
        rpc.call.side_effect = [{'thread': {'id': thread}, 'model': 'm', 'reasoningEffort': 'medium', 'approvalPolicy': 'on-request', 'sandbox': {'type': 'workspaceWrite'}}, {'thread': {'id': thread, 'status': {'type': 'idle'}, 'turns': []}}, {'data': []}]
        with patch.object(worker.store_module, 'run'), patch.object(worker, 'Rpc', return_value=rpc) as factory:
            worker.native_validate(home, thread)
            argv = factory.call_args.args[0]
            self.assertEqual(argv[0], str(home / 'packages/app-server-daemon/current/bin/codex'))
            self.assertIn('sqlite_home="/controlled/home"', argv)
            self.assertEqual(factory.call_args.kwargs['env']['CODEX_SQLITE_HOME'], str(home))
            rpc.close.assert_called_once()


if __name__ == '__main__':
    unittest.main()
