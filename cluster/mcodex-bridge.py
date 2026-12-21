#!/usr/bin/env python3
"""Batch-owned runner supervisor. Requires Python >=3.9; never starts a daemon."""
import argparse
from datetime import datetime
import json
import math
import os
from pathlib import Path
import signal
import socket
import stat
import subprocess
import sys
import tempfile
import time
import uuid


def daemon_version(codex):
    text = subprocess.check_output([codex, 'app-server', 'daemon', 'version'], text=True, timeout=30)
    data = json.loads(text)
    path, control = data.get('managedCodexPath'), data.get('socketPath')
    if data.get('status') != 'running' or not isinstance(path, str) or not Path(path).is_absolute() or not os.access(path, os.X_OK):
        raise RuntimeError('daemon version did not provide a running managedCodexPath')
    if not isinstance(control, str) or not Path(control).is_absolute():
        raise RuntimeError('daemon version did not provide an absolute socketPath')
    return data


def managed_probe_binary(state, job):
    """The batch's successful daemon-version health check is the seed authority."""
    path = state / ('job-' + job + '.health')
    if path.is_symlink():
        raise RuntimeError('unsafe batch health metadata')
    info = path.stat()
    if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise RuntimeError('batch health metadata must be private and owned')
    data = json.loads(path.read_text())
    binary = data.get('managedCodexPath')
    if data.get('status') != 'running' or not isinstance(binary, str) or not Path(binary).is_absolute() or not os.access(binary, os.X_OK):
        raise RuntimeError('batch health did not identify its managed binary')
    if not data.get('managedCodexVersion') or not str(data.get('socketPath', '')).startswith('/'):
        raise RuntimeError('batch health did not identify its managed version/socket')
    return binary


def allocation_expiry(job):
    value = os.environ.get('SLURM_JOB_END_TIME')
    if value and value.isdigit():
        return int(value)
    text = subprocess.check_output(['scontrol', 'show', 'job', job, '-o'], text=True, timeout=30)
    fields = dict(part.split('=', 1) for part in text.split() if '=' in part)
    end = fields.get('EndTime', '')
    if not end or end in ('Unknown', 'N/A', 'None'):
        raise RuntimeError('cannot determine allocation EndTime')
    return int(datetime.fromisoformat(end).timestamp())


def terminate(child):
    if child and child.poll() is None:
        child.terminate()
        try:
            # The runner stops its adapters in parallel within 5s. Killing it
            # first would orphan them still holding their journal locks.
            child.wait(timeout=15)
        except subprocess.TimeoutExpired:
            child.kill()
            child.wait()


# Restarting the runner ends every phone adapter on this node. One slow or
# failed `daemon version` (it has a 30s timeout under load) is not evidence
# that the daemon went away; a change of daemon identity is.
HEALTH_FAILURES_BEFORE_RESTART = 3


class Bridge:
    def __init__(self, args, job, node, state, codex_home, socket_dir, expiry, probe_binary):
        self.args, self.job, self.node, self.state, self.codex_home = args, job, node, state, codex_home
        self.descriptor = state / ('job-' + job + '.phone.json')
        self.control, self.endpoint = socket_dir / 'control.sock', socket_dir / 'endpoint.json'
        self.child, self.daemon_identity = None, None
        self.generation = uuid.uuid4().hex
        self.runtime_id = 'mcodex:' + job + ':' + node
        self.expiry = expiry
        self.probe_binary = probe_binary
        self.health_failures = 0

    def unpublish(self):
        # Never remove a replacement supervisor's publication.
        try:
            if self.descriptor.is_symlink():
                raise RuntimeError('unsafe bridge descriptor')
            current = json.loads(self.descriptor.read_text())
            if current.get('ownerPid') == os.getpid() and current.get('generation') == self.generation:
                self.descriptor.unlink(missing_ok=True)
        except FileNotFoundError:
            pass

    def reset(self):
        self.unpublish()
        terminate(self.child)
        self.child = None
        self.daemon_identity = None

    def tick(self):
        try:
            version = daemon_version(self.probe_binary)
            sock = os.stat(version['socketPath'])
            pidfile = Path(os.environ['CODEX_HOME']) / 'app-server-daemon' / 'daemon.pid'
            pid = pidfile.read_text() if pidfile.exists() else ''
        except Exception as exc:
            self.health_failures += 1
            print('mcodex bridge: daemon health check failed (%d/%d): %s'
                  % (self.health_failures, HEALTH_FAILURES_BEFORE_RESTART, exc), flush=True)
            if self.health_failures >= HEALTH_FAILURES_BEFORE_RESTART:
                self.reset()
            return
        self.health_failures = 0
        self.probe_binary = version['managedCodexPath']
        identity = (version['managedCodexPath'], version.get('managedCodexVersion'), sock.st_dev, sock.st_ino, pid)
        try:
            if identity != self.daemon_identity or self.child is None or self.child.poll() is not None:
                self.unpublish()
                terminate(self.child)
                self.generation = uuid.uuid4().hex
                self.daemon_identity = identity
                self.control.unlink(missing_ok=True)
                remaining = max(1, math.ceil(self.expiry - time.time()))
                self.child = subprocess.Popen([sys.executable, self.args.runner, '--socket', str(self.control),
                                               '--endpoint', str(self.endpoint), '--idle-timeout', '0',
                                               '--walltime-seconds', str(remaining),
                                               '--runtime-id', self.runtime_id, '--generation', self.generation,
                                               '--owner-pid', str(os.getpid())])
            if self.control.exists() and self.child.poll() is None:
                self.publish(version)
        except Exception as exc:
            self.reset()
            print('mcodex bridge:', exc, flush=True)

    def publish(self, version):
        data = {'jobId': self.job, 'node': self.node, 'codexHome': self.codex_home, 'socketPath': str(self.control),
                'managedCodexPath': version['managedCodexPath'], 'daemonSocketPath': version['socketPath'],
                'managedCodexVersion': version.get('managedCodexVersion'), 'expiresAt': self.expiry * 1000,
                'runtimeId': self.runtime_id, 'generation': self.generation, 'ownerPid': os.getpid()}
        with tempfile.NamedTemporaryFile(mode='w', dir=self.state, prefix='.phone-', delete=False) as file:
            tmp = Path(file.name)
            json.dump(data, file)
        try:
            tmp.replace(self.descriptor)
        finally:
            tmp.unlink(missing_ok=True)


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('--codex', required=True)
    p.add_argument('--state', required=True)
    p.add_argument('--runner', default=str(Path(__file__).with_name('runner.py')))
    args = p.parse_args()
    job = os.environ['SLURM_JOB_ID']
    node = socket.gethostname().split('.')[0]
    state = Path(args.state)
    if state.is_symlink() or state.stat().st_uid != os.getuid() or state.stat().st_mode & 0o077:
        raise RuntimeError('bridge state directory must be private, owned, and not a symlink')
    codex_home = str(Path(os.environ['CODEX_HOME']).resolve())
    if not codex_home.endswith('/nodes/' + node):
        raise RuntimeError('CODEX_HOME does not match the selected compute node')
    os.umask(0o077)
    expiry, probe_binary = allocation_expiry(job), managed_probe_binary(state, job)
    socket_dir = Path(tempfile.mkdtemp(prefix='ar-mcodex-' + job + '-', dir='/tmp'))
    stopped = False
    bridge = Bridge(args, job, node, state, codex_home, socket_dir, expiry, probe_binary)

    def stop(*_):
        nonlocal stopped
        stopped = True
    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    try:
        while not stopped:
            bridge.tick()
            for _ in range(20):
                if stopped:
                    break
                time.sleep(.25)
    finally:
        bridge.unpublish()
        terminate(bridge.child)
        for file in socket_dir.iterdir():
            file.unlink(missing_ok=True)
        socket_dir.rmdir()


if __name__ == '__main__':
    main()
