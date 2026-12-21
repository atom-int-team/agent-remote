#!/usr/bin/env python3
"""Adapter safety contracts exercised without a daemon or remote mutation."""
import contextlib
import fcntl
import uuid
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import sys
import tempfile
import threading
import unittest
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'cluster'))
spec = importlib.util.spec_from_file_location('native_shim', Path(__file__).resolve().parents[1] / 'cluster/codex-app-server-shim.py')
shim = importlib.util.module_from_spec(spec)
spec.loader.exec_module(shim)


class FakeRpc:
    def __init__(self, argv=None, on_event=None, **_):
        self.argv = argv
        self.on_event = on_event
        self.calls = []
        self.sent = []
        self.closed = False
        self.thread = {'id':'thread', 'turns':[], 'status':{'type':'idle'}, 'model':'inherited-model', 'approvalPolicy':'on-request', 'approvalsReviewer':'guardian_subagent', 'sandbox':{'type':'workspace-write'}}
        self.queue = []
        self.failure = None
        self.snapshot_hook = None

    def initialize(self): return {}
    def call(self, method, params=None):
        self.calls.append((method,params))
        if method in ('thread/start','thread/resume'): return dict(thread=self.thread, model='inherited-model', approvalPolicy='on-request', sandbox={'type':'workspace-write'})
        if method == 'thread/read':
            if self.snapshot_hook: self.snapshot_hook()
            return {'thread':self.thread}
        if method == 'thread/queue/list': return {'data':self.queue}
        if method == 'thread/turns/list': raise shim.RpcError('list_turns unsupported')
        if method in ('turn/start','turn/steer'):
            if self.failure: raise self.failure
            return {'turn':{'id':'turn-accepted'}}
        return {}
    def send(self,value): self.sent.append(value)
    def close(self): self.closed = True


class AdapterTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(dir=os.path.realpath(tempfile.gettempdir()))
        self.addCleanup(self.tmp.cleanup)
        self.env = patch.dict(os.environ, {'AGENT_REMOTE_SESSION_ID':'test-session', 'AGENT_REMOTE_CODEX_GENERATION':'generation-1', 'CODEX_HOME':self.tmp.name+'/home'})
        self.env.start();self.addCleanup(self.env.stop)
        Path(os.environ['CODEX_HOME']).mkdir(mode=0o700)
        self.output = io.StringIO()
        self.stream = contextlib.redirect_stdout(self.output);self.stream.__enter__();self.addCleanup(self.stream.__exit__,None,None,None)
        self.adapter = self.make_adapter()
        self.adapter.rpc = FakeRpc()
        self.adapter.thread_id = 'thread'
        self.adapter.state['threadId'] = 'thread'
        self.adapter.ready.set()

    def make_adapter(self):
        adapter = shim.Adapter(SimpleNamespace(session_id='test-session',thread='',state_dir=self.tmp.name,codex='codex',socket=''))
        self.addCleanup(adapter.close)
        return adapter

    def command(self, request='request-1', message='hello'):
        return {'type':'prompt','requestId':request,'message':message}

    def events(self): return [json.loads(line) for line in self.output.getvalue().splitlines()]

    def test_child_hides_inherited_turn_ids_but_keeps_own_identical_text(self):
        a = self.adapter
        a.state['parentThreadId'] = 'parent'
        inherited = {'id': 'inherited', 'status': 'completed', 'items': [
            {'id': 'item-1', 'type': 'userMessage', 'content': [{'type': 'text', 'text': 'same'}]}]}
        own = {'id': 'own', 'status': 'completed', 'items': [
            {'id': 'item-2', 'type': 'userMessage', 'content': [{'type': 'text', 'text': 'same'}]}]}
        a.rpc.thread['turns'] = [inherited, own]
        original = a.rpc.call
        reads = []
        def call(method, params=None):
            if method == 'thread/read' and params['threadId'] == 'parent':
                reads.append(params)
                return {'thread': {'id': 'parent', 'turns': [inherited]}}
            return original(method, params)
        with patch.object(a.rpc, 'call', side_effect=call):
            a.reconcile(); a.reconcile()
        self.assertEqual(a.state['inheritedTurnIds'], ['inherited'])
        self.assertEqual(a.journal.data['inheritedTurnIds'], ['inherited'])
        self.assertEqual(len(reads), 1, 'cached until a new child turn appears')
        users = [e for e in self.events() if e['type'] == 'user_message']
        self.assertEqual([e['nativeKey'] for e in users], ['thread/own/item-2'])
        # A late event must not reintroduce the inherited turn.
        a.project(inherited['items'][0], 'inherited', True)
        self.assertEqual(len([e for e in self.events() if e['type'] == 'user_message']), 1)

    def test_inherited_classification_survives_parent_history_trimming(self):
        a = self.adapter
        a.state['parentThreadId'] = 'parent'
        a.journal.data['inheritedTurnIds'] = ['old']
        with patch.object(a.rpc, 'call', return_value={'thread': {'id': 'parent', 'turns': []}}):
            a.classify_inherited_turns([{'id': 'old'}, {'id': 'new'}])
        self.assertEqual(a.state['inheritedTurnIds'], ['old'])

    def test_readonly_subagent_rejects_controls_without_native_mutation(self):
        with patch.dict(os.environ, {'AGENT_REMOTE_CODEX_READ_ONLY': '1'}):
            for kind in ('prompt', 'abort', 'native_reply', 'native_action', 'set_model', 'set_thinking_level'):
                with self.assertRaisesRegex(shim.RpcError, 'read-only'):
                    self.adapter.command({'type': kind})
            self.assertIn('contextUsage', self.adapter.command({'type': 'get_session_stats'}))
            self.assertIn('native', self.adapter.command({'type': 'get_state'}))
        self.assertEqual(self.adapter.rpc.calls, [])

    def usage_event(self, tokens=23000, limit=258400, thread='thread'):
        self.adapter.on_event({'method': 'thread/tokenUsage/updated', 'params': {
            'threadId': thread, 'turnId': 'turn', 'tokenUsage': {
                'last': {'totalTokens': tokens, 'inputTokens': 22500, 'cachedInputTokens': 22000, 'outputTokens': 500, 'reasoningOutputTokens': 300},
                'total': {'inputTokens': 96000, 'cachedInputTokens': 51000, 'outputTokens': 4000, 'totalTokens': 100000}, 'modelContextWindow': limit}}})

    def context(self):
        return self.adapter.command({'type': 'get_session_stats'})['contextUsage']

    def child_rpc(self, parent='thread'):
        original = self.adapter.rpc.call
        def call(method, params=None):
            if method == 'thread/read' and params.get('threadId') == 'child':
                return {'thread': {'id': 'child', 'source': {'subAgent': {'thread_spawn': {
                    'parent_thread_id': parent, 'depth': 1, 'agent_path': '/root/research'}}}}}
            return original(method, params)
        return call

    def test_subagent_discovery_validates_lineage_deduplicates_and_replays(self):
        item = {'id': 'spawn', 'type': 'subAgentActivity', 'agentThreadId': 'child',
                'agentPath': '/root/research', 'kind': 'started', 'model': 'native-model', 'reasoningEffort': 'high'}
        with patch.object(self.adapter.rpc, 'call', side_effect=self.child_rpc()):
            self.adapter.project(item, 'turn')
            self.adapter.project(item, 'turn', completed=True)
            self.adapter.project(item, 'turn', completed=True)
        discoveries = [e for e in self.events() if e['type'] == 'native_subagent']
        self.assertEqual(discoveries, [{'type': 'native_subagent', 'parentThreadId': 'thread',
            'threadId': 'child', 'toolCallId': 'thread/turn/spawn', 'agentPath': '/root/research',
            'model': 'native-model', 'effort': 'high', 'kind': 'started'}])
        self.assertNotIn('done', discoveries[0])
        self.adapter.close()
        self.adapter = self.make_adapter()
        self.adapter.rpc = FakeRpc(); self.adapter.thread_id = 'thread'
        with patch.object(self.adapter.rpc, 'call', side_effect=self.child_rpc()):
            self.adapter.project(item, 'turn', completed=True)
        self.assertEqual(len([e for e in self.events() if e['type'] == 'native_subagent']), 2)

    def test_collab_receivers_require_direct_parent_and_matching_sender(self):
        item = {'id': 'collab', 'type': 'collabAgentToolCall', 'senderThreadId': 'thread',
                'receiverThreadIds': ['child', None, 'thread', '../bad'], 'tool': 'wait', 'status': 'completed'}
        with patch.object(self.adapter.rpc, 'call', side_effect=self.child_rpc('other')):
            self.adapter.project(item, 'turn', completed=True)
        self.assertFalse(any(e['type'] == 'native_subagent' for e in self.events()))
        # Failed lineage checks are retried even when the item revision repeats.
        with patch.object(self.adapter.rpc, 'call', side_effect=self.child_rpc()):
            self.adapter.project(item, 'turn', completed=True)
        discovery = next(e for e in self.events() if e['type'] == 'native_subagent')
        self.assertEqual(discovery['threadId'], 'child')
        self.assertNotIn('kind', discovery)
        self.assertNotIn('done', discovery)
        self.adapter.project(dict(item, id='foreign', senderThreadId='other'), 'turn')
        self.assertEqual(len([e for e in self.events() if e['type'] == 'native_subagent']), 1)

    def test_child_start_checks_actual_parent_before_resume_and_inherits_settings(self):
        self.adapter.close()
        adapter = self.make_adapter(); adapter.thread_id = 'thread'
        class ChildRpc(FakeRpc):
            def __init__(self, *args, **kwargs):
                super().__init__(*args, **kwargs)
                self.thread['source'] = {'subAgent': {'thread_spawn': {
                    'parent_thread_id': 'parent', 'depth': 1, 'agent_path': '/root/research'}}}
        with patch.dict(os.environ, {'AGENT_REMOTE_CODEX_PARENT_THREAD_ID': 'parent'}), \
                patch.object(shim, 'Rpc', ChildRpc), \
                patch.object(shim.subprocess, 'check_output', return_value='codex-cli 0.162.1'):
            adapter.start()
        adapter.stopped.set()
        read_index = next(i for i, call in enumerate(adapter.rpc.calls) if call[0] == 'thread/read')
        resume_index = next(i for i, call in enumerate(adapter.rpc.calls) if call[0] == 'thread/resume')
        self.assertLess(read_index, resume_index)
        self.assertEqual(adapter.rpc.calls[resume_index][1], {'threadId': 'thread', 'excludeTurns': True})
        self.assertEqual(adapter.state['parentThreadId'], 'parent')
        self.assertEqual(adapter.state['agentPath'], '/root/research')
        self.assertEqual(adapter.state['model'], 'inherited-model')
        adapter.close()
        adapter = self.make_adapter(); adapter.thread_id = 'thread'
        with patch.dict(os.environ, {'AGENT_REMOTE_CODEX_PARENT_THREAD_ID': 'wrong'}), \
                patch.object(shim, 'Rpc', ChildRpc), \
                patch.object(shim.subprocess, 'check_output', return_value='codex-cli 0.162.1'):
            with self.assertRaisesRegex(shim.RpcError, 'parent thread does not match'):
                adapter.start()
        self.assertFalse(any(method == 'thread/resume' for method, _ in adapter.rpc.calls))

    def test_context_usage_waits_then_uses_latest_request_not_billing(self):
        self.assertEqual(self.context(), {'tokens': None, 'state': 'waiting'})
        self.adapter.apply_settings({'model': 'model-a'})
        self.usage_event()
        usage = self.context()
        self.assertEqual(usage['tokens'], 23000)
        self.assertEqual(usage['contextWindow'], 258400)
        self.assertEqual(usage['lastRequest']['cachedInputTokens'], 22000)
        self.assertEqual(usage['sessionUsage']['cachedInputTokens'], 51000)
        self.assertEqual(usage['model'], 'openai/model-a')
        self.assertEqual(usage['state'], 'ready')
        self.assertIsInstance(usage['updatedAt'], int)
        self.assertEqual([e for e in self.events() if e['type'] == 'native_state'][-1]['data']['contextUsage'], usage)
        self.usage_event(80000, thread='another-thread')
        self.assertEqual(self.context(), usage)
        self.usage_event(0)
        self.assertEqual(self.context()['tokens'], 0)

    def test_context_usage_does_not_guess_missing_or_invalid_capacity(self):
        self.adapter.apply_settings({'model': 'model-a'})
        for tokens, limit in [(True, 100), (-1, 100), (10, None), (10, 0), (10, True)]:
            self.usage_event()
            self.usage_event(tokens, limit)
            self.assertIsNone(self.context()['tokens'])

    def test_cache_counts_without_context_capacity(self):
        self.adapter.apply_settings({'model': 'model-a'})
        self.usage_event(limit=None)
        self.assertIsNone(self.context()['tokens'])
        self.assertEqual(self.context()['lastRequest']['cachedInputTokens'], 22000)

    def test_context_usage_resets_after_compaction_settings_and_restart(self):
        self.adapter.apply_settings({'model': 'model-a'})
        self.usage_event()
        self.adapter.on_event({'method': 'item/started', 'params': {'threadId': 'thread', 'turnId': 'turn',
            'item': {'id': 'compact', 'type': 'contextCompaction'}}})
        self.assertEqual(self.context()['state'], 'compacting')
        self.assertIsNone(self.context()['tokens'])
        self.adapter.on_event({'method': 'thread/compacted', 'params': {'threadId': 'thread'}})
        self.usage_event(9000)
        self.assertEqual(self.context()['tokens'], 9000)
        self.adapter.on_event({'method': 'thread/settings/updated', 'params': {'threadId': 'thread',
            'threadSettings': {'model': 'model-b'}}})
        self.assertEqual(self.context(), {'tokens': None, 'state': 'waiting', 'model': 'openai/model-b'})
        self.usage_event(10000, 200000)
        self.assertEqual(self.context()['model'], 'openai/model-b')
        self.adapter.apply_settings({'model': 'model-c'})
        self.assertIsNone(self.context()['tokens'])
        self.adapter.close()
        adapter = self.make_adapter()
        self.assertIsNone(adapter.command({'type': 'get_session_stats'})['contextUsage']['tokens'])

    def test_accepted_retry_returns_journal_result_without_resend(self):
        first = self.adapter.submit(self.command())
        self.assertEqual(self.adapter.submit(self.command()),first)
        self.assertEqual(sum(method=='turn/start' for method,_ in self.adapter.rpc.calls),1)
        with self.assertRaises(shim.RpcError): self.adapter.submit(self.command(message='different'))

    def test_pending_and_unknown_delivery_are_never_resent(self):
        self.adapter.rpc.failure = shim.DeliveryUnknown('socket closed after send')
        with self.assertRaises(shim.DeliveryUnknown): self.adapter.submit(self.command())
        self.assertEqual(self.adapter.journal.data['submissions']['request-1']['status'],'pending')
        with self.assertRaises(shim.DeliveryUnknown): self.adapter.submit(self.command())
        self.assertEqual(sum(method=='turn/start' for method,_ in self.adapter.rpc.calls),1)

    def test_pending_journal_failure_does_not_dispatch(self):
        with patch.object(self.adapter.journal, 'save', side_effect=OSError('disk full')):
            shim.serve_commands(self.adapter, io.StringIO(json.dumps(dict(self.command(), id='rpc')) + '\n'))
        response = next(e for e in self.events() if e.get('id') == 'rpc')
        self.assertFalse(response['success'])
        self.assertNotEqual(response.get('code'), 'delivery_unconfirmed')
        self.assertFalse(any(m in ('turn/start', 'turn/steer') for m, _ in self.adapter.rpc.calls))
        self.assertNotIn('request-1', self.adapter.journal.data['submissions'])

    def test_accepted_journal_failure_stays_unconfirmed_across_restart(self):
        save = self.adapter.journal.save
        def fail_acceptance():
            if self.adapter.journal.data['submissions'].get('request-1', {}).get('status') == 'accepted':
                raise OSError('disk full')
            save()
        with patch.object(self.adapter.journal, 'save', side_effect=fail_acceptance):
            shim.serve_commands(self.adapter, io.StringIO(json.dumps(dict(self.command(), id='rpc')) + '\n'))
        response = next(e for e in self.events() if e.get('id') == 'rpc')
        self.assertEqual(response.get('code'), 'delivery_unconfirmed')
        self.assertEqual(self.adapter.journal.data['submissions']['request-1']['status'], 'pending')
        self.assertEqual(json.loads(self.adapter.journal.path.read_text())['submissions']['request-1']['status'], 'pending')
        with self.assertRaises(shim.DeliveryUnknown): self.adapter.submit(self.command())
        self.assertEqual(sum(m == 'turn/start' for m, _ in self.adapter.rpc.calls), 1)
        self.adapter.close()
        adapter = self.make_adapter(); adapter.rpc = FakeRpc(); adapter.thread_id = 'thread'
        with self.assertRaises(shim.DeliveryUnknown): adapter.submit(self.command())
        self.assertEqual(adapter.rpc.calls, [])

    def test_unexpected_dispatch_failure_is_unconfirmed(self):
        self.adapter.rpc.failure = OSError('broken transport')
        with self.assertRaises(shim.DeliveryUnknown): self.adapter.submit(self.command())
        with self.assertRaises(shim.DeliveryUnknown): self.adapter.submit(self.command())
        self.assertEqual(sum(m == 'turn/start' for m, _ in self.adapter.rpc.calls), 1)

    def test_malformed_native_acknowledgement_stays_unconfirmed(self):
        call = self.adapter.rpc.call
        def malformed(method, params=None):
            result = call(method, params)
            return None if method == 'turn/start' else result
        self.adapter.rpc.call = malformed
        with self.assertRaises(shim.DeliveryUnknown): self.adapter.submit(self.command())
        with self.assertRaises(shim.DeliveryUnknown): self.adapter.submit(self.command())
        self.assertEqual(sum(m == 'turn/start' for m, _ in self.adapter.rpc.calls), 1)

    def test_rejected_retry_keeps_rejection_and_queue_blocks_submission(self):
        self.adapter.rpc.failure = shim.RpcError('refused')
        with self.assertRaises(shim.RpcError): self.adapter.submit(self.command())
        with self.assertRaises(shim.RpcError): self.adapter.submit(self.command())
        self.assertEqual(sum(method=='turn/start' for method,_ in self.adapter.rpc.calls),1)
        self.adapter.rpc.queue = [{'id':'queued'}]
        with self.assertRaisesRegex(shim.RpcError,'Queued'): self.adapter.submit(self.command('new'))
        self.assertNotIn('new', self.adapter.journal.data['submissions'])

    def test_start_inherits_policy_and_uses_supported_legacy_history(self):
        self.adapter.close()
        adapter = self.make_adapter()
        with patch.object(shim,'Rpc',FakeRpc), patch.object(shim.subprocess,'check_output',return_value='codex-cli 0.162.1'):
            adapter.start()
        start = next(params for method,params in adapter.rpc.calls if method=='thread/start')
        self.assertEqual(start,{'cwd':os.getcwd(),'ephemeral':False,'historyMode':'legacy'})
        self.assertFalse(any(key in start for key in ('model','approvalPolicy','sandbox','config','approvalsReviewer')))
        self.assertEqual(adapter.state['approvalPolicy'],'on-request')
        self.assertEqual(adapter.state['approvalsReviewer'],'guardian_subagent')
        adapter.stopped.set()

    def test_reconcile_observes_native_turn_and_interrupts_exact_observed_turn(self):
        self.adapter.rpc.thread['turns']=[{'id':'observed-turn','status':'inProgress','items':[]}]
        self.adapter.rpc.thread['status']={'type':'active'}
        self.adapter.reconcile()
        self.adapter.command({'type':'abort'})
        self.assertEqual(self.adapter.rpc.calls[-1],('turn/interrupt',{'threadId':'thread','turnId':'observed-turn'}))
        self.adapter.rpc.thread['turns']=[]
        self.adapter.reconcile()
        with self.assertRaises(shim.RpcError): self.adapter.command({'type':'abort'})

    def test_snapshot_dedup_and_client_id_correlation(self):
        item={'id':'user','type':'userMessage','clientId':'client-1','content':[{'type':'text','text':'hello'}]}
        self.adapter.project(item,'turn')
        self.adapter.project(item,'turn')
        users=[event for event in self.events() if event['type']=='user_message']
        self.assertEqual(len(users),1);self.assertEqual(users[0]['requestId'],'client-1')
        self.assertEqual(users[0]['nativeKey'],'thread/turn/user')
        item={'id':'assistant','type':'agentMessage','text':'hello'}
        self.adapter.project(item,'turn');self.adapter.project(item,'turn',True)
        snapshots=[event for event in self.events() if event.get('nativeKey')=='thread/turn/assistant']
        self.assertEqual([event['type'] for event in snapshots],['message_update','message_end'])
        self.assertNotEqual(snapshots[0]['nativeRevision'],snapshots[1]['nativeRevision'])

    def test_live_ids_do_not_duplicate_legacy_history_ids(self):
        live = {'id':'live-user-uuid', 'type':'userMessage', 'clientId':'client-1',
                'content':[{'type':'text','text':'pic'}]}
        reply = {'id':'msg_live', 'type':'agentMessage', 'text':'Which picture?'}
        for item in (live, reply):
            for method in ('item/started', 'item/completed'):
                self.adapter.on_event({'method':method,'params':{'threadId':'thread','turnId':'turn','item':item}})
        live_messages = [e for e in self.events() if e.get('nativeKey')]
        self.assertEqual([e['nativeKey'] for e in live_messages], ['thread/turn/msg_live'] * 2)
        self.assertTrue(self.adapter.refresh_needed.is_set())
        self.adapter.rpc.thread['turns'] = [{'id':'turn','status':'completed',
            'items':[dict(live,id='item-1'),dict(reply,id='item-2')]}]
        self.adapter.on_event({'method':'turn/completed','params':{'threadId':'thread',
            'turn':{'id':'turn','status':'completed','items':[live,reply]}}})
        self.adapter.reconcile()
        self.adapter.reconcile()
        snapshots = [e for e in self.events() if e.get('nativeKey')]
        self.assertEqual([e['nativeKey'] for e in snapshots][-2:],['thread/turn/item-1','thread/turn/item-2'])
        markers = [e for e in self.events() if e['type']=='native_turn_snapshot']
        self.assertEqual(len(markers),2)
        self.assertEqual(markers[-1]['keys'],[e['nativeKey'] for e in snapshots[-2:]])
        self.assertTrue(markers[-1]['preserveActivity'])
        self.assertLess(self.events().index(markers[-1]),self.events().index(snapshots[-2]))

    def test_live_stream_and_history_do_not_append_same_delta_twice(self):
        self.adapter.rpc.thread['turns'] = [{'id':'turn','status':'inProgress','items':[
            {'id':'item-1','type':'userMessage','content':[{'type':'text','text':'hello'}]},
            {'id':'item-2','type':'agentMessage','text':'already ahead in history'}]}]
        self.adapter.reconcile()
        def delta(text):
            self.adapter.on_event({'method':'item/agentMessage/delta','params':{
                'threadId':'thread','turnId':'turn','itemId':'live-message','delta':text}})
        delta('first ')
        self.adapter.reconcile()
        delta('second')
        messages = [e for e in self.events() if e.get('nativeKey')=='thread/turn/live-message']
        self.assertEqual(messages[-1]['message']['content'][0]['text'],'first second')
        markers = [e for e in self.events() if e['type']=='native_turn_snapshot']
        self.assertEqual(markers[-1]['keys'],['thread/turn/item-1','thread/turn/live-message'])
        self.adapter.rpc.thread['turns'][0]['status']='completed'
        self.adapter.rpc.thread['turns'][0]['items'][1]['text']='first second'
        self.adapter.reconcile()
        before=len(self.events());delta('late duplicate')
        self.assertEqual(len(self.events()),before,'late live events cannot resurrect canonical aliases')
        self.assertEqual([e for e in self.events() if e['type']=='native_turn_snapshot'][-1]['keys'],
                         ['thread/turn/item-1','thread/turn/item-2'])

    def test_reasoning_and_tool_progress_stream_and_survive_history_reconciliation(self):
        def event(method, **params):
            self.adapter.on_event({'method':method,'params':dict(threadId='thread',turnId='turn',**params)})
        event('item/started',item={'id':'reason','type':'reasoning','summary':[],'content':[]})
        event('item/reasoning/summaryTextDelta',itemId='reason',summaryIndex=0,delta='Checking ')
        event('item/reasoning/summaryTextDelta',itemId='reason',summaryIndex=0,delta='files')
        reason = [e for e in self.events() if e.get('nativeKey')=='thread/turn/reason'][-1]
        self.assertTrue(reason['nativeActivity'])
        self.assertEqual(reason['message']['content'][0]['thinking'],'Checking files')
        event('item/started',item={'id':'cmd','type':'commandExecution','command':'ls','status':'inProgress'})
        event('item/commandExecution/outputDelta',itemId='cmd',delta='one\n')
        event('item/commandExecution/outputDelta',itemId='cmd',delta='two\n')
        tool = [e for e in self.events() if e.get('nativeKey')=='thread/turn/cmd'][-1]
        self.assertEqual(tool['type'],'tool_execution_update')
        self.assertEqual(tool['args']['command'],'ls')
        self.assertEqual(tool['partialResult']['content'][0]['text'],'one\ntwo\n')
        event('item/completed',item={'id':'cmd','type':'commandExecution','command':'ls','status':'completed','aggregatedOutput':'one\ntwo\n'})
        self.assertEqual([e for e in self.events() if e.get('nativeKey')=='thread/turn/cmd'][-1]['type'],'tool_execution_end')
        self.adapter.rpc.thread['turns']=[{'id':'turn','status':'completed','items':[]}]
        self.adapter.reconcile()
        self.assertTrue([e for e in self.events() if e['type']=='native_turn_snapshot'][-1]['preserveActivity'])
        self.assertIn('thread/turn/cmd',self.adapter.items)

    def test_completion_retains_streamed_thinking_when_native_body_is_empty(self):
        self.adapter.live_item({'id': 'reason', 'type': 'reasoning', 'summary': ['Inspecting files']}, 'turn')
        self.adapter.live_item({'id': 'reason', 'type': 'reasoning', 'summary': []}, 'turn', True)
        event = [e for e in self.events() if e.get('nativeKey') == 'thread/turn/reason'][-1]
        self.assertEqual(event['type'], 'message_end')
        self.assertEqual(event['message']['content'][0]['thinking'], 'Inspecting files')

    def test_turn_completion_settles_missing_activity_end_and_blocks_late_deltas(self):
        self.adapter.turn_id = 'turn'
        self.adapter.live_item({'id': 'cmd', 'type': 'commandExecution', 'status': 'inProgress', 'command': 'pwd', 'aggregatedOutput': '/work'}, 'turn')
        self.adapter.on_event({'method': 'turn/completed', 'params': {'threadId': 'thread', 'turn': {'id': 'turn', 'status': 'completed'}}})
        end = [e for e in self.events() if e.get('nativeKey') == 'thread/turn/cmd'][-1]
        self.assertEqual(end['type'], 'tool_execution_end')
        self.assertEqual(end['result']['content'][0]['text'], '/work')
        before = len(self.events())
        self.adapter.live_delta('item/commandExecution/outputDelta', {'turnId': 'turn', 'itemId': 'cmd', 'delta': 'late'})
        self.assertEqual(len(self.events()), before)

    def test_interrupted_activity_is_not_reported_as_completed_command(self):
        self.adapter.live_item({'id': 'cmd', 'type': 'commandExecution', 'status': 'inProgress'}, 'turn')
        self.adapter.finish_live_activity('turn', 'interrupted')
        self.assertTrue(self.events()[-1]['nativeStopped'])
        count = len(self.events())
        self.adapter.finish_live_activity('turn', 'interrupted')
        self.assertEqual(len(self.events()), count)

    def test_reconciliation_supplies_ordered_roles_without_matching_text(self):
        turn = {'id': 'turn', 'status': 'completed', 'items': [
            {'id': 'user', 'type': 'userMessage', 'content': []},
            {'id': 'reply', 'type': 'agentMessage', 'text': 'done'}]}
        self.adapter.project_turn(turn)
        event = [e for e in self.events() if e['type'] == 'native_turn_snapshot'][-1]
        self.assertEqual(event['messageRoles'], {'thread/turn/user': 'userMessage', 'thread/turn/reply': 'agentMessage'})

    def test_duplicate_native_reports_are_not_logged_every_poll(self):
        self.adapter.report(); self.adapter.report()
        self.assertEqual(len([e for e in self.events() if e['type']=='native_state']),1)

    def test_review_real_method_denial_and_override_unavailable(self):
        self.adapter.on_event({'method':'item/autoApprovalReview/completed','params':{'threadId':'thread','review':{'status':'denied','reason':'unsafe'}}})
        self.assertEqual(len(self.adapter.state['denials']),1)
        self.assertFalse(self.adapter.state['guardianOverrideSupported'])
        with self.assertRaisesRegex(shim.RpcError,'not validated'):
            self.adapter.command({'type':'native_action','action':'guardian_override'})

    def test_pending_requests_replay_and_validation_is_native(self):
        request={'id':7,'method':'item/commandExecution/requestApproval','params':{'threadId':'thread','command':'pwd'}}
        self.adapter.on_event(request)
        self.assertEqual(self.adapter.command({'type':'get_state'})['native']['requests'][0]['id'],7)
        with self.assertRaises(shim.RpcError): self.adapter.command({'type':'native_reply','requestId':7,'generation':self.adapter.request_generation,'result':{'decision':'acceptAlways'}})
        self.adapter.command({'type':'native_reply','requestId':7,'generation':self.adapter.request_generation,'result':{'decision':'acceptForSession'}})
        self.assertEqual(self.adapter.rpc.sent[-1],{'id':7,'result':{'decision':'acceptForSession'}})
        with self.assertRaises(shim.RpcError): self.adapter.command({'type':'native_reply','requestId':7,'generation':self.adapter.request_generation,'result':{'decision':'accept'}})
        self.adapter.on_event({'method':'serverRequest/resolved','params':{'threadId':'thread','requestId':7}})
        self.assertEqual(self.adapter.get_state()['native']['requests'],[])

    def test_unknown_owned_requests_are_visible_without_cancelling_native_work(self):
        self.adapter.on_event({'id':8,'method':'unknown/request','params':{'threadId':'thread'}})
        self.assertEqual(self.adapter.rpc.sent,[])
        self.assertFalse(self.adapter.requests['8']['supported'])
        self.assertIn('mcodex',self.adapter.requests['8']['explanation'])
        self.adapter.on_event({'id':10,'method':'unknown/request','params':{'threadId':'foreign'}})
        self.adapter.on_event({'id':11,'method':'unknown/request','params':{}})
        self.assertEqual(self.adapter.rpc.sent,[])
        self.assertEqual(list(self.adapter.requests),['8'])

    def test_file_lock_and_home_binding_fail_closed_generation_can_reconcile(self):
        with self.assertRaises((BlockingIOError,RuntimeError)): self.make_adapter()
        self.adapter.close()
        with patch.dict(os.environ,{'AGENT_REMOTE_CODEX_GENERATION':'generation-2'}):
            adapter=self.make_adapter()
            self.assertEqual(adapter.generation,'generation-2')
            self.assertEqual(adapter.requests,{})
            adapter.close()
        with patch.dict(os.environ,{'CODEX_HOME':self.tmp.name+'/other-home'}):
            with self.assertRaisesRegex(RuntimeError,'binding'): self.make_adapter()

    def test_detach_keeps_live_work_subscriber_until_finished(self):
        self.adapter.turn_id='turn'
        self.adapter.command({'type':'detach'})
        self.assertFalse(self.adapter.stopped.is_set())
        self.assertFalse(self.adapter.rpc.closed)
        self.adapter.turn_id=None
        self.adapter.detach()
        self.assertTrue(self.adapter.stopped.is_set())

    def test_reattach_cancels_a_pending_detach(self):
        self.adapter.turn_id='turn'
        self.adapter.command({'type':'detach'})
        self.assertTrue(self.adapter.detached)
        self.adapter.command({'type':'reattach'})
        self.assertFalse(self.adapter.detached,'a resumed session keeps its subscriber after the turn')
        self.adapter.turn_id=None
        self.adapter.detach()
        with self.assertRaisesRegex(shim.RpcError,'stopping'): self.adapter.command({'type':'reattach'})

    def test_command_loop_answers_unexpected_failures_and_detaches_at_eof(self):
        def failing(command):
            if command['type']=='prompt': raise OSError(28,'No space left on device')
            return {}
        self.adapter.command=failing
        shim.serve_commands(self.adapter,io.StringIO('[]\nnot json\n{"id":1,"type":"prompt"}\n{"id":2,"type":"get_state"}\n'))
        responses={e['id']:e for e in self.events() if e['type']=='response'}
        self.assertEqual(responses[1]['success'],False)
        self.assertIn('No space left',responses[1]['error'])
        self.assertEqual(responses[2]['success'],True,'later commands are still served')
        self.assertTrue(self.adapter.detached,'end of input detaches even after a failure')

    def test_poll_survives_unexpected_failures_and_reports_them_once(self):
        adapter=self.adapter; calls=[]
        def flaky():
            calls.append(1)
            if len(calls)<=2: raise OSError(28,'No space left on device')
        class Ticks:
            def __init__(self,count): self.count=count
            def wait(self,_):
                self.count-=1; adapter.refresh_needed.set(); return self.count<0
            def set(self): self.count=-1
            def is_set(self): return self.count<0
        adapter.reconcile=flaky; adapter.stopped=Ticks(4)
        adapter.poll()
        self.assertEqual(len(calls),4,'polling continues after failures')
        self.assertEqual(len([e for e in self.events() if e['type']=='notice']),1)

    def test_periodic_poll_reads_metadata_until_turn_state_disagrees(self):
        self.adapter.reconcile()
        self.adapter.rpc.calls.clear()
        self.assertTrue(self.adapter.observe())
        self.assertNotIn(('thread/read',{'threadId':'thread','includeTurns':True}),self.adapter.rpc.calls)
        self.assertIn(('thread/read',{'threadId':'thread','includeTurns':False}),self.adapter.rpc.calls)
        self.adapter.rpc.thread['status']={'type':'active'}
        self.assertFalse(self.adapter.observe(),'a turn started elsewhere needs the full read')
        self.adapter.rpc.thread['status']={'type':'systemError'}
        self.assertFalse(self.adapter.observe(),'unknown status falls back to the full read')
        self.adapter.rpc.thread['status']={'type':'idle'}
        self.adapter.state['busyUnknown']=True
        self.assertFalse(self.adapter.observe())

    def test_early_start_callback_waits_for_thread_binding_and_snapshot(self):
        self.adapter.close()
        adapter = self.make_adapter()
        class EarlyRpc(FakeRpc):
            def call(self, method, params=None):
                if method == 'thread/start':
                    self.thread['turns'] = [{'id':'early-turn','status':'inProgress','items':[]}]
                    self.thread['status'] = {'type':'active'}
                    self.on_event({'method':'turn/started','params':{'threadId':'thread','turn':{'id':'early-turn'}}})
                return super().call(method, params)
        with patch.object(shim,'Rpc',EarlyRpc), patch.object(shim.subprocess,'check_output',return_value='codex-cli 0.162.1'):
            adapter.start()
        self.assertEqual(adapter.turn_id,'early-turn')
        self.assertEqual(adapter.thread_id,'thread')
        adapter.stopped.set()

    def test_paginated_history_errors_before_submission_is_sent(self):
        self.adapter.rpc.thread['historyMode'] = 'paginated'
        with self.assertRaisesRegex(shim.RpcError,'list_turns'): self.adapter.submit(self.command())
        self.assertFalse(any(method in ('turn/start','turn/steer') for method,_ in self.adapter.rpc.calls))
        self.assertNotIn('request-1',self.adapter.journal.data['submissions'])

    def test_accepted_journal_survives_adapter_restart(self):
        accepted = self.adapter.submit(self.command())
        self.adapter.close()
        adapter = self.make_adapter();adapter.rpc=FakeRpc();adapter.thread_id='thread';adapter.ready.set()
        self.assertEqual(adapter.submit(self.command()),accepted)
        self.assertEqual(adapter.rpc.calls,[])

    def test_lazy_fresh_history_uses_metadata_without_hiding_other_failures(self):
        original = self.adapter.rpc.call
        def call(method, params=None):
            if method == 'thread/read' and params.get('includeTurns'):
                raise shim.RpcError('not materialized yet; includeTurns is unavailable before first user message')
            return original(method, params)
        self.adapter.rpc.call = call
        self.adapter.reconcile()
        self.assertFalse(self.adapter.state['busyUnknown'])
        self.assertIn(('thread/read',{'threadId':'thread','includeTurns':False}),self.adapter.rpc.calls)

    def test_deltas_stream_without_history_reads_and_settings_use_explicit_update_only(self):
        for _ in range(100): self.adapter.on_event({'method':'item/agentMessage/delta','params':{'threadId':'thread','turnId':'turn','itemId':'assistant','delta':'x'}})
        self.assertEqual(self.adapter.rpc.calls,[])
        snapshots = [event for event in self.events() if event['type'] == 'message_update']
        self.assertEqual(len(snapshots), 100)
        self.assertEqual(snapshots[-1]['message']['content'][0]['text'], 'x' * 100)
        self.adapter.command({'type':'set_thinking_level','thinkingLevel':'low'})
        update = next(params for method,params in self.adapter.rpc.calls if method=='thread/settings/update')
        self.assertEqual(update,{'threadId':'thread','effort':'low'})
        self.assertFalse(any(method=='thread/resume' for method,_ in self.adapter.rpc.calls))

    def test_reply_requires_generation_and_observed_turn_and_completion_clears_it(self):
        self.adapter.turn_id='turn'
        self.adapter.on_event({'id':9,'method':'item/fileChange/requestApproval','params':{'threadId':'thread','turnId':'turn'}})
        for fields in ({},{'generation':'old','turnId':'turn'},{'generation':self.adapter.request_generation,'turnId':'other'}):
            with self.assertRaises(shim.RpcError):self.adapter.command(dict(type='native_reply',requestId=9,result={'decision':'decline'},**fields))
        self.adapter.command({'type':'native_reply','requestId':9,'generation':self.adapter.request_generation,'turnId':'turn','result':{'decision':'decline'}})
        self.adapter.on_event({'method':'turn/completed','params':{'threadId':'thread','turn':{'id':'turn','status':'completed','items':[]}}})
        self.assertEqual(self.adapter.requests,{})

    def test_restored_request_is_read_only_until_native_replay_confirms_channel(self):
        request={'id':12,'method':'item/commandExecution/requestApproval','params':{'threadId':'thread','turnId':'turn'}}
        self.adapter.on_event(request)
        self.adapter.close()
        adapter=self.make_adapter();adapter.rpc=FakeRpc();adapter.thread_id='thread';adapter.ready.set()
        self.assertTrue(adapter.requests['12']['restored'])
        with self.assertRaisesRegex(shim.RpcError,'channel'):
            adapter.command({'type':'native_reply','requestId':12,'generation':adapter.request_generation,'turnId':'turn','result':{'decision':'accept'}})
        self.assertEqual(adapter.rpc.sent,[])
        adapter.on_event(request)
        self.assertNotIn('restored',adapter.requests['12'])
        adapter.command({'type':'native_reply','requestId':12,'generation':adapter.request_generation,'turnId':'turn','result':{'decision':'decline'}})
        self.assertEqual(adapter.rpc.sent[-1]['result'],{'decision':'decline'})

    def test_permissions_reply_cannot_exceed_request_and_decline_is_valid(self):
        request={'method':'item/permissions/requestApproval','params':{'permissions':{'network':{'enabled':True}}}}
        shim.validate_reply(request,{'permissions':{},'scope':'turn'})
        shim.validate_reply(request,{'permissions':{'network':{'enabled':True}},'scope':'turn'})
        with self.assertRaises(shim.RpcError):shim.validate_reply(request,{'permissions':{'fileSystem':{'write':['/']}}})

    def test_created_here_is_durable_and_generation_replacement_preserves_interruption(self):
        self.adapter.journal.data.update(threadId='thread',createdThreadId='thread',activeTurn={'id':'old-turn','generation':'generation-1'})
        self.adapter.journal.save();self.adapter.close()
        with patch.dict(os.environ,{'AGENT_REMOTE_CODEX_GENERATION':'generation-2'}):
            adapter=self.make_adapter();adapter.rpc=FakeRpc();adapter.ready.set()
        self.assertTrue(adapter.state['createdHere'])
        adapter.rpc.thread['turns']=[{'id':'old-turn','status':'failed','items':[]}]
        adapter.reconcile()
        self.assertEqual(adapter.state['lastTurnStatus'],'failed')
        self.assertTrue(adapter.state['interrupted']);self.assertTrue(adapter.state['canContinue'])
        self.assertFalse(any(method in ('turn/start','turn/steer') for method,_ in adapter.rpc.calls))
        adapter.rpc.thread['turns']=[{'id':'old-turn','status':'completed','items':[]}]
        adapter.reconcile()
        self.assertFalse(adapter.state['interrupted']);self.assertFalse(adapter.state['canContinue'])

    def test_default_state_canonicalizes_trusted_home_but_custom_symlinks_fail(self):
        actual_home=Path(self.tmp.name)/'actual-home';actual_home.mkdir(mode=0o700)
        home_alias=Path(self.tmp.name)/'home-alias';home_alias.symlink_to(actual_home,target_is_directory=True)
        with patch.dict(os.environ,{'HOME':str(home_alias)}):
            default=shim.default_state_dir()
            self.assertEqual(default,str(actual_home/'.agent-remote'/'native-submissions'))
            adapter=shim.Adapter(SimpleNamespace(session_id='test-session',thread='',state_dir=default,codex='codex',socket=''))
            adapter.close()
            custom=home_alias/'custom-state'
            with self.assertRaisesRegex(RuntimeError,'symlinks'):
                shim.Adapter(SimpleNamespace(session_id='test-session',thread='',state_dir=str(custom),codex='codex',socket=''))

    def test_model_picker_includes_later_catalog_pages(self):
        pages = [{'data': [{'model': 'older-model'}], 'nextCursor': 'page-two'},
                 {'data': [{'model': 'gpt-6.2-astra'}]}]
        with patch.object(self.adapter.rpc, 'call', side_effect=pages) as rpc:
            result = self.adapter.command({'type': 'get_available_models'})
        self.assertEqual([m['id'] for m in result['models']], ['older-model', 'gpt-6.2-astra'])
        self.assertEqual(rpc.call_args.args, ('model/list', {'includeHidden': False, 'limit': 100, 'cursor': 'page-two'}))

    def test_atomic_model_selection_updates_model_and_reasoning_together(self):
        self.adapter.command({'type':'set_model','modelId':'selected-model','reasoning':'high'})
        updates=[params for method,params in self.adapter.rpc.calls if method=='thread/settings/update']
        self.assertEqual(updates,[{'threadId':'thread','model':'selected-model','effort':'high'}])
        self.assertFalse(any(method=='thread/resume' for method,_ in self.adapter.rpc.calls))
        self.assertFalse(any(key in updates[0] for key in ('approvalPolicy','approvalsReviewer','sandboxPolicy','config')))

    def test_managed_version_gate_rejects_unknown_and_expected_mismatch_before_rpc(self):
        self.adapter.args.socket='/private/test-daemon.sock'
        for version,expected,pattern in [('0.163.0','0.163.0','has not been validated'),('0.162.1','0.163.0','version mismatch')]:
            with patch.dict(os.environ,{'AGENT_REMOTE_CODEX_VERSION':expected}), patch.object(shim.subprocess,'check_output',return_value='codex-cli '+version), patch.object(shim,'Rpc') as rpc:
                with self.assertRaisesRegex(RuntimeError,pattern):self.adapter.start()
                rpc.assert_not_called()
        self.assertIn('0.162.1',shim.MANAGED_COMPATIBLE_VERSIONS)

    def test_validated_managed_version_initializes_without_policy_overrides(self):
        self.adapter.close();adapter=self.make_adapter();adapter.args.socket='/private/test-daemon.sock'
        home=os.environ['CODEX_HOME']
        class ManagedRpc(FakeRpc):
            def initialize(self):return {'codexHome':home}
        with patch.dict(os.environ,{'AGENT_REMOTE_CODEX_VERSION':'0.162.1'}), patch.object(shim.subprocess,'check_output',return_value='codex-cli 0.162.1'), patch.object(shim,'Rpc',ManagedRpc):
            adapter.start()
        self.assertEqual(adapter.state['daemonVersion'],'0.162.1')
        self.assertEqual(adapter.rpc.argv[-3:],['proxy','--sock','/private/test-daemon.sock'])
        adapter.stopped.set()

    def test_creation_refusal_is_retryable_but_lost_ack_is_not(self):
        for failure, ambiguous in [(shim.RpcError('invalid cwd'), False), (shim.DeliveryUnknown('lost reply'), True)]:
            self.adapter.close()
            adapter = self.make_adapter()
            adapter.journal.data['creating'] = False
            adapter.journal.save()
            class RefusingRpc(FakeRpc):
                def call(self, method, params=None):
                    if method == 'thread/start': raise failure
                    return super().call(method, params)
            with patch.object(shim.subprocess,'check_output',return_value='codex-cli 0.162.1'), patch.object(shim,'Rpc',RefusingRpc):
                with self.assertRaises(type(failure)): adapter.start()
            self.assertEqual(adapter.journal.data['creating'], ambiguous)
            adapter.close()
            self.adapter = adapter
            restored = self.make_adapter()
            with patch.object(shim.subprocess,'check_output',return_value='codex-cli 0.162.1'), patch.object(shim,'Rpc',FakeRpc):
                if ambiguous:
                    with self.assertRaises(shim.DeliveryUnknown): restored.start()
                else:
                    restored.start()
                    self.assertEqual(restored.thread_id, 'thread')
            restored.stopped.set()
            restored.close()
            self.adapter = restored
            # Next case must be a new thread creation, not a resumed binding.
            restored.journal.data.pop('threadId', None)
            restored.journal.save()

    def test_private_standalone_test_mode_bypasses_managed_version_gate(self):
        self.adapter.close();adapter=self.make_adapter()
        with patch.dict(os.environ,{},clear=False), patch.object(shim.subprocess,'check_output',return_value='codex-cli 0.999.0'), patch.object(shim,'Rpc',FakeRpc):
            adapter.start()
        self.assertEqual(adapter.state['daemonVersion'],'0.999.0')
        adapter.stopped.set()

    def test_same_runtime_replacement_rejects_old_card_token_with_reused_id_and_turn(self):
        event={'id':31,'method':'item/commandExecution/requestApproval','params':{'threadId':'thread','turnId':'same-turn','command':'pwd'}}
        self.adapter.on_event(event)
        old_token=self.adapter.requests['31']['generation']
        self.adapter.close()
        adapter=self.make_adapter();adapter.rpc=FakeRpc();adapter.thread_id='thread';adapter.ready.set()
        adapter.on_event(event)
        new_token=adapter.requests['31']['generation']
        self.assertEqual(adapter.generation,self.adapter.generation)
        self.assertNotEqual(old_token,new_token)
        with self.assertRaisesRegex(shim.RpcError,'generation'):
            adapter.command({'type':'native_reply','requestId':31,'generation':old_token,'turnId':'same-turn','result':{'decision':'accept'}})
        self.assertEqual(adapter.rpc.sent,[])
        adapter.command({'type':'native_reply','requestId':31,'generation':new_token,'turnId':'same-turn','result':{'decision':'decline'}})
        self.assertEqual(adapter.rpc.sent[-1]['result'],{'decision':'decline'})

    def test_continue_is_journaled_submission_and_does_not_change_policy(self):
        self.adapter.command({'type':'native_action','action':'continue','requestId':'continue-1'})
        method,params=next((method,params) for method,params in self.adapter.rpc.calls if method=='turn/start')
        self.assertEqual(params,{'threadId':'thread','clientUserMessageId':'continue-1','input':[{'type':'text','text':'Continue.'}]})


    def owner_fixture(self, status='moving', home=None):
        account = Path(self.tmp.name) / 'account'
        account.mkdir(mode=0o700, exist_ok=True)
        directory = account
        for name in ('.agent-remote', 'handoffs', 'owners'):
            directory = directory / name
            directory.mkdir(mode=0o700, exist_ok=True)
        owner = {'threadId':'thread', 'node':'target', 'status':status,
                 'codexHome':str(home or Path(os.environ['CODEX_HOME'])),
                 'transactionId':str(uuid.uuid4())}
        path = directory / 'thread.json'
        path.write_text(json.dumps(owner))
        path.chmod(0o600)
        return account, path, owner

    def test_moving_owner_blocks_all_native_mutations_and_startup(self):
        account, _, _ = self.owner_fixture()
        mutations = [{'type':'prompt','requestId':'blocked','message':'hello'},
                     {'type':'abort'}, {'type':'native_reply'}, {'type':'native_action','action':'continue'},
                     {'type':'set_model','modelId':'new'}, {'type':'set_thinking_level','level':'high'}]
        with patch.object(shim.Path,'home',return_value=account):
            for command in mutations:
                with self.assertRaisesRegex(shim.RpcError,'moving'):
                    self.adapter.command(command)
            with patch.object(shim,'Rpc') as rpc, patch.object(shim.subprocess,'check_output') as version:
                with self.assertRaisesRegex(shim.RpcError,'moving'):
                    self.adapter.start()
                rpc.assert_not_called()
                version.assert_not_called()
        self.assertEqual(self.adapter.rpc.calls,[])
        self.assertEqual(self.adapter.rpc.sent,[])
        self.assertEqual(self.adapter.journal.data['submissions'],{})

    def test_committed_other_home_blocks_old_adapter(self):
        account, _, _ = self.owner_fixture('committed',Path(self.tmp.name)/'other-home')
        with patch.object(shim.Path,'home',return_value=account):
            with self.assertRaisesRegex(shim.RpcError,'another Codex home'):
                self.adapter.submit(self.command())
        self.assertEqual(self.adapter.rpc.calls,[])

    def test_committed_matching_transaction_rebinds_journal_without_losing_delivery_evidence(self):
        evidence = {'accepted':{'digest':'a','status':'accepted','result':{'turnId':'old'}},
                    'unknown':{'digest':'u','status':'pending','generation':'old'}}
        self.adapter.journal.data.update(threadId='thread',submissions=evidence,
                                         requests={'stale':{'id':1}},activeTurn={'id':'old'})
        self.adapter.journal.save()
        self.adapter.close()
        destination = Path(self.tmp.name)/'destination'
        destination.mkdir(mode=0o700)
        account, _, owner = self.owner_fixture('committed',destination)
        with patch.object(shim.Path,'home',return_value=account), patch.dict(os.environ,{'CODEX_HOME':str(destination),'AGENT_REMOTE_CODEX_HANDOFF':owner['transactionId']}):
            adapter = self.make_adapter()
        self.assertEqual(adapter.journal.data['submissions'],evidence)
        self.assertEqual(adapter.journal.data['binding']['codexHome'],str(destination))
        self.assertEqual(adapter.requests,{})
        self.assertEqual(adapter.journal.data['requests'],{})
        self.assertNotIn('activeTurn',adapter.journal.data)
        self.assertEqual(adapter.journal.data['bindingTransitions'][-1]['transactionId'],owner['transactionId'])

    def test_committed_owner_cannot_rebind_without_matching_transaction(self):
        self.adapter.journal.data['threadId']='thread'
        self.adapter.journal.save()
        self.adapter.close()
        destination = Path(self.tmp.name)/'destination'
        destination.mkdir(mode=0o700)
        account, _, _ = self.owner_fixture('committed',destination)
        with patch.object(shim.Path,'home',return_value=account), patch.dict(os.environ,{'CODEX_HOME':str(destination),'AGENT_REMOTE_CODEX_HANDOFF':str(uuid.uuid4())}):
            with self.assertRaisesRegex(RuntimeError,'binding home changed'):
                self.make_adapter()
        saved = json.loads(self.adapter.journal.path.read_text())
        self.assertEqual(saved['binding']['codexHome'],str(Path(self.tmp.name)/'home'))

    def test_owner_record_permissions_and_symlinks_fail_closed(self):
        account, path, _ = self.owner_fixture('committed')
        with patch.object(shim.Path,'home',return_value=account):
            path.chmod(0o644)
            with self.assertRaisesRegex(shim.RpcError,'private'):
                self.adapter.submit(self.command())
            path.chmod(0o600)
            real = path.with_name('real.json')
            path.rename(real)
            path.symlink_to(real)
            with self.assertRaisesRegex(shim.RpcError,'Cannot verify'):
                self.adapter.submit(self.command())
            path.unlink()
            real.rename(path)
            owners = path.parent
            actual = owners.with_name('actual-owners')
            owners.rename(actual)
            owners.symlink_to(actual,target_is_directory=True)
            with self.assertRaisesRegex(shim.RpcError,'Cannot verify'):
                self.adapter.submit(self.command())
        self.assertEqual(self.adapter.rpc.calls,[])

    def test_client_shared_lock_blocks_exclusive_until_adapter_close(self):
        self.adapter.acquire_client_lock()
        self.assertFalse(os.get_inheritable(self.adapter.client_lock_fd))
        path = Path(os.environ['CODEX_HOME'])/'.handoff-clients.lock'
        with path.open('a') as worker:
            with self.assertRaises(BlockingIOError):
                fcntl.flock(worker,fcntl.LOCK_EX|fcntl.LOCK_NB)
            self.adapter.close()
            fcntl.flock(worker,fcntl.LOCK_EX|fcntl.LOCK_NB)

    def test_exclusive_worker_fence_and_maintenance_marker_block_startup(self):
        path = Path(os.environ['CODEX_HOME'])/'.handoff-clients.lock'
        path.touch(mode=0o600)
        with path.open('a') as worker, patch.object(shim,'Rpc') as rpc:
            fcntl.flock(worker,fcntl.LOCK_EX|fcntl.LOCK_NB)
            with self.assertRaisesRegex(shim.RpcError,'fenced'):
                self.adapter.start()
            rpc.assert_not_called()
        marker = Path(os.environ['CODEX_HOME'])/'.handoff-maintenance.json'
        marker.write_text('{}')
        with patch.object(shim,'Rpc') as rpc:
            with self.assertRaisesRegex(shim.RpcError,'paused'):
                self.adapter.start()
            rpc.assert_not_called()
        self.assertIsNone(self.adapter.client_lock_fd)


if __name__=='__main__': unittest.main()
