"""Real Unix runner attach-only, replay-only, and explicit-resume contract."""
import json
import os
from pathlib import Path
import queue
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest

CLUSTER = Path(__file__).resolve().parents[1]

# Minimal stateful child speaking the runner's line RPC, used to exercise
# runner.py's attachOnly / replayOnly / replayComplete behavior.
STUB_CHILD = r'''
import json, pathlib, sys, time, uuid

state_dir = pathlib.Path(sys.argv[1])
state_dir.mkdir(parents=True, exist_ok=True)
session_id = sys.argv[2] if len(sys.argv) > 2 else str(uuid.uuid4())
journal_path = state_dir / (session_id + '.json')
data = json.loads(journal_path.read_text()) if journal_path.exists() else {'generation': 0, 'submissions': {}}
data['generation'] = int(data.get('generation', 0)) + 1
journal_path.write_text(json.dumps(data))

def emit(obj):
    sys.stdout.write(json.dumps(obj) + '\n')
    sys.stdout.flush()

for raw in sys.stdin:
    raw = raw.strip()
    if not raw:
        continue
    msg = json.loads(raw)
    kind = msg.get('type')
    if kind == 'get_state':
        emit({'type': 'response', 'id': msg.get('id'), 'success': True, 'data': {
            'sessionFile': session_id, 'generation': str(data['generation']),
            'isStreaming': False, 'turnId': None,
        }})
    elif kind == 'prompt':
        sub_id = msg.get('submissionId') or 'default'
        emit({'type': 'response', 'id': msg.get('id'), 'success': True, 'data': {'accepted': True}})
        emit({'type': 'agent_start'})
        if msg.get('message') == 'slow':
            time.sleep(0.15)
        emit({'type': 'message_end', 'message': {'role': 'assistant', 'content': [{'type': 'text', 'text': 'done'}]}})
        data['submissions'][sub_id] = {'status': 'completed'}
        journal_path.write_text(json.dumps(data))
        emit({'type': 'agent_end'})
'''


class RunnerAttachOnly(unittest.TestCase):
    def setUp(self):
        # Resolve macOS /var aliases; runner rejects symlink socket parents.
        self.temporary = tempfile.TemporaryDirectory(dir=os.path.realpath(tempfile.gettempdir()))
        self.root = Path(self.temporary.name)
        self.stub_script = self.root / 'stub_child.py'
        self.stub_script.write_text(STUB_CHILD)
        self.socket_path = self.root / 'runner.sock'
        self.child_pids = set()
        self.runner = subprocess.Popen([
            sys.executable, str(CLUSTER / 'runner.py'), '--socket', str(self.socket_path),
            '--endpoint', str(self.root / 'endpoint.json'), '--idle-timeout', '0',
        ], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        self.addCleanup(self.cleanup_processes)
        self.connect()

    def connect(self):
        self.connection = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        deadline = time.monotonic() + 5
        while True:
            try:
                self.connection.connect(str(self.socket_path))
                break
            except (FileNotFoundError, ConnectionRefusedError):
                if self.runner.poll() is not None or time.monotonic() > deadline:
                    self.fail('Private Unix runner did not start')
                time.sleep(0.02)
        self.events = queue.Queue()
        self.observed = []
        connection = self.connection
        def read():
            buffer = b''
            try:
                while True:
                    data = connection.recv(65536)
                    if not data:
                        return
                    buffer += data
                    while b'\n' in buffer:
                        line, buffer = buffer.split(b'\n', 1)
                        self.events.put(json.loads(line))
            except OSError:
                return
        self.reader = threading.Thread(target=read, daemon=True)
        self.reader.start()

    def cleanup_processes(self):
        if hasattr(self, 'connection'):
            self.connection.close()
        if self.runner.poll() is None:
            self.runner.terminate()
            try:
                self.runner.wait(timeout=5)
            except subprocess.TimeoutExpired:
                self.runner.kill()
                self.runner.wait(timeout=5)
        for pid in self.child_pids:
            try:
                os.kill(pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
        self.temporary.cleanup()

    def send(self, kind, **fields):
        self.connection.sendall((json.dumps(dict(type=kind, **fields)) + '\n').encode())

    def wait(self, predicate):
        deadline = time.monotonic() + 5
        while True:
            event = self.events.get(timeout=max(0.01, deadline - time.monotonic()))
            self.observed.append(event)
            if predicate(event):
                return event
            if time.monotonic() > deadline:
                self.fail('Timed out awaiting runner event')

    def open_child(self, **fields):
        argv = [sys.executable, str(self.stub_script), str(self.root / 'state')]
        resume = fields.pop('resume', None)
        if resume:
            argv.append(resume)
        self.send('open', sessionId='session', cwd=str(self.root), argv=argv, **fields)

    def state(self, identity):
        self.send('send', sessionId='session', line=json.dumps({'type': 'get_state', 'id': identity}))
        event = self.wait(lambda e: e.get('type') == 'line' and json.loads(e['line']).get('id') == identity)
        return json.loads(event['line'])['data']

    def test_attach_existing_replay_dead_then_explicit_resume_idle(self):
        self.open_child()
        opened = self.wait(lambda e: e.get('type') == 'opened')
        first_pid = opened['pid']
        self.child_pids.add(first_pid)
        first_state = self.state('first-state')
        native_id = first_state['sessionFile']
        generation = first_state['generation']
        self.assertFalse(first_state['isStreaming'])

        self.open_child(attachOnly=True)
        attached = self.wait(lambda e: e.get('type') == 'opened')
        self.assertEqual(attached['pid'], first_pid)
        self.assertTrue(attached['resumed'])
        self.assertEqual(self.state('attached-state')['generation'], generation)

        # Only the agent dies; the same private Unix runner remains available.
        os.kill(first_pid, signal.SIGKILL)
        self.wait(lambda e: e.get('type') == 'exited')
        self.child_pids.discard(first_pid)
        self.open_child(attachOnly=True)
        replay = self.wait(lambda e: e.get('type') == 'opened')
        self.assertTrue(replay['replayOnly'])
        self.assertTrue(replay['resumed'])
        self.assertEqual(replay['pid'], first_pid)
        self.send('attach', sessionId='session', since=replay['seq'], replayComplete=True)
        attached = self.wait(lambda e: e.get('type') == 'attached')
        self.assertFalse(attached['alive'])
        self.assertEqual(attached['count'], 0)
        complete = self.wait(lambda e: e.get('type') == 'replay_complete')
        self.assertFalse(complete['alive'])
        self.assertIsNotNone(complete['exitCode'])
        self.send('list')
        sessions = self.wait(lambda e: e.get('type') == 'sessions')['sessions']
        self.assertFalse(any(s.get('alive') for s in sessions))
        journal = self.root / 'state' / (native_id + '.json')
        self.assertEqual(str(json.loads(journal.read_text())['generation']), generation)

        self.open_child(resume=native_id)
        resumed = self.wait(lambda e: e.get('type') == 'opened')
        self.child_pids.add(resumed['pid'])
        self.assertNotEqual(resumed['pid'], first_pid)
        state = self.state('resumed-state')
        self.assertEqual(state['sessionFile'], native_id)
        self.assertNotEqual(state['generation'], generation)
        self.assertFalse(state['isStreaming'])
        self.assertIsNone(state['turnId'])
        persisted = json.loads(journal.read_text())
        self.assertEqual(persisted['submissions'], {})
        self.assertEqual(str(persisted['generation']), state['generation'])
        native_events = [json.loads(e['line']) for e in self.observed if e.get('type') == 'line']
        self.assertFalse(any(e.get('type') in ('agent_start', 'user_message', 'message_start') for e in native_events))

    def test_unknown_attach_only_refuses_without_spawning(self):
        self.open_child(attachOnly=True)
        refused = self.wait(lambda e: e.get('type') == 'error')
        self.assertIn('explicit resume required', refused['message'])
        self.send('list')
        self.assertEqual(self.wait(lambda e: e.get('type') == 'sessions')['sessions'], [])
        self.assertFalse((self.root / 'state').exists())

    def test_disconnected_final_output_replays_before_dead_completion(self):
        self.open_child()
        opened = self.wait(lambda e: e.get('type') == 'opened')
        pid = opened['pid']
        self.child_pids.add(pid)
        state = self.state('before-disconnect')
        native_id = state['sessionFile']
        generation = state['generation']
        cursor = max(e.get('seq', 0) for e in self.observed)
        self.send('send', sessionId='session', line=json.dumps({
            'type': 'prompt', 'id': 'prompt', 'submissionId': 'offline', 'message': 'slow'}))
        self.wait(lambda e: e.get('type') == 'line' and json.loads(e['line']).get('id') == 'prompt')
        self.connection.shutdown(socket.SHUT_RDWR)
        self.connection.close()
        self.reader.join(timeout=2)
        journal = self.root / 'state' / (native_id + '.json')
        deadline = time.monotonic() + 5
        while json.loads(journal.read_text())['submissions'].get('offline', {}).get('status') != 'completed':
            if time.monotonic() > deadline:
                self.fail('Child did not complete while disconnected')
            time.sleep(0.02)
        time.sleep(0.05)
        os.kill(pid, signal.SIGKILL)
        self.connect()
        deadline = time.monotonic() + 5
        while True:
            self.send('list')
            sessions = self.wait(lambda e: e.get('type') == 'sessions')['sessions']
            if not sessions[0]['alive']:
                break
            if time.monotonic() > deadline:
                self.fail('Runner did not observe child exit')
            time.sleep(0.02)
        self.child_pids.discard(pid)
        self.open_child(attachOnly=True)
        replay = self.wait(lambda e: e.get('type') == 'opened')
        self.assertEqual(replay['pid'], pid)
        self.assertTrue(replay['resumed'])
        self.assertTrue(replay['replayOnly'])
        self.assertGreater(replay['seq'], cursor)
        self.assertEqual(str(json.loads(journal.read_text())['generation']), generation)
        self.send('attach', sessionId='session', since=cursor, replayComplete=True)
        attached = self.wait(lambda e: e.get('type') == 'attached')
        self.assertFalse(attached['alive'])
        start = len(self.observed)
        complete = self.wait(lambda e: e.get('type') == 'replay_complete')
        self.assertFalse(complete['alive'])
        self.assertIsNotNone(complete['exitCode'])
        lines = [e for e in self.observed[start:] if e.get('type') == 'line']
        self.assertEqual(len(lines), attached['count'])
        self.assertTrue(all(e['seq'] > cursor for e in lines))
        kinds = [json.loads(e['line'])['type'] for e in lines]
        self.assertIn('message_end', kinds)
        self.assertIn('agent_end', kinds)
        self.assertLess(kinds.index('message_end'), kinds.index('agent_end'))
        self.open_child(resume=native_id)
        resumed = self.wait(lambda e: e.get('type') == 'opened')
        self.child_pids.add(resumed['pid'])
        self.assertNotEqual(resumed['pid'], pid)
        state = self.state('after-resume')
        self.assertNotEqual(state['generation'], generation)
        self.assertFalse(state['isStreaming'])
        self.assertIsNone(state['turnId'])


if __name__ == '__main__':
    unittest.main()
