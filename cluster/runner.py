#!/usr/bin/env python3
"""
agent-remote cluster runner.

Runs on the cluster — a compute node inside a Slurm allocation, or a login node
where that is permitted. Listens on loopback, speaks the line-delimited JSON
protocol in docs/protocol.md §2, and owns one agent child (§3) per
session.

The whole point of this file: **children outlive the control connection.** The
phone loses signal, the SSH tunnel dies, the hub restarts — the agent keeps
working and its output is buffered until someone reattaches and asks for it by
sequence number.

Python 3 stdlib only. No build step, no pip, one file to scp. Works on 3.6+.
"""

import argparse
import errno
import json
import os
import signal
import stat
import tempfile
import socket
import subprocess
import sys
import threading
import time

# 2 added the `sent` acknowledgement. The hub only waits for one when the runner
# announces 2 or higher, so an older deployment keeps working — it just keeps the
# old failure mode, where a prompt written into a dead tunnel looks delivered.
PROTOCOL_VERSION = 2

# Correlation id for the runner's own readiness probe.
#
# A child is not ready the instant Popen returns. The agent command is often a
# wrapper script — module loads, conda activation, an SSH proxy tunnel — and
# anything it runs before `exec`ing the real agent can swallow whatever is
# already sitting in the stdin pipe. Commands written into that window are
# silently eaten: the hub sees a healthy child that answers nothing.
#
# So the runner probes with a harmless `get_state` until the agent answers,
# holds the hub's commands until it does, and only then reports `opened`.
READY_PROBE_ID = "__agent_remote_ready__"
READY_PROBE_INTERVAL = 1.5
READY_PROBE_TIMEOUT = 180

# Per-session output ring buffer. A long agent run is a few thousand lines; a
# tool call dumping a big file is the thing that actually blows this up, so cap
# on bytes as well as count. Overflow drops the oldest lines and the hub is told
# there is a gap rather than being silently lied to.
MAX_BUFFER_LINES = 20000
MAX_BUFFER_BYTES = 64 * 1024 * 1024


# Log writes that failed since the last one that worked, and the latest reason.
_log_failures = 0
_log_failure_reason = None


def log(msg):
    """
    Write one diagnostic line to stderr. Never raises.

    On a cluster, stderr is the Slurm job log in the user's home, and that home
    has a quota. Once it filled up, every write here raised EDQUOT, and log() is
    called from nearly everything: dispatch() logs each command before handling
    it, so `ping` was answered with an error instead of a pong and the hub
    dropped a healthy allocation as dead. The same exception would end the
    accept loop, the stdout pump and the idle reaper. A diagnostic line is worth
    less than the session it describes, so a failed write is dropped and counted,
    and the count is reported once stderr accepts writes again.

    No lock: the signal handler logs too, and a lock held by the thread it
    interrupted would deadlock. A miscounted failure costs nothing.
    """
    global _log_failures, _log_failure_reason
    stamp = time.strftime("%H:%M:%S")
    try:
        if _log_failures:
            sys.stderr.write("[runner %s] %d earlier log write(s) failed: %s\n"
                             % (stamp, _log_failures, _log_failure_reason))
        sys.stderr.write("[runner %s] %s\n" % (stamp, msg))
        sys.stderr.flush()
        _log_failures = 0
    except Exception as e:  # noqa: BLE001 - logging must never take the runner down
        _log_failures += 1
        _log_failure_reason = e


def require_private_directory(path):
    """Require an existing private directory with no symlink components."""
    path = os.path.abspath(path)
    current = os.path.sep
    for part in path.split(os.path.sep):
        if not part:
            continue
        current = os.path.join(current, part)
        st = os.lstat(current)
        if not stat.S_ISDIR(st.st_mode):
            raise ValueError("runtime directory contains a symlink or non-directory: " + current)
        if st.st_uid not in (0, os.getuid()):
            raise ValueError("runtime directory has an untrusted owner: " + current)
        if st.st_mode & 0o022 and not (st.st_uid == 0 and st.st_mode & stat.S_ISVTX):
            raise ValueError("runtime directory has a writable ancestor: " + current)
    st = os.lstat(path)
    if st.st_uid != os.getuid() or st.st_mode & 0o077:
        raise ValueError("runtime directory must be owned by this user and mode 0700: " + path)


class Session:
    """One agent child (docs/protocol.md §3) plus its replayable output buffer."""

    def __init__(self, session_id, argv, cwd, env):
        self.id = session_id
        self.argv = argv
        self.cwd = cwd
        self.lock = threading.Lock()
        self.seq = 0
        self.buffer = []          # list of [seq, line]
        self.buffer_bytes = 0
        self.dropped_through = 0  # highest seq discarded from the buffer
        self.exit_code = None
        self.started_at = time.time()
        self.last_activity = time.time()
        # Silence during a tool call is not idleness. Keep this on the runner
        # so work remains protected even while the hub is disconnected.
        self.busy = False
        self.turn_started = False
        # Set once the agent has answered a probe; until then `pending` holds
        # anything the hub sends.
        self.ready = False
        self.pending = []
        self.ready_lock = threading.Lock()

        child_env = os.environ.copy()
        child_env.update(env or {})
        # §3.1: there is no --cwd flag; the child is chdir'd at spawn instead.
        self.proc = subprocess.Popen(
            argv,
            cwd=cwd,
            env=child_env,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            bufsize=0,
            start_new_session=True,
        )
        self.stdin_lock = threading.Lock()

    @property
    def pid(self):
        return self.proc.pid

    def alive(self):
        return self.proc.poll() is None

    def record(self, line):
        """Append a child output line, return its seq."""
        try:
            event = json.loads(line)
        except (ValueError, TypeError):
            event = None
        with self.lock:
            if isinstance(event, dict):
                if event.get("type") == "agent_start":
                    self.busy = self.turn_started = True
                elif event.get("type") == "agent_end":
                    self.busy = self.turn_started = False
                elif (event.get("type") == "response" and event.get("command") == "prompt"
                      and event.get("success") is False and not self.turn_started):
                    self.busy = False
            self.seq += 1
            entry = [self.seq, line]
            self.buffer.append(entry)
            self.buffer_bytes += len(line)
            while len(self.buffer) > MAX_BUFFER_LINES or self.buffer_bytes > MAX_BUFFER_BYTES:
                old = self.buffer.pop(0)
                self.buffer_bytes -= len(old[1])
                self.dropped_through = old[0]
            self.last_activity = time.time()
            return self.seq

    def replay(self, since):
        """
        Lines with seq > since, plus whether anything was lost.

        Returns (entries, gap). `gap` is True when the caller asked for output
        that has already been evicted — the hub must surface that rather than
        stitching a transcript with a hole in it.
        """
        with self.lock:
            gap = since < self.dropped_through
            return [e for e in self.buffer if e[0] > since], gap

    def write(self, line):
        """
        Send a line to the agent, or queue it until the agent is listening.

        Returns True when it was queued rather than written. The caller reports
        that difference to the hub: "the child has it" and "the child will have
        it if it ever starts reading" are not the same promise, and conflating
        them is how a prompt disappears without anyone being told.
        """
        with self.ready_lock:
            if not self.ready:
                self.pending.append(line)
                return True
        self.write_now(line)
        return False

    def write_now(self, line):
        try:
            command = json.loads(line)
        except (ValueError, TypeError):
            command = None
        prompt = isinstance(command, dict) and command.get("type") == "prompt"
        # Mark before writing: a fast child's agent_end can precede flush's
        # return, and marking afterwards would leave it permanently busy.
        with self.lock:
            was_busy = self.busy
            if prompt:
                self.busy = True
        try:
            with self.stdin_lock:
                if self.proc.stdin is None or self.proc.poll() is not None:
                    raise IOError("child is not running")
                self.proc.stdin.write((line + "\n").encode("utf-8"))
                self.proc.stdin.flush()
        except (IOError, OSError, ValueError):
            with self.lock:
                if prompt and not was_busy and not self.turn_started:
                    self.busy = False
            raise
        self.last_activity = time.time()

    def has_work(self):
        with self.lock:
            busy = self.busy
        with self.ready_lock:
            pending = bool(self.pending)
        return self.alive() and (busy or pending)

    def mark_ready(self):
        """Agent answered the probe: flush whatever the hub sent meanwhile."""
        with self.ready_lock:
            if self.ready:
                return []
            self.ready = True
            queued, self.pending = self.pending, []
        written = []
        for i, line in enumerate(queued):
            try:
                self.write_now(line)
            except (IOError, OSError, ValueError):
                # The child died between answering the probe and this write. What
                # is left never reached it; put it back so whoever reaps the child
                # can say so instead of losing it silently.
                with self.ready_lock:
                    self.pending = queued[i:] + self.pending
                break
            written.append(line)
        return written

    def take_pending(self):
        """Drain and return commands the child never became ready to receive."""
        with self.ready_lock:
            queued, self.pending = self.pending, []
        return queued

    def terminate(self):
        terminate_all([self])

    def signal_group(self, sig):
        if self.proc.poll() is not None:
            return
        try:
            os.killpg(os.getpgid(self.proc.pid), sig)
        except OSError:
            if sig == signal.SIGTERM:
                try:
                    self.proc.terminate()
                except OSError:
                    pass

    def info(self):
        return {
            "sessionId": self.id,
            "pid": self.pid,
            "cwd": self.cwd,
            "alive": self.alive(),
            "exitCode": self.exit_code,
            "seq": self.seq,
            "startedAt": int(self.started_at * 1000),
            "lastActivity": int(self.last_activity * 1000),
        }


def terminate_all(sessions, grace=5.0):
    """SIGTERM every child, give them one shared grace period, then SIGKILL.

    One at a time cost 5s per child that ignores SIGTERM (a native adapter
    does while its turn runs), which outlasts a supervisor's own deadline.
    """
    for session in sessions:
        session.signal_group(signal.SIGTERM)
    deadline = time.time() + grace
    while time.time() < deadline and any(s.proc.poll() is None for s in sessions):
        time.sleep(0.1)
    for session in sessions:
        session.signal_group(signal.SIGKILL)


class Runner:
    # The hub we must not outlive (--parent-pid), or None.
    parent_pid = None

    def __init__(self, args):
        self.args = args
        # A hub-local runner is never re-adopted: a restarted hub spawns a fresh
        # one. Left running, an orphan holds agents nobody can reach, and one
        # mid-turn keeps writing a conversation the new hub has just resumed.
        self.parent_pid = getattr(args, "parent_pid", 0) or None
        self.sessions = {}
        self.sessions_lock = threading.Lock()
        # A LIST, not a single connection. The hub's tunnel readiness probe dials
        # this port and hangs up without saying anything, and a reconnecting hub
        # can briefly overlap with its own previous socket. Displacing "the"
        # connection on every new arrival made those benign events silently steal
        # the control channel: the hub kept writing into a socket we had already
        # closed, and its commands vanished.
        self.conns = []
        self.conn_lock = threading.Lock()
        self.last_activity = time.time()
        self.stop_event = threading.Event()
        self.job_id = args.job_id or os.environ.get("SLURM_JOB_ID", "")
        self.node = socket.gethostname()
        self.expires_at = None
        if args.walltime_seconds > 0:
            self.expires_at = int((time.time() + args.walltime_seconds) * 1000)
        # Reverse transport: the port sshd allocated for us on the relay host,
        # and the ssh holding it. Owned here, next to the endpoint file, so the
        # port the hub reads always belongs to a tunnel that is actually up.
        self.relay_port = 0
        self.relay_proc = None
        # Each allocation owns its compute-side service listeners. Fixed ports
        # collide when old and replacement jobs overlap on the same node.
        # Keep these choices for the runner's lifetime, including SSH reconnects:
        # children keep the URLs they received when spawned.
        self.relay_service_ports = {}
        self.socket_identity = None
        self.endpoint_identity = None

    # ── control-connection plumbing ───────────────────────────────────────────

    def send(self, obj):
        """
        Write one message to every live control connection.

        Never raises: a dead tunnel is the normal case, not an error, and it
        must not take a session down with it. Returns True if at least one
        connection accepted the message.
        """
        payload = (json.dumps(obj) + "\n").encode("utf-8")
        with self.conn_lock:
            conns = list(self.conns)
        delivered = False
        for conn in conns:
            try:
                conn.sendall(payload)
                delivered = True
            except (OSError, socket.error):
                self.drop_conn(conn)
        return delivered

    def drop_conn(self, conn):
        with self.conn_lock:
            if conn in self.conns:
                self.conns.remove(conn)
        try:
            conn.close()
        except OSError:
            pass

    def serve(self):
        if self.args.socket:
            if self.args.relay_host:
                raise ValueError('--socket cannot be combined with --relay-host')
            self.args.socket = os.path.abspath(os.path.expanduser(self.args.socket))
            require_private_directory(os.path.dirname(self.args.socket))
            srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            # The hub creates a private directory. Also restrict the socket
            # before bind, so there is no world-writable creation window.
            previous_umask = os.umask(0o177)
            try:
                srv.bind(self.args.socket)
                st = os.lstat(self.args.socket)
                self.socket_identity = (st.st_dev, st.st_ino)
            finally:
                os.umask(previous_umask)
            bound_port = 0
            log('listening on private Unix socket')
        else:
            srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
            srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            srv.bind((self.args.bind, self.args.port))
            bound_port = srv.getsockname()[1]
            log("listening on %s:%d (job=%s node=%s)" % (self.args.bind, bound_port, self.job_id or "-", self.node))
        srv.listen(8)
        srv.settimeout(1.0)

        # The tunnel first, then the endpoint: the hub polls the endpoint and the
        # relay port has to be in the very first version it reads.
        if self.args.relay_host:
            reserved = []
            try:
                for port in (self.args.relay_llm_port, self.args.relay_control_port):
                    if port and port not in self.relay_service_ports:
                        listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
                        reserved.append(listener)
                        listener.bind(('127.0.0.1', 0))
                        self.relay_service_ports[port] = listener.getsockname()[1]
            finally:
                for listener in reserved:
                    listener.close()
            self.relay_port = self.open_relay(bound_port)
            if not self.relay_port:
                log("no tunnel to %s — the hub has no route to this node; giving up"
                    % self.args.relay_host)
                srv.close()
                return 1
            threading.Thread(target=self.relay_loop, args=(bound_port,), daemon=True).start()

        self.write_endpoint(bound_port)
        threading.Thread(target=self.reaper_loop, daemon=True).start()

        while not self.stop_event.is_set():
            try:
                conn, addr = srv.accept()
            except socket.timeout:
                continue
            except OSError as e:
                if e.errno == errno.EINTR:
                    continue
                raise
            # Accept it alongside any existing ones. Readiness probes and a
            # reconnecting hub both show up here; whichever sockets are alive get
            # the output, and dead ones are pruned on the next write.
            with self.conn_lock:
                self.conns.append(conn)
            log("control connection from %s" % (addr,))
            threading.Thread(target=self.handle_conn, args=(conn,), daemon=True).start()

        srv.close()

    def handle_conn(self, conn):
        buf = b""
        conn.settimeout(None)
        try:
            while not self.stop_event.is_set():
                try:
                    chunk = conn.recv(65536)
                except (OSError, socket.error):
                    break
                if not chunk:
                    break
                buf += chunk
                # Strict JSONL: split on \n only, tolerate a trailing \r.
                while True:
                    nl = buf.find(b"\n")
                    if nl == -1:
                        break
                    raw = buf[:nl]
                    buf = buf[nl + 1:]
                    if raw.endswith(b"\r"):
                        raw = raw[:-1]
                    if not raw.strip():
                        continue
                    try:
                        msg = json.loads(raw.decode("utf-8"))
                    except (ValueError, UnicodeDecodeError) as e:
                        self.send({"type": "error", "message": "bad JSON: %s" % e})
                        continue
                    try:
                        self.dispatch(msg)
                    except Exception as e:  # noqa: BLE001 - a bad command must not kill the runner
                        self.send({
                            "type": "error",
                            "sessionId": msg.get("sessionId"),
                            "message": "%s: %s" % (type(e).__name__, e),
                        })
        finally:
            log("control connection closed (children keep running)")
            self.drop_conn(conn)

    # ── commands ──────────────────────────────────────────────────────────────

    def dispatch(self, msg):
        kind = msg.get("type")
        # Low volume (a handful per prompt) and the single most useful line in
        # the log when a deployment misbehaves: it distinguishes "the hub never
        # sent it" from "the agent never answered". Heartbeat pings are left
        # out. They arrive every few seconds for the whole allocation, made up
        # most of every log (and of the quota-limited job log on a cluster),
        # and a missing pong already shows up on the hub as "heartbeat lost".
        if kind != "ping":
            log("<- %s %s" % (kind, (msg.get("sessionId") or "")[:8]))
        handler = getattr(self, "cmd_" + kind, None) if isinstance(kind, str) else None
        if handler is None:
            self.send({"type": "error", "message": "unknown command: %r" % (kind,)})
            return
        handler(msg)

    def cmd_hello(self, msg):
        self.send({
            "type": "hello",
            "protocol": PROTOCOL_VERSION,
            "jobId": self.job_id,
            "node": self.node,
            "expiresAt": self.expires_at,
            "pid": os.getpid(),
            "sessions": self.session_infos(),
            **self.runtime_metadata(),
        })

    def cmd_open(self, msg):
        session_id = msg["sessionId"]
        self.last_activity = time.time()
        with self.sessions_lock:
            existing = self.sessions.get(session_id)
            if existing is not None and existing.alive() and not existing.ready:
                # Still starting from an earlier `open`; the pending probe will
                # announce it. Saying "opened" now would reintroduce the race.
                #
                # `transient` marks it as a race the hub loses harmlessly — the
                # hub re-opens whenever it is unsure, so this fires on a perfectly
                # ordinary first prompt. Without the flag it reaches the user as
                # an error in the transcript, which is worse than saying nothing.
                self.send({
                    "type": "error",
                    "sessionId": session_id,
                    "transient": True,
                    "message": "session is still starting",
                })
                return
            if existing is not None and existing.alive():
                # Idempotent: a reconnecting hub re-opens what it thinks it owns.
                self.send({
                    "type": "opened",
                    "sessionId": session_id,
                    "pid": existing.pid,
                    "resumed": True,
                    "seq": existing.seq,
                })
                return

            if msg.get("attachOnly"):
                if existing is not None:
                    # The child is gone, but its buffered final output still
                    # belongs to this conversation. Offer replay without ever
                    # starting another owner or claiming it is alive.
                    self.send({"type": "opened", "sessionId": session_id,
                               "pid": existing.pid, "resumed": True,
                               "seq": existing.seq, "replayOnly": True})
                    return
                self.send({"type": "error", "sessionId": session_id,
                           "message": "agent process ended; explicit resume required"})
                return

            cwd = os.path.expanduser(msg.get("cwd") or "~")
            if not os.path.isdir(cwd):
                self.send({
                    "type": "error",
                    "sessionId": session_id,
                    "message": "cwd does not exist: %s" % cwd,
                })
                return

            argv = msg.get("argv") or [self.args.agent_command, "--mode", "rpc"]
            argv = [os.path.expanduser(a) for a in argv]
            try:
                session = Session(session_id, argv, cwd, self.child_env(msg.get("env") or {}))
            except OSError as e:
                self.send({
                    "type": "error",
                    "sessionId": session_id,
                    "message": "cannot spawn %s: %s" % (argv[0], e),
                })
                return
            self.sessions[session_id] = session

        # argv and the injected env names are logged, not just the pid: when an
        # agent rejects a command the first question is always what it was
        # actually started with, and by then the process is gone. Values are NOT
        # logged — the env carries the LLM proxy's placeholder key and the
        # control-plane token.
        log("spawned %s pid=%d cwd=%s argv=%r env+=%s"
            % (session_id, session.pid, session.cwd, session.argv,
               ",".join(sorted((msg.get("env") or {}))) or "-"))
        threading.Thread(target=self.pump_stdout, args=(session,), daemon=True).start()
        threading.Thread(target=self.pump_stderr, args=(session,), daemon=True).start()
        # `opened` is deliberately NOT sent here. It is sent by probe_ready once
        # the agent has proved it is reading stdin, so the hub never talks into
        # a wrapper script's startup.
        threading.Thread(target=self.probe_ready, args=(session,), daemon=True).start()

    def probe_ready(self, session):
        """
        Poke the agent until it answers, then announce the session.

        Retried rather than sent once: the amount of stdin a wrapper eats is not
        predictable, so one probe can vanish exactly like a real command would.
        """
        probe = json.dumps({"id": READY_PROBE_ID, "type": "get_state"})
        deadline = time.time() + READY_PROBE_TIMEOUT
        while not self.stop_event.is_set() and time.time() < deadline:
            if session.exit_code is not None or not session.alive():
                log("session %s exited before it became ready" % session.id)
                self.send({
                    "type": "error",
                    "sessionId": session.id,
                    "message": "the agent exited during startup — check %s" % session.argv[0],
                })
                return
            if session.ready:
                return
            try:
                session.write_now(probe)
            except (IOError, OSError, ValueError):
                pass
            time.sleep(READY_PROBE_INTERVAL)

        if not session.ready:
            log("session %s never answered the readiness probe" % session.id)
            held = len(session.take_pending())
            self.send({
                "type": "error",
                "sessionId": session.id,
                "message": "the agent did not start reading stdin within %ds (is %s a wrapper that consumes stdin?)%s"
                           % (READY_PROBE_TIMEOUT, session.argv[0],
                              "; %d command(s) never reached it" % held if held else ""),
            })

    def announce_ready(self, session):
        """Called from the stdout pump the moment the probe is answered."""
        flushed = session.mark_ready()
        log("ready %s pid=%d (flushed %d queued command(s))" % (session.id, session.pid, len(flushed)))
        self.send({
            "type": "opened",
            "sessionId": session.id,
            "pid": session.pid,
            "resumed": False,
            "seq": session.seq,
        })

    def cmd_attach(self, msg):
        """Replay buffered output after `since`, then resume live streaming."""
        session_id = msg["sessionId"]
        since = int(msg.get("since") or 0)
        self.last_activity = time.time()
        session = self.sessions.get(session_id)
        if session is None:
            self.send({"type": "error", "sessionId": session_id, "message": "no such session"})
            return
        entries, gap = session.replay(since)
        self.send({
            "type": "attached",
            "sessionId": session_id,
            "since": since,
            "gap": gap,
            "count": len(entries),
            "alive": session.alive(),
            "exitCode": session.exit_code,
        })
        for seq, line in entries:
            if not self.send({"type": "line", "sessionId": session_id, "seq": seq, "line": line}):
                return
        if msg.get("replayComplete"):
            self.send({"type": "replay_complete", "sessionId": session_id,
                       "alive": session.alive(), "exitCode": session.exit_code})

    def cmd_send(self, msg):
        """
        Hand one line to the child, and say whether it landed.

        The acknowledgement is what makes a prompt's delivery knowable. Without
        it the hub's only evidence was that a socket accepted the bytes, which a
        half-open tunnel does just as happily as a live one — so a message the
        agent never saw was logged, echoed to the phone, and never answered.

        `id` is optional: a hub older than this answers nothing back, and one
        newer only waits when `hello` announced protocol >= 2.
        """
        session_id = msg["sessionId"]
        ack = msg.get("id")
        self.last_activity = time.time()
        session = self.sessions.get(session_id)
        if session is None:
            self.send({"type": "error", "sessionId": session_id, "id": ack, "message": "no such session"})
            return
        try:
            queued = session.write(msg["line"])
        except (IOError, OSError, ValueError) as e:
            self.send({"type": "error", "sessionId": session_id, "id": ack, "message": "write failed: %s" % e})
            return
        if ack:
            self.send({"type": "sent", "sessionId": session_id, "id": ack, "queued": bool(queued)})

    def cmd_close(self, msg):
        session_id = msg["sessionId"]
        self.last_activity = time.time()
        with self.sessions_lock:
            session = self.sessions.pop(session_id, None)
        if session is None:
            self.send({"type": "error", "sessionId": session_id, "message": "no such session"})
            return
        session.terminate()
        log("closed %s" % session_id)
        self.send({"type": "closed", "sessionId": session_id})

    def cmd_list(self, msg):
        self.send({"type": "sessions", "sessions": self.session_infos()})

    def cmd_ping(self, msg):
        self.send({
            "type": "pong",
            "jobId": self.job_id,
            "node": self.node,
            "expiresAt": self.expires_at,
            "now": int(time.time() * 1000),
            "idleSeconds": int(time.time() - self.effective_last_activity()),
            "sessions": self.session_infos(),
        })

    def cmd_shutdown(self, msg):
        log("shutdown requested")
        self.send({"type": "goodbye"})
        self.shutdown()

    # ── child output pumps ────────────────────────────────────────────────────

    def pump_stdout(self, session):
        """
        Read the child's stdout as strict JSONL and forward it.

        Records into the buffer first, sends second — so a line emitted while
        the tunnel is down is still replayable on reattach.
        """
        buf = b""
        stream = session.proc.stdout
        while True:
            try:
                chunk = stream.read(65536)
            except (OSError, ValueError):
                break
            if not chunk:
                break
            buf += chunk
            while True:
                nl = buf.find(b"\n")
                if nl == -1:
                    break
                raw = buf[:nl]
                buf = buf[nl + 1:]
                if raw.endswith(b"\r"):
                    raw = raw[:-1]
                line = raw.decode("utf-8", "replace")
                if not line:
                    continue
                if self.consume_ready_probe(session, line):
                    continue
                seq = session.record(line)
                self.send({"type": "line", "sessionId": session.id, "seq": seq, "line": line})
        if buf:
            line = buf.decode("utf-8", "replace").rstrip("\r")
            if line and not self.consume_ready_probe(session, line):
                seq = session.record(line)
                self.send({"type": "line", "sessionId": session.id, "seq": seq, "line": line})

        code = session.proc.wait()
        session.exit_code = code
        log("session %s exited code=%s" % (session.id, code))
        # Anything still queued was accepted from the hub and never reached the
        # agent. Reporting the count is the difference between "your message is
        # taking a while" and "your message is gone" — say which one it is.
        lost = session.take_pending()
        if lost:
            self.send({
                "type": "error",
                "sessionId": session.id,
                "message": "%d command(s) never reached the agent before it exited" % len(lost),
            })
        self.send({"type": "exited", "sessionId": session.id, "code": code, "seq": session.seq})

    def consume_ready_probe(self, session, line):
        """
        True if this line is our own readiness probe's reply.

        Such a line is swallowed: it is the runner's bookkeeping, not part of
        the conversation. Several probes can be queued during startup: their
        later replies must still be swallowed after the first marks us ready.
        """
        if READY_PROBE_ID not in line:
            return False
        try:
            parsed = json.loads(line)
        except ValueError:
            return False
        if not isinstance(parsed, dict) or parsed.get("type") != "response" or parsed.get("id") != READY_PROBE_ID:
            return False
        if not session.ready:
            self.announce_ready(session)
        return True

    def pump_stderr(self, session):
        """An agent's stderr is diagnostics, not protocol. Relay it as `stderr`."""
        stream = session.proc.stderr
        while True:
            try:
                chunk = stream.readline()
            except (OSError, ValueError):
                break
            if not chunk:
                break
            text = chunk.decode("utf-8", "replace").rstrip("\r\n")
            if text:
                self.send({"type": "stderr", "sessionId": session.id, "text": text})

    # ── housekeeping ──────────────────────────────────────────────────────────

    def session_infos(self):
        with self.sessions_lock:
            return [s.info() for s in self.sessions.values()]

    def effective_last_activity(self):
        latest = self.last_activity
        with self.sessions_lock:
            for s in self.sessions.values():
                latest = max(latest, s.last_activity)
        return latest

    def has_work(self):
        with self.sessions_lock:
            return any(s.has_work() for s in self.sessions.values())

    def hub_gone(self):
        """
        True once the process named by --parent-pid no longer exists.

        Given by the hub rather than read from getppid() at startup: a hub that
        dies in the first moments, before we get that far, would otherwise leave
        us recording init as our parent and waiting for it forever. Checked by
        pid rather than by parentage, so a `python3` wrapper that does not exec
        sits between us harmlessly. A recycled pid only keeps us alive.
        """
        if os.getppid() == self.parent_pid:
            return False
        try:
            os.kill(self.parent_pid, 0)
        except OSError as e:
            return e.errno == errno.ESRCH
        return False

    def reaper_loop(self):
        """Drop finished sessions and honour the idle timeout."""
        while not self.stop_event.wait(10):
            with self.sessions_lock:
                dead = [sid for sid, s in self.sessions.items()
                        if not s.alive() and time.time() - s.last_activity > 900]
                for sid in dead:
                    del self.sessions[sid]

            if self.parent_pid is not None and self.hub_gone():
                log("the hub that started this runner (pid %d) is gone — shutting down" % self.parent_pid)
                self.shutdown()
                return

            if self.args.idle_timeout > 0:
                idle = time.time() - self.effective_last_activity()
                if idle > self.args.idle_timeout and not self.has_work():
                    log("idle for %ds (limit %ds) — releasing the allocation" % (idle, self.args.idle_timeout))
                    self.send({"type": "shutting_down", "reason": "idle"})
                    self.shutdown()
                    return

    # ── reverse transport ─────────────────────────────────────────────────────
    #
    # Where a compute node accepts no inbound connection — its sshd refusing even
    # the key the login node accepts, firewalld dropping every other port — the
    # allocation has to dial OUT. One `ssh -R` to the relay host (normally the
    # login node) maps a port there onto our listening port here, and the hub
    # forwards to that.
    #
    # The runner owns the tunnel rather than the job script, for one reason: the
    # allocated port and endpoint-<host>.json must never disagree. Whoever holds
    # the tunnel is the only one who knows the port, so it is also the one that
    # publishes it, and a reopened tunnel republishes in the same breath.

    def child_env(self, env):
        env = dict(env)
        for name, remote_port in (("AGENT_REMOTE_LLM_PROXY", self.args.relay_llm_port),
                                  ("AGENT_REMOTE_CONTROL_URL", self.args.relay_control_port)):
            local_port = self.relay_service_ports.get(remote_port)
            # Rewrite only the hub's own injected URL, never a custom endpoint.
            if local_port and env.get(name) == "http://127.0.0.1:%d" % remote_port:
                env[name] = "http://127.0.0.1:%d" % local_port
        return env

    def relay_command(self, local_port):
        cmd = [
            "ssh", "-N",
            "-o", "BatchMode=yes",
            "-o", "ExitOnForwardFailure=yes",
            "-o", "ServerAliveInterval=15",
            "-o", "ServerAliveCountMax=3",
            "-o", "TCPKeepAlive=yes",
            # Nodes are drawn from a pool and a renewal happens unattended, so
            # first contact cannot prompt. Kept out of ~/.ssh/known_hosts.
            "-o", "StrictHostKeyChecking=accept-new",
            "-o", "UserKnownHostsFile=%s" % os.path.expanduser(self.args.relay_known_hosts),
        ]
        if self.args.relay_identity:
            cmd += ["-i", os.path.expanduser(self.args.relay_identity)]
        # The hub cannot reach this node either, so its services arrive in two
        # legs: the hub publishes each on the relay host's loopback, and these
        # carry them to allocation-specific local ports. child_env translates
        # the injected URLs; another runner on this node cannot steal them.
        for port in (self.args.relay_llm_port, self.args.relay_control_port):
            if port:
                cmd += ["-L", "127.0.0.1:%d:127.0.0.1:%d" % (self.relay_service_ports[port], port)]
        # Pin the listener to the IPv4 loopback the hub connects to. An
        # implicit localhost bind can succeed on IPv6 alone when another
        # listener occupies the allocated port on IPv4.
        cmd += ["-R", "127.0.0.1:0:127.0.0.1:%d" % local_port, self.args.relay_host]
        return cmd

    def open_relay(self, local_port, timeout=60):
        """
        Start the tunnel and return the port sshd allocated on the relay host.

        `-R 127.0.0.1:0:` makes sshd pick a free port and announce it on one line; parsing
        that is what lets several allocations (and several users) coexist without
        a hardcoded port that collides.
        """
        try:
            proc = subprocess.Popen(
                self.relay_command(local_port),
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                universal_newlines=True,
            )
        except OSError as e:
            log("cannot start the relay tunnel: %s" % e)
            return 0
        self.relay_proc = proc
        deadline = time.time() + timeout
        while time.time() < deadline:
            line = proc.stdout.readline()
            if not line:
                break
            line = line.rstrip()
            log("relay: %s" % line)
            if line.startswith("Allocated port "):
                try:
                    port = int(line.split()[2])
                except (IndexError, ValueError):
                    continue
                log("relay up: %s:%d -> %s:%d" % (self.args.relay_host, port, self.node, local_port))
                return port
        log("relay tunnel to %s produced no port" % self.args.relay_host)
        return 0

    def relay_loop(self, local_port):
        """
        Keep the tunnel up for as long as the allocation lives.

        It is the session's only route: an allocation that outlives its tunnel
        looks exactly like a hung agent from the phone. Draining ssh's output here
        also stops it blocking on a full pipe.
        """
        first = True
        while not self.stop_event.is_set():
            if not first:
                port = self.open_relay(local_port)
                if port:
                    if port != self.relay_port:
                        self.relay_port = port
                        self.write_endpoint(local_port)
                else:
                    if self.stop_event.wait(5):
                        return
                    continue
            first = False
            proc = self.relay_proc
            if proc is None:
                return
            try:
                for line in proc.stdout:
                    log("relay: %s" % line.rstrip())
            except (OSError, ValueError):
                pass
            proc.wait()
            if self.stop_event.is_set():
                return
            log("relay tunnel to %s closed (exit %s); reopening in 5s"
                % (self.args.relay_host, proc.returncode))
            if self.stop_event.wait(5):
                return

    def close_relay(self):
        proc = self.relay_proc
        self.relay_proc = None
        if proc is None or proc.poll() is not None:
            return
        try:
            proc.terminate()
        except OSError:
            pass

    def runtime_metadata(self):
        return {key: value for key, value in (
            ("runtimeId", getattr(self.args, "runtime_id", "")),
            ("generation", getattr(self.args, "generation", "")),
            ("ownerPid", getattr(self.args, "owner_pid", 0)),
        ) if value}

    def write_endpoint(self, port):
        """
        Publish where we are on the shared filesystem so the hub can find us.

        Written to a temp file and renamed: the hub polls this path and must
        never read a half-written one.
        """
        path = os.path.expanduser(self.args.endpoint)
        path = os.path.abspath(path)
        if self.args.socket:
            require_private_directory(os.path.dirname(path))
        else:
            os.makedirs(os.path.dirname(path), exist_ok=True)
        payload = {
            "protocol": PROTOCOL_VERSION,
            "node": self.node,
            "port": port,
            "jobId": self.job_id,
            "pid": os.getpid(),
            "startedAt": int(time.time() * 1000),
            "expiresAt": self.expires_at,
        }
        # Reverse transport: the port on the relay host that our own outbound
        # `ssh -R` maps onto "port". The hub has no route to this node there, so
        # this — not "port" — is what it forwards to.
        if self.relay_port:
            payload["relayPort"] = self.relay_port
        payload.update(self.runtime_metadata())
        if self.args.socket:
            payload["socketPath"] = self.args.socket
        fd, tmp = tempfile.mkstemp(prefix=".endpoint-", dir=os.path.dirname(path))
        try:
            with os.fdopen(fd, "w") as f:
                json.dump(payload, f)
                f.write("\n")
                f.flush()
                os.fsync(f.fileno())
            os.replace(tmp, path)
            st = os.lstat(path)
            self.endpoint_identity = (st.st_dev, st.st_ino)
        finally:
            if os.path.exists(tmp):
                os.unlink(tmp)
        log("endpoint published at %s" % path)

    def clear_endpoint(self):
        path = os.path.expanduser(self.args.endpoint)
        try:
            with open(path) as f:
                current = json.load(f)
            # Only remove our own record — a replacement allocation may already
            # have claimed the file during a warm handover.
            st = os.lstat(path)
            if (current.get("pid") == os.getpid() and
                    (st.st_dev, st.st_ino) == self.endpoint_identity):
                os.unlink(path)
        except (OSError, ValueError):
            pass

    def shutdown(self):
        if self.stop_event.is_set():
            return
        self.stop_event.set()
        with self.sessions_lock:
            sessions = list(self.sessions.values())
            self.sessions.clear()
        terminate_all(sessions)
        self.close_relay()
        self.clear_endpoint()
        if self.socket_identity and self.args.socket:
            try:
                st = os.lstat(self.args.socket)
                if (st.st_dev, st.st_ino) == self.socket_identity:
                    os.unlink(self.args.socket)
            except OSError:
                pass


def main():
    p = argparse.ArgumentParser(description="agent-remote cluster runner")
    p.add_argument("--port", type=int, default=0, help="TCP port (0 = pick a free one)")
    p.add_argument("--socket", default="", help="private Unix socket instead of TCP (local hub runner)")
    p.add_argument("--runtime-id", default="", help="optional external runtime identity")
    p.add_argument("--generation", default="", help="optional runtime generation")
    p.add_argument("--owner-pid", type=int, default=0, help="optional runtime owner process")
    p.add_argument("--bind", default="127.0.0.1", help="bind address (loopback only; reached via ssh forwarding)")
    # The hub sends explicit argv with every `open`, so this is only ever the
    # fallback for a runner started by hand. `--atom-cli` is the name the hub has
    # always sent and stays accepted: a runner already deployed on a cluster must
    # keep working when the hub is upgraded, and an unknown flag here fails
    # argparse and takes the whole allocation down with it.
    p.add_argument("--agent-command", "--atom-cli", dest="agent_command",
                   default="pi",
                   help="path to the agent binary, when the hub does not name one")
    p.add_argument("--endpoint", default="~/.agent-remote/endpoint.json", help="where to publish node/port")
    p.add_argument("--idle-timeout", type=int, default=7200, help="seconds of inactivity before exiting (0 = never)")
    p.add_argument("--parent-pid", type=int, default=0,
                   help="end every child and exit once this process (the hub) is gone; "
                        "for a hub-local runner, which no restarted hub re-adopts (0 = never)")
    p.add_argument("--walltime-seconds", type=int, default=0, help="allocation length, for expiresAt in heartbeats")
    p.add_argument("--job-id", default="", help="Slurm job id (defaults to $SLURM_JOB_ID)")
    p.add_argument("--relay-host", default="",
                   help="reverse transport: host to dial out to (normally the login node). "
                        "Empty = the hub reaches us directly")
    p.add_argument("--relay-identity", default="",
                   help="cluster-side key for the relay hop")
    p.add_argument("--relay-known-hosts", default="~/.agent-remote/known_hosts_relay",
                   help="known_hosts file for the relay hop")
    p.add_argument("--relay-llm-port", type=int, default=0,
                   help="also forward this port from the relay host's loopback to ours "
                        "(the hub's LLM proxy)")
    p.add_argument("--relay-control-port", type=int, default=0,
                   help="also forward this port from the relay host's loopback to ours "
                        "(the hub's agent control plane)")
    args = p.parse_args()

    if args.bind not in ("127.0.0.1", "localhost", "::1"):
        log("refusing to bind %s — the runner is reached through ssh forwarding, never directly" % args.bind)
        return 2

    runner = Runner(args)

    def on_signal(signum, _frame):
        log("signal %d" % signum)
        runner.shutdown()
        sys.exit(0)

    signal.signal(signal.SIGTERM, on_signal)
    signal.signal(signal.SIGINT, on_signal)

    try:
        return runner.serve() or 0
    finally:
        runner.shutdown()


if __name__ == "__main__":
    sys.exit(main())
