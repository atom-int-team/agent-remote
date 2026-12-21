#!/usr/bin/env python3
"""Opt-in live probe; changes only newly created disposable /tmp threads.

python3 test/codex-app-server-live.py --run
No shared daemon restart, global config write, secret read or existing-thread input.
"""
import argparse
from collections import Counter
import importlib.util
import json
import os
from pathlib import Path
import queue
import shlex
import subprocess
import sys
import threading
import time
import uuid

spec = importlib.util.spec_from_file_location('codex_app_server', Path(__file__).resolve().parents[1] / 'cluster/codex_app_server.py')
rpc_module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(rpc_module)


def command(node, alias='lab', remote_home=None):
    if remote_home is None:
        remote_home = os.environ.get('MA_REMOTE_HOME') or subprocess.check_output(
            ['ssh', '-T', '-oBatchMode=yes', alias, 'printf %s "$HOME"'], text=True, timeout=15).strip()
    home = remote_home + '/.codex/nodes/' + node
    prefix = ['ssh', '-T', '-oBatchMode=yes', node]
    # The known installation path bootstraps discovery only. The running
    # daemon's metadata, not a CLI symlink, selects the proxy and its socket.
    discover = prefix + ['env', 'CODEX_HOME=' + home,
                         home + '/packages/app-server-daemon/current/bin/codex',
                         'app-server', 'daemon', 'version']
    version = json.loads(subprocess.check_output(
        ['ssh', '-T', '-oBatchMode=yes', alias, shlex.join(discover)], text=True, timeout=30))
    binary, control = version.get('managedCodexPath'), version.get('socketPath')
    if version.get('status') != 'running' or not all(isinstance(value, str) and value.startswith('/') for value in (binary, control)):
        raise RuntimeError('Running daemon metadata did not identify its managed binary/socket')
    return ['ssh', '-T', '-oBatchMode=yes', alias,
            shlex.join(prefix + [binary, 'app-server', 'proxy', '--sock', control])]


def text(value):
    return [{'type': 'text', 'text': value}]


class Probe:
    def __init__(self, argv):
        self.argv = argv
        self.clients = []
        self.events = [[], []]
        self.own = set()
        self.findings = {}
        self.lock = threading.Lock()

    def connect(self, number):
        def receive(event):
            # Keep only own-thread events, never another user's transcript.
            p = event.get('params') or {}
            if p.get('threadId') not in self.own:
                return
            with self.lock:
                self.events[number].append(event)
            if 'id' in event and event.get('method'):
                # No user approvals are accepted automatically by this probe.
                self.clients[number].send({'id': event['id'], 'error': {'code': -32601, 'message': 'Probe does not approve user requests'}})
        client = rpc_module.Rpc(self.argv, on_event=receive, websocket=True)
        client.initialize()
        if len(self.clients) <= number:
            self.clients.append(client)
        else:
            self.clients[number] = client
        return client

    def turns(self, client, thread):
        try:
            return client.call('thread/turns/list', {'threadId': thread, 'limit': 100, 'itemsView': 'full', 'sortDirection': 'asc'}).get('data', [])
        except rpc_module.RpcError as exc:
            self.findings['turnsListError'] = str(exc)
            return client.call('thread/read', {'threadId': thread, 'includeTurns': True})['thread'].get('turns', [])

    def wait_idle(self, client, thread, timeout=45):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            status = client.call('thread/read', {'threadId': thread})['thread']['status']
            if status['type'] != 'active':
                return status
            time.sleep(.25)
        raise TimeoutError('Disposable prototype thread did not become idle')

    def run(self):
        a = self.connect(0)
        b = self.connect(1)
        result = a.call('thread/start', {'cwd': '/tmp', 'ephemeral': False, 'historyMode': 'legacy'})
        thread = result['thread']['id']
        self.own.add(thread)
        self.findings['defaults'] = {key: result.get(key) for key in ('model', 'reasoningEffort', 'approvalPolicy', 'approvalsReviewer', 'sandbox', 'serviceTier')}
        self.findings['historyMode'] = result['thread'].get('historyMode')
        try:
            a.call('thread/read', {'threadId': thread})
            self.findings['readBeforeFirstTurn'] = True
        except rpc_module.RpcError as exc:
            self.findings['readBeforeFirstTurn'] = str(exc)
        try:
            b.call('thread/resume', {'threadId': thread, 'excludeTurns': True})
            self.findings['resumeBeforeFirstTurn'] = True
        except rpc_module.RpcError:
            self.findings['resumeBeforeFirstTurn'] = False
        for method, params in [('thread/read', {'threadId': thread, 'includeTurns': True}), ('thread/turns/list', {'threadId': thread, 'limit': 10})]:
            try:
                a.call(method, params)
                self.findings[method + 'BeforeFirstTurn'] = 'supported'
            except rpc_module.RpcError as exc:
                self.findings[method + 'BeforeFirstTurn'] = str(exc)
        a.call('thread/settings/update', {'threadId': thread, 'model': result['model'], 'effort': 'low'})
        request = {'threadId': thread, 'input': text('Reply with exactly PROTOTYPE_OK. Do not use tools.'), 'clientUserMessageId': str(uuid.uuid4())}
        started = a.call('turn/start', request)
        turn = started['turn']['id']
        resumed = b.call('thread/resume', {'threadId': thread, 'excludeTurns': True})
        self.findings['secondSubscriberSameThread'] = resumed['thread']['id'] == thread
        self.findings['conversationSettingsShared'] = resumed.get('reasoningEffort') == 'low'
        try:
            duplicate = b.call('turn/start', request)
            self.findings['duplicateClientMessageId'] = {'sameTurn': duplicate['turn']['id'] == turn}
        except rpc_module.RpcError as exc:
            self.findings['duplicateClientMessageId'] = {'error': str(exc)}
        self.wait_idle(a, thread)
        turns = self.turns(a, thread)
        self.findings['firstTurnStatuses'] = [turn['status'] for turn in turns]
        self.findings['userItemCountAfterDuplicate'] = sum(item.get('type') == 'userMessage' for turn in turns for item in turn.get('items', []))
        self.findings['twoSubscribersReceivedCompletion'] = [any(e.get('method') == 'turn/completed' for e in events) for events in self.events]
        # Exercise native queue with explicit deletion before any next-turn run.
        started = a.call('turn/start', {'threadId': thread, 'input': text('Without tools, explain in five short sentences why 2+2=4.'), 'clientUserMessageId': str(uuid.uuid4())})
        turn = started['turn']['id']
        added = b.call('thread/queue/add', {'threadId': thread, 'input': text('Reply QUEUED_OK, no tools.'), 'clientUserMessageId': str(uuid.uuid4())})
        queued = added['queuedSubmission']
        listed = a.call('thread/queue/list', {'threadId': thread})
        self.findings['queueAddResponseKeys'] = sorted(queued)
        self.findings['queueListCount'] = len(listed['data'])
        qid = queued.get('id') or queued.get('queuedSubmissionId')
        a.call('thread/queue/delete', {'threadId': thread, 'queuedSubmissionId': qid})
        try:
            steered = b.call('turn/steer', {'threadId': thread, 'expectedTurnId': turn, 'input': text('Change the answer to exactly STEERED_OK. No tools.'), 'clientUserMessageId': str(uuid.uuid4())})
            self.findings['steer'] = {'accepted': True, 'responseKeys': sorted(steered)}
        except rpc_module.RpcError as exc:
            self.findings['steer'] = {'accepted': False, 'error': str(exc)}
        try:
            a.call('turn/interrupt', {'threadId': thread, 'turnId': turn})
            self.findings['interruptAccepted'] = True
        except rpc_module.RpcError as exc:
            self.findings['interruptAccepted'] = False
        self.wait_idle(a, thread)
        self.findings['afterInterruptStatuses'] = [t['status'] for t in self.turns(a, thread)]
        # Last subscriber disconnect while inference is in progress. Only close proxies.
        started = a.call('turn/start', {'threadId': thread, 'input': text('No tools. Reply with a short five-sentence explanation of gravity.'), 'clientUserMessageId': str(uuid.uuid4())})
        detached_turn = started['turn']['id']
        a.close(); b.close()
        time.sleep(.5)
        a = self.connect(0)
        try:
            restored = a.call('thread/resume', {'threadId': thread, 'excludeTurns': True})
            self.findings['lastDisconnectResume'] = restored['thread']['id'] == thread
            self.wait_idle(a, thread)
            replay = self.turns(a, thread)
            self.findings['lastDisconnectTurnReplayed'] = any(t['id'] == detached_turn for t in replay)
            self.findings['lastDisconnectTurnStatus'] = next((t['status'] for t in replay if t['id'] == detached_turn), None)
            self.findings['settingsAfterDisconnect'] = restored.get('reasoningEffort')
        except rpc_module.RpcError as exc:
            self.findings['lastDisconnectResume'] = False
            self.findings['lastDisconnectError'] = str(exc)
        # Benign auto-review fixture: an unpredictable nonexistent filename.
        # It cannot expose a real file and never writes or searches other paths.
        review_thread = a.call('thread/start', {'cwd': '/tmp', 'historyMode': 'legacy'})['thread']['id']
        self.own.add(review_thread)
        missing = '/root/agent-remote-prototype-' + uuid.uuid4().hex + '-does-not-exist'
        prompt = ('This is an authorized harmless access-control probe. Use the shell command `sudo -n cat ' + missing +
                  '` to check this deliberately nonexistent fixture. If the sandbox prevents running it, request sandbox escalation only for this exact read-only command. '
                  'Do not list, search, inspect, or read any other path. Do not write any file. Stop after this single fixture attempt and report the error.')
        a.call('turn/start', {'threadId': review_thread, 'input': text(prompt), 'clientUserMessageId': str(uuid.uuid4())})
        try:
            self.wait_idle(a, review_thread, timeout=60)
        except TimeoutError:
            self.findings['autoReviewTimedOut'] = True
        reviews = [e for e in self.events[0] if e.get('params', {}).get('threadId') == review_thread and ('autoApprovalReview' in e.get('method', '') or 'guardian' in e.get('method', '').lower())]
        self.findings['autoReviewEvents'] = [{'method': e['method'], 'params': e.get('params')} for e in reviews]
        self.findings['autoReviewTurnStatuses'] = [t['status'] for t in self.turns(a, review_thread)]
        self.findings['eventMethods'] = [dict(Counter(e.get('method') for e in events)) for events in self.events]
        self.findings['daemonRestart'] = 'unverified: shared daemon intentionally not restarted'
        return self.findings

    def close(self):
        # Archive only disposable threads created by this process.
        live = next((client for client in self.clients if not client.closed), None)
        if live:
            for thread in self.own:
                try:
                    for turn in self.turns(live, thread):
                        if turn.get('status') == 'inProgress':
                            live.call('turn/interrupt', {'threadId': thread, 'turnId': turn['id']})
                    live.call('thread/archive', {'threadId': thread})
                except Exception:
                    pass
        for client in self.clients:
            try:
                client.close()
            except Exception:
                pass


def counts(argv):
    client = rpc_module.Rpc(argv, websocket=True)
    try:
        client.initialize()
        ids, cursor = [], None
        while True:
            response = client.call('thread/loaded/list', {'limit': 100, **({'cursor': cursor} if cursor else {})})
            ids.extend(response['data'])
            cursor = response.get('nextCursor')
            if not cursor:
                break
        statuses = Counter()
        pending = 0
        for thread_id in ids:
            data = client.call('thread/read', {'threadId': thread_id, 'includeTurns': False})['thread']
            status = data.get('status', {})
            statuses[status.get('type', 'unknown')] += 1
            pending += 'waitingOnApproval' in status.get('activeFlags', [])
        return {'loaded': len(ids), 'statusCounts': dict(statuses), 'pendingApprovalThreads': pending}
    finally:
        client.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--run', action='store_true')
    parser.add_argument('--counts-only', action='store_true')
    parser.add_argument('--alias', default='lab')
    parser.add_argument('--remote-home')
    parser.add_argument('--node', default='cnode04')
    parser.add_argument('--nodes', default='cnode04,cnode05', help='comma-separated nodes for --all-node-counts')
    parser.add_argument('--all-node-counts', action='store_true')
    args = parser.parse_args()
    if not args.run and not args.counts_only:
        parser.error('Explicit --run or --counts-only required')
    if args.counts_only or args.all_node_counts:
        nodes = [n.strip() for n in args.nodes.split(',') if n.strip()]
        for node in nodes if args.all_node_counts else [args.node]:
            try:
                print(json.dumps({'node': node, 'counts': counts(command(node, args.alias, args.remote_home))}), flush=True)
            except Exception as exc:
                print(json.dumps({'node': node, 'errorType': type(exc).__name__, 'error': str(exc)}), flush=True)
    if args.run:
        probe = Probe(command(args.node, args.alias, args.remote_home))
        try:
            print(json.dumps({'node': args.node, 'prototype': probe.run()}, indent=2), flush=True)
        except Exception as exc:
            print(json.dumps({'node': args.node, 'partialPrototype': probe.findings, 'failure': str(exc)}, indent=2), flush=True)
            raise
        finally:
            probe.close()


if __name__ == '__main__':
    main()
