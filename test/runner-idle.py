"""Silent work must outlive the idle timeout, including without a hub.

python3 -B test/runner-idle.py
"""
import importlib.util
import io
import json
from pathlib import Path
import threading
import time
from types import SimpleNamespace
import unittest

spec = importlib.util.spec_from_file_location("runner", Path(__file__).resolve().parents[1] / "cluster/runner.py")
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


if __name__ == "__main__":
    unittest.main()
