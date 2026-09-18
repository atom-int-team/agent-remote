#!/usr/bin/env python3
"""Exercise shared release publication in a temporary tree, without root/network."""
import importlib.util
import io
import json
import os
from pathlib import Path
import stat
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location('shared_pi', Path(__file__).resolve().parents[1] / 'scripts/install-pi-shared.py')
shared = importlib.util.module_from_spec(spec)
spec.loader.exec_module(shared)


class SharedPi(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix='ar-shared-installer-')
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.prefix = self.root / 'shared'
        self.env = dict(os.environ)

    def node(self, prefix):
        node = prefix / ('pi-node-' + shared.installer.NODE_VERSION) / 'bin/node'
        node.parent.mkdir(parents=True)
        node.write_text('#!/bin/sh\nprintf "v24.20.0\\n"\n')
        node.chmod(0o700)
        return node

    def agent(self, release, node, version):
        # This fixture also verifies that admin credentials/env are not used.
        self.assertNotEqual(os.environ['HOME'], self.env['HOME'])
        self.assertNotEqual(os.environ['NPM_CONFIG_USERCONFIG'], os.environ['NPM_CONFIG_GLOBALCONFIG'])
        self.assertNotIn('PI_CODING_AGENT_DIR', os.environ)
        pi = release / 'pi/bin/pi'
        pi.parent.mkdir(parents=True, exist_ok=True)
        pi.write_text('#!/bin/sh\nprintf "' + version + '\\n"\n')
        pi.chmod(0o700)
        return pi

    def invoke(self, *args, agent=None):
        # Only the root/ancestor checks are bypassed for this temp-tree test.
        with patch.object(shared, 'trusted_directory'), patch.object(shared.os, 'getuid', return_value=0), \
             patch.object(shared.installer, 'install_node', side_effect=self.node), \
             patch.object(shared.installer, 'install_agent', side_effect=agent or self.agent), \
             patch.object(sys, 'argv', ['install-pi-shared', '--prefix', str(self.prefix), *args]):
            shared.main()

    def test_publish_readable_repeat_and_keep_previous_release(self):
        old_umask = os.umask(0o077)
        self.addCleanup(os.umask, old_umask)
        self.invoke()
        manifest = self.prefix / 'installation.json'
        first = manifest.read_bytes()
        data = json.loads(first)
        self.assertEqual(manifest.stat().st_mode & 0o777, 0o644)
        self.assertEqual(Path(data['launcher']).stat().st_mode & 0o777, 0o755)
        self.assertEqual(Path(data['node']).stat().st_mode & 0o777, 0o755)
        for path in [self.prefix, self.prefix / 'releases', Path(data['launcher']).parent]:
            self.assertEqual(path.stat().st_mode & 0o777, 0o755)
        self.assertFalse(list(self.prefix.glob('.installer-home-*')))
        self.assertEqual(dict(os.environ), self.env)
        self.invoke()
        self.assertEqual(manifest.read_bytes(), first)
        self.invoke('--pi-version', '0.85.2')
        self.assertEqual(json.loads(manifest.read_text())['version'], '0.85.2')
        self.assertTrue(Path(data['launcher']).exists())

    def test_failed_release_leaves_manifest_and_environment(self):
        self.invoke()
        manifest = self.prefix / 'installation.json'
        previous = manifest.read_bytes()
        def fail(*args):
            raise ValueError('fixture download failure')
        with self.assertRaisesRegex(ValueError, 'download failure'):
            self.invoke('--pi-version', '0.85.2', agent=fail)
        self.assertEqual(manifest.read_bytes(), previous)
        self.assertEqual(dict(os.environ), self.env)
        self.assertFalse(list(self.prefix.glob('.installer-home-*')))

    def test_normal_user_cannot_publish_and_unsafe_parent_is_refused(self):
        with patch.object(shared.os, 'getuid', return_value=1000), \
             patch.object(sys, 'argv', ['install-pi-shared', '--prefix', str(self.prefix)]):
            with self.assertRaisesRegex(ValueError, 'administrator'):
                shared.main()
        with self.assertRaisesRegex(ValueError, 'root-owned'):
            shared.trusted_directory(self.root)
        self.assertFalse(self.prefix.exists())

    def test_dry_run_does_not_install(self):
        self.invoke('--dry-run')
        self.assertFalse(self.prefix.exists())

    def test_install_prints_exact_restart_command_for_invoking_user(self):
        with patch.dict(os.environ, SUDO_USER='alice'), patch('sys.stdout', new_callable=io.StringIO) as output:
            self.invoke()
        self.assertIn('sudo systemctl restart agent-remote@alice', output.getvalue())
        self.assertIn('refreshing the web page is not enough', output.getvalue())


if __name__ == '__main__':
    unittest.main()
