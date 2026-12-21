#!/usr/bin/env python3
"""Exercise real ensure processes/flock with a local fake scheduler; no SSH."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
SCHEDULER = r'''#!/usr/bin/env python3
import fcntl, json, os
from pathlib import Path
import sys, time
root = Path(os.environ['FAKE_SCHEDULER'])
command = Path(sys.argv[0]).name
args = sys.argv[1:]
def value(flag):
    return args[args.index(flag) + 1]
def event(kind, node):
    with open(root / 'events', 'a') as out:
        fcntl.flock(out, fcntl.LOCK_EX)
        out.write(json.dumps({'kind':kind,'node':node,'time':time.monotonic()}) + '\n')
        out.flush()
if command == 'sinfo':
    for node in value('-n').split(','): print(node + '|idle|0/64/0/64|none')
    sys.exit(0)
if command == 'sbatch':
    node = next(arg.split('=',1)[1] for arg in args if arg.startswith('--nodelist='))
    event('begin', node)
    # Submission deliberately stays in flight so a shared/wrong-node ensure
    # lock would prevent the other node from entering this interval.
    time.sleep(.75)
with open(root / 'scheduler.lock', 'a') as lock:
    fcntl.flock(lock, fcntl.LOCK_EX)
    path = root / 'jobs.json'
    jobs = json.loads(path.read_text()) if path.exists() else []
    if command == 'squeue':
        for job in jobs:
            print('{id}|PENDING|{name}|mcodex-phone-v1|(null)|{node}|Resources'.format(**job))
    elif command == 'sbatch':
        job = {'id':str(100 + len(jobs)), 'name':value('-J'), 'node':node}
        jobs.append(job)
        temporary = root / 'jobs.tmp'
        temporary.write_text(json.dumps(jobs))
        temporary.replace(path)
        print(job['id'])
    else:
        raise RuntimeError('unexpected fake scheduler command: ' + command)
if command == 'sbatch': event('end', node)
'''

# Only replace the local-host identity check. All argument parsing, filesystem
# checks, per-node flock, queue queries and submissions run the real helper.
ENTRY = r'''
import os, pathlib, runpy, socket, sys, time
socket.gethostname = lambda: 'login01'
while not pathlib.Path(os.environ['ENSURE_START']).exists(): time.sleep(.005)
sys.argv = [sys.argv[1], *sys.argv[2:]]
runpy.run_path(sys.argv[0], run_name='__main__')
'''


class ConcurrentEnsure(unittest.TestCase):
    def test_eight_callers_per_node_submit_once_and_nodes_do_not_share_lock(self):
        with tempfile.TemporaryDirectory(prefix='mcodex-concurrent-') as temp:
            root = Path(temp)
            binary = root / 'bin'
            binary.mkdir()
            for name in ('squeue', 'sbatch', 'sinfo'):
                path = binary / name
                path.write_text(SCHEDULER.replace('#!/usr/bin/env python3', '#!' + sys.executable, 1))
                path.chmod(0o700)
            service = root / 'service'
            service.write_text('#!/bin/sh\nexit 0\n')
            service.chmod(0o700)
            env = dict(os.environ, PATH=str(binary) + os.pathsep + os.environ['PATH'],
                       CODEX_CLUSTER_BASE_HOME=str(root / 'home'), FAKE_SCHEDULER=temp,
                       ENSURE_START=str(root / 'start'))
            children = []
            try:
                for node in ('cnode04', 'cnode05'):
                    for _ in range(8):
                        child = subprocess.Popen([sys.executable, '-c', ENTRY,
                                                  str(ROOT / 'cluster/mcodex-ensure.py'),
                                                  '--login-host', 'login01',
                                                  '--node', node, '--service', str(service)],
                                                 env=env, text=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
                        children.append((node, child))
                (root / 'start').touch()
                results = {node: [] for node in ('cnode04', 'cnode05')}
                for node, child in children:
                    stdout, stderr = child.communicate(timeout=20)
                    self.assertEqual(child.returncode, 0, stderr + stdout)
                    result = json.loads(stdout)
                    self.assertEqual(result['node'], node)
                    self.assertEqual(result['status'], 'pending')
                    results[node].append(result['jobId'])
                jobs = json.loads((root / 'jobs.json').read_text())
                self.assertEqual(len(jobs), 2, '16 simultaneous ensure processes must submit exactly two jobs')
                self.assertEqual({job['name'] for job in jobs}, {'codex-cnode04', 'codex-cnode05'})
                for node, ids in results.items():
                    self.assertEqual(len(set(ids)), 1, node + ': all eight callers reuse the same pending allocation')
                    self.assertTrue((root / 'home/slurm' / ('ensure-' + node + '.lock')).is_file())
                self.assertNotEqual(results['cnode04'][0], results['cnode05'][0])
                events = [json.loads(line) for line in (root / 'events').read_text().splitlines()]
                intervals = {node: {event['kind']: event['time'] for event in events if event['node'] == node}
                             for node in results}
                self.assertEqual(len(events), 4, 'only one submission interval per node')
                self.assertLess(max(interval['begin'] for interval in intervals.values()),
                                min(interval['end'] for interval in intervals.values()),
                                'different nodes submit concurrently under independent per-node locks')
            finally:
                for _, child in children:
                    if child.poll() is None:
                        child.kill()
                        child.wait()


if __name__ == '__main__':
    unittest.main()
