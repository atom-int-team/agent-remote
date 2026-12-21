#!/usr/bin/env python3
"""Exercise adapter deployment with isolated homes and a fake SSH transport."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / 'scripts/sync-workflow-extensions.py'
CONFIG = '''
[agents.custom]
history_dirs = ["~/.custom/agent/sessions"]
[hosts.local]
runner = "local"
[hosts.cluster]
ssh_alias = "remote"
[hosts.cluster.agents.custom]
history_dirs = ["~/.cluster/agent/sessions"]
[hosts.second]
ssh_alias = "remote"
'''
SSH = '''#!/usr/bin/env python3
import json, os, pathlib, shlex, subprocess, sys
payload = sys.stdin.read()
with open(os.environ['SYNC_LOG'], 'a') as log:
    log.write(json.dumps({'argv': sys.argv[1:], 'payload': json.loads(payload)}) + '\\n')
env = dict(os.environ, HOME=os.environ['REMOTE_HOME'])
subprocess.run(shlex.split(sys.argv[-1]), input=payload, text=True, env=env, check=True)
'''


class SyncWorkflow(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix='ar-sync-workflow-')
        self.addCleanup(temp.cleanup)
        base = Path(temp.name)
        self.home, self.remote = base / 'local', base / 'remote'
        self.home.mkdir()
        self.remote.mkdir()
        self.config = base / 'config.toml'
        self.config.write_text(CONFIG)
        self.log = base / 'ssh.jsonl'
        binaries = base / 'bin'
        binaries.mkdir()
        ssh = binaries / 'ssh'
        ssh.write_text(SSH)
        ssh.chmod(0o755)
        self.env = {**os.environ, 'HOME': str(self.home), 'REMOTE_HOME': str(self.remote),
                    'SYNC_LOG': str(self.log), 'PATH': str(binaries) + os.pathsep + os.environ['PATH']}

    def run_sync(self, *args):
        return subprocess.run([sys.executable, '-B', str(SCRIPT), '--config', str(self.config), *args],
                              env=self.env, capture_output=True, text=True, timeout=30)

    def assert_installed(self, home, directories):
        for directory in directories:
            actual = home / directory / 'agent/extensions/agent-remote-sessions.js'
            self.assertEqual(actual.read_bytes(), (ROOT / 'cluster/agent-sessions-extension.js').read_bytes())
        for name in ['codex-rpc-shim.py', 'model-catalog.py']:
            self.assertEqual((home / '.agent-remote/bin' / name).read_bytes(), (ROOT / 'cluster' / name).read_bytes())

    def test_syncs_local_custom_remote_and_codex_with_backups(self):
        stale = self.home / '.custom/agent/extensions/agent-remote-sessions.js'
        stale.parent.mkdir(parents=True)
        stale.write_text('old extension')
        result = self.run_sync()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assert_installed(self.home, ['.pi', '.custom'])
        self.assert_installed(self.remote, ['.pi', '.custom', '.cluster'])
        calls = [json.loads(line) for line in self.log.read_text().splitlines()]
        self.assertEqual(len(calls), 1, 'hosts sharing an SSH alias are synchronized once')
        backups = list((self.home / '.agent-remote/backups/workflow').glob('*/.custom/agent/extensions/*.js'))
        self.assertEqual(len(backups), 1)
        self.assertEqual(backups[0].read_text(), 'old extension')
        before = stale.stat().st_mtime_ns
        result = self.run_sync()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(stale.stat().st_mtime_ns, before, 'matching files are left alone')

    def test_host_filter_and_explicit_directory(self):
        result = self.run_sync('--host', 'cluster', '--agent-config-dir', '.explicit')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assert_installed(self.remote, ['.explicit'])
        self.assertFalse((self.remote / '.pi').exists())
        self.assertEqual(list(self.home.iterdir()), [])

    def test_dry_run_and_invalid_directory_do_not_write(self):
        result = self.run_sync('--dry-run')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('.cluster', result.stdout)
        self.assertFalse(self.log.exists())
        self.assertEqual(list(self.home.iterdir()), [])
        for directory in ['..', '.', '../escape']:
            result = self.run_sync('--agent-config-dir', directory)
            self.assertNotEqual(result.returncode, 0)
        self.assertFalse(self.log.exists())


if __name__ == '__main__':
    unittest.main()
