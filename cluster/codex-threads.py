#!/usr/bin/env python3
"""
agent-remote — read codex's own conversation history, on the cluster.

Deployed to ~/.agent-remote/bin/codex-threads.py by scripts/deploy-cluster.sh
and run over the ssh connection the hub already holds for `squeue`. Two jobs:

  --list            every codex thread on this machine, newest first
  --read <thread>   one thread, projected to something an agent can read
  --steps <thread>  one deferred browser step range, fetched on demand

**Why on the cluster rather than in the hub.** ~/.codex/sessions is large and
growing; a `--read` that shipped the raw rollout over ssh so the hub could parse
it would move megabytes to produce a kilobyte. Browser tail reads walk backward
and stop at whole-turn page boundaries. Parsing next to the data means the ssh
channel carries only the answer. It is also the same reason
`projection.ts` exists at all: a live transcript is mostly superseded snapshots,
and nobody downstream wants them.

**The format is not one format.** codex has changed how it records a turn, and
old threads stay on disk forever, so both shapes are live:

  older   response_item/message            role user|assistant|developer
          response_item/function_call      + response_item/function_call_output
          response_item/custom_tool_call   + .../custom_tool_call_output
  newer   event_msg/item_completed         payload.item, the same item objects
                                           `codex exec --json` streams

Anything unrecognised is skipped rather than guessed at, except tool calls,
which are named even when their shape is unfamiliar — a thread that shows "it
ran something here" is honest; one that silently omits it is not.

**Not every "user" message is the user.** codex injects environment context,
skill definitions and permission notes as user-role turns. They are the bulk of
the role by count and none of them are anything you typed, so they are filtered
by the tags they are wrapped in. Getting this wrong makes every thread appear to
begin with a wall of XML.
"""

import argparse
import base64
import binascii
import json
import os
import re
import sys
from datetime import datetime

SESSIONS_DIR = os.path.expanduser("~/.codex/sessions")

# A user-role turn that OPENS WITH A TAG is codex talking to itself, not you.
#
# Across every thread on the cluster the injected ones were exactly
# <environment_context>, <recommended_plugins> and <turn_aborted>, and no real
# prompt began with "<" at all. Matching the shape rather than listing the three
# means a tag added by a future codex is filtered without a code change — and
# the failure mode if that guess is ever wrong is one hidden prompt, against a
# wall of XML at the top of every thread if it is not filtered.
INJECTED_TAG = re.compile(r"^<[a-zA-Z_][\w-]*>")

# Prepended to the output of every command this cluster runs through `bash -lc`.
# It is on every tool row and carries nothing; the codex shim strips it for live
# turns and history deserves the same treatment.
LOCALE_NOISE = re.compile(r"^.*warning: setlocale: .*$\n?", re.MULTILINE)


def strip_noise(text):
    """
    Drop the locale warning from COMMAND OUTPUT, before anything else is joined
    onto it. Applying this to a composed row instead deletes the row: the
    warning ends up on the same line as `shell <cmd> →`, and the pattern runs to
    end-of-line.
    """
    return LOCALE_NOISE.sub("", text or "")

# History names need more context than the compact sidebar's session titles.
NAME_MAX = 160
# One line of a tool result: enough to know what happened, not to relive it.
TOOL_TEXT_MAX = 200
MESSAGE_TEXT_MAX = 4000


def one_line(text, limit):
    flat = " ".join((text or "").split())
    return flat[: limit - 1] + "…" if len(flat) > limit else flat


def clamp(text, limit):
    text = (text or "").strip()
    return text[: limit - 1] + "…" if len(text) > limit else text


def content_text(content):
    """codex content is a list of parts; only the textual ones matter here."""
    if isinstance(content, str):
        return content
    if not isinstance(content, list):
        return ""
    out = []
    for part in content:
        if not isinstance(part, dict):
            continue
        # "Text" (rollout) and "input_text"/"output_text" (API shape) are the
        # same thing spelled three ways; compare case-insensitively.
        if str(part.get("type") or "").lower() in ("input_text", "output_text", "text"):
            out.append(part.get("text") or "")
    return "\n".join(t for t in out if t)


def is_injected(text):
    return bool(INJECTED_TAG.match((text or "").lstrip()))


def iter_records(path, limit_bytes=None):
    with open(path, "r", errors="replace") as fh:
        for line in fh:
            if not line.strip():
                continue
            try:
                yield json.loads(line)
            except ValueError:
                continue


def iter_records_reverse(path, chunk_bytes=256 * 1024):
    """Yield JSONL records newest first without reading the rollout into RAM."""
    with open(path, "rb") as fh:
        position = os.fstat(fh.fileno()).st_size
        carry = b""
        while position > 0:
            size = min(chunk_bytes, position)
            position -= size
            fh.seek(position)
            parts = (fh.read(size) + carry).split(b"\n")
            carry = parts[0]
            for raw in reversed(parts[1:]):
                if not raw.strip():
                    continue
                try:
                    yield json.loads(raw.decode("utf-8", errors="replace"))
                except ValueError:
                    continue
        if carry.strip():
            try:
                yield json.loads(carry.decode("utf-8", errors="replace"))
            except ValueError:
                pass


UUID_RE = re.compile(r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$")


def thread_id_of(path):
    """
    rollout-<iso>-<uuid>.jsonl — the uuid is the thread id `resume` wants.

    Returns None when the NAME does not carry one, rather than guessing. A
    hand-renamed `rollout-fixed.jsonl` on site-b was reported as thread "fixed",
    which resumes nothing; the file itself knows its id (`session_meta`), so the
    caller falls back to reading it.
    """
    base = os.path.basename(path)
    stem = base[len("rollout-") : -len(".jsonl")] if base.startswith("rollout-") else base
    parts = stem.split("-")
    # A uuid is five dash-separated groups; the timestamp in front also contains
    # dashes, so take the LAST five rather than splitting from the left.
    if len(parts) >= 5:
        candidate = "-".join(parts[-5:])
        if UUID_RE.match(candidate):
            return candidate
    return None


def walk():
    for root, _dirs, files in os.walk(SESSIONS_DIR):
        for name in files:
            if name.startswith("rollout-") and name.endswith(".jsonl"):
                yield os.path.join(root, name)


def path_key(path):
    """A stable newest-first key that never exposes an absolute path."""
    stat = os.stat(path)
    return (int(stat.st_mtime_ns), os.path.relpath(path, SESSIONS_DIR))


def encode_cursor(key):
    raw = json.dumps([key[0], key[1]], separators=(",", ":")).encode("utf-8")
    return base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")


def decode_cursor(value):
    if not value:
        return None
    try:
        padded = value + "=" * (-len(value) % 4)
        raw = json.loads(base64.urlsafe_b64decode(padded.encode("ascii")).decode("utf-8"))
        if not isinstance(raw, list) or len(raw) != 2:
            raise ValueError()
        return (int(raw[0]), str(raw[1]))
    except (ValueError, TypeError, KeyError, binascii.Error):
        raise ValueError("invalid history cursor")


def summarise(path):
    """id, cwd and a name, read from the head — never the whole file."""
    name = ""
    cwd = ""
    meta_id = ""
    turns = 0
    for record in iter_records(path):
        payload = record.get("payload") or {}
        # Record 0 of every rollout. Authoritative, unlike the filename.
        if record.get("type") == "session_meta" and not meta_id:
            meta_id = str(payload.get("session_id") or payload.get("id") or "")
        if record.get("type") == "turn_context" and not cwd:
            cwd = payload.get("cwd") or ""
        text = user_text(record)
        if text:
            turns += 1
            if not name:
                name = one_line(text, NAME_MAX)
        # Everything wanted here is near the top; stop once we have it.
        if name and cwd and turns > 1:
            break
    try:
        stat = os.stat(path)
    except OSError:
        return None
    thread_id = thread_id_of(path) or (meta_id if UUID_RE.match(meta_id or "") else "")
    # No id from either source: nothing could resume it, so listing it would only
    # offer the user something that cannot work.
    if not thread_id:
        return None
    return {
        "threadId": thread_id,
        "name": name,
        "cwd": cwd,
        "bytes": stat.st_size,
        "modified": int(stat.st_mtime * 1000),
    }


def user_text(record):
    """The text of a turn the human actually typed, or "" for anything else."""
    payload = record.get("payload") or {}
    kind = record.get("type")
    if kind == "event_msg" and payload.get("type") == "user_message":
        text = payload.get("message") or payload.get("text") or ""
    elif kind == "response_item" and payload.get("type") == "message" and payload.get("role") == "user":
        text = content_text(payload.get("content"))
    else:
        return ""
    return "" if is_injected(text) else text


def project(path, since, max_entries, max_bytes, before=None, through=None, tail=False):
    """
    One thread as ProjectedEntry rows — the same shape `session_read` returns.

    `seq` is the rollout's own `ordinal`, which is monotonic within a thread, so
    a caller can pass the returned cursor back as `since` and continue.
    """
    entries = []
    sizes = []
    calls = {}
    total = 0
    cursor = since
    truncated = False
    has_older = False
    max_ordinal = 0
    # Newer rollouts record the same user turn twice — once as
    # event_msg/user_message and once as response_item/message — so a naive walk
    # shows every prompt you typed twice over.
    last_user = None
    # Assistant turns are duplicated the same way; one set covers both.
    seen_text = set()

    def push(seq, kind, text):
        nonlocal total, truncated, cursor, has_older
        if not text:
            return True
        if before is not None and seq >= before:
            return True
        size = len(text.encode("utf-8")) + 40
        if tail:
            entries.append({"seq": seq, "kind": kind, "text": text})
            sizes.append(size)
            total += size
            while len(entries) > max_entries or (total > max_bytes and len(entries) > 1):
                entries.pop(0)
                total -= sizes.pop(0)
                has_older = True
            cursor = seq
            return True
        if len(entries) >= max_entries or total + size > max_bytes:
            truncated = True
            return False
        entries.append({"seq": seq, "kind": kind, "text": text})
        total += size
        cursor = seq
        return True

    for record in iter_records(path):
        seq = record.get("ordinal")
        if not isinstance(seq, int):
            continue
        max_ordinal = max(max_ordinal, seq)
        if seq <= since or (through is not None and seq > through):
            continue
        payload = record.get("payload") or {}
        kind = record.get("type")
        ok = True

        text = user_text(record)
        if text:
            if text == last_user or text in seen_text:
                cursor = seq
                continue
            last_user = text
            seen_text.add(text)
            ok = push(seq, "user", clamp(text, MESSAGE_TEXT_MAX))
        elif kind == "response_item" and payload.get("type") == "message" and payload.get("role") == "assistant":
            body = content_text(payload.get("content"))
            if body in seen_text:
                cursor = seq
                continue
            seen_text.add(body)
            projected_kind = "thinking" if payload.get("phase") == "commentary" else "assistant"
            ok = push(seq, projected_kind, clamp(body, MESSAGE_TEXT_MAX))
        elif kind == "event_msg" and payload.get("type") == "item_completed":
            ok = push_item(push, seq, payload.get("item") or {}, seen_text)
        elif kind == "response_item" and payload.get("type") in ("function_call", "custom_tool_call"):
            calls[payload.get("call_id")] = payload.get("name") or payload.get("type")
        elif kind == "response_item" and payload.get("type") in ("function_call_output", "custom_tool_call_output"):
            name = calls.pop(payload.get("call_id"), "tool")
            out = payload.get("output")
            # Tool output is sometimes a content-part list rather than a string;
            # printing it raw shows Python dict reprs where the text should be.
            if isinstance(out, list):
                out = content_text(out) or json.dumps(out)
            elif isinstance(out, dict):
                out = content_text(out.get("content")) or out.get("content") or json.dumps(out)
            ok = push(seq, "tool", "%s → %s" % (name, one_line(strip_noise(str(out or "")), TOOL_TEXT_MAX)))
        elif kind == "compacted":
            ok = push(seq, "notice", "context compacted")

        if not ok:
            break

    result = {"entries": entries, "cursor": cursor, "truncated": truncated}
    if tail:
        result.update({
            "through": through if through is not None else max_ordinal,
            "olderCursor": entries[0]["seq"] if entries and has_older else None,
            "hasOlder": has_older,
        })
    return result


def project_tail(path, max_entries, max_bytes, before=None, through=None):
    """
    Build a newest-first browser page by reading the rollout from its END.

    Commentary stays between consecutive tool groups. Tool output remains lazy;
    large turns can be paged at these visible message/group boundaries.
    """
    entries = []
    current = []
    seen_text = {}
    max_ordinal = None
    has_older = False
    full = False
    pending_calls = {}

    def size_of(entry):
        return len(json.dumps(entry, ensure_ascii=False).encode("utf-8"))

    def compact_turn(rows):
        rows = sorted(rows, key=lambda row: row["seq"])
        out = []
        steps = []

        def flush():
            if not steps:
                return
            commands = sum(row.get("toolName", "").split(".")[-1] in
                           ("bash", "shell", "exec", "exec_command", "shell_command") for row in steps)
            summary = {"seq": steps[0]["seq"], "kind": "steps",
                        "text": "%d %s" % (len(steps), "action" if len(steps) == 1 else "actions"), "from": steps[0]["seq"],
                        "through": steps[-1]["seq"], "count": len(steps), "commandCount": commands}
            if all("ts" in step and "endedAt" in step and step["ts"] <= step["endedAt"] for step in steps):
                summary.update(ts=min(step["ts"] for step in steps), endedAt=max(step["endedAt"] for step in steps))
            out.append(summary)
            steps.clear()

        for row in rows:
            if row["kind"] == "tool":
                steps.append(row)
            else:
                flush()
                out.append(row)
        flush()
        return out

    def finish_turn():
        nonlocal entries, current, has_older, full, seen_text
        turn = compact_turn(current)
        current = []
        seen_text = {}
        if not turn:
            return True
        turn_bytes = sum(size_of(row) for row in turn)
        current_bytes = sum(size_of(row) for row in entries)
        if entries and (full or len(entries) + len(turn) > max_entries or current_bytes + turn_bytes > max_bytes):
            has_older = True
            return False
        while len(turn) > 1 and (len(turn) > max_entries or turn_bytes > max_bytes):
            turn_bytes -= size_of(turn.pop(0))
            has_older = True
        entries = turn + entries
        full = len(entries) >= max_entries or sum(size_of(row) for row in entries) >= max_bytes
        return True

    for record in iter_records_reverse(path):
        seq = record.get("ordinal")
        if not isinstance(seq, int):
            continue
        if max_ordinal is None:
            max_ordinal = seq
        if (through is not None and seq > through) or (before is not None and seq >= before):
            continue
        row = tail_row(record, seen_text, pending_calls)
        if not row:
            continue
        stamp = record_time(record)
        if stamp is not None:
            row["endedAt" if row["kind"] == "tool" else "ts"] = stamp
        # In newer rollouts a user/assistant row is recorded twice. Because we
        # are walking backwards, do not close the turn at the first user copy;
        # let the older duplicate lower its ordinal before the next visible row
        # proves that we have crossed into the preceding turn.
        if current and any(candidate["kind"] == "user" for candidate in current):
            if not finish_turn():
                break
        current.append(row)
    else:
        finish_turn()

    return {
        "entries": entries,
        "cursor": entries[-1]["seq"] if entries else 0,
        "truncated": has_older,
        "through": through if through is not None else (max_ordinal or 0),
        "olderCursor": entries[0]["seq"] if entries and has_older else None,
        "hasOlder": has_older,
    }


def record_time(record):
    value = record.get("timestamp")
    if isinstance(value, str):
        try:
            dt = datetime.fromisoformat(value.replace("Z", "+00:00"))
            if dt.tzinfo is not None:
                return int(dt.timestamp() * 1000)
        except (ValueError, OverflowError, OSError):
            pass
    return None


def tail_row(record, seen_text, pending_calls):
    """Project one reverse-read record; tool text is intentionally not loaded."""
    seq = record.get("ordinal")
    payload = record.get("payload") or {}
    record_kind = record.get("type")

    text = user_text(record)
    if text:
        if text in seen_text:
            seen_text[text]["seq"] = min(seen_text[text]["seq"], seq)
            return None
        row = {"seq": seq, "kind": "user", "text": clamp(text, MESSAGE_TEXT_MAX)}
        seen_text[text] = row
        return row

    if record_kind == "response_item" and payload.get("type") == "message" and payload.get("role") == "assistant":
        text = content_text(payload.get("content"))
        if not text:
            return None
        if text in seen_text:
            seen_text[text]["seq"] = min(seen_text[text]["seq"], seq)
            return None
        kind = "thinking" if payload.get("phase") == "commentary" else "assistant"
        row = {"seq": seq, "kind": kind, "text": clamp(text, MESSAGE_TEXT_MAX)}
        seen_text[text] = row
        return row

    if record_kind == "event_msg" and payload.get("type") in ("agent_message", "item_completed"):
        item = payload.get("item") if isinstance(payload.get("item"), dict) else {}
        if payload.get("type") == "agent_message":
            item = {"type": "AgentMessage", "text": payload.get("message") or payload.get("text"), "phase": payload.get("phase")}
        kind = item_kind(item)
        if kind in ("agentmessage", "usermessage"):
            text = item.get("text") or content_text(item.get("content"))
            if not text or is_injected(text):
                return None
            if text in seen_text:
                seen_text[text]["seq"] = min(seen_text[text]["seq"], seq)
                return None
            if kind == "usermessage":
                row = {"seq": seq, "kind": "user", "text": clamp(text, MESSAGE_TEXT_MAX)}
                seen_text[text] = row
                return row
            projected_kind = "thinking" if item.get("phase") == "commentary" else "assistant"
            row = {"seq": seq, "kind": projected_kind, "text": clamp(text, MESSAGE_TEXT_MAX)}
            seen_text[text] = row
            return row
        if kind in ("commandexecution", "filechange", "extension"):
            return {"seq": seq, "kind": "tool", "text": "", "toolName": "shell" if kind == "commandexecution" else kind}
        if kind == "contextcompaction":
            return {"seq": seq, "kind": "notice", "text": "context compacted"}
        if kind == "error":
            return {"seq": seq, "kind": "notice", "text": one_line(str(item.get("message") or item), TOOL_TEXT_MAX)}
        return None

    if record_kind == "response_item" and payload.get("type") in ("function_call_output", "custom_tool_call_output"):
        row = {"seq": seq, "kind": "tool", "text": ""}
        if payload.get("call_id"):
            pending_calls[payload["call_id"]] = row
        return row
    if record_kind == "response_item" and payload.get("type") in ("function_call", "custom_tool_call"):
        row = pending_calls.pop(payload.get("call_id"), None)
        if row is not None:
            row["toolName"] = payload.get("name") or "tool"
            stamp = record_time(record)
            if stamp is not None:
                row["ts"] = stamp
    if record_kind == "compacted":
        return {"seq": seq, "kind": "notice", "text": "context compacted"}
    return None


def highest_ordinal(path):
    highest = 0
    for record in iter_records(path):
        seq = record.get("ordinal")
        if isinstance(seq, int):
            highest = max(highest, seq)
    return highest


def item_kind(item):
    """
    Normalise the three spellings of an item type.

    The rollout on disk uses PascalCase (`AgentMessage`, `CommandExecution`),
    while `codex exec --json` streams snake_case (`agent_message`,
    `command_execution`) for the same objects. Comparing on a normalised form
    means neither shape has to be guessed at from context.
    """
    return str(item.get("type") or "").lower().replace("_", "")


def push_item(push, seq, item, seen_text):
    kind = item_kind(item)

    if kind in ("agentmessage", "usermessage"):
        text = item.get("text") or content_text(item.get("content"))
        if not text or is_injected(text):
            return True
        # The same turn is also recorded as a response_item/message, so without
        # this every message in a newer thread appears twice.
        if text in seen_text:
            return True
        seen_text.add(text)
        projected_kind = "user" if kind == "usermessage" else "thinking" if item.get("phase") == "commentary" else "assistant"
        return push(seq, projected_kind, clamp(text, MESSAGE_TEXT_MAX))

    if kind == "reasoning":
        # summary_text is empty and raw_content is encrypted on every thread
        # here, so there is nothing to show and a placeholder row per call would
        # be the single noisiest thing in the projection.
        return True

    if kind == "commandexecution":
        command = item.get("command")
        if isinstance(command, list):
            # ["/usr/bin/bash", "-lc", "<the actual command>"] — the wrapper is
            # on every single row and carries no information.
            command = command[-1] if command else ""
        out = strip_noise(item.get("aggregated_output") or item.get("stdout") or item.get("stderr") or "")
        failed = item.get("exit_code") not in (0, None)
        return push(seq, "tool", one_line("shell%s %s → %s" % (
            " failed" if failed else "", command or "?", out or "(no output)"), TOOL_TEXT_MAX))

    if kind == "filechange":
        changes = item.get("changes")
        names = ", ".join(sorted(changes)) if isinstance(changes, dict) else str(changes or "")
        return push(seq, "tool", one_line("edit %s" % (names or "?"), TOOL_TEXT_MAX))

    if kind == "extension":
        return push(seq, "tool", one_line("%s %s" % (item.get("kind") or "extension", item.get("query") or item.get("action") or ""), TOOL_TEXT_MAX))

    if kind == "contextcompaction":
        return push(seq, "notice", "context compacted")

    if kind == "error":
        return push(seq, "notice", one_line(str(item.get("message") or item), TOOL_TEXT_MAX))

    # Unknown, but it happened. Naming it beats dropping it.
    return push(seq, "tool", one_line("%s %s" % (item.get("type") or "tool",
        json.dumps({k: v for k, v in item.items() if k not in ("type", "id")})), TOOL_TEXT_MAX))


def find_thread(thread_id):
    """The rollout file for a thread id, or None."""
    for path in walk():
        if thread_id_of(path) == thread_id:
            return path
    # The name carried no id, or a different one. Ask the files.
    for path in walk():
        row = summarise(path)
        if row and row["threadId"] == thread_id:
            return path
    return None


def status(path):
    """
    Has this thread finished its task?

    The signal is codex's own: a turn ends with an `event_msg`/`task_complete`,
    and the hub's `codex_thread` watch fires on it. Watching the FILE instead
    would fire on mtime, which says "it did something" — every tool call, every
    token — not "it finished".

    Only event_msg records are consulted. Every turn in a newer rollout is
    recorded twice, once per shape, and the response_item copy carries no
    completion marker at all, so mixing the two would make the answer depend on
    which spelling happened to be written last.
    """
    state = "working"
    last_message = ""
    for record in iter_records(path):
        payload = record.get("payload") or {}
        if record.get("type") != "event_msg":
            # The other shape still carries the text, which is what a
            # notification body wants; it just never says a turn ended.
            item = payload.get("item") if isinstance(payload.get("item"), dict) else None
            if item and item_kind(item) == "agentmessage":
                text = item.get("text") or content_text(item.get("content"))
                if text and not is_injected(text):
                    last_message = text
            continue
        kind = payload.get("type")
        if kind == "task_complete":
            state = "complete"
            text = payload.get("last_agent_message") or ""
            if text:
                last_message = text
        elif kind == "turn_aborted":
            state = "aborted"
        elif kind == "agent_message":
            text = payload.get("message") or payload.get("text") or ""
            if text and not is_injected(text):
                last_message = text
            # A message after a completion means a new turn started.
            if state == "complete":
                state = "working"
        elif kind in ("user_message", "task_started"):
            state = "working"
    try:
        modified = int(os.stat(path).st_mtime * 1000)
    except OSError:
        modified = 0
    return {"state": state, "lastMessage": one_line(last_message, MESSAGE_TEXT_MAX), "modified": modified}


def main():
    parser = argparse.ArgumentParser(description="List and read codex threads.")
    parser.add_argument("--list", action="store_true")
    parser.add_argument("--read", metavar="THREAD_ID")
    parser.add_argument("--steps", metavar="THREAD_ID")
    parser.add_argument("--inspect", metavar="THREAD_ID")
    parser.add_argument("--status", metavar="THREAD_ID")
    parser.add_argument("--since", type=int, default=0)
    parser.add_argument("--limit", type=int, default=5)
    parser.add_argument("--bytes", type=int, default=32768)
    parser.add_argument("--max-threads", type=int, default=20)
    parser.add_argument("--cursor")
    parser.add_argument("--tail", action="store_true")
    parser.add_argument("--before", type=int)
    parser.add_argument("--from", dest="from_seq", type=int)
    parser.add_argument("--through", type=int)
    args = parser.parse_args()

    if not os.path.isdir(SESSIONS_DIR):
        print(json.dumps({"ok": False, "error": "no codex history at %s" % SESSIONS_DIR}))
        return 0

    if args.list:
        try:
            after = decode_cursor(args.cursor)
        except ValueError as exc:
            print(json.dumps({"ok": False, "error": str(exc)}))
            return 0
        candidates = []
        for path in walk():
            try:
                key = path_key(path)
            except OSError:
                continue
            if after is None or key < after:
                candidates.append((key, path))
        candidates.sort(key=lambda item: item[0], reverse=True)
        keep = max(1, min(args.limit, args.max_threads))
        rows = []
        keys = []
        for key, path in candidates:
            row = summarise(path)
            if not row:
                continue
            rows.append(row)
            keys.append(key)
            if len(rows) > keep:
                break
        has_more = len(rows) > keep
        shown = rows[:keep]
        next_cursor = encode_cursor(keys[keep - 1]) if has_more and keep <= len(keys) else None
        print(json.dumps({"ok": True, "threads": shown, "nextCursor": next_cursor, "hasMore": has_more}))
        return 0

    if args.inspect:
        match = find_thread(args.inspect)
        if not match:
            print(json.dumps({"ok": False, "error": "no codex thread %s on this host" % args.inspect}))
            return 0
        row = summarise(match) or {}
        print(json.dumps({"ok": True, "thread": row, "through": highest_ordinal(match)}))
        return 0

    if args.status:
        match = find_thread(args.status)
        if not match:
            print(json.dumps({"ok": False, "error": "no codex thread %s on this host" % args.status}))
            return 0
        result = status(match)
        result["ok"] = True
        result["threadId"] = args.status
        print(json.dumps(result))
        return 0

    if args.steps:
        match = find_thread(args.steps)
        if not match:
            print(json.dumps({"ok": False, "error": "no codex thread %s on this host" % args.steps}))
            return 0
        if args.from_seq is None or args.through is None or args.from_seq < 0 or args.through < args.from_seq:
            print(json.dumps({"ok": False, "error": "invalid step range"}))
            return 0
        # Tail semantics: a turn with more steps than the budget keeps its
        # newest ones, matching what the hub does for its own step groups. The
        # rows are self-contained "name → result" strings, so trimming either
        # end is safe; trimming the same end in both paths is what lets the UI
        # say the same thing about both.
        result = project(
            match,
            max(0, args.from_seq - 1),
            max(1, args.limit),
            max(1024, args.bytes),
            through=args.through,
            tail=True,
        )
        result["entries"] = [entry for entry in result.get("entries", []) if entry.get("kind") in ("thinking", "tool")]
        result["ok"] = True
        result["threadId"] = args.steps
        print(json.dumps(result))
        return 0

    if args.read:
        match = find_thread(args.read)
        if not match:
            print(json.dumps({"ok": False, "error": "no codex thread %s on this host" % args.read}))
            return 0
        if args.tail:
            result = project_tail(
                match,
                max(1, args.limit),
                max(1024, args.bytes),
                before=args.before,
                through=args.through,
            )
        else:
            result = project(
                match,
                args.since,
                max(1, args.limit),
                max(1024, args.bytes),
                before=args.before,
                through=args.through,
            )
        result["ok"] = True
        result["threadId"] = args.read
        print(json.dumps(result))
        return 0

    parser.print_usage(sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main())
