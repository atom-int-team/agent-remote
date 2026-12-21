"""Repeated startup probe replies must never enter the conversation stream."""
import importlib.util
import json
from pathlib import Path
from types import SimpleNamespace
import unittest

spec = importlib.util.spec_from_file_location("runner", Path(__file__).resolve().parents[1] / "cluster/runner.py")
runner = importlib.util.module_from_spec(spec)
spec.loader.exec_module(runner)


class ReadyTests(unittest.TestCase):
    def test_all_queued_replies_are_consumed_but_opened_only_once(self):
        r = object.__new__(runner.Runner)
        session = SimpleNamespace(ready=False)
        opened = []

        def announce(s):
            opened.append(s)
            s.ready = True

        r.announce_ready = announce
        reply = json.dumps({"type": "response", "id": runner.READY_PROBE_ID, "command": "get_state"})
        for _ in range(4):
            self.assertTrue(r.consume_ready_probe(session, reply))
        self.assertEqual(opened, [session])

        # Ordinary events and hub-owned probes still flow to the hub, even if
        # their text happens to mention the readiness marker.
        for value in (
            {"type": "response", "id": "agent-remote:get_state"},
            {"type": "message_end", "text": runner.READY_PROBE_ID},
            {"type": "message_end", "id": runner.READY_PROBE_ID},
            [runner.READY_PROBE_ID],
        ):
            self.assertFalse(r.consume_ready_probe(session, json.dumps(value)))
        self.assertFalse(r.consume_ready_probe(session, "invalid " + runner.READY_PROBE_ID))


if __name__ == "__main__":
    unittest.main()
