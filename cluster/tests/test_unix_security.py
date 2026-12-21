import importlib.util
import json
import os
from pathlib import Path
import socket
import tempfile
import unittest
from types import SimpleNamespace

spec = importlib.util.spec_from_file_location('runner', Path(__file__).parents[1] / 'runner.py')
runner = importlib.util.module_from_spec(spec)
spec.loader.exec_module(runner)


class UnixSecurityTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(dir=os.path.realpath(tempfile.gettempdir()))
        self.root = Path(self.tmp.name)
        self.addCleanup(self.tmp.cleanup)

    def make_runner(self):
        return runner.Runner(SimpleNamespace(
            endpoint=str(self.root / 'endpoint.json'), socket=str(self.root / 'control.sock'),
            job_id='42', walltime_seconds=0, runtime_id='runtime', generation='generation', owner_pid=123,
        ))

    def test_private_directory_rejects_symlink_and_public_directory(self):
        runner.require_private_directory(str(self.root))
        alias = self.root / 'alias'
        alias.symlink_to(self.root, target_is_directory=True)
        with self.assertRaises(ValueError):
            runner.require_private_directory(str(alias))
        self.root.chmod(0o755)
        with self.assertRaises(ValueError):
            runner.require_private_directory(str(self.root))

    def test_descriptor_is_private_and_contains_socket_metadata(self):
        instance = self.make_runner()
        instance.write_endpoint(0)
        path = self.root / 'endpoint.json'
        self.assertEqual(path.stat().st_mode & 0o777, 0o600)
        data = json.loads(path.read_text())
        self.assertEqual(data['socketPath'], instance.args.socket)
        self.assertEqual(data['runtimeId'], 'runtime')
        self.assertEqual(data['generation'], 'generation')
        self.assertEqual(data['ownerPid'], 123)
        instance.clear_endpoint()
        self.assertFalse(path.exists())

    def test_cleanup_preserves_replacement_descriptor_even_with_same_pid(self):
        instance = self.make_runner()
        instance.write_endpoint(0)
        path = self.root / 'endpoint.json'
        replacement = self.root / 'replacement'
        replacement.write_text(path.read_text())
        replacement.replace(path)
        instance.clear_endpoint()
        self.assertTrue(path.exists())

    def test_shutdown_preserves_replacement_socket(self):
        instance = self.make_runner()
        path = instance.args.socket
        first = socket.socket(socket.AF_UNIX)
        self.addCleanup(first.close)
        first.bind(path)
        st = os.lstat(path)
        instance.socket_identity = (st.st_dev, st.st_ino)
        os.unlink(path)
        second = socket.socket(socket.AF_UNIX)
        self.addCleanup(second.close)
        second.bind(path)
        instance.shutdown()
        self.assertTrue(os.path.exists(path))


if __name__ == '__main__':
    unittest.main()
