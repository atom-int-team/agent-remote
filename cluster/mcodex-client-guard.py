#!/usr/bin/env python3
"""Private normal-Codex admission guard; install as ~/.local/bin/codex."""
import fcntl
import json
import os
from pathlib import Path
import re
import signal
import socket
import stat
import subprocess
import sys

# Deployment inspection must find this exact marker in the installed wrapper.
MCODEX_HANDOFF_GUARD_V1 = True
NODE_RE = re.compile(r'^[A-Za-z0-9][A-Za-z0-9_.-]*$')


def should_guard(home, node):
    if not node or node == 'base' or not NODE_RE.fullmatch(node):
        return False
    configured = [item.strip() for item in os.environ.get('MCODEX_NODES', '').split(',') if item.strip()]
    if configured:
        return node in configured
    login_host = os.environ.get('MCODEX_LOGIN_HOST', '').strip()
    if login_host and node == login_host:
        return False
    node_home = home / '.codex' / 'nodes' / node
    return node_home.exists() or node_home.is_symlink()


def private(path, directory=False):
    for part in (path, *path.parents):
        if part.is_symlink():
            raise RuntimeError('symlink in guarded path')
    info = path.stat()
    if info.st_uid != os.getuid() or info.st_mode & 0o077 or not (stat.S_ISDIR(info.st_mode) if directory else stat.S_ISREG(info.st_mode)):
        raise RuntimeError('guarded path must be private and owned')
    return path


def client_lock(home):
    private(home, True)
    path = home / '.handoff-clients.lock'
    fd = os.open(path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
    try:
        private(path)
        info = os.fstat(fd)
        current = path.stat()
        if (info.st_dev, info.st_ino) != (current.st_dev, current.st_ino):
            raise RuntimeError('guard lock changed during admission')
        try:
            fcntl.flock(fd, fcntl.LOCK_SH | fcntl.LOCK_NB)
        except BlockingIOError as error:
            raise RuntimeError('Codex node is busy with conversation maintenance; retry shortly') from error
        marker = home / '.handoff-maintenance.json'
        if marker.exists() or marker.is_symlink():
            # Validate even malformed markers, then fail closed until explicit release.
            private(marker)
            json.loads(marker.read_text())
            raise RuntimeError('Codex node is paused for conversation maintenance; retry after it completes')
        return fd
    except BaseException:
        os.close(fd)
        raise


def run(argv):
    home = Path.home().resolve()
    original = home / '.local' / 'bin' / 'codex-without-handoff-guard'
    private(original)
    node = socket.gethostname().split('.')[0]
    # The original launcher owns the outside-allocation refusal/login behavior.
    fd = client_lock(home / '.codex' / 'nodes' / node) if should_guard(home, node) else None
    previous = {}
    try:
        child = subprocess.Popen([str(original), *argv], close_fds=True)
        def forward(number, _frame):
            try:
                child.send_signal(number)
            except ProcessLookupError:
                pass
        for number in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
            previous[number] = signal.signal(number, forward)
        result = child.wait()
        return result if result >= 0 else 128 - result
    finally:
        for number, handler in previous.items():
            signal.signal(number, handler)
        if fd is not None:
            os.close(fd)


if __name__ == '__main__':
    try:
        sys.exit(run(sys.argv[1:]))
    except Exception as error:
        print('codex: ' + str(error), file=sys.stderr)
        sys.exit(75)
