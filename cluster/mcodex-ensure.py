#!/usr/bin/env python3
"""Login-only allocation rendezvous. JSON stdout; never attaches to a live daemon."""
import argparse
import copy
import fcntl
import json
import os
from pathlib import Path
import re
import socket
import stat
import subprocess
import sys

LEGACY = 'This allocation predates phone access. Restart mcodex after its work finishes.'
MARKER = 'mcodex-phone-v1'
NODE_RE = re.compile(r'^[A-Za-z0-9][A-Za-z0-9_.-]*$')


def parse_nodes(raw):
    if not raw:
        return ()
    values = [item.strip() for item in (raw.split(',') if isinstance(raw, str) else raw) if item and item.strip()]
    for name in values:
        if name == 'base' or not NODE_RE.fullmatch(name):
            raise RuntimeError('invalid node: ' + name)
    return tuple(dict.fromkeys(values))


def resolve_login_host(args):
    value = (getattr(args, 'login_host', None) or os.environ.get('MCODEX_LOGIN_HOST') or '').strip()
    if value and not NODE_RE.fullmatch(value):
        raise RuntimeError('invalid login host: ' + value)
    return value


def require_login_host(args, compute_nodes):
    current = socket.gethostname().split('.')[0]
    expected = resolve_login_host(args)
    if expected:
        if current != expected:
            raise RuntimeError('mcodex ensure must run on ' + expected)
        return
    if os.environ.get('SLURM_JOB_ID') or os.environ.get('SLURMD_NODENAME') or current in compute_nodes:
        raise RuntimeError('mcodex ensure must run on the cluster login host, not a compute node (set --login-host or MCODEX_LOGIN_HOST)')


def run(args):
    return subprocess.check_output(args, text=True).strip()


def scheduler_nodes(args, nodes):
    text = run(['sinfo', '-N', '-h', '-p', args.partition, '-n', ','.join(nodes), '-o', '%N|%t|%C|%E'])
    result = {}
    for line in text.splitlines():
        fields = line.strip().split('|', 3)
        if len(fields) != 4:
            raise RuntimeError('invalid scheduler node response')
        node, state, cpus, reason = fields
        counts = cpus.split('/')
        valid_cpus = len(counts) == 4 and all(re.fullmatch(r'[0-9]+', value) for value in counts)
        idle = int(counts[1]) if valid_cpus else 0
        # Slurm suffixes (* unresponsive, ~ powered down, $ maintenance, etc.)
        # are meaningful. Never strip them and accidentally admit that node.
        result[node] = {'nodeState': state, 'nodeReason': reason,
                        'nodeUnavailable': state not in ('idle', 'mix', 'alloc') or not valid_cpus,
                        'idleCpus': idle}
    return {node: result.get(node, {'nodeState': 'unknown', 'nodeReason': 'No scheduler response',
                                   'nodeUnavailable': True, 'idleCpus': 0}) for node in nodes}


def node_details(info, queue_reason=''):
    return {key: info[key] for key in ('nodeState', 'nodeReason', 'nodeUnavailable')} | {'queueReason': queue_reason}


def ensure(args):
    configured_nodes = parse_nodes(getattr(args, 'nodes', None) or os.environ.get('MCODEX_NODES'))
    known_compute = set(configured_nodes)
    if args.node:
        known_compute.add(args.node)
    require_login_host(args, known_compute)
    if not args.node:
        nodes = configured_nodes
        if not nodes:
            raise RuntimeError('mcodex ensure without --node requires --nodes or MCODEX_NODES')
        scheduler = scheduler_nodes(args, nodes)
        candidates = []
        legacy = []
        for node in nodes:
            if scheduler[node]['nodeUnavailable']:
                continue
            probe = copy.copy(args)
            probe.node, probe.probe = node, True
            probe._scheduler = scheduler
            try:
                candidates.append((node, ensure(probe)))
            except RuntimeError as exc:
                if str(exc) != LEGACY:
                    raise
                legacy.append(node)
        selected_node = None
        for status in ('ready', 'starting'):
            match = next((node for node, data in candidates if data['status'] == status), None)
            if match:
                selected_node = match
                break
        if selected_node is None:
            free = [(node, data) for node, data in candidates if data['status'] in ('pending', 'absent')
                    and scheduler[node]['idleCpus'] >= args.cpus]
            free.sort(key=lambda item: (item[1]['status'] != 'pending', item[0]))
            selected_node = free[0][0] if free else None
        if selected_node is None:
            selected_node = next((node for node, data in candidates if data['status'] == 'pending'), None)
        if selected_node is None:
            # Healthy but busy nodes can queue work; unavailable/unknown nodes
            # were excluded before any allocation descriptor was considered.
            selected_node = next((node for node, data in candidates if data['status'] == 'absent'), None)
        if selected_node is None:
            if legacy and not candidates:
                raise RuntimeError(LEGACY)
            reasons = '; '.join(node + ': ' + info['nodeState'] + ' (' + info['nodeReason'] + ')'
                                for node, info in scheduler.items())
            raise RuntimeError('No available mcodex node. ' + reasons)
        selected = copy.copy(args)
        selected.node = selected_node
        # Recheck under the selected node's lock; do not trust the selection
        # snapshot if Slurm drained it while the probes were in flight.
        data = ensure(selected)
        if data.get('nodeUnavailable'):
            raise RuntimeError('Selected mcodex node became unavailable: ' + selected_node)
        return data
    if not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.-]*', args.node):
        raise RuntimeError('invalid node')
    base = Path(os.environ.get('CODEX_CLUSTER_BASE_HOME', str(Path.home() / '.codex')))
    state = base / 'slurm'
    if state.is_symlink():
        raise RuntimeError('mcodex state directory must not be a symlink')
    state.mkdir(mode=0o700, parents=True, exist_ok=True)
    info = state.stat()
    if info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise RuntimeError('mcodex state directory must be private and owned by this user')
    # BeeGFS locks are node-local: enforce the ONE login host above.
    fd = os.open(str(state / ('ensure-' + args.node + '.lock')),
                 os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    info = os.fstat(fd)
    if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        os.close(fd)
        raise RuntimeError('unsafe mcodex ensure lock')
    with os.fdopen(fd, 'a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        scheduler = getattr(args, '_scheduler', None) or scheduler_nodes(args, (args.node,))
        node_info = scheduler[args.node]
        rows = run(['squeue', '-h', '-u', str(os.getuid()), '-p', args.partition,
                    '-t', 'RUNNING,PENDING,CONFIGURING', '-o', '%i|%T|%j|%k|%N|%n|%R']).splitlines()
        matches = []
        name = args.job_name + '-' + args.node
        for row in rows:
            jid, status, jobname, comment, nodes, requested, queue_reason = row.split('|', 6)
            # Node-specific new jobs include pending ones; legacy jobs on this
            # node must be refused rather than silently allocated around.
            if jobname == name or (jobname == args.job_name and args.node in (nodes + ',' + requested).split(',')):
                if comment != MARKER:
                    raise RuntimeError(LEGACY)
                matches.append((jid, status, queue_reason))
        if len(matches) > 1:
            raise RuntimeError('multiple mcodex allocations match this node')
        if not matches:
            if args.probe:
                return dict(status='absent', node=args.node, **node_details(node_info))
            if node_info['nodeUnavailable']:
                raise RuntimeError('Cannot submit mcodex on ' + args.node + ': ' + node_info['nodeState'] + ' (' + node_info['nodeReason'] + ')')
            service = str(Path(args.service).expanduser())
            if not os.access(service, os.X_OK):
                raise RuntimeError('phone-enabled persistent-job is not installed; review the opt-in installer')
            jid = run(['sbatch', '--parsable', '-N1', '-n1', '--nodelist=' + args.node,
                       '-p', args.partition, '-J', name, '-c', str(args.cpus), '-t', args.time,
                       '--comment=' + MARKER, '--dependency=singleton', '--signal=B:USR1@120',
                       '--no-requeue', '--output=' + str(state / 'job-%j.log'),
                       service, args.codex, str(state), args.helpers]).split(';')[0]
            if not jid.isdigit():
                raise RuntimeError('invalid sbatch response')
            return dict(status='pending', jobId=jid, node=args.node, **node_details(node_info))
        jid, status, queue_reason = matches[0]
        if status != 'PENDING':
            queue_reason = ''
        if not jid.isdigit():
            raise RuntimeError('invalid Slurm job ID')
        failed = state / ('job-' + jid + '.failed')
        if failed.exists():
            raise RuntimeError(failed.read_text().strip())
        descriptor = state / ('job-' + jid + '.phone.json')
        if descriptor.is_symlink():
            raise RuntimeError('unsafe mcodex descriptor')
        if status == 'RUNNING' and descriptor.exists():
            info = descriptor.stat()
            if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
                raise RuntimeError('unsafe mcodex descriptor permissions')
            data = json.loads(descriptor.read_text())
            if data.get('jobId') != jid or data.get('node') != args.node:
                raise RuntimeError('allocation descriptor identity mismatch')
            return dict(data, status='ready', **node_details(node_info, queue_reason))
        return dict(status='pending' if status == 'PENDING' else 'starting', jobId=jid, node=args.node, **node_details(node_info, queue_reason))


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('--node')
    p.add_argument('--nodes', help='comma-separated candidate compute nodes (fallback: MCODEX_NODES)')
    p.add_argument('--login-host', help='required login hostname for serialization (fallback: MCODEX_LOGIN_HOST)')
    p.add_argument('--partition', default='agent')
    p.add_argument('--job-name', default='codex')
    p.add_argument('--cpus', type=int, default=2)
    p.add_argument('--time', default='24:00:00')
    p.add_argument('--service', default='~/.agent-remote/bin/mcodex-persistent-job')
    p.add_argument('--helpers', default=os.environ.get('MCODEX_HELPERS', str(Path.home() / 'share/codex/lib')))
    p.add_argument('--codex', default=str(Path.home() / '.local/bin/codex'))
    p.add_argument('--probe', action='store_true')
    try:
        print(json.dumps(ensure(p.parse_args())))
    except Exception as exc:
        print(json.dumps({'status': 'error', 'error': str(exc)}))
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
