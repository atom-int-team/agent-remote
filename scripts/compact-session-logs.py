#!/usr/bin/env python3
"""Stage conservative log compaction with verified gzip backups. Never edits sources.

Usage: python3 scripts/compact-session-logs.py SESSIONS NEW_STAGE_DIRECTORY
Apply only with the hub stopped; source stat identities in manifest must match.
Every JSONL row and its outer metadata survives. Native snapshots are untouched.
The last 8 MiB stay byte-identical for bounded recovery/history readers. Always
compare with the deployed reader before applying, including retained rotations.
"""
import collections
import gzip
import hashlib
import json
import os
from pathlib import Path
import sys


def encoded(value):
    return json.dumps(value, ensure_ascii=False, separators=(',', ':')).encode('utf-8')


def fingerprint(value):
    return hashlib.sha256(encoded(value)).digest()


def event(row):
    value = row.get('event') if row.get('type') == 'event' else None
    return value if isinstance(value, dict) else {}


def snapshot(row):
    ev = event(row)
    return (ev.get('type') == 'message_update' and isinstance(ev.get('message'), dict)
            and set(ev) <= {'type', 'message', 'assistantMessageEvent'})


def transform(row, following, known):
    ev = event(row)
    copy = dict(ev)
    if snapshot(row) and snapshot(following):
        # The existing collapseReplay discards this exact consecutive snapshot.
        copy = {'type': 'message_update'}
    else:
        delta = copy.get('assistantMessageEvent')
        if isinstance(copy.get('message'), dict) and isinstance(delta, dict):
            # Preserve delta metadata; remove ONLY its exact nested message copy.
            delta = dict(delta)
            for key in ('partial', 'message'):
                if key in delta and delta[key] == copy['message']:
                    del delta[key]
            copy['assistantMessageEvent'] = delta
        if ev.get('type') in ('turn_end', 'agent_end'):
            for key in ('message', 'toolResults', 'messages'):
                if key not in copy:
                    continue
                values = copy[key] if key != 'message' else [copy[key]]
                if isinstance(values, list) and values and all(isinstance(v, dict) and fingerprint(v) in known for v in values):
                    del copy[key]
    if ev.get('type') == 'message_end' and isinstance(ev.get('message'), dict):
        known.add(fingerprint(ev['message']))
    return dict(row, event=copy) if copy != ev else row


def identity(path):
    st = path.stat()
    return [st.st_dev, st.st_ino, st.st_size, st.st_mtime_ns, st.st_ctime_ns]


def records(stream):
    for line in stream:
        # Refuse malformed or torn logs instead of silently losing bytes.
        if not line.endswith(b'\n'):
            raise ValueError('unterminated JSONL record')
        row = json.loads(line)
        if not isinstance(row, dict) or not isinstance(row.get('seq'), int):
            raise ValueError('unexpected JSONL record')
        yield line, row


def compact(source, target, backup, tail_bytes=8 * 1024 * 1024):
    before = identity(source)
    original_hash = hashlib.sha256()
    changes = collections.Counter()
    known = set()
    count = 0
    offset = 0
    with source.open('rb') as src, target.open('xb') as dst, gzip.open(backup, 'xb', compresslevel=6) as bak:
        iterator = iter(records(src))
        current = next(iterator, None)
        while current is not None:
            following = next(iterator, None)
            line, row = current
            output = transform(row, following[1] if following else {}, known)
            if tail_bytes and offset + len(line) > before[2] - tail_bytes:
                output = row
            original_hash.update(line)
            bak.write(line)
            dst.write(encoded(output) + b'\n' if output != row else line)
            if output != row:
                changes[event(row).get('type', 'unknown')] += 1
            count += 1
            offset += len(line)
            current = following
        dst.flush()
        os.fsync(dst.fileno())
    if identity(source) != before:
        raise RuntimeError('source changed during preparation: ' + source.name)
    # Read both artifacts back. Verify every output row against its backed-up
    # original and assert that the backup reproduces the exact source bytes.
    check_hash = hashlib.sha256()
    known = set()
    with gzip.open(backup, 'rb') as bak, target.open('rb') as dst:
        iterator = iter(records(bak))
        current = next(iterator, None)
        verified = 0
        offset = 0
        while current is not None:
            following = next(iterator, None)
            line, row = current
            check_hash.update(line)
            out = json.loads(dst.readline())
            expected = transform(row, following[1] if following else {}, known)
            if tail_bytes and offset + len(line) > before[2] - tail_bytes:
                expected = row
            assert out == expected
            assert {k:v for k,v in row.items() if k != 'event'} == {k:v for k,v in out.items() if k != 'event'}
            verified += 1
            offset += len(line)
            current = following
        assert not dst.read(1) and verified == count
    assert check_hash.digest() == original_hash.digest()
    with backup.open('rb') as stream:
        os.fsync(stream.fileno())
    os.chmod(target, source.stat().st_mode & 0o777)
    os.chmod(backup, 0o600)
    return {'name': source.name, 'identity': before, 'sha256': original_hash.hexdigest(),
            'output_sha256': file_hash(target), 'before': before[2], 'after': target.stat().st_size,
            'backup_bytes': backup.stat().st_size, 'rows': count, 'changed': dict(changes)}


def file_hash(path):
    digest = hashlib.sha256()
    with path.open('rb') as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b''):
            digest.update(chunk)
    return digest.hexdigest()


def main():
    source, stage = map(Path, sys.argv[1:])
    os.umask(0o077)
    stage.mkdir(mode=0o700)
    (stage / 'compacted').mkdir()
    (stage / 'backup').mkdir()
    manifest = {'source': str(source.resolve()), 'files': []}
    for path in sorted(source.iterdir()):
        if not path.name.endswith(('.jsonl', '.jsonl.1')):
            continue
        if path.is_symlink() or not path.is_file():
            raise ValueError('unexpected source: ' + str(path))
        item = compact(path, stage / 'compacted' / path.name, stage / 'backup' / (path.name + '.gz'))
        manifest['files'].append(item)
        print(json.dumps({k:item[k] for k in ('name','before','after','backup_bytes','rows','changed')}), flush=True)
    with (stage / 'manifest.json').open('x') as stream:
        json.dump(manifest, stream, indent=2)
        stream.flush()
        os.fsync(stream.fileno())
    print('TOTAL', json.dumps({key:sum(f[key] for f in manifest['files']) for key in ('before','after','backup_bytes','rows')}), flush=True)


if __name__ == '__main__':
    main()
