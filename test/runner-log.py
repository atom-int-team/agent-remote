"""A full disk under the job log must not take the runner down.

On a cluster the runner's stderr is the Slurm job log in a quota-limited home.
When that quota filled, log() raised EDQUOT inside dispatch(), every `ping` was
answered with an error instead of a pong, and the hub tore down a healthy
allocation as "heartbeat lost".

python3 -B test/runner-log.py
"""
import errno
import importlib.util
import io
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import threading
import time
from unittest import mock
import unittest

ROOT = Path(__file__).resolve().parents[1]
RUNNER = ROOT / "cluster/runner.py"
STUB = ROOT / "scripts/stub-agent.py"

spec = importlib.util.spec_from_file_location("runner", RUNNER)
runner = importlib.util.module_from_spec(spec)
spec.loader.exec_module(runner)


class FullDisk:
    """A stderr whose every write fails the way a full quota does."""

    def write(self, _text):
        raise OSError(errno.EDQUOT, "Disk quota exceeded")

    def flush(self):
        raise OSError(errno.EDQUOT, "Disk quota exceeded")


class LogTests(unittest.TestCase):
    def setUp(self):
        runner._log_failures = 0
        runner._log_failure_reason = None

    def test_failed_writes_are_dropped_counted_and_reported_later(self):
        with mock.patch.object(sys, "stderr", FullDisk()):
            runner.log("first")
            runner.log("second")
        out = io.StringIO()
        with mock.patch.object(sys, "stderr", out):
            runner.log("back")
            runner.log("again")
        lines = out.getvalue().splitlines()
        self.assertEqual(len(lines), 3, lines)
        self.assertIn("2 earlier log write(s) failed", lines[0])
        self.assertIn("Disk quota exceeded", lines[0])
        self.assertTrue(lines[1].endswith("] back"))
        self.assertTrue(lines[2].endswith("] again"))

    def bare_runner(self):
        r = object.__new__(runner.Runner)
        r.sessions = {}
        r.sessions_lock = threading.Lock()
        r.job_id, r.node, r.expires_at = "42", "node1", None
        r.last_activity = time.time()
        sent = []
        r.send = sent.append
        return r, sent

    def test_ping_is_answered_while_the_log_is_full(self):
        r, sent = self.bare_runner()
        with mock.patch.object(sys, "stderr", FullDisk()):
            r.dispatch({"type": "list"})
            r.dispatch({"type": "ping"})
        self.assertEqual([m["type"] for m in sent], ["sessions", "pong"])

    def test_pings_are_not_logged_but_other_commands_are(self):
        r, _ = self.bare_runner()
        out = io.StringIO()
        with mock.patch.object(sys, "stderr", out):
            r.dispatch({"type": "ping"})
            r.dispatch({"type": "list"})
        self.assertNotIn("ping", out.getvalue())
        self.assertIn("<- list", out.getvalue())


class UnwritableStderrProcessTest(unittest.TestCase):
    """The real runner, with stderr a pipe nobody reads: every log write fails."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.endpoint = os.path.join(self.tmp.name, "endpoint.json")
        read_end, write_end = os.pipe()
        os.close(read_end)  # writes now fail with EPIPE, an OSError like EDQUOT
        try:
            self.proc = subprocess.Popen(
                [sys.executable, "-B", str(RUNNER), "--port", "0", "--endpoint", self.endpoint,
                 "--idle-timeout", "0", "--agent-command", str(STUB)],
                stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=write_end,
            )
        finally:
            os.close(write_end)
        self.conns = []

    def tearDown(self):
        for conn in self.conns:
            conn.close()
        if self.proc.poll() is None:
            self.proc.terminate()
        self.proc.wait(10)
        self.tmp.cleanup()

    def connect(self):
        deadline = time.time() + 10
        while not os.path.exists(self.endpoint):
            self.assertIsNone(self.proc.poll(), "runner exited before publishing its endpoint")
            self.assertLess(time.time(), deadline, "no endpoint published")
            time.sleep(0.05)
        with open(self.endpoint) as f:
            port = json.load(f)["port"]
        conn = socket.create_connection(("127.0.0.1", port), timeout=10)
        self.conns.append(conn)
        return conn, conn.makefile("r", encoding="utf-8")

    def command(self, conn, **msg):
        conn.sendall((json.dumps(msg) + "\n").encode("utf-8"))

    def wait_for(self, reader, predicate, what):
        while True:
            line = reader.readline()
            self.assertTrue(line, "connection closed while waiting for %s" % what)
            msg = json.loads(line)
            self.assertNotEqual(msg.get("type"), "error", "runner error while waiting for %s: %r" % (what, msg))
            if predicate(msg):
                return msg

    def test_runner_keeps_working_when_no_log_line_can_be_written(self):
        conn, reader = self.connect()
        self.command(conn, type="hello")
        self.wait_for(reader, lambda m: m["type"] == "hello", "hello")
        self.command(conn, type="ping")
        self.wait_for(reader, lambda m: m["type"] == "pong", "pong")

        # `opened` comes from the stdout pump after it logs readiness, so this
        # also proves the pump thread survives a failed log write.
        self.command(conn, type="open", sessionId="s1", cwd=self.tmp.name,
                     argv=[sys.executable, str(STUB), "--mode", "rpc"])
        self.wait_for(reader, lambda m: m["type"] == "opened", "opened")
        self.command(conn, type="send", sessionId="s1", id="p1",
                     line=json.dumps({"type": "prompt", "message": "hi"}))
        self.wait_for(reader, lambda m: m["type"] == "sent" and m["id"] == "p1", "sent")
        self.wait_for(reader, lambda m: m["type"] == "line" and '"agent_end"' in m["line"], "agent_end")

        # The accept loop logs every connection; it must still take new ones.
        second, second_reader = self.connect()
        self.command(second, type="ping")
        self.wait_for(second_reader, lambda m: m["type"] == "pong", "pong on a second connection")
        self.assertIsNone(self.proc.poll())


if __name__ == "__main__":
    unittest.main()
