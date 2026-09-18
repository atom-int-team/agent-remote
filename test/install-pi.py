#!/usr/bin/env python3
"""Personal Pi installation in temporary state directories; no real hub edits."""
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import pwd
import shutil
import signal
import subprocess
import sys
import tarfile
import tempfile
import unittest
from unittest.mock import patch

sys.dont_write_bytecode = True
ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('install_pi', ROOT / 'scripts/install-pi.py')
installer = importlib.util.module_from_spec(spec)
spec.loader.exec_module(installer)
NODE = shutil.which('node')


class InstallPi(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="ar-pi-' literal-")
        self.addCleanup(self.temp.cleanup)
        self.home = Path(self.temp.name)
        self.state = self.home / '.agent-remote'
        self.state.mkdir(mode=0o700)
        self.config = self.state / 'config.toml'
        self.original = '# Keep comments and user settings\n[server]\nport=8765\ntoken="private-fixture-token"\n[llm]\nproxy=false\n[hosts.lab]\nrunner="login"\nssh_alias="lab"\nagent="codex"\n'
        self.config.write_text(self.original)
        self.config.chmod(0o600)
        (self.state / 'token').write_text('pairing-token-do-not-change')
        (self.state / 'hub.env').write_text('ANTHROPIC_API_KEY=fixture-secret')
        (self.state / 'hosts').mkdir()
        (self.state / 'hosts/lab.json').write_text('{"alias":"lab","status":"reachable"}')
        self.pi = self.home / "pi user's executable.js"
        self.pi.write_text('#!/usr/bin/env node\nif (process.argv[2] === "--version") console.log("0.85.1"); else process.exit(1);\n')
        self.pi.chmod(0o700)
        self.env = dict(os.environ, HOME=str(self.home))

    def cli(self, *args):
        return subprocess.run([str(ROOT / 'scripts/install-pi.sh'), '--state-dir', str(self.state), '--node', NODE,
                               '--agent-path', str(self.pi), *args], env=self.env, text=True, capture_output=True)

    def contents(self):
        return {str(p.relative_to(self.home)): p.read_bytes() for p in self.home.rglob('*') if p.is_file()}

    def test_dry_run_is_read_only_and_does_not_print_secrets(self):
        before = self.contents()
        result = self.cli('--dry-run', '--restart')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('[hosts.hub-pi.agents.pi]', result.stdout)
        self.assertNotIn('private-fixture-token', result.stdout + result.stderr)
        self.assertNotIn('fixture-secret', result.stdout + result.stderr)
        self.assertEqual(self.contents(), before)

    def test_install_preserves_config_credentials_and_registration_and_repeats(self):
        before = self.contents()
        result = self.cli()
        self.assertEqual(result.returncode, 0, result.stderr)
        installed = self.config.read_text()
        self.assertTrue(installed.startswith(self.original))
        self.assertEqual(installed.count('[hosts.hub-pi]'), 1)
        self.assertEqual(self.config.stat().st_mode & 0o777, 0o600)
        backups = list((self.state / 'pi-install-backups').glob('*/config.toml'))
        self.assertEqual(len(backups), 1)
        self.assertEqual(backups[0].read_text(), self.original)
        for path, data in before.items():
            if path != '.agent-remote/config.toml':
                self.assertEqual((self.home / path).read_bytes(), data)
        # A service's minimal PATH must still launch Pi with the selected Node.
        launch = subprocess.run([str(self.state / 'bin/pi'), '--version'], env={'PATH': '/usr/bin:/bin'}, capture_output=True, text=True)
        self.assertEqual(launch.returncode, 0, launch.stderr)
        self.assertEqual(launch.stdout.strip(), '0.85.1')
        after = self.contents()
        self.assertEqual(self.cli().returncode, 0)
        self.assertEqual(self.contents(), after)

    def test_existing_host_and_launcher_are_not_overwritten(self):
        self.config.write_text(self.original + '[hosts.hub-pi]\nrunner="local"\nagent="codex"\n')
        before = self.contents()
        result = self.cli()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('--host-name', result.stderr)
        self.assertEqual(self.contents(), before)
        self.assertEqual(self.cli('--host-name', 'my-pi').returncode, 0)
        launcher = self.state / 'bin/pi'
        launcher.write_text('#!/bin/sh\necho custom\n')
        before = self.contents()
        self.assertNotEqual(self.cli().returncode, 0)
        self.assertEqual(self.contents(), before)

    def test_global_pi_and_native_hosts_are_preserved(self):
        self.original += '[agents.pi]\ncommand=["/custom/pi", "--mode", "rpc"]\nmodel="custom/model"\n'
        self.config.write_text(self.original)
        self.assertEqual(self.cli().returncode, 0)
        self.assertTrue(self.config.read_text().startswith(self.original))
        self.assertNotIn('[agents.pi]', self.config.read_text()[len(self.original):])

    def test_package_install_publishes_manifest_instead_of_config(self):
        package = self.home / 'pi-prefix/lib/node_modules/@earendil-works/pi-coding-agent'
        (package / 'dist').mkdir(parents=True)
        (package / 'package.json').write_text('{"name": "@earendil-works/pi-coding-agent", "version": "0.85.1"}')
        self.pi = package / 'dist/cli.js'
        self.pi.write_text('#!/usr/bin/env node\nif (process.argv[2] === "--version") console.log("0.85.1"); else process.exit(1);\n')
        self.pi.chmod(0o755)
        before = self.contents()
        result = self.cli()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('installation.json', result.stdout)
        self.assertEqual(self.config.read_text(), self.original)
        self.assertFalse((self.state / 'pi-install-backups').exists())
        manifest = json.loads((self.state / 'pi/installation.json').read_text())
        self.assertEqual(manifest['packageRoot'], str(package.resolve()))
        self.assertEqual(manifest['launcher'], str((self.state / 'bin/pi').resolve()))
        self.assertEqual(manifest['version'], '0.85.1')
        for path, data in before.items():
            self.assertEqual((self.home / path).read_bytes(), data)
        after = self.contents()
        self.assertEqual(self.cli().returncode, 0)
        self.assertEqual(self.contents(), after)

    def test_malformed_config_has_no_secret_in_error(self):
        self.config.write_text('token = "private-fixture-token" junk')
        before = self.contents()
        result = self.cli()
        self.assertNotEqual(result.returncode, 0)
        self.assertNotIn('private-fixture-token', result.stdout + result.stderr)
        self.assertEqual(self.contents(), before)

    def test_failed_pi_leaves_config_and_existing_launcher(self):
        self.pi.write_text('#!/usr/bin/env node\nprocess.exit(42);\n')
        result = self.cli()
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(self.config.read_text(), self.original)
        self.assertFalse((self.state / 'bin/pi').exists())
        self.assertFalse((self.state / 'pi-install-backups').exists())

    def test_concurrent_config_edit_is_preserved(self):
        self.pi.write_text('#!/usr/bin/env node\nimport fs from "node:fs";\nfs.appendFileSync(' + json.dumps(str(self.config)) + ', "\\n# user edit\\n"); console.log("0.85.1");\n')
        result = self.cli()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('changed during installation', result.stderr)
        self.assertEqual(self.config.read_text(), self.original + '\n# user edit\n')
        self.assertFalse((self.state / 'bin/pi').exists())

    def test_config_symlink_is_refused(self):
        actual = self.state / 'elsewhere.toml'
        self.config.rename(actual)
        self.config.symlink_to(actual)
        result = self.cli()
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(actual.read_text(), self.original)

    def test_node_download_checksum_and_staged_install(self):
        archive = self.home / 'node.tar.gz'
        with tarfile.open(archive, 'w:gz') as bundle:
            payload = b'#!/bin/sh\necho v24.20.0\n'
            entry = tarfile.TarInfo('node-v24.20.0-linux-x64/bin/node')
            entry.size = len(payload)
            entry.mode = 0o755
            bundle.addfile(entry, io.BytesIO(payload))
        def download(url, path):
            if path.name == 'SHASUMS256.txt':
                path.write_text(hashlib.sha256(archive.read_bytes()).hexdigest() + '  node-v24.20.0-linux-x64.tar.gz\n')
            else:
                path.write_bytes(archive.read_bytes())
        with patch.object(installer, 'download', download), patch.object(installer.platform, 'machine', return_value='x86_64'):
            node = installer.install_node(self.state)
            self.assertEqual(installer.node_version(node), (24, 20, 0))
        shutil.rmtree(node.parent.parent)
        def corrupt(url, path):
            download(url, path)
            if path.name == 'SHASUMS256.txt':
                path.write_text('0' * 64 + '  node-v24.20.0-linux-x64.tar.gz\n')
        with patch.object(installer, 'download', corrupt), patch.object(installer.platform, 'machine', return_value='x86_64'):
            with self.assertRaisesRegex(ValueError, 'checksum'):
                installer.install_node(self.state)
        self.assertFalse(node.exists())

    @unittest.skipUnless(hasattr(os, 'pidfd_open') and hasattr(signal, 'pidfd_send_signal'),
                         'safe restart needs Linux pidfd support, which this Python lacks')
    def test_restart_only_signals_verified_own_hub(self):
        entry = self.home / 'app/packages/hub/dist/index.js'
        entry.parent.mkdir(parents=True)
        entry.write_text('setInterval(() => {}, 1000);\n')
        env = dict(self.env, AGENT_REMOTE_STATE_DIR=str(self.state))
        current = [subprocess.Popen([NODE, str(entry)], env=env)]
        unrelated = subprocess.Popen([NODE, '-e', 'setInterval(() => {}, 1000)'])
        def cleanup():
            for child in [*current, unrelated]:
                if child.poll() is None:
                    child.terminate()
                child.wait(timeout=10)
        self.addCleanup(cleanup)
        old_pid = current[0].pid
        group = Path('/proc/%s/cgroup' % old_pid).read_text().splitlines()[0].split(':', 2)[-1]
        def properties(unit, user=False):
            if current[-1].poll() is not None:
                current.append(subprocess.Popen([NODE, str(entry)], env=env))
            return {'ActiveState': 'active', 'Restart': 'always', 'MainPID': str(current[-1].pid),
                    'User': pwd.getpwuid(os.getuid()).pw_name, 'ControlGroup': group}
        with patch.object(installer, 'service_properties', properties):
            installer.restart_hub(self.state)
        self.assertNotEqual(current[-1].pid, old_pid)
        self.assertIsNone(unrelated.poll())
        with self.assertRaisesRegex(ValueError, 'another state directory'):
            installer.verify_hub_pid(current[-1].pid, properties('unused'), self.home, pwd.getpwuid(os.getuid()).pw_name)
        with self.assertRaisesRegex(ValueError, 'not an agent-remote hub'):
            installer.verify_hub_pid(unrelated.pid, properties('unused'), self.state, pwd.getpwuid(os.getuid()).pw_name)
        with self.assertRaisesRegex(ValueError, 'different user'):
            installer.verify_hub_pid(current[-1].pid, dict(properties('unused'), User='someone-else'), self.state, pwd.getpwuid(os.getuid()).pw_name)


if __name__ == '__main__':
    unittest.main()
