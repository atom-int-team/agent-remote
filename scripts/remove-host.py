#!/usr/bin/env python3
"""Unregister one hub SSH target; remove only its delimited Add Host block."""
import argparse
import datetime
import difflib
import fcntl
import json
import os
from pathlib import Path
import pwd
import re
import shlex
import stat
import sys
import tempfile


def snapshot(path):
    if path.is_symlink():
        raise ValueError('Refusing to replace a symlink: %s' % path)
    if not path.exists():
        return None
    info = path.stat()
    if not stat.S_ISREG(info.st_mode):
        raise ValueError('Expected a regular file: %s' % path)
    return path.read_bytes(), stat.S_IMODE(info.st_mode)


def without_managed_block(data, alias):
    lines = data.decode('utf-8').splitlines(keepends=True)
    start = re.compile(r'^# >>> agent-remote add-host ' + re.escape(alias) + r' \([^\r\n]*\) >>>\s*$')
    end = '# <<< agent-remote add-host %s <<<' % alias
    result, block, after_removed = [], None, False
    for line in lines:
        if start.match(line):
            if block is not None:
                raise ValueError('Nested Add Host markers; use --keep-ssh-config to unregister only.')
            block = []
        elif line.strip() == end:
            if block is None:
                raise ValueError('Unmatched Add Host marker; use --keep-ssh-config to unregister only.')
            hosts = []
            for entry in block:
                rule = re.match(r'^\s*(Host|Match|Include)(?:\s*=\s*|\s+)(.*)', entry, re.I)
                if not rule:
                    if 'agent-remote add-host' in entry:
                        raise ValueError('Nested Add Host markers; use --keep-ssh-config to unregister only.')
                    if not hosts and entry.strip() and not entry.lstrip().startswith('#'):
                        raise ValueError('Marked block changes settings before Host; use --keep-ssh-config to unregister only.')
                    continue
                if rule[1].lower() != 'host':
                    raise ValueError('Marked block contains Match/Include rules; use --keep-ssh-config to unregister only.')
                hosts.append(shlex.split(rule[2], comments=True))
            if len(hosts) != 1 or [item.lower() for item in hosts[0]] != [alias.lower()]:
                raise ValueError('Marked block also affects other aliases; use --keep-ssh-config to unregister only.')
            block = None
            after_removed = True
        elif block is not None:
            block.append(line)
        else:
            if after_removed and line.strip() and not line.lstrip().startswith('#'):
                if not re.match(r'^\s*(Host|Match)(?:\s*=\s*|\s+)', line, re.I):
                    raise ValueError('SSH settings follow the marked block without a new Host/Match; use --keep-ssh-config to unregister only.')
                after_removed = False
            result.append(line)
    if block is not None:
        raise ValueError('Unclosed Add Host block; use --keep-ssh-config to unregister only.')
    return ''.join(result).encode('utf-8')


def atomic_write(path, data, mode):
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    fd, temp = tempfile.mkstemp(prefix='.remove-host-', dir=str(path.parent))
    try:
        with os.fdopen(fd, 'wb') as stream:
            os.fchmod(stream.fileno(), mode)
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temp, path)
    finally:
        if os.path.exists(temp):
            os.unlink(temp)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('alias', help='SSH alias registered with Add Host')
    parser.add_argument('--dry-run', action='store_true', help='show the removal without writing anything')
    parser.add_argument('--yes', action='store_true', help='apply the displayed removal without prompting')
    parser.add_argument('--keep-ssh-config', action='store_true', help='unregister only, keeping the SSH alias usable elsewhere')
    parser.add_argument('--ssh-home', help='home holding .ssh; defaults to the current account\'s passwd home')
    parser.add_argument('--state-dir', help='hub state directory; defaults to AGENT_REMOTE_STATE_DIR or <ssh-home>/.agent-remote')
    args = parser.parse_args()
    if not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9._-]*', args.alias):
        parser.error('alias must start with a letter/number and contain only letters, numbers, dots, underscores or hyphens')

    ssh_home = Path(args.ssh_home or pwd.getpwuid(os.getuid()).pw_dir).expanduser().resolve()
    state_dir = Path(args.state_dir or os.environ.get('AGENT_REMOTE_STATE_DIR') or ssh_home / '.agent-remote').expanduser().resolve()
    # Resolve the config's target so a user's symlink remains a symlink.
    config = (ssh_home / '.ssh/config').resolve()
    primary_record = state_dir / 'hosts' / (args.alias + '.json')
    records = list(dict.fromkeys([ssh_home / '.agent-remote/hosts' / (args.alias + '.json'), primary_record]))
    before = {path: snapshot(path) for path in [config] + records}
    config_data = before[config][0] if before[config] else b''
    remaining = config_data if args.keep_ssh_config else without_managed_block(config_data, args.alias)
    previous, all_removed = {}, True
    for path in records:
        if before[path] is None:
            if path == primary_record:
                all_removed = False
            continue
        data = json.loads(before[path][0])
        if not isinstance(data, dict) or data.get('alias') != args.alias:
            raise ValueError('Registration does not match the requested alias: %s' % path)
        previous.update(data)
        all_removed = all_removed and data.get('status') == 'removed'
    if all_removed and remaining == config_data:
        print('%s is already removed. Nothing changed.' % args.alias)
        return 0

    print('Remove SSH target: %s' % args.alias)
    if remaining != config_data:
        print('Remove its marked Add Host block from %s:' % config)
        print(''.join(difflib.unified_diff(config_data.decode().splitlines(True), remaining.decode().splitlines(True), fromfile=str(config), tofile=str(config), n=0)).rstrip())
    else:
        print('Keep SSH config (%s).' % ('--keep-ssh-config' if args.keep_ssh_config else 'no owned block to remove'))
    print('Unregister it from the hub SSH target list.')
    print('Keep identity files, known_hosts, cluster authorized_keys, chats and native runner definitions.')
    if args.dry_run:
        print('Preview only. Nothing changed.')
        return 0
    if not args.yes:
        if not sys.stdin.isatty():
            print('Nothing changed. Use --yes to apply this removal non-interactively.', file=sys.stderr)
            return 2
        if input('Remove %s? [y/N] ' % args.alias).strip().lower() != 'y':
            print('Cancelled. Nothing changed.')
            return 0

    lock = ssh_home / '.ssh/.agent-remote-hosts.lock'
    lock.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    with open(lock, 'a') as guard:
        try:
            fcntl.flock(guard, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise ValueError('Another host setup or removal is running. Finish or cancel it first.')
        # Never apply a preview against files changed while awaiting confirmation.
        if any(snapshot(path) != value for path, value in before.items()):
            raise ValueError('SSH configuration or registration changed. Run removal again to review the new state.')

        now = datetime.datetime.now(datetime.timezone.utc).isoformat()
        removed = dict(previous, alias=args.alias, status='removed', detail='Removed from the hub SSH target list.', updated=now)
        removed_bytes = (json.dumps(removed, indent=2) + '\n').encode()
        changes = {path: (removed_bytes, 0o600) for path in records if before[path] is not None or path == primary_record}
        if remaining != config_data:
            changes[config] = (remaining, before[config][1])

        backups = state_dir / 'host-removals'
        backups.mkdir(parents=True, exist_ok=True, mode=0o700)
        backup = Path(tempfile.mkdtemp(prefix=args.alias + '-', dir=str(backups)))
        manifest = []
        for index, path in enumerate(changes):
            original = before[path]
            name = str(index) + '.bak'
            if original is not None:
                atomic_write(backup / name, original[0], 0o600)
            manifest.append({'path': str(path), 'backup': name if original else None, 'mode': original[1] if original else None})
        atomic_write(backup / 'manifest.json', (json.dumps(manifest, indent=2) + '\n').encode(), 0o600)
        applied = []
        try:
            for path, (data, mode) in changes.items():
                atomic_write(path, data, mode)
                applied.append(path)
        except OSError:
            for path in reversed(applied):
                if before[path] is None:
                    path.unlink()
                else:
                    atomic_write(path, *before[path])
            raise
        print('Removed %s. Backup: %s' % (args.alias, backup))
        print('Reopen Add Host to refresh the list. Add Host can register this alias again later.')
        return 0


if __name__ == '__main__':
    try:
        sys.exit(main())
    except (OSError, ValueError) as error:
        print('remove-host: %s' % error, file=sys.stderr)
        sys.exit(1)
