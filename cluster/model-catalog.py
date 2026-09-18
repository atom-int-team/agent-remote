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
        "name": friendly_name(raw.get("displayName") or raw.get("display_name") or model),
        "reasoning": bool(levels), "reasoningLevels": levels,
        "reasoningDescriptions": {k: descriptions[k] for k in levels},
        "defaultReasoning": raw.get("defaultReasoningEffort", raw.get("default_reasoning_level")),
        "contextWindow": raw.get("contextWindow", raw.get("context_window")),
        "input": raw.get("inputModalities", raw.get("input_modalities", ["text", "image"])),
    }


def discover(codex):
    proc = subprocess.Popen([os.path.expanduser(codex), "app-server"], stdin=subprocess.PIPE,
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
        send("initialize", {"clientInfo": {"name": "agent-remote-catalog", "version": "1.0.0"}})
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
        return list(models.values())
    finally:
        import signal
        try:
            os.killpg(proc.pid, signal.SIGTERM)
            proc.wait(timeout=1)
        except (ProcessLookupError, subprocess.TimeoutExpired):
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            proc.wait()
        proc.stdin.close()
        proc.stdout.close()


def read_json(path):
    try:
        return json.loads(path.read_text())
    except (OSError, ValueError):
        return {}


def catalog(codex, refresh=False, cache_dir=None):
    codex_home = Path(os.environ.get("CODEX_HOME", str(Path.home() / ".codex"))).resolve()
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
    scope = json.dumps([socket.gethostname(), str(codex_home), identity, codex,
                        os.getcwd(), config_identity, os.environ.get("OPENAI_API_KEY", "")])
    key = hashlib.sha256(scope.encode()).hexdigest()[:24]
    path = (Path(cache_dir) if cache_dir else Path.home() / ".agent-remote" / "model-catalogs") / (key + ".json")
    cached = read_json(path)
    now = int(time.time() * 1000)
    if not refresh and isinstance(cached.get("models"), list) and now - cached.get("fetchedAt", 0) < TTL * 1000:
        return {"models": cached["models"], "catalog": {"source": "cache", "fetchedAt": cached["fetchedAt"], "stale": False}}
    try:
        models = discover(codex)
        # App-server omits context size; enrich only matching IDs from its own cache.
        native = read_json(codex_home / "models_cache.json")
        extras = {m.get("slug"): m for m in native.get("models", [])}
        for model in models:
            if not model.get("contextWindow"):
                model["contextWindow"] = extras.get(model["id"], {}).get("context_window")
        path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        temporary = path.with_suffix(".%s.tmp" % os.getpid())
        try:
            with os.fdopen(os.open(str(temporary), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w") as f:
                json.dump({"models": models, "fetchedAt": now}, f)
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
