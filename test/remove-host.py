#!/usr/bin/env python3
"""Removal tests against temporary homes; never reads the user's SSH files."""
import fcntl
import json
from pathlib import Path
import subprocess
import tempfile
import unittest

SCRIPT = Path(__file__).resolve().parents[1] / 'scripts/remove-host.sh'


def block(alias='lab', settings=None):
    return ('# >>> agent-remote add-host %s (2026-09-07T00:00:00Z) >>>\n' % alias
            + (settings or 'Host %s\n HostName login.example\n IdentityFile ~/.ssh/shared\n' % alias)
            + '# <<< agent-remote add-host %s <<<\n' % alias)


class RemoveHost(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='ar-remove-')
        self.addCleanup(self.temp.cleanup)
        self.home = Path(self.temp.name) / 'home'
        self.state = Path(self.temp.name) / 'state'
        self.config = self.home / '.ssh/config'
        self.config.parent.mkdir(parents=True)
        self.record = self.state / 'hosts/lab.json'
        self.record.parent.mkdir(parents=True)
        self.record.write_text(json.dumps({'alias': 'lab', 'status': 'reachable', 'wrote': [str(self.config)]}))
        self.record.chmod(0o600)
        self.other = '# user maintained\nHost personal\n HostName personal.example\n'
        self.original = self.other + '\n' + block() + '\n' + block('other')
        self.config.write_text(self.original)
        self.config.chmod(0o640)
        for name in ['shared', 'shared.pub', 'known_hosts', 'authorized_keys']:
            (self.config.parent / name).write_text('keep ' + name)

    def run_cli(self, *args):
        return subprocess.run([str(SCRIPT), 'lab', '--ssh-home', str(self.home), '--state-dir', str(self.state), *args],
                              input='', capture_output=True, text=True)

    def tree(self):
        return {str(p.relative_to(self.temp.name)): (p.read_bytes(), p.stat().st_mode)
                for p in Path(self.temp.name).rglob('*') if p.is_file()}

    def test_preview_and_noninteractive_confirmation_do_not_write(self):
        before = self.tree()
        result = self.run_cli('--dry-run')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('-Host lab', result.stdout)
        self.assertEqual(self.tree(), before)
        self.assertEqual(self.run_cli().returncode, 2)
        self.assertEqual(self.tree(), before)

    def test_removal_backups_permissions_preservation_and_idempotency(self):
        before = self.tree()
        result = self.run_cli('--yes')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.config.read_text(), self.original.replace(block(), ''))
        self.assertEqual(self.config.stat().st_mode & 0o777, 0o640)
        self.assertEqual(json.loads(self.record.read_text())['status'], 'removed')
        self.assertEqual(self.record.stat().st_mode & 0o777, 0o600)
        for name in ['shared', 'shared.pub', 'known_hosts', 'authorized_keys']:
            self.assertEqual((self.config.parent / name).read_text(), 'keep ' + name)
        backup, = (self.state / 'host-removals').iterdir()
        self.assertEqual(backup.stat().st_mode & 0o777, 0o700)
        for item in json.loads((backup / 'manifest.json').read_text()):
            data, mode = before[str(Path(item['path']).relative_to(self.temp.name))]
            self.assertEqual((backup / item['backup']).read_bytes(), data)
            self.assertEqual(item['mode'], mode & 0o777)
        after = self.tree()
        self.assertEqual(self.run_cli('--yes').returncode, 0)
        self.assertEqual(self.tree(), after)

    def test_manual_config_and_legacy_registration(self):
        self.config.write_text('Host lab\n HostName manually-configured.example\n')
        legacy = self.home / '.agent-remote/hosts/lab.json'
        legacy.parent.mkdir(parents=True)
        legacy.write_bytes(self.record.read_bytes())
        original = self.config.read_bytes()
        self.assertEqual(self.run_cli('--yes').returncode, 0)
        self.assertEqual(self.config.read_bytes(), original)
        self.assertEqual(json.loads(legacy.read_text())['status'], 'removed')
        self.assertEqual(json.loads(self.record.read_text())['status'], 'removed')

    def test_ambiguous_blocks_refuse_edits(self):
        for data in [block(settings='Host lab other\n HostName shared.example\n'),
                     block(settings='Host lab\n Include more.conf\n'),
                     block(settings='Host lab\n Match all\n'),
                     block(settings='User shared\nHost lab\n'),
                     block().split('# <<<')[0],
                     block() + ' User attached-outside-marker\n',
                     block(settings=block() + 'Host lab\n')]:
            with self.subTest(data=data):
                self.config.write_text(self.other + data)
                before = self.tree()
                result = self.run_cli('--yes')
                self.assertEqual(result.returncode, 1)
                self.assertIn('--keep-ssh-config', result.stderr)
                self.assertEqual(self.tree(), before)
        original = self.config.read_bytes()
        self.assertEqual(self.run_cli('--yes', '--keep-ssh-config').returncode, 0)
        self.assertEqual(self.config.read_bytes(), original)

    def test_config_symlink_is_preserved(self):
        target = self.home / 'shared-config'
        self.config.rename(target)
        self.config.symlink_to(target)
        self.assertEqual(self.run_cli('--yes').returncode, 0)
        self.assertTrue(self.config.is_symlink())
        self.assertEqual(target.read_text(), self.original.replace(block(), ''))

    def test_registration_symlink_refused(self):
        target = self.state / 'different-registration.json'
        self.record.rename(target)
        self.record.symlink_to(target)
        before = self.tree()
        self.assertEqual(self.run_cli('--yes').returncode, 1)
        self.assertEqual(self.tree(), before)

    def test_setup_lock_refuses_removal(self):
        with (self.config.parent / '.agent-remote-hosts.lock').open('a') as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            before = self.tree()
            result = self.run_cli('--yes')
            self.assertEqual(result.returncode, 1)
            self.assertIn('Another host setup', result.stderr)
            self.assertEqual(self.tree(), before)

    def test_invalid_alias(self):
        before = self.tree()
        result = subprocess.run([str(SCRIPT), '../escape', '--ssh-home', str(self.home), '--yes'], capture_output=True)
        self.assertEqual(result.returncode, 2)
        self.assertEqual(self.tree(), before)


if __name__ == '__main__':
    unittest.main()
