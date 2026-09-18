#!/usr/bin/env python3
"""Read Pi's native JSONL sessions without starting an agent.

Uses the same list/inspect/read contract as codex-threads.py. Byte offsets are
stable transcript cursors, including across appends and malformed records.

Sessions are looked for where Pi keeps them: ~/.pi/agent/sessions, plus
$PI_CODING_AGENT_DIR/sessions and $PI_CODING_AGENT_SESSION_DIR when set. A
Pi-family build with its own config directory is read with --sessions-dir, once
per directory, which replaces those defaults; PI_THREADS_SESSION_DIRS (an
os.pathsep list) does the same from the environment.
"""
import argparse
import base64
import binascii
import json
import os

NAME_MAX = 160


# From --sessions-dir. The hub runs this over a bare ssh command, so a flag is
# the only way it can name a build's directories: no environment comes along.
SESSION_DIRS = []


def roots():
    if SESSION_DIRS:
        paths = SESSION_DIRS
    elif os.environ.get("PI_THREADS_SESSION_DIRS"):
        paths = os.environ["PI_THREADS_SESSION_DIRS"].split(os.pathsep)
    else:
        paths = ["~/.pi/agent/sessions"]
        if os.environ.get("PI_CODING_AGENT_DIR"):
            paths.append(os.path.join(os.environ["PI_CODING_AGENT_DIR"], "sessions"))
        if os.environ.get("PI_CODING_AGENT_SESSION_DIR"):
            paths.append(os.environ["PI_CODING_AGENT_SESSION_DIR"])
    return [os.path.realpath(os.path.expanduser(path)) for path in paths]


def allowed(path):
    return path.endswith(".jsonl") and any(
        os.path.commonpath([path, root]) == root for root in roots())


def decode(raw):
    try:
        record = json.loads(raw.decode("utf-8", errors="replace"))
        return record if isinstance(record, dict) else None
    except ValueError:
        return None


def records(path, reverse=False):
    with open(path, "rb") as stream:
        if not reverse:
            while True:
                offset = stream.tell()
                raw = stream.readline()
                if not raw:
                    return
                record = decode(raw)
                if record:
                    yield offset, record
        else:
            position = stream.seek(0, 2)
            carry = b""
            while position:
                size = min(position, 256 * 1024)
                position -= size
                stream.seek(position)
                data = stream.read(size) + carry
                end = len(data)
                while True:
                    start = data.rfind(b"\n", 0, end)
                    if start < 0:
                        break
                    record = decode(data[start + 1:end])
                    if record:
                        yield position + start + 1, record
                    end = start
                carry = data[:end]
            record = decode(carry)
            if record:
                yield 0, record


def text_content(content):
    if isinstance(content, str):
        return content
    if not isinstance(content, list):
        return ""
    return "\n".join(str(part.get("text") or "") for part in content
                     if isinstance(part, dict) and part.get("type") == "text")


def summary(path):
    header = next(records(path), (0, {}))[1]
    if header.get("type") != "session" or not header.get("id"):
        return None
    name = ""
    for _, record in records(path, reverse=True):
        if record.get("type") == "session_info":
            name = str(record.get("name") or "").strip()
            break
    if not name:
        for _, record in records(path):
            message = record.get("message")
            if not isinstance(message, dict):
                continue
            if record.get("type") == "message" and message.get("role") == "user":
                name = text_content(message.get("content"))
                if name:
                    break
    stat = os.stat(path)
    name = " ".join(name.split())
    if len(name) > NAME_MAX:
        name = name[:NAME_MAX - 1] + "…"
    return {"threadId": path, "name": name,
            "cwd": header.get("cwd") or "", "bytes": stat.st_size,
            "modified": int(stat.st_mtime * 1000)}


def list_threads(limit, cursor):
    after = None
    if cursor:
        try:
            value = json.loads(base64.urlsafe_b64decode(cursor + "=" * (-len(cursor) % 4)))
            if not isinstance(value, list) or len(value) != 2:
                raise ValueError()
            after = (int(value[0]), str(value[1]))
        except (ValueError, TypeError, binascii.Error):
            raise ValueError("invalid history cursor")
    paths = set()
    for root in roots():
        for directory, _, files in os.walk(root):
            for filename in files:
                path = os.path.realpath(os.path.join(directory, filename))
                if allowed(path):
                    paths.add(path)
    ordered = []
    for path in paths:
        try:
            key = (os.stat(path).st_mtime_ns, path)
            if after is None or key < after:
                ordered.append(key)
        except OSError:
            continue
    found = []
    for key in sorted(ordered, reverse=True):
        try:
            thread = summary(key[1])
        except OSError:
            continue
        if thread:
            found.append((key, thread))
        if len(found) > limit:
            break
    page = found[:limit]
    more = len(found) > limit
    next_cursor = base64.urlsafe_b64encode(json.dumps(page[-1][0]).encode()).decode().rstrip("=") if more else None
    return {"threads": [thread for _, thread in page], "nextCursor": next_cursor, "hasMore": more}


def project(offset, record):
    kind = record.get("type")
    if kind in ("compaction", "branch_summary"):
        return {"seq": offset, "kind": "notice", "text": str(record.get("summary") or "")[:4000]}
    if kind != "message":
        return None
    message = record.get("message")
    if not isinstance(message, dict):
        return None
    role = message.get("role")
    content = message.get("content")
    text = text_content(content)
    if role in ("toolResult", "tool_result"):
        return {"seq": offset, "kind": "tool", "text": "%s → %s" % (message.get("toolName") or "tool", text[:4000])}
    if role == "bashExecution":
        return {"seq": offset, "kind": "tool", "text": "%s → %s" % (message.get("command") or "shell", str(message.get("output") or "")[:4000])}
    if role not in ("user", "assistant"):
        return None
    if text:
        return {"seq": offset, "kind": role, "text": text[:4000]}
    if role == "assistant" and isinstance(content, list):
        thinking = "\n".join(str(p.get("thinking") or "") for p in content if isinstance(p, dict) and p.get("type") == "thinking")
        if thinking:
            return {"seq": offset, "kind": "thinking", "text": thinking[:4000]}
    return None


def read_thread(path, limit, budget, before=None, through=None):
    through = os.path.getsize(path) - 1 if through is None else through
    entries = []
    total = 0
    has_older = False
    parent = None
    started = False
    for offset, record in records(path, reverse=True):
        if offset > through or record.get("type") == "session":
            continue
        # Pi persists a tree. Follow only the selected branch, including
        # while skipping newer rows to reach an earlier page's cursor.
        if "parentId" in record:
            if started and (parent is None or record.get("id") != parent):
                continue
            started = True
            parent = record.get("parentId")
        if before is not None and offset >= before:
            continue
        row = project(offset, record)
        if not row:
            continue
        size = len(json.dumps(row).encode())
        if entries and (len(entries) >= limit or total + size > budget):
            has_older = True
            break
        if size > budget:
            row["text"] = row["text"][:max(1, (budget - 200) // 6)]
            size = len(json.dumps(row).encode())
        entries.append(row)
        total += size
    entries.reverse()
    return {"entries": entries, "through": through, "hasOlder": has_older,
            "olderCursor": entries[0]["seq"] if has_older and entries else None}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--list", action="store_true")
    parser.add_argument("--inspect")
    parser.add_argument("--read")
    parser.add_argument("--tail", action="store_true")
    parser.add_argument("--limit", type=int, default=20)
    parser.add_argument("--max-threads", type=int, default=20)
    parser.add_argument("--cursor")
    parser.add_argument("--before", type=int)
    parser.add_argument("--through", type=int)
    parser.add_argument("--bytes", type=int, default=32768)
    parser.add_argument("--sessions-dir", action="append", default=[],
                        help="a session directory to read instead of Pi's own; repeatable")
    args = parser.parse_args()
    SESSION_DIRS[:] = args.sessions_dir
    try:
        if args.list:
            result = list_threads(max(1, min(args.limit, args.max_threads)), args.cursor)
        else:
            path = os.path.realpath(os.path.expanduser(args.inspect or args.read or ""))
            if not allowed(path) or not os.path.isfile(path):
                raise ValueError("no Pi session at this history location")
            thread = summary(path)
            if not thread:
                raise ValueError("invalid Pi session")
            result = ({"thread": thread, "through": os.path.getsize(path) - 1} if args.inspect else
                      read_thread(path, max(1, args.limit), max(1024, args.bytes), args.before, args.through))
        result["ok"] = True
    except (OSError, ValueError) as error:
        result = {"ok": False, "error": str(error)}
    print(json.dumps(result))


if __name__ == "__main__":
    main()
