"""The dynamically allocated relay listener must use the hub's address family."""
import importlib.util
from pathlib import Path
from types import SimpleNamespace
import unittest

spec = importlib.util.spec_from_file_location('runner', Path(__file__).resolve().parents[1] / 'cluster/runner.py')
runner = importlib.util.module_from_spec(spec)
spec.loader.exec_module(runner)

class RelayTests(unittest.TestCase):
    def test_explicit_ipv4_loopback_listener(self):
        r = object.__new__(runner.Runner)
        r.args = SimpleNamespace(relay_known_hosts='known_hosts', relay_identity='',
                                 relay_llm_port=0, relay_control_port=0, relay_host='login.example.org')
        cmd = r.relay_command(45059)
        self.assertEqual(cmd[cmd.index('-R') + 1], '127.0.0.1:0:127.0.0.1:45059')
        self.assertIn('ExitOnForwardFailure=yes', cmd)

if __name__ == '__main__':
    unittest.main()
