#!/usr/bin/env python3
"""The smallest thing the hub will accept as an agent.

Implements docs/protocol.md §3 and nothing else, with a canned reply where a
model would go. Two uses:

  - Exercise the hub — event log, resume, the model picker, the PWA — with no
    agent, no cluster and no API key in the picture, so a failure is
    unambiguously the hub's fault.
  - Read it as the contract. Everything §3 requires is here, in one page; if
    your own CLI does what this does, it is a drop-in.

    [agents.stub]
    command = ["./scripts/stub-agent.py", "--mode", "rpc"]

    [hosts.here]
    runner = "local"
    agent  = "stub"

Not a test double for anything real: it never calls a model, and its "tools" do
not exist. `test/` has the fixtures that check behaviour.
"""
import json, sys, time, argparse

p = argparse.ArgumentParser()
p.add_argument("--mode")
p.add_argument("--model")
p.add_argument("--session")
p.add_argument("--append-system-prompt")
args, unknown = p.parse_known_args()

def emit(o):
    sys.stdout.write(json.dumps(o) + "\n")
    sys.stdout.flush()

sess = args.session or "/tmp/stub-session-%d.json" % int(time.time())
model = args.model or "stub/echo-1"

for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    try:
        msg = json.loads(line)
    except Exception:
        continue
    t, mid = msg.get("type"), msg.get("id")
    # §3.2: three commands are required. `get_state` is how the hub learns
    # where the conversation is persisted, which is what makes resume possible.
    # This synchronous stub is idle whenever it reads a command, with no
    # compaction or retries left after `agent_end`.
    if t == "get_state":
        emit({"type": "response", "id": mid, "data": {"sessionFile": sess, "model": model, "thinkingLevel": "medium", "isStreaming": False, "isCompacting": False}})
    # Optional telemetry: an echo agent has no model context to measure.
    elif t == "get_session_stats":
        emit({"type": "response", "id": mid, "success": False, "error": "Unsupported command: get_session_stats"})
    # Optional. Refusing all three of these costs the model picker and nothing
    # else — the phone offers a text field instead of a list.
    elif t == "get_available_models":
        emit({"type": "response", "id": mid, "data": {"models": [
            {"provider": "stub", "id": "echo-1", "name": "Echo 1"},
            {"provider": "stub", "id": "echo-2", "name": "Echo 2"}]}})
    elif t == "set_model":
        model = "%s/%s" % (msg.get("provider"), msg.get("modelId"))
        emit({"type": "response", "id": mid, "data": {"model": model}})
    elif t == "set_thinking_level":
        emit({"type": "response", "id": mid, "data": {"thinkingLevel": msg.get("level")}})
    elif t == "abort":
        emit({"type": "response", "id": mid, "data": {}})
    # §3.3: `agent_start`/`agent_end` bracket every turn. `agent_end` is the
    # one event with no substitute — without it a session looks permanently
    # busy and "the agent is waiting for you" is unknowable.
    elif t == "prompt":
        text = msg.get("message", "")
        emit({"type": "agent_start"})
        emit({"type": "message_start", "message": {"role": "assistant", "content": []}})
        reply = "stub agent (%s) heard: %s" % (model, text)
        # Snapshots, not deltas: every update carries the whole message so far.
        # Consumers replace rather than append, and replay collapse depends on it.
        for i in range(1, len(reply) + 1, 12):
            emit({"type": "message_update", "message": {"role": "assistant",
                  "content": [{"type": "text", "text": reply[:i]}]}})
            time.sleep(0.05)
        emit({"type": "message_end", "message": {"role": "assistant",
              "content": [{"type": "text", "text": reply}]}})
        emit({"type": "agent_end"})
        if mid:
            emit({"type": "response", "id": mid, "data": {}})
