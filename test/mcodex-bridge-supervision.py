#!/usr/bin/env python3
"""A transient health failure must not end phone adapters; shutdown must not orphan them."""
import importlib.util
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest
from types import SimpleNamespace
from unittest.mock import patch

root = Path(__file__).resolve().parents[1]
def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module
bridge_module = load('bridge', root / 'cluster/mcodex-bridge.py')
runner_module = load('runner', root / 'cluster/runner.py')


class LiveChild:
    def __init__(self): self.terminated = False
    def poll(self): return 1 if self.terminated else None


class BridgeHealth(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        base = Path(self.tmp.name)
        (base / 'home' / 'app-server-daemon').mkdir(parents=True)
        (base / 'state').mkdir(mode=0o700)
        (base / 'sockets').mkdir()
        self.daemon_socket = base / 'daemon.sock'
        self.daemon_socket.write_text('')
        self.env = patch.dict(os.environ, {'CODEX_HOME': str(base / 'home')})
        self.env.start()
        self.addCleanup(self.env.stop)
        self.bridge = bridge_module.Bridge(SimpleNamespace(runner='runner.py'), '42', 'cnode04', base / 'state',
                                           str(base / 'home'), base / 'sockets', time.time() + 3600, '/managed/codex')
        self.version = {'status': 'running', 'managedCodexPath': '/managed/codex', 'managedCodexVersion': '0.162.1',
                        'socketPath': str(self.daemon_socket)}

    def test_isolated_health_failures_keep_the_runner_and_its_adapters(self):
        spawned, terminated = [], []
        def popen(*_args, **_kwargs):
            child = LiveChild(); spawned.append(child); return child
        def terminate(child):
            if child: child.terminated = True; terminated.append(child)
        with patch.object(bridge_module, 'daemon_version', return_value=self.version), \
                patch.object(bridge_module.subprocess, 'Popen', side_effect=popen), \
                patch.object(bridge_module, 'terminate', side_effect=terminate):
            self.bridge.tick()
        self.assertEqual(len(spawned), 1)
        runner_child = spawned[0]
        with patch.object(bridge_module, 'daemon_version', side_effect=subprocess.TimeoutExpired('codex', 30)), \
                patch.object(bridge_module, 'terminate', side_effect=terminate):
            for _ in range(bridge_module.HEALTH_FAILURES_BEFORE_RESTART - 1):
                self.bridge.tick()
        self.assertEqual(terminated, [], 'a slow daemon-version probe does not end every phone session')
        with patch.object(bridge_module, 'daemon_version', return_value=self.version), \
                patch.object(bridge_module.subprocess, 'Popen', side_effect=popen), \
                patch.object(bridge_module, 'terminate', side_effect=terminate):
            self.bridge.tick()
        self.assertEqual(len(spawned), 1, 'the same daemon keeps the same runner after recovery')
        self.assertEqual(self.bridge.health_failures, 0)
        with patch.object(bridge_module, 'daemon_version', side_effect=RuntimeError('daemon gone')), \
                patch.object(bridge_module, 'terminate', side_effect=terminate):
            for _ in range(bridge_module.HEALTH_FAILURES_BEFORE_RESTART):
                self.bridge.tick()
        self.assertEqual(terminated, [runner_child], 'persistent failure still tears the runner down')
        self.assertIsNone(self.bridge.child)


class RunnerShutdown(unittest.TestCase):
    def test_children_ignoring_sigterm_share_one_grace_period(self):
        code = 'import signal,time; signal.signal(signal.SIGTERM, signal.SIG_IGN); print("ready", flush=True); time.sleep(60)'
        sessions = [runner_module.Session('s%d' % i, [sys.executable, '-c', code], tempfile.gettempdir(), {}) for i in range(3)]
        try:
            for session in sessions:
                self.assertEqual(session.proc.stdout.readline().strip(), b'ready')
            started = time.monotonic()
            runner_module.terminate_all(sessions, grace=1.0)
            for session in sessions:
                session.proc.wait(timeout=5)
            self.assertLess(time.monotonic() - started, 2.5, 'not one grace period per child')
        finally:
            for session in sessions:
                if session.proc.poll() is None:
                    session.proc.kill()
                    session.proc.wait()
                for stream in (session.proc.stdin, session.proc.stdout, session.proc.stderr):
                    stream.close()


if __name__ == '__main__':
    unittest.main()
