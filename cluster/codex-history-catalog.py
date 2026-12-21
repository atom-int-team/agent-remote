#!/usr/bin/env python3
"""Canonical, read-only catalog across Codex homes. Never select by file mtime."""
import argparse
import base64
import hashlib
import importlib.util
import json
import locale
import os
import re
import socket
import stat as stat_module
import tempfile
import time
from pathlib import Path

spec = importlib.util.spec_from_file_location('codex_threads', Path(__file__).with_name('codex-threads.py'))
reader = importlib.util.module_from_spec(spec)
spec.loader.exec_module(reader)

NODE_NAME = re.compile(r'^[A-Za-z0-9][A-Za-z0-9_.-]*$')


def parse_source_names(raw):
    if not raw:
        return ()
    values = [item.strip() for item in (raw.split(',') if isinstance(raw, str) else raw) if item and item.strip()]
    if any(not NODE_NAME.match(name) or name == 'base' for name in values):
        raise ValueError('invalid source name')
    return tuple(dict.fromkeys(values))


class HistoryChanged(ValueError):
    """A rollout was replaced or rewritten while it was being read."""


def normalize(record):
    kind = record.get('type')
    payload = record.get('payload') or {}
    # Imports and restarts rewrite metadata, context, counters and timestamps.
    # Keep conversational items (including tool arguments/results) and compaction.
    if kind == 'response_item':
        if payload.get('type') == 'message' and payload.get('role') in ('developer', 'system'):
            return None
        if payload.get('role') == 'user' and reader.is_injected(reader.content_text(payload.get('content'))):
            return None
    elif kind == 'event_msg' and payload.get('type') in ('user_message', 'agent_message', 'item_completed'):
        if payload.get('type') == 'user_message' and reader.is_injected(payload.get('message') or payload.get('text') or ''):
            return None
    elif kind != 'compacted':
        return None
    # Strip only transport identifiers, never fields inside tool arguments or
    # outputs: an output object's "id" or "timestamp" can be meaningful data.
    cleaned = {k: v for k, v in payload.items() if k not in ('timestamp', 'ordinal', 'id', 'session_id', 'thread_id')}
    if kind == 'event_msg' and isinstance(cleaned.get('item'), dict):
        cleaned['item'] = {k: v for k, v in cleaned['item'].items() if k not in ('id', 'timestamp', 'ordinal')}
    return {'type': kind, 'payload': cleaned}



def records_within(path, limit):
    """Records in the first `limit` bytes, without loading the rollout into RAM.

    A writer may be mid-line at the boundary; that partial record does not parse
    and is skipped, exactly as iter_records skips a torn final line.
    """
    encoding = locale.getpreferredencoding(False)
    def parse(raw):
        line = raw.decode(encoding, errors='replace')
        if line.strip():
            try:
                yield json.loads(line)
            except ValueError:
                pass
    with open(path, 'rb') as file:
        remaining, carry = limit, b''
        while remaining > 0:
            chunk = file.read(min(remaining, 1 << 20))
            if not chunk:
                break
            remaining -= len(chunk)
            lines = (carry + chunk).split(b'\n')
            carry = lines.pop()
            for raw in lines:
                yield from parse(raw)
        if carry:
            yield from parse(carry)


def snapshot(path, limit=None):
    sequence = []
    latest = ''
    highest = 0
    for record in (reader.iter_records(path) if limit is None else records_within(path, limit)):
        ordinal = record.get('ordinal')
        if isinstance(ordinal, int):
            highest = max(highest, ordinal)
        item = normalize(record)
        if item is not None:
            sequence.append(hashlib.sha256(json.dumps(item, sort_keys=True, separators=(',', ':'), ensure_ascii=False).encode()).hexdigest())
            latest = str(record.get('timestamp') or latest)
    return sequence, latest, highest


class FileCache:
    """Private derived data. File stats invalidate entries, never choose owners."""
    VERSION = 2

    def __init__(self, directory=None):
        default = Path.home().resolve() / '.agent-remote' / 'codex-history-cache'
        self.directory = Path(directory or os.environ.get('CODEX_HISTORY_CACHE_DIR') or default).expanduser().absolute()
        self.hits = self.misses = 0
        current = Path(self.directory.anchor)
        for component in self.directory.parts[1:]:
            current /= component
            try:
                info = current.lstat()
            except FileNotFoundError:
                try:
                    current.mkdir(mode=0o700)
                except FileExistsError:
                    pass
                info = current.lstat()
            if not stat_module.S_ISDIR(info.st_mode):
                raise ValueError('history cache path contains a symlink or non-directory')
            if info.st_uid not in (0, os.getuid()):
                raise ValueError('history cache path has an untrusted owner')
            if info.st_mode & 0o022 and not (info.st_uid == 0 and info.st_mode & stat_module.S_ISVTX):
                raise ValueError('history cache path has a writable ancestor')
        info = self.directory.lstat()
        if info.st_uid != os.getuid() or info.st_mode & 0o077:
            raise ValueError('history cache directory must be private and owned')

    @staticmethod
    def signature(info):
        return [info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns]

    @staticmethod
    def prefix_digest(path, limit, destination=None):
        """Hash exactly the initial byte range, optionally saving that snapshot."""
        digest = hashlib.sha256()
        with open(path, 'rb') as file:
            remaining = limit
            while remaining:
                chunk = file.read(min(remaining, 1 << 20))
                if not chunk:
                    raise HistoryChanged('history changed while reading; retry before choosing an owner')
                remaining -= len(chunk)
                digest.update(chunk)
                if destination is not None:
                    destination.write(chunk)
        return digest.hexdigest()

    def verify(self, path, before, digest):
        after = path.stat()
        if self.signature(before) == self.signature(after):
            return after
        if ((after.st_dev, after.st_ino) != (before.st_dev, before.st_ino)
                or after.st_size <= before.st_size
                or self.prefix_digest(path, before.st_size) != digest):
            raise HistoryChanged('history changed while reading; retry before choosing an owner')
        checked = path.stat()
        # The digest verified the initial prefix, not the growing tail. More
        # appends do not invalidate that snapshot. Replacement, truncation and
        # same-size rewrites still fail closed. Never cache a growing file.
        if ((checked.st_dev, checked.st_ino) != (after.st_dev, after.st_ino)
                or checked.st_size < after.st_size
                or (checked.st_size == after.st_size and self.signature(after) != self.signature(checked))):
            raise HistoryChanged('history changed while reading; retry before choosing an owner')
        return checked

    def read(self, path):
        before = path.stat()
        signature = self.signature(before)
        key = hashlib.sha256(str(path.resolve()).encode()).hexdigest()
        cached = self.directory / (key + '.json')
        try:
            fd = os.open(str(cached), os.O_RDONLY | os.O_NOFOLLOW)
            with os.fdopen(fd, 'r') as file:
                info = os.fstat(file.fileno())
                if not stat_module.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
                    raise ValueError('history cache entry must be a private owned regular file')
                try:
                    data = json.load(file)
                except (ValueError, UnicodeError):
                    data = {}
            if (isinstance(data, dict) and data.get('version') == self.VERSION and data.get('signature') == signature
                    and isinstance(data.get('recordDigests'), list) and all(isinstance(value, str) and len(value) == 64 for value in data['recordDigests'])
                    and isinstance(data.get('prefixDigest'), str) and len(data['prefixDigest']) == 64
                    and isinstance(data.get('activityAt'), str) and isinstance(data.get('through'), int)
                    and (data.get('summary') is None or (isinstance(data.get('summary'), dict) and all(key in data['summary'] for key in ('threadId', 'name', 'cwd', 'bytes', 'modified'))))):
                self.verify(path, before, data['prefixDigest'])
                self.hits += 1
                return data['summary'], data['recordDigests'], data['activityAt'], data['through'], before
        except FileNotFoundError:
            pass
        except OSError as exc:
            raise ValueError('history cache entry cannot be opened safely') from exc
        self.misses += 1
        # Parse one immutable byte snapshot for both metadata and digests. A
        # spool bounds memory even for large rollouts, and preserves filename IDs.
        with tempfile.TemporaryDirectory(prefix='.snapshot-', dir=str(self.directory)) as temporary:
            saved = Path(temporary) / path.name
            with saved.open('wb') as file:
                digest = self.prefix_digest(path, before.st_size, file)
            row = reader.summarise(str(saved))
            if row:
                row = dict(row, bytes=before.st_size, modified=int(before.st_mtime * 1000))
            seq, latest, through = snapshot(str(saved), before.st_size) if row else ([], '', 0)
        after = self.verify(path, before, digest)
        if signature != self.signature(after):
            # A verified append leaves a valid prefix, but invalidates its cache key.
            return row, seq, latest, through, before
        data = dict(version=self.VERSION, signature=signature, prefixDigest=digest, summary=row, recordDigests=seq, activityAt=latest, through=through)
        fd, temporary = tempfile.mkstemp(prefix='.entry-', dir=str(self.directory))
        try:
            with os.fdopen(fd, 'w') as file:
                json.dump(data, file, separators=(',', ':'))
                # Derived cache loss is harmless; avoid a synchronous BeeGFS
                # commit for every file. Close before atomic publication.
                file.flush()
            os.replace(temporary, str(cached))
        except OSError as exc:
            raise ValueError('history cache entry could not be saved') from exc
        finally:
            if os.path.exists(temporary):
                os.unlink(temporary)
        return row, seq, latest, through, after


def read_stable(cache, path, attempts=3):
    """A rewrite during a read is rare and transient; retry it, then refuse."""
    for attempt in range(attempts):
        try:
            return cache.read(path)
        except HistoryChanged:
            if attempt == attempts - 1:
                raise
            time.sleep(0.1)


def catalog(root, thread_id=None, cache=None, compute=None, login=None):
    cache = cache or FileCache()
    compute_sources = parse_source_names(compute if compute is not None else os.environ.get('MCODEX_NODES'))
    if login is not None:
        login_sources = parse_source_names(login)
    elif os.environ.get('MCODEX_LOGIN_HOST'):
        login_sources = parse_source_names(os.environ['MCODEX_LOGIN_HOST'])
    else:
        host = socket.gethostname().split('.')[0]
        login_sources = (host,) if host and host != 'base' and NODE_NAME.match(host) else ()
    names = list(compute_sources) + [name for name in login_sources if name not in compute_sources]
    homes = [('base', root)] + [(name, root / 'nodes' / name) for name in names]
    homes = [(source, home.expanduser().resolve()) for source, home in homes]
    grouped = {}
    for source, home in homes:
        for path in sorted((home / 'sessions').rglob('rollout-*.jsonl')):
            known_id = reader.thread_id_of(str(path))
            if thread_id and known_id and known_id != thread_id:
                continue
            try:
                row, seq, latest, through, stat = read_stable(cache, path)
                if not row or (thread_id and row['threadId'] != thread_id):
                    continue
            except OSError:
                continue
            source_row = dict(row, sourceId=source, codexHome=str(home), path=str(path), substantiveCount=len(seq), digest=hashlib.sha256(''.join(seq).encode()).hexdigest(), recordDigests=seq, activityAt=latest, through=through)
            source_row['_inode'] = (stat.st_dev, stat.st_ino)
            grouped.setdefault(row['threadId'], []).append(source_row)
    out = []
    for thread_id, sources in grouped.items():
        # Hardlinks are one physical writer. Prefer an actual compute home.
        unique = {}
        for src in sorted(sources, key=lambda s: s['sourceId'] == 'base'):
            if src['_inode'] in unique:
                unique[src['_inode']].setdefault('aliases', []).append({'sourceId': src['sourceId'], 'codexHome': src['codexHome']})
            else:
                unique[src['_inode']] = src
        copies = list(unique.values())
        maximal = [s for s in copies if not any(len(t['recordDigests']) > len(s['recordDigests']) and t['recordDigests'][:len(s['recordDigests'])] == s['recordDigests'] for t in copies)]
        distinct = {tuple(s['recordDigests']) for s in maximal}
        owner = None
        if len(distinct) > 1:
            resolution = 'conflict'
        elif len(copies) == 1:
            owner = copies[0] if copies[0]['sourceId'] in compute_sources else None
            resolution = 'owned' if owner else 'browse-only'
        elif len(maximal) == 1 and maximal[0]['sourceId'] in compute_sources:
            owner = maximal[0]
            resolution = 'owned'
        elif len(maximal) == 1:
            resolution = 'browse-only'
        else:
            resolution = 'unowned'
        selected = owner or sorted(maximal, key=lambda s: (s['activityAt'], s['sourceId']), reverse=True)[0]
        row = {k: selected[k] for k in ('threadId', 'name', 'cwd', 'bytes', 'modified', 'activityAt')}
        row.update(resolution=resolution, ownerSource=owner['sourceId'] if owner else None, sourceId=selected['sourceId'], codexHome=owner['codexHome'] if owner else None)
        if resolution == 'browse-only':
            row['continuationBlockedReason'] = 'Newest history is on a login source; migrate it into a compute Codex home before continuing.'
        row['sources'] = [{k: v for k, v in s.items() if k not in ('_inode', 'path')} for s in copies]
        row['_copies'] = copies
        out.append(row)
    return sorted(out, key=lambda r: (r['activityAt'], r['threadId']), reverse=True)


def main():
    p = argparse.ArgumentParser()
    for flag in ('read', 'inspect', 'steps', 'status', 'source', 'cursor', 'compute', 'login'):
        p.add_argument('--' + flag)
    p.add_argument('--list', action='store_true')
    p.add_argument('--tail', action='store_true')
    for name, default in [('limit', 20), ('max-threads', 100), ('bytes', 32768), ('since', 0), ('before', None), ('through', None), ('from', None)]:
        p.add_argument('--' + name, type=int, default=default)
    args = p.parse_args()
    requested_id = args.read or args.inspect or args.steps or args.status
    rows = catalog(Path(os.environ.get('CODEX_HISTORY_ROOT', str(Path.home() / '.codex'))), thread_id=None if args.list else requested_id,
                   compute=args.compute.split(',') if args.compute else None,
                   login=args.login.split(',') if args.login else None)
    def public(row, include_sequences=True):
        result = {k: v for k, v in row.items() if not k.startswith('_')}
        if not include_sequences:
            result['sources'] = [{k: v for k, v in source.items() if k != 'recordDigests'} for source in row['sources']]
        return result
    if args.list:
        if args.cursor:
            try:
                after = json.loads(base64.urlsafe_b64decode(args.cursor + '=' * (-len(args.cursor) % 4)).decode())
                if not isinstance(after, list) or len(after) != 2 or not all(isinstance(v, str) for v in after):
                    raise ValueError()
            except (ValueError, UnicodeError):
                return dict(ok=False, error='invalid history cursor')
            rows = [r for r in rows if (r['activityAt'], r['threadId']) < tuple(after)]
        limit = max(1, min(args.limit, args.max_threads))
        more = limit < len(rows)
        shown = rows[:limit]
        cursor = base64.urlsafe_b64encode(json.dumps([shown[-1]['activityAt'], shown[-1]['threadId']]).encode()).decode().rstrip('=') if more else None
        return dict(ok=True, threads=[public(r, include_sequences=False) for r in shown], hasMore=more, nextCursor=cursor)
    thread_id = args.read or args.inspect or args.steps or args.status
    row = next((r for r in rows if r['threadId'] == thread_id), None)
    if row is None:
        return dict(ok=False, error='no codex thread %s on this host' % thread_id)
    chosen = next((s for s in row['_copies'] if s['sourceId'] == (args.source or row['sourceId']) or any(a['sourceId'] == args.source for a in s.get('aliases', []))), None)
    if chosen is None:
        return dict(ok=False, error='unknown source')
    if row['resolution'] == 'conflict' and not args.source:
        return dict(ok=False, error='divergent history requires an explicit source', thread=public(row))
    path = chosen['path']
    if args.inspect:
        return dict(ok=True, thread=public(row), selectedSource=chosen['sourceId'], through=chosen['through'])
    if args.status:
        return dict(reader.status(path), ok=True, threadId=thread_id)
    if args.steps and (args.__dict__['from'] is None or args.through is None or args.__dict__['from'] < 0 or args.through < args.__dict__['from']):
        return dict(ok=False, error='invalid step range')
    if args.tail and not args.steps:
        result = reader.project_tail(path, max(1, args.limit), max(1024, args.bytes), before=args.before, through=args.through)
    else:
        result = reader.project(path, max(0, args.__dict__['from'] - 1) if args.steps else args.since, max(1, args.limit), max(1024, args.bytes), before=args.before, through=args.through, tail=bool(args.steps))
    if args.steps:
        result['entries'] = [r for r in result['entries'] if r['kind'] in ('thinking', 'tool')]
    return dict(result, ok=True, threadId=thread_id, sourceId=chosen['sourceId'])


if __name__ == '__main__':
    try:
        print(json.dumps(main()))
    except (ValueError, OSError) as exc:
        print(json.dumps(dict(ok=False, error=str(exc))))
