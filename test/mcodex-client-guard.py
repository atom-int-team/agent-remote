#!/usr/bin/env python3
import fcntl
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('guard', Path(__file__).resolve().parents[1] / 'cluster/mcodex-client-guard.py')
guard = importlib.util.module_from_spec(spec)
spec.loader.exec_module(guard)


class GuardTests(unittest.TestCase):
    def test_admission_and_security(self):
        with tempfile.TemporaryDirectory() as temp:
            home = Path(temp).resolve()
            fd = guard.client_lock(home)
            other = os.open(home / '.handoff-clients.lock', os.O_RDWR)
            try:
                with self.assertRaises(BlockingIOError):
                    fcntl.flock(other, fcntl.LOCK_EX | fcntl.LOCK_NB)
            finally:
                os.close(fd)
            fcntl.flock(other, fcntl.LOCK_EX | fcntl.LOCK_NB)
            with self.assertRaisesRegex(RuntimeError, 'busy'):
                guard.client_lock(home)
            os.close(other)
            marker = home / '.handoff-maintenance.json'
            marker.write_text(json.dumps({'phase':'paused'})); marker.chmod(0o600)
            with self.assertRaisesRegex(RuntimeError, 'paused'):
                guard.client_lock(home)
            marker.unlink()
            (home / '.handoff-clients.lock').chmod(0o644)
            with self.assertRaisesRegex(RuntimeError, 'private'):
                guard.client_lock(home)
            (home / '.handoff-clients.lock').unlink()
            (home / '.handoff-clients.lock').symlink_to(home / 'missing')
            with self.assertRaises(OSError):
                guard.client_lock(home)

    def test_lifetime_and_no_inherited_lock(self):
        with tempfile.TemporaryDirectory() as temp:
            home = Path(temp).resolve()
            binary = home / '.local/bin'; binary.mkdir(parents=True)
            original = binary / 'codex-without-handoff-guard'
            original.write_text('#!/bin/sh\nexit 23\n'); original.chmod(0o700)
            node = home / '.codex/nodes/cnode04'; node.mkdir(parents=True, mode=0o700)
            real_popen = subprocess.Popen
            def launch(argv, **kwargs):
                self.assertEqual(kwargs['close_fds'], True)
                fd = os.open(node / '.handoff-clients.lock', os.O_RDWR)
                try:
                    with self.assertRaises(BlockingIOError):
                        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                finally:
                    os.close(fd)
                return real_popen(argv, **kwargs)
            with patch.object(Path, 'home', return_value=home), patch.object(guard.socket, 'gethostname', return_value='cnode04.cluster'), patch.object(guard.subprocess, 'Popen', side_effect=launch):
                self.assertEqual(guard.run(['--version']),23)
            fd = os.open(node / '.handoff-clients.lock', os.O_RDWR)
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB); os.close(fd)
            with patch.object(Path, 'home', return_value=home), patch.object(guard.socket, 'gethostname', return_value='login'), patch.object(guard, 'client_lock', side_effect=AssertionError('login accessed DB home')):
                self.assertEqual(guard.run([]),23)
            # Even if a login-side copy directory exists, MCODEX_LOGIN_HOST skips guarding it.
            (home / '.codex/nodes/login01').mkdir(parents=True, mode=0o700)
            with patch.dict(os.environ, {'MCODEX_LOGIN_HOST': 'login01', 'MCODEX_NODES': ''}), patch.object(Path, 'home', return_value=home), patch.object(guard.socket, 'gethostname', return_value='login01'), patch.object(guard, 'client_lock', side_effect=AssertionError('login accessed DB home')):
                self.assertEqual(guard.run([]), 23)
            # Arbitrary compute node names work via node-home discovery or MCODEX_NODES.
            other = home / '.codex/nodes/gpu09'; other.mkdir(parents=True, mode=0o700)
            with patch.object(Path, 'home', return_value=home), patch.object(guard.socket, 'gethostname', return_value='gpu09'), patch.object(guard.subprocess, 'Popen', side_effect=real_popen):
                self.assertEqual(guard.run([]), 23)
            self.assertTrue((other / '.handoff-clients.lock').exists())


if __name__ == '__main__':
    unittest.main()
