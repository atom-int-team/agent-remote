#!/usr/bin/env python3
"""
agent-remote — make `codex` speak the hub's agent protocol.

Deployed to the cluster at ~/.agent-remote/bin/codex-rpc-shim.py by
scripts/deploy-cluster.sh. The hub spawns it exactly where it would otherwise
spawn `pi --mode rpc`: runner.py takes whatever argv the hub sends and
pipes JSONL both ways, so nothing above this file learns that codex exists.

What it has to satisfy is written down: docs/protocol.md §3 declares the hub's
coupling to its agent as a SUBSET — three commands in, eleven events out — so
that a replacement satisfying it is a drop-in. This is the first such
replacement, and the declaration is what made it small.

The one event here that Pi never sends is `notice`, and it exists because
of the paragraph below: a prompt this shim cannot act on yet is a prompt the
user sees no response to, which is indistinguishable from one that was lost.

  hub  ──prompt/abort/get_state──►  this shim  ──►  codex exec [resume …] --json
       ◄──agent_start/message_*/tool_execution_*/agent_end──┘

**One process per turn.** `codex exec` runs a single turn and exits; there is no
persistent daemon to hold open (`codex app-server` is that, and is marked
experimental). This turns out to suit the hub rather than fight it: its whole
model is prompt → turn → idle, and a process boundary at exactly that seam means
a crashed turn cannot corrupt the next one. Continuity comes from the thread id,
not from a living process.

**Snapshots, not deltas** (§3.4). Every `message_update` must carry the whole
message so far, because `collapseReplay` and `projection.ts` both drop a
snapshot the next one supersedes. codex hands us whole messages, so this falls
out for free — but a future change here must not start emitting fragments.

**Argument order is not guesswork.** `-s`/`-m` belong to `exec`, before the
`resume` subcommand; passing them after it fails with "unexpected argument".
Verified against codex on the cluster, 2026-08-19.
"""

import argparse
import json
import os
import re
import signal
import subprocess
import sys
import threading
import importlib.util
import urllib.request
from datetime import datetime
from pathlib import Path

_catalog_spec = importlib.util.spec_from_file_location("model_catalog", str(Path(__file__).with_name("model-catalog.py")))
_catalog_module = importlib.util.module_from_spec(_catalog_spec)
_catalog_spec.loader.exec_module(_catalog_module)

try:
    import queue
except ImportError:  # pragma: no cover - python 2 is not supported, but be loud
    sys.stderr.write("codex-rpc-shim needs python3\n")
    raise

# The hub's own probe id (session-registry.ts). A `response` carrying it is
# swallowed rather than shown, and whatever `data.sessionFile` holds is handed
# back on the next spawn. We answer it unsolicited too — see report_thread().
STATE_PROBE_ID = "agent-remote:get_state"

# Every command codex runs through `bash -lc` on this cluster prints this before
# its real output. It is noise in every single tool row, and stripping it here
# is cheaper than teaching four renderers to ignore it.
LOCALE_NOISE = re.compile(r"^.*warning: setlocale: .*$\n?", re.MULTILINE)

# Enough of a failed turn's stderr to diagnose it, not enough to flood a phone.
STDERR_TAIL_CHARS = 2000

# How long a turn waits, after codex has exited, for a line still in the pipe.
# Short: by the time the process is gone its events are through, and this is
# the last thing standing between the answer and the turn being declared over.
STDOUT_GRACE_SECONDS = 2

# The same for stderr, and only ever paid by a turn that FAILED — that is the
# only turn whose stderr is read, and a diagnosis is worth a short wait.
STDERR_GRACE_SECONDS = 5

# Per lost prompt, when reporting a queue that will never be run.
QUEUED_ECHO_CHARS = 120

# Codex 0.148 `model_reasoning_effort` values. `off` is a Pi level, not
# a Codex config value, so the hub does not offer it for Codex sessions.
REASONING_LEVELS = ("minimal", "low", "medium", "high", "xhigh", "max", "ultra")
OUTPUT_LOCK = threading.Lock()


def emit(obj):
    """One JSON object, one LF, flushed. runner.py frames on LF and nothing else."""
    with OUTPUT_LOCK:
        sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
        sys.stdout.flush()


def clean(text):
    return LOCALE_NOISE.sub("", text or "").strip()


def elide(text, limit=QUEUED_ECHO_CHARS):
    """Enough of a lost prompt to recognise it, not enough to fill the screen."""
    text = " ".join((text or "").split())
    return text if len(text) <= limit else text[:limit - 1] + "\u2026"


def assistant_message(blocks):
    """§3.4: content is an array of parts, and consumers replace rather than append."""
    return {"role": "assistant", "content": blocks}


class ContextReader:
    """Incremental, local-only usage reader. Called only on the stats worker."""

    def __init__(self, root=None):
        self.root = Path(root) if root is not None else Path(os.environ.get("CODEX_HOME", str(Path.home() / ".codex"))) / "sessions"
        self.thread = None
        self.path = None
        self.identity = None
        self.offset = 0
        self.mtime = None
        self.model = None
        self.usage = {"tokens": None, "state": "waiting"}

    def read(self, thread, selected_model=""):
        if thread != self.thread:
            self.thread, self.path, self.identity = thread, None, None
            self.offset, self.model = 0, None
            self.usage = {"tokens": None, "state": "waiting"}
        if not thread:
            return {"tokens": None, "state": "waiting"}
        try:
            if self.path is None or not self.path.exists():
                # Do not turn a thread id into a glob or a path supplied by the peer.
                self.path = next((p for p in self.root.rglob("rollout-*.jsonl") if p.name.endswith("-" + thread + ".jsonl")), None)
            if self.path is None:
                return {"tokens": None, "state": "waiting"}
            with self.path.open("rb") as stream:
                stat = os.fstat(stream.fileno())
                identity = (stat.st_dev, stat.st_ino)
                if identity != self.identity or stat.st_size < self.offset or (stat.st_size == self.offset and self.mtime != stat.st_mtime_ns):
                    self.offset, self.model = 0, None
                    self.usage = {"tokens": None, "state": "waiting"}
                self.identity, self.mtime = identity, stat.st_mtime_ns
                stream.seek(self.offset)
                # Take a finite snapshot even while Codex keeps appending output.
                while stream.tell() < stat.st_size:
                    line = stream.readline(stat.st_size - stream.tell())
                    if not line or not line.endswith(b"\n"):
                        # The writer can be halfway through a JSON object. Re-read
                        # that line next time instead of consuming a broken record.
                        break
                    self.offset = stream.tell()
                    try:
                        record = json.loads(line)
                    except (ValueError, UnicodeDecodeError):
                        continue
                    self.consume(record)
        except OSError:
            return {"tokens": None, "state": "waiting"}
        if selected_model and self.model != selected_model:
            return {"tokens": None, "state": "waiting", "model": "openai/" + selected_model}
        return dict(self.usage)

    def consume(self, record):
        if not isinstance(record, dict):
            return
        payload = record.get("payload")
        if not isinstance(payload, dict):
            return
        kind = record.get("type")
        if kind == "turn_context":
            model = payload.get("model")
            if isinstance(model, str) and model != self.model:
                self.model = model
                self.usage = {"tokens": None, "state": "waiting", "model": "openai/" + model}
        if kind == "compacted" or (kind == "event_msg" and payload.get("type") in ("context_compacted", "compaction_start", "compaction_end")):
            self.usage = {"tokens": None, "state": "compacting", **({"model": "openai/" + self.model} if self.model else {})}
        if kind != "event_msg" or payload.get("type") != "token_count":
            return
        info = payload.get("info")
        if not isinstance(info, dict) or not isinstance(info.get("last_token_usage"), dict):
            return
        tokens = info["last_token_usage"].get("total_tokens")
        limit = info.get("model_context_window")
        # Require an associated model; an unlabelled count cannot safely survive
        # selection changes. Never sum cache/reasoning fields into total_tokens.
        if not self.model or type(tokens) is not int or tokens < 0:
            return
        if limit is not None and (type(limit) is not int or limit <= 0):
            return
        self.usage = {"model": "openai/" + self.model, "tokens": None, "state": "waiting"}
        if limit is not None:
            self.usage.update(tokens=tokens, contextWindow=limit, state="ready")
        for key, source in (("lastRequest", "last_token_usage"), ("sessionUsage", "total_token_usage")):
            counts = info.get(source)
            if isinstance(counts, dict):
                self.usage[key] = {"inputTokens": counts.get("input_tokens"),
                                   "cachedInputTokens": counts.get("cached_input_tokens"),
                                   "outputTokens": counts.get("output_tokens")}
        try:
            self.usage["updatedAt"] = int(datetime.fromisoformat(record["timestamp"].replace("Z", "+00:00")).timestamp() * 1000)
        except (KeyError, ValueError, TypeError, AttributeError, OverflowError):
            pass


class Shim(object):
    def __init__(self, args):
        self.args = args
        self.thread_id = args.thread or None
        # Mutable, unlike the rest of argv: the hub can switch it mid-session
        # (set_model). One codex process per TURN is what makes that trivial —
        # the next turn is a fresh `codex exec` and simply gets a different -m.
        self.model = args.model or ""
        self.reasoning = args.reasoning or ""
        self.catalog_data = {"models": []}
        self.catalog_lock = threading.Lock()
        self.catalog_threads = []
        self.active_model = None
        self.active_reasoning = None
        self.reported_thread = None
        self.prompts = queue.Queue()
        self.proc = None
        self.proc_lock = threading.Lock()
        # A turn owns the shim from before `codex exec` is spawned until after it
        # is reaped. `proc` alone is not that window: it is None while the child
        # is being built, and a prompt landing in that gap is queued behind a
        # turn exactly as much as one landing a second later.
        self.turn_active = False
        self.aborts = 0
        # Set the moment a turn is declared over, so the stdout pump — which
        # may outlive it, holding a pipe some codex helper never closed — knows
        # to stop emitting. Replaced per turn.
        self.turn_closed = threading.Event()
        self.stopping = False
        self.title_checked = False
        self.cancel_before_spawn = False
        self.context_reader = ContextReader()
        self.stats_requests = queue.Queue()
        self.stats_worker = None

    # ── hub → shim ────────────────────────────────────────────────────────────

    def read_commands(self):
        """
        Runs on its own thread so an abort can land while a turn is streaming.

        Anything unrecognised is ignored rather than rejected: the hub is
        allowed to grow a vocabulary this shim predates.
        """
        for line in sys.stdin:
            line = line.strip()
            if not line:
                continue
            try:
                msg = json.loads(line)
            except ValueError:
                continue
            kind = msg.get("type")
            if kind == "prompt":
                text = (msg.get("message") or "").strip()
                # `streamingBehavior: steer` means "also do this" mid-answer.
                # codex exec cannot steer a turn in flight, so the honest
                # approximation is to run it as the very next turn rather than
                # drop it — the queue below preserves order.
                if text:
                    self.prompts.put(text)
                    self.note_queued()
            elif kind == "abort":
                self.abort()
            elif kind == "get_state":
                data = {
                    "sessionFile": self.thread_id or "",
                    "model": self.model_object(),
                    "atomicModelSelection": True,
                    "isStreaming": self.turn_active,
                    "activeModel": self.active_model if self.turn_active else None,
                    "activeThinkingLevel": self.active_reasoning if self.turn_active else None,
                }
                if self.reasoning:
                    data["thinkingLevel"] = self.reasoning
                emit({
                    "type": "response",
                    "id": msg.get("id"),
                    "success": True,
                    "data": data,
                })
            elif kind == "get_available_models":
                # Discovery must never delay abort/prompt handling.
                worker = threading.Thread(target=self.list_models, args=(msg,), daemon=True)
                self.catalog_threads = [thread for thread in self.catalog_threads if thread.is_alive()] + [worker]
                worker.start()
            elif kind == "get_session_stats":
                if self.stats_worker is None:
                    self.stats_worker = threading.Thread(target=self.read_stats, daemon=True)
                    self.stats_worker.start()
                self.stats_requests.put(msg.get("id"))
            elif kind == "set_model":
                self.set_model(msg)
            elif kind == "set_thinking_level":
                self.set_reasoning(msg)

        # stdin closed: the runner is gone and so is our reason to exist.
        self.stopping = True
        self.abort()
        self.prompts.put(None)

    def read_stats(self):
        while True:
            request_id = self.stats_requests.get()
            try:
                usage = self.context_reader.read(self.thread_id, self.model)
                emit({"type": "response", "id": request_id, "success": True, "data": {"contextUsage": usage}})
            except Exception:
                # Optional telemetry must not take down prompt/abort processing.
                emit({"type": "response", "id": request_id, "success": False, "error": "Context usage could not be read"})

    def list_models(self, msg):
        with self.catalog_lock:
            self.catalog_data = _catalog_module.catalog(self.args.codex, bool(msg.get("refresh")))
            emit({"type": "response", "id": msg.get("id"), "success": True, "data": self.catalog_data})

    def model_metadata(self, model=None):
        return next((m for m in self.catalog_data["models"] if m["id"] == (model or self.model)), {})

    def checked_reasoning(self, level, model=None):
        metadata = self.model_metadata(model)
        if level == "default":
            level = metadata.get("defaultReasoning")
        levels = metadata.get("reasoningLevels", ["low", "medium", "high", "xhigh"])
        if level not in levels:
            raise ValueError("unsupported reasoning level for %s: %s" % (model or self.model, level))
        return level

    def set_model(self, msg):
        """
        Switch the model for every turn from here on.

        Takes effect on the NEXT turn, not the one in flight: `codex exec` is
        given its model on the command line and there is no way to change it
        mid-run. Saying so in the response is better than a silent no-op — the
        hub shows what comes back.
        """
        model = (msg.get("modelId") or msg.get("model") or "").strip()
        if not model:
            emit({"type": "response", "id": msg.get("id"), "success": False, "error": "set_model needs a modelId"})
            return
        try:
            reasoning = self.reasoning
            if msg.get("reasoning") is not None:
                reasoning = self.checked_reasoning(msg["reasoning"], model)
            elif self.model_metadata(model) and reasoning not in self.model_metadata(model).get("reasoningLevels", []):
                reasoning = self.model_metadata(model).get("defaultReasoning", "")
        except ValueError as error:
            emit({"type": "response", "id": msg.get("id"), "success": False, "error": str(error)})
            return
        with self.proc_lock:
            self.model, self.reasoning = model, reasoning
        emit({
            "type": "response",
            "id": msg.get("id"),
            "success": True,
            "data": self.model_object(),
        })

    def model_object(self):
        """
        What the hub reads as "the model in use", or None when none was named.

        None means codex is on whatever its own config says, which this shim
        cannot see. Reporting a guess would put a wrong model on the user's
        screen; reporting nothing leaves the phone showing the pin it knows it
        set, which is the only thing here that is actually true.
        """
        if not self.model:
            return None
        # The `provider` is what the hub rejoins into `provider/id`, and codex
        # is only ever pointed at OpenAI-shaped endpoints here.
        return {"id": self.model, "name": self.model, "provider": "openai", **self.model_metadata()}

    def set_reasoning(self, msg):
        """Apply Codex's reasoning override to every turn from here on."""
        level = (msg.get("level") or "").strip()
        try:
            level = self.checked_reasoning(level)
        except ValueError as error:
            emit({
                "type": "response",
                "id": msg.get("id"),
                "success": False,
                "error": str(error),
            })
            return
        with self.proc_lock:
            self.reasoning = level
        emit({
            "type": "response",
            "id": msg.get("id"),
            "success": True,
        })

    def note_queued(self):
        """
        Say so when a prompt cannot be acted on yet.

        A queue nobody can see is indistinguishable from a message that was
        dropped, and this one is invisible by construction: `codex exec` runs
        one turn and exits, so a message typed mid-answer waits for the next
        process instead of steering the current one the way Pi would.
        Under a long turn that wait is minutes of silence after the user's own
        words appeared on screen — which is exactly what a lost message looks
        like.
        """
        with self.proc_lock:
            busy = self.turn_active
        if not busy:
            return
        waiting = self.prompts.qsize()
        emit({
            "type": "notice",
            "level": "info",
            "text": "Queued — codex cannot change a turn already running; this goes next"
                    + ("" if waiting <= 1 else " (%d waiting)" % waiting),
        })

    def drain_queued(self):
        """
        Report prompts that will never run, and return how many there were.

        Called when the process is being killed — a walltime handover, a
        `close`, the allocation going away. Those prompts were acknowledged all
        the way back to the phone, so vanishing quietly is the one thing they
        must not do. The text goes in the notice so it can be copied back.
        """
        lost = []
        while True:
            try:
                item = self.prompts.get_nowait()
            except queue.Empty:
                break
            if item is not None:
                lost.append(item)
        if not lost:
            return 0
        emit({
            "type": "notice",
            "level": "error",
            "text": "%d queued message(s) were never run — the agent was stopped first: %s"
                    % (len(lost), " / ".join(elide(p) for p in lost)),
        })
        return len(lost)

    def on_terminate(self, signum, _frame):
        """
        Say what is being lost, then die exactly as we would have.

        Restoring the default disposition and re-raising, rather than exiting
        from the handler: a SystemExit here would unwind through run_turn's
        `finally`, which waits on a codex that is being killed in the same
        signal delivery.
        """
        self.stopping = True
        self.drain_queued()
        signal.signal(signum, signal.SIG_DFL)
        os.kill(os.getpid(), signum)

    def abort(self):
        with self.proc_lock:
            proc = self.proc
            if self.turn_active and proc is None:
                self.cancel_before_spawn = True
                return
        if not proc or proc.poll() is not None:
            return
        self.aborts += 1
        # SIGINT first — codex treats it as "stop this turn" and still writes
        # the rollout. A second abort means the first was not enough.
        try:
            proc.send_signal(signal.SIGINT if self.aborts < 2 else signal.SIGKILL)
        except OSError:
            pass

    # ── the turn loop ─────────────────────────────────────────────────────────

    def run(self):
        # SIGTERM is how every planned death arrives: runner.py kills the whole
        # process group on `close`, and again when the allocation is released.
        for sig in (signal.SIGTERM, signal.SIGHUP):
            try:
                signal.signal(sig, self.on_terminate)
            except (OSError, ValueError, AttributeError):
                pass
        reader = threading.Thread(target=self.read_commands)
        reader.daemon = True
        reader.start()
        while True:
            prompt = self.prompts.get()
            # The sentinel is the ONLY stop condition. Checking `stopping` here
            # as well raced the reader thread: a prompt written just before
            # stdin closed — which is every non-interactive use, and every test
            # — was dropped on the floor with the turn never running.
            if prompt is None:
                for worker in self.catalog_threads:
                    worker.join(_catalog_module.TIMEOUT + 2)
                break
            self.aborts = 0
            self.turn_closed = threading.Event()
            with self.proc_lock:
                self.cancel_before_spawn = False
                self.turn_active = True
            try:
                self.run_turn(prompt)
            finally:
                with self.proc_lock:
                    self.turn_active = False
        return 0

    def build_argv(self, prompt):
        # The phone deliberately allows an arbitrary/optional cwd. `codex exec`
        # otherwise refuses a perfectly valid home or scratch directory merely
        # because it is not inside a Git checkout, which made a fresh session
        # host-dependent (and failed on site-b's default ~/ during live rollout).
        argv = [self.args.codex, "exec", "--skip-git-repo-check", "-s", self.args.sandbox]
        if self.model:
            argv += ["-m", self.model]
        if self.reasoning:
            argv += ["-c", 'model_reasoning_effort="%s"' % self.reasoning]
        argv.append("--json")
        # Flags belong to `exec`; the subcommand and its positionals come last.
        if self.thread_id:
            argv += ["resume", self.thread_id]
        argv.append(prompt)
        return argv

    def title_prompt(self, prompt):
        """Optional metadata work inside the existing turn, using its own model/auth.

        A failed/legacy control connection leaves the user's prompt untouched.
        Never hold the model/abort lock across this bounded HTTP request.
        """
        if self.title_checked:
            return prompt
        self.title_checked = True
        url = os.environ.get("AGENT_REMOTE_CONTROL_URL")
        token = os.environ.get("AGENT_REMOTE_CONTROL_TOKEN")
        if not url or not token:
            return prompt
        try:
            request = urllib.request.Request(
                url.rstrip("/") + "/control",
                data=json.dumps({"op": "session_hello", "version": "2026-09-17.1"}).encode(),
                headers={"Authorization": "Bearer " + token, "Content-Type": "application/json"},
            )
            with urllib.request.urlopen(request, timeout=2) as response:
                if json.load(response).get("needsTitle") is not True:
                    return prompt
        except Exception:
            return prompt
        # Credentials are referenced by environment name, never put in a prompt.
        return prompt + '''

[agent-remote session metadata]
Once the user's task is clear, optionally name this session during this turn.
Choose a specific 4–8 word title (at most 60 characters) in the user's language;
preserve distinguishing project/scientific names and describe the task, not a
claimed result. Use your shell tool to run the following, replacing the title
string. This only updates your own session's label. Existing explicit names are
protected. If unavailable or refused, skip it; do not retry or delay the work.
python3 - <<'AGENT_REMOTE_TITLE'
import json, os, urllib.request
data = json.dumps({"op": "session_set_title", "title": "YOUR CONCISE TITLE"}).encode()
req = urllib.request.Request(os.environ["AGENT_REMOTE_CONTROL_URL"].rstrip("/") + "/control", data=data,
    headers={"Authorization": "Bearer " + os.environ["AGENT_REMOTE_CONTROL_TOKEN"], "Content-Type": "application/json"})
with urllib.request.urlopen(req, timeout=5) as response:
    print(response.read().decode())
AGENT_REMOTE_TITLE
[/agent-remote session metadata]'''

    def run_turn(self, prompt):
        prompt = self.title_prompt(prompt)
        # agent_end is the single most load-bearing event in the protocol — it
        # is the ONLY signal a turn ended. Every exit path below must reach it,
        # or the session looks permanently busy forever after.
        emit({"type": "agent_start"})
        try:
            with self.proc_lock:
                if self.cancel_before_spawn:
                    emit({"type": "agent_end"})
                    return
                self.active_model, self.active_reasoning = self.model, self.reasoning
                argv = self.build_argv(prompt)
                proc = subprocess.Popen(
                    argv,
                    stdin=subprocess.DEVNULL,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    universal_newlines=True,
                    bufsize=1,
                )
                self.proc = proc
        except OSError as err:
            emit({"type": "extension_error", "error": "cannot run %s: %s" % (self.args.codex, err)})
            emit({"type": "agent_end"})
            return

        # Drained on a thread: a turn that writes a lot to stderr would
        # otherwise fill the pipe and deadlock against our stdout read.
        errors = []
        drain = threading.Thread(target=lambda: errors.append(self.read_stderr(proc)))
        drain.daemon = True
        drain.start()

        # Codex's own output is drained on a thread too, because the turn ends
        # when the PROCESS ends — not when its stdout happens to close.
        #
        # `codex exec` leaves helpers behind (a sandbox, an MCP server) that
        # inherited its stdout, so the write end of that pipe can outlive the
        # process by minutes. Reading it to EOF on this thread handed the
        # decision "is the turn over?" to whichever grandchild held the pipe
        # last: codex exited, the answer was already on the phone, and the shim
        # sat in the read loop with agent_end unsent. Downstream that is total:
        # the hub queues every later prompt behind a turn it believes is still
        # running, and Stop does nothing because there is no process left to
        # signal. One live session spent four minutes like that before anyone
        # worked out the answer had already arrived.
        pump = threading.Thread(target=self.pump_stdout, args=(proc,))
        pump.daemon = True
        pump.start()

        try:
            code = proc.wait()
            # The process is gone; anything still in the pipe is a line that was
            # in flight as it exited. Give the pump a moment to finish it, and
            # then stop waiting on it: a pipe a grandchild is holding open may
            # not close for minutes, and the turn is over either way.
            pump.join(timeout=STDOUT_GRACE_SECONDS)
            # A turn that succeeded never reads this, so a stderr pipe some
            # helper is still holding must not delay the answer's own turn.
            if code != 0 and not self.aborts:
                drain.join(timeout=STDERR_GRACE_SECONDS)
        finally:
            # Before agent_end, so a line that arrives in the gap cannot be
            # emitted after the turn it belongs to has been declared over.
            self.turn_closed.set()
            # The pipes belong to the threads reading them, and each closes its
            # own on the way out. Closing them from here instead deadlocks
            # against a blocked reader — the close waits for the read lock, the
            # read waits for the pipe, and agent_end is never reached: exactly
            # the failure this whole restructuring is here to remove.
            with self.proc_lock:
                self.proc = None

        if code != 0 and not self.aborts:
            tail = clean("".join(errors))[-STDERR_TAIL_CHARS:]
            emit({"type": "extension_error", "error": "codex exited %d%s" % (code, ": " + tail if tail else "")})
        emit({"type": "agent_end"})

    @staticmethod
    def read_stderr(proc):
        """Drain stderr and close it, on the thread that owns it."""
        try:
            return proc.stderr.read()
        except (OSError, ValueError):
            return ""
        finally:
            try:
                proc.stderr.close()
            except (OSError, ValueError):
                pass

    def pump_stdout(self, proc):
        """
        Forward codex's events until the pipe ends or the turn is declared over.

        Runs on its own thread, so nothing here may decide when a turn ends —
        that is `proc.wait()`'s job. Once the turn is closed this stops
        emitting: a straggler from a pipe some helper is still holding would
        otherwise arrive after agent_end and read, on the phone, as a second
        answer to a question nobody asked.
        """
        try:
            for line in proc.stdout:
                if self.turn_closed.is_set():
                    break
                self.on_codex_line(line)
        except (ValueError, OSError):
            # The pipe was closed under us — the ordinary end of a killed turn.
            pass
        finally:
            try:
                proc.stdout.close()
            except (OSError, ValueError):
                pass

    # ── codex → hub ───────────────────────────────────────────────────────────

    def on_codex_line(self, line):
        line = line.strip()
        if not line:
            return
        try:
            event = json.loads(line)
        except ValueError:
            # codex prints the odd human-readable line to stdout; it is not an
            # event and must not reach the transcript as one.
            return

        kind = event.get("type")
        if kind == "thread.started":
            self.remember_thread(event.get("thread_id"))
        elif kind in ("item.started", "item.updated", "item.completed"):
            self.on_item(event.get("item") or {}, kind.split(".", 1)[1])
        elif kind == "error":
            emit({"type": "extension_error", "error": str(event.get("message") or event)})
        # turn.started / turn.completed are deliberately ignored: agent_start and
        # agent_end bracket the PROCESS, which is the turn, and emitting both
        # would report two turns for one.

    def remember_thread(self, thread_id):
        if not thread_id:
            return
        self.thread_id = thread_id
        self.report_thread()

    def report_thread(self):
        """
        Tell the hub which conversation this session is, unasked.

        The hub probes with get_state once, right after the child opens — which
        for codex is before any turn has run and therefore before a thread
        exists. Its handler keys on the id, not on having asked, and swallows
        the reply, so answering late works and stays out of the transcript.

        What it stores comes back as `--thread` on the next spawn, which is what
        makes a walltime handover — or a hub restart — resume the conversation
        rather than start a blank one.
        """
        if self.thread_id == self.reported_thread:
            return
        self.reported_thread = self.thread_id
        emit({"type": "response", "id": STATE_PROBE_ID, "data": {"sessionFile": self.thread_id}})

    def on_item(self, item, phase):
        kind = item.get("type")
        item_id = str(item.get("id") or "item")

        if kind == "agent_message":
            if phase == "completed":
                self.emit_message([{"type": "text", "text": item.get("text") or ""}])
            return

        if kind == "reasoning":
            if phase == "completed":
                text = item.get("text")
                if not text:
                    # Some builds carry a list of summary strings instead.
                    summary = item.get("summary") or []
                    text = "\n".join(s for s in summary if isinstance(s, str))
                if text:
                    self.emit_message([{"type": "thinking", "thinking": text}])
            return

        if kind == "error":
            emit({"type": "extension_error", "error": str(item.get("message") or item)})
            return

        # Everything else is work with a beginning and an end: shell commands,
        # file edits, MCP calls, web search. Rendering an unknown kind as a tool
        # row is right rather than lossy — the name is the item type, so a codex
        # feature this shim has never heard of still shows up as something that
        # happened, instead of vanishing.
        name = "shell" if kind == "command_execution" else str(kind or "tool")
        if phase == "started":
            emit({
                "type": "tool_execution_start",
                "toolCallId": item_id,
                "toolName": name,
                "args": self.item_args(item, kind),
            })
        elif phase == "updated":
            emit({
                "type": "tool_execution_update",
                "toolCallId": item_id,
                "partialResult": {"content": [{"type": "text", "text": clean(item.get("aggregated_output"))}]},
            })
        else:
            exit_code = item.get("exit_code")
            emit({
                "type": "tool_execution_end",
                "toolCallId": item_id,
                "toolName": name,
                "result": {
                    "content": [{"type": "text", "text": clean(item.get("aggregated_output")) or self.item_fallback(item)}],
                    "details": {"exitCode": exit_code, "itemType": kind},
                },
                # §3.4: errors are a sibling flag, never a marker inside content.
                "isError": exit_code not in (0, None),
            })

    @staticmethod
    def item_args(item, kind):
        if kind == "command_execution":
            return {"command": item.get("command") or ""}
        # Keep it small: this is the one line shown before the row is expanded.
        return {k: v for k, v in item.items() if k not in ("id", "type", "aggregated_output") and isinstance(v, (str, int, float, bool))}

    @staticmethod
    def item_fallback(item):
        trimmed = {k: v for k, v in item.items() if k not in ("id", "aggregated_output")}
        return json.dumps(trimmed, ensure_ascii=False)[:500]

    def emit_message(self, blocks):
        message = assistant_message(blocks)
        emit({"type": "message_start", "message": {"role": "assistant", "content": []}})
        emit({"type": "message_end", "message": message})


def main():
    parser = argparse.ArgumentParser(description="Speak the agent-remote hub protocol on top of codex.")
    parser.add_argument("--codex", default=os.path.expanduser("~/.local/bin/codex"), help="path to the codex binary")
    parser.add_argument("--thread", default="", help="resume this codex thread instead of starting a new one")
    parser.add_argument("--sandbox", default="workspace-write", help="codex -s sandbox mode")
    parser.add_argument("--model", default="", help="codex -m model")
    parser.add_argument("--reasoning", choices=REASONING_LEVELS, default="", help="codex model_reasoning_effort")
    args = parser.parse_args()
    args.codex = os.path.expanduser(args.codex)

    try:
        return Shim(args).run()
    except KeyboardInterrupt:
        return 0


if __name__ == "__main__":
    sys.exit(main())
