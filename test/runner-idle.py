"""Silent work must outlive the idle timeout, including without a hub.

python3 -B test/runner-idle.py
"""
import importlib.util
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import time
from types import SimpleNamespace
import unittest

RUNNER = Path(__file__).resolve().parents[1] / "cluster/runner.py"
spec = importlib.util.spec_from_file_location("runner", RUNNER)
runner = importlib.util.module_from_spec(spec)
spec.loader.exec_module(runner)


class IdleTests(unittest.TestCase):
    def setUp(self):
        # Use the real Session write/record and Runner reaper methods without
        # spawning jobs or waiting two hours for the configured idle window.
        self.session = object.__new__(runner.Session)
        self.session.lock = threading.Lock()
        self.session.ready_lock = threading.Lock()
        self.session.stdin_lock = threading.Lock()
        self.session.ready = True
        self.session.pending = []
        self.session.busy = False
        self.session.turn_started = False
        self.session.proc = SimpleNamespace(stdin=io.BytesIO(), poll=lambda: None)
        self.session.seq = 0
        self.session.buffer = []
        self.session.buffer_bytes = 0
        self.session.dropped_through = 0
        self.session.last_activity = time.time()
        self.r = object.__new__(runner.Runner)
        self.r.sessions_lock = threading.Lock()
        self.r.sessions = {"s": self.session}
        self.r.args = SimpleNamespace(idle_timeout=7200)
        self.messages = []
        self.r.send = self.messages.append
        self.stopped = False
        self.r.shutdown = self.stop

    def stop(self):
        self.stopped = True

    def tick_after_silence(self):
        self.r.last_activity = self.session.last_activity = time.time() - 7300
        ticks = iter([False, True])
        self.r.stop_event = SimpleNamespace(wait=lambda _: next(ticks))
        self.r.reaper_loop()

    def event(self, value):
        self.session.record(json.dumps(value))

    def test_quiet_turn_survives_without_hub(self):
        self.session.write('{"type":"prompt","message":"long calculation"}')
        self.event({"type": "agent_start"})
        self.event({"type": "tool_execution_start"})
        self.tick_after_silence()
        self.assertFalse(self.stopped)
        self.assertEqual(self.messages, [])
        self.event({"type": "agent_end"})
        self.tick_after_silence()
        self.assertTrue(self.stopped)

    def test_prompt_before_first_event_is_protected(self):
        self.session.write('{"type":"prompt","message":"hello"}')
        self.tick_after_silence()
        self.assertFalse(self.stopped)

    def test_pending_startup_input_is_protected(self):
        self.session.ready = False
        self.session.write('{"type":"prompt","message":"hello"}')
        self.tick_after_silence()
        self.assertFalse(self.stopped)

    def test_idle_live_child_is_released(self):
        self.tick_after_silence()
        self.assertTrue(self.stopped)

    def test_dead_busy_child_does_not_hold_allocation(self):
        self.event({"type": "agent_start"})
        self.session.proc.poll = lambda: 1
        self.tick_after_silence()
        self.assertTrue(self.stopped)

    def test_rejected_prompt_releases_hold(self):
        self.session.write('{"type":"prompt","message":"hello"}')
        self.event({"type": "response", "command": "prompt", "success": False})
        self.tick_after_silence()
        self.assertTrue(self.stopped)

    def test_rejected_steering_does_not_clear_active_turn(self):
        self.event({"type": "agent_start"})
        self.event({"type": "response", "command": "prompt", "success": False})
        self.tick_after_silence()
        self.assertFalse(self.stopped)

    def test_broken_stdin_does_not_leave_phantom_work(self):
        self.session.proc.stdin.close()
        with self.assertRaises(ValueError):
            self.session.write('{"type":"prompt","message":"hello"}')
        self.tick_after_silence()
        self.assertTrue(self.stopped)

    def test_fast_completion_cannot_be_overwritten_by_write(self):
        class ImmediateChild:
            def write(_, data):
                self.event({"type": "agent_start"})
                self.event({"type": "agent_end"})
            def flush(_):
                pass
        self.session.proc.stdin = ImmediateChild()
        self.session.write('{"type":"prompt","message":"hello"}')
        self.assertFalse(self.session.has_work())

    # A hub-local runner: no idle timeout, but it must not outlive its hub.

    def test_no_idle_timeout_never_releases(self):
        self.r.args.idle_timeout = 0
        self.tick_after_silence()
        self.assertFalse(self.stopped)

    def test_runner_stays_while_its_hub_lives(self):
        self.r.args.idle_timeout = 0
        self.r.parent_pid = os.getppid()
        self.tick_after_silence()
        self.assertFalse(self.stopped)

    def test_runner_stays_while_its_hub_lives_behind_a_wrapper(self):
        # Not our direct parent (a python3 shim that did not exec), but alive.
        self.r.args.idle_timeout = 0
        self.r.parent_pid = os.getpid()
        self.tick_after_silence()
        self.assertFalse(self.stopped)

    def test_runner_shuts_down_once_its_hub_is_gone(self):
        self.r.args.idle_timeout = 0
        self.r.parent_pid = dead_pid()
        self.event({"type": "agent_start"})  # even mid-turn: nobody can reach it now
        self.tick_after_silence()
        self.assertTrue(self.stopped)


class ExitWithParentProcessTest(unittest.TestCase):
    """The real thing: a hub that dies without a word leaves no runner behind."""

    def test_orphaned_runner_exits_even_if_its_hub_died_first(self):
        with tempfile.TemporaryDirectory() as tmp:
            pids = os.path.join(tmp, "pids")
            # The "hub" starts a runner and exits at once, before the runner has
            # finished starting: the race a hub killed by a fast test lost.
            hub = (
                "import os, subprocess, sys\n"
                "p = subprocess.Popen([sys.executable, '-B', sys.argv[1], '--port', '0', '--idle-timeout', '0',\n"
                "    '--parent-pid', str(os.getpid()), '--endpoint', sys.argv[2]], stdin=subprocess.DEVNULL,\n"
                "    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)\n"
                "open(sys.argv[3], 'w').write(str(p.pid))\n"
            )
            endpoint = os.path.join(tmp, "endpoint.json")
            subprocess.run([sys.executable, "-c", hub, str(RUNNER), endpoint, pids], check=True, timeout=30)
            with open(pids) as f:
                pid = int(f.read())
            deadline = time.time() + 10
            while not os.path.exists(endpoint) and alive(pid) and time.time() < deadline:
                time.sleep(0.05)
            self.assertTrue(os.path.exists(endpoint), "the runner never came up")
            # The reaper ticks every 10 s.
            deadline = time.time() + 20
            while alive(pid) and time.time() < deadline:
                time.sleep(0.2)
            self.assertFalse(alive(pid), "runner %d outlived the process that started it" % pid)
            self.assertFalse(os.path.exists(endpoint), "an orderly shutdown withdraws the endpoint")


def dead_pid():
    """The pid of a process that has exited and been reaped."""
    p = subprocess.Popen([sys.executable, "-c", "pass"])
    p.wait()
    return p.pid


def alive(pid):
    try:
        os.kill(pid, 0)
    except OSError:
        return False
    # Reaped by init by now, or a zombie nobody waits for: either way, gone.
    try:
        state = subprocess.run(["ps", "-o", "stat=", "-p", str(pid)], capture_output=True, text=True).stdout.strip()
    except OSError:
        return True
    return bool(state) and not state.startswith("Z")


if __name__ == "__main__":
    unittest.main()
