#!/usr/bin/env python3
"""Discover Codex models without starting a conversation.

The cache is private to the execution account, host, Codex home and auth-file
identity. Only normalized model metadata is written; credentials never leave
Codex. A failed refresh retains the last successful catalog and its timestamp.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import queue
import socket
import subprocess
import threading
import time

TTL = 300
TIMEOUT = 12
LEVELS = ("off", "minimal", "low", "medium", "high", "xhigh", "max", "ultra")


def friendly_name(value):
    import re
    return re.sub(r"^(GPT-\d+(?:\.\d+)?)-", r"\1 ", value, flags=re.I)


def normalize(raw):
    if not isinstance(raw, dict):
        return None
    if raw.get("hidden") or raw.get("visibility", "list") != "list":
        return None
    model = raw.get("model") or raw.get("slug") or raw.get("id")
    if not isinstance(model, str) or not model:
        return None
    efforts = raw.get("supportedReasoningEfforts", raw.get("supported_reasoning_levels", []))
    descriptions = {e.get("reasoningEffort", e.get("effort")): e.get("description", "")
                    for e in efforts if isinstance(e, dict)}
    levels = [level for level in LEVELS if level in descriptions]
    return {
        "id": model, "provider": "openai",
        "description": raw.get("description"), "isDefault": raw.get("isDefault") is True,
        "name": friendly_name(raw.get("displayName") or raw.get("display_name") or model),
        "reasoning": bool(levels), "reasoningLevels": levels,
        "reasoningDescriptions": {k: descriptions[k] for k in levels},
        "defaultReasoning": raw.get("defaultReasoningEffort", raw.get("default_reasoning_level")),
        "contextWindow": raw.get("contextWindow", raw.get("context_window")),
        "input": raw.get("inputModalities", raw.get("input_modalities", ["text", "image"])),
    }


def discover(codex):
    command = [os.path.expanduser(codex), "app-server"]
    job = os.environ.get("SLURM_JOB_ID", "")
    node = os.environ.get("SLURMD_NODENAME")
    if job.isdigit() and node and not (os.environ.get("SLURM_STEP_ID") or os.environ.get("SLURM_STEPID")):
        # A batch runner has an allocation but no step. Ask Slurm to start
        # the guarded CLI on this node, sharing the runner's existing CPUs.
        command = ["srun", "--jobid=" + job, "--overlap",
                   "-N1", "-n1", "-c1", "--nodelist=" + node] + command
    proc = subprocess.Popen(command, stdin=subprocess.PIPE,
                            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                            universal_newlines=True, start_new_session=True)
    responses = queue.Queue()
    def read():
        for line in proc.stdout:
            try:
                responses.put(json.loads(line))
            except ValueError:
                pass
        responses.put(None)
    threading.Thread(target=read, daemon=True).start()
    deadline = time.monotonic() + TIMEOUT
    sequence = 0
    def send(method, params=None, request=True):
        nonlocal sequence
        sequence += 1
        message = {"method": method}
        if params is not None:
            message["params"] = params
        if request:
            message["id"] = sequence
        proc.stdin.write(json.dumps(message) + "\n")
        proc.stdin.flush()
        if not request:
            return
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError("Codex model discovery timed out")
            try:
                response = responses.get(timeout=remaining)
            except queue.Empty:
                raise TimeoutError("Codex model discovery timed out")
            if response is None:
                raise RuntimeError("Codex model discovery exited before answering")
            if response.get("id") != sequence:
                continue
            if "error" in response:
                raise RuntimeError("Codex rejected model discovery")
            return response.get("result", {})
    try:
        initialized = send("initialize", {"clientInfo": {"name": "agent-remote-catalog", "version": "1.0.0"}})
        reported_home = initialized.get("codexHome")
        # A launcher can select a private home inside the child process.
        home = configured_home()
        if isinstance(reported_home, str) and Path(reported_home).is_absolute():
            home = Path(reported_home)
        send("initialized", request=False)
        models, cursors = {}, set()
        cursor = None
        while True:
            page = send("model/list", {"limit": 100, "includeHidden": False, "cursor": cursor})
            if not isinstance(page.get("data"), list):
                raise RuntimeError("Codex returned an invalid model catalog")
            for raw in page["data"]:
                model = normalize(raw)
                if model:
                    models[model["id"]] = model
            cursor = page.get("nextCursor")
            if not cursor:
                break
            if cursor in cursors:
                raise RuntimeError("Codex repeated a model catalog page")
            cursors.add(cursor)
        return list(models.values()), home
    finally:
        import signal
        try:
            proc.stdin.close()
        except BrokenPipeError:
            pass
        try:
            proc.wait(timeout=1)
        except subprocess.TimeoutExpired:
            try:
                os.killpg(proc.pid, signal.SIGTERM)
                proc.wait(timeout=1)
            except subprocess.TimeoutExpired:
                os.killpg(proc.pid, signal.SIGKILL)
                proc.wait()
            except ProcessLookupError:
                proc.wait()
        proc.stdout.close()


def read_json(path):
    try:
        result = json.loads(path.read_text())
        return result if isinstance(result, dict) else {}
    except (OSError, ValueError):
        return {}


def configured_home():
    return Path(os.environ.get("CODEX_HOME", str(Path.home() / ".codex"))).resolve()


def home_identity(codex_home):
    # Hashing file contents handles account replacement even with preserved mtimes.
    auth = codex_home / "auth.json"
    try:
        auth_bytes = auth.read_bytes()
        try:
            credentials = json.loads(auth_bytes)
            account = (credentials.get("tokens") or {}).get("account_id") or credentials.get("account_id")
        except (ValueError, AttributeError):
            account = None
        # Refreshing an OAuth token must not discard the same account's cache.
        identity = hashlib.sha256(str(account).encode() if account else auth_bytes).hexdigest()
    except OSError:
        identity = "no-auth-file"
    try:
        config_identity = hashlib.sha256((codex_home / "config.toml").read_bytes()).hexdigest()
    except OSError:
        config_identity = "no-config-file"
    return [str(codex_home), identity, config_identity]


def catalog(codex, refresh=False, cache_dir=None):
    scope = json.dumps([socket.gethostname(), home_identity(configured_home()), codex,
                        os.getcwd(), os.environ.get("OPENAI_API_KEY", ""),
                        os.environ.get("SLURMD_NODENAME"), os.environ.get("CODEX_CLUSTER_BASE_HOME")])
    key = hashlib.sha256(scope.encode()).hexdigest()[:24]
    path = (Path(cache_dir) if cache_dir else Path.home() / ".agent-remote" / "model-catalogs") / (key + ".json")
    cached = read_json(path)
    # A wrapper's credentials/configuration can change independently of its parent's.
    saved_home = cached.get("codexHome")
    if not isinstance(saved_home, str) or cached.get("homeIdentity") != home_identity(Path(saved_home)):
        cached = {}
    now = int(time.time() * 1000)
    if not refresh and isinstance(cached.get("models"), list) and now - cached.get("fetchedAt", 0) < TTL * 1000:
        return {"models": cached["models"], "catalog": {"source": "cache", "fetchedAt": cached["fetchedAt"], "stale": False}}
    try:
        models, codex_home = discover(codex)
        # App-server omits context size; enrich only matching IDs from its own cache.
        native = read_json(codex_home / "models_cache.json")
        extras = {m.get("slug"): m for m in native.get("models", []) if isinstance(m, dict)}
        for model in models:
            window = model.get("contextWindow")
            if type(window) is not int or window <= 0:
                window = extras.get(model["id"], {}).get("context_window")
                model["contextWindow"] = window if type(window) is int and window > 0 else None
        path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        temporary = path.with_suffix(".%s.tmp" % os.getpid())
        try:
            with os.fdopen(os.open(str(temporary), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w") as f:
                json.dump({"models": models, "fetchedAt": now, "codexHome": str(codex_home),
                           "homeIdentity": home_identity(codex_home)}, f)
            os.replace(str(temporary), str(path))
        finally:
            if temporary.exists():
                temporary.unlink()
        return {"models": models, "catalog": {"source": "live", "fetchedAt": now, "stale": False}}
    except (OSError, RuntimeError, TimeoutError) as error:
        return {"models": cached.get("models", []), "catalog": {
            "source": "cache" if cached else "unavailable", "fetchedAt": cached.get("fetchedAt"),
            "stale": True, "detail": str(error) if not isinstance(error, OSError) else "Codex model discovery is unavailable"}}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--codex", default=os.environ.get("AGENT_REMOTE_CODEX", str(Path.home() / ".local/bin/codex")))
    parser.add_argument("--refresh", action="store_true")
    parser.add_argument("--cache-dir", help="Directory for normalized catalog metadata")
    args = parser.parse_args()
    print(json.dumps(catalog(args.codex, args.refresh, args.cache_dir)))
