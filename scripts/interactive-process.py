#!/usr/bin/env python3
"""A private PTY for the Add Host script. stdin is JSON {input: ...}; stdout is
JSON {output: ...}/{exit: ...}. Input is never echoed, logged, or persisted.
Only the hub chooses argv; this is not a browser-accessible general terminal.
"""
import codecs
import json
import os
import pty
import select
import signal
import sys
import termios
import time


def emit(value):
    print(json.dumps(value), flush=True)


def main():
    pid, fd = pty.fork()
    if pid == 0:
        attrs = termios.tcgetattr(0)
        attrs[3] &= ~(termios.ECHO | termios.ECHONL)
        termios.tcsetattr(0, termios.TCSANOW, attrs)
        os.execvp(sys.argv[1], sys.argv[1:])

    def stop(*_):
        raise SystemExit(130)

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    decoder = codecs.getincrementaldecoder('utf-8')(errors='replace')
    pending = b''
    deadline = time.monotonic() + 600
    try:
        while time.monotonic() < deadline:
            readable, _, _ = select.select([fd, 0], [], [], 1)
            if fd in readable:
                try:
                    chunk = os.read(fd, 8192)
                except OSError:
                    break
                if not chunk:
                    break
                emit({'output': decoder.decode(chunk)})
            if 0 in readable:
                chunk = os.read(0, 8192)
                if not chunk:
                    emit({'exit': 130})
                    return
                pending += chunk
                if len(pending) > 65536:
                    emit({'exit': 2})
                    return
                while b'\n' in pending:
                    line, pending = pending.split(b'\n', 1)
                    value = json.loads(line).get('input', '')
                    if not isinstance(value, str) or len(value) > 4096:
                        emit({'exit': 2})
                        return
                    os.write(fd, value.encode('utf-8'))
        else:
            emit({'output': '\nSetup timed out. You can run the connection check again.\n'})
            emit({'exit': 124})
            return
        _, status = os.waitpid(pid, 0)
        emit({'exit': os.WEXITSTATUS(status) if os.WIFEXITED(status) else 130})
    finally:
        # Includes ssh-copy-id and its authentication subprocesses.
        try:
            os.killpg(pid, signal.SIGTERM)
        except ProcessLookupError:
            pass
        os.close(fd)


if __name__ == '__main__':
    main()
