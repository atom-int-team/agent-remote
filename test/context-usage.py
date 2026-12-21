"""Codex context telemetry uses the latest request, not cumulative billing."""
import argparse
import importlib.util
import io
import json
import os
from pathlib import Path
import sys
import tempfile
import threading
import unittest

sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location("shim", Path(__file__).resolve().parents[1] / "cluster/codex-rpc-shim.py")
shim = importlib.util.module_from_spec(spec)
spec.loader.exec_module(shim)


def usage(tokens, limit=200000):
    return {"type": "event_msg", "timestamp": "2026-01-01T00:00:00Z", "payload": {
        "type": "token_count", "info": {"last_token_usage": {"total_tokens": tokens,
        "input_tokens": 11000, "cached_input_tokens": 8000, "output_tokens": 1000, "reasoning_output_tokens": 100},
        "total_token_usage": {"input_tokens": 90000, "cached_input_tokens": 60000, "output_tokens": 999, "total_tokens": 90999}, "model_context_window": limit}}}


def model(name):
    return {"type": "turn_context", "payload": {"model": name}}


class ContextTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.path = Path(self.tmp.name) / "rollout-2026-01-01-thread-a.jsonl"
        self.reader = shim.ContextReader(self.tmp.name)

    def append(self, *records):
        with self.path.open("a") as stream:
            for record in records:
                stream.write(json.dumps(record) + "\n")

    def read(self, selected="model-a"):
        return self.reader.read("thread-a", selected)

    def test_incremental_usage_and_partial_records(self):
        self.append(model("model-a"), usage(12000))
        first = self.read()
        self.assertEqual(first["tokens"], 12000)
        self.assertEqual(first["lastRequest"], {"inputTokens": 11000, "cachedInputTokens": 8000, "outputTokens": 1000})
        self.assertEqual(first["sessionUsage"]["cachedInputTokens"], 60000)
        self.assertEqual(first["updatedAt"], 1767225600000)
        self.assertEqual(self.read(), first)
        line = json.dumps(usage(15000)) + "\n"
        with self.path.open("a") as stream:
            stream.write(line[:30])
        self.assertEqual(self.read(), first)
        with self.path.open("a") as stream:
            stream.write(line[30:])
        self.assertEqual(self.read()["tokens"], 15000)

    def test_request_without_context_window(self):
        self.append(model("model-a"), usage(12000, None))
        self.assertIsNone(self.read()["tokens"])
        self.assertEqual(self.read()["lastRequest"]["cachedInputTokens"], 8000)

    def test_compaction_and_model_change(self):
        self.append(model("model-a"), usage(190000), {"type": "compacted", "payload": {}})
        self.assertIsNone(self.read()["tokens"])
        self.assertEqual(self.read()["state"], "compacting")
        self.append(usage(10000))
        self.assertEqual(self.read()["tokens"], 10000)
        self.assertIsNone(self.read("model-b")["tokens"])
        self.append(model("model-b"))
        self.assertIsNone(self.read("model-b")["tokens"])
        self.append(usage(20000, 400000))
        self.assertEqual(self.read("model-b")["model"], "openai/model-b")
        self.assertEqual(self.read("model-b")["contextWindow"], 400000)

    def test_missing_replaced_truncated_and_bad_logs(self):
        self.assertIsNone(self.read()["tokens"])
        self.append(model("model-a"), usage(12000))
        self.assertEqual(self.read()["tokens"], 12000)
        replacement = self.path.with_suffix(".tmp")
        replacement.write_text(json.dumps(model("model-a")) + "\n")
        os.replace(replacement, self.path)
        self.assertIsNone(self.read()["tokens"])
        self.append(usage(0), usage(-1), usage(True), usage(15, 0), None, {"payload": None})
        self.assertEqual(self.read()["tokens"], 0)
        self.path.write_text("")
        self.assertIsNone(self.read()["tokens"])
        self.path.unlink()
        self.assertIsNone(self.read()["tokens"])

    def test_worker_does_not_block_abort(self):
        agent = shim.Shim(argparse.Namespace(thread="thread-a", model="model-a", reasoning=""))
        started, release, responded = threading.Event(), threading.Event(), threading.Event()
        def slow_read(*_):
            started.set()
            release.wait(2)
            return {"tokens": None}
        agent.context_reader.read = slow_read
        aborted = []
        agent.abort = lambda: aborted.append(True)
        original_stdin, original_emit = sys.stdin, shim.emit
        try:
            shim.emit = lambda _: responded.set()
            sys.stdin = io.StringIO('{"type":"get_session_stats","id":"stats"}\n{"type":"abort"}\n')
            agent.read_commands()
            self.assertTrue(started.wait(1))
            self.assertTrue(aborted)
            self.assertFalse(responded.is_set())
            release.set()
            self.assertTrue(responded.wait(1))
        finally:
            release.set()
            sys.stdin, shim.emit = original_stdin, original_emit


if __name__ == "__main__":
    unittest.main()
