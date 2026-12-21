#!/usr/bin/env python3
import importlib.util
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
spec=importlib.util.spec_from_file_location('bridge',Path(__file__).parents[1]/'cluster/mcodex-bridge.py')
m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)


class HealthSeed(unittest.TestCase):
    def test_managed_metadata_seed_skips_terminal_wrapper_and_rechecks_version(self):
        with tempfile.TemporaryDirectory() as temp:
            state=Path(temp);binary=state/'managed-codex';binary.write_text('');binary.chmod(0o700)
            health=state/'job-42.health'
            data={'status':'running','managedCodexPath':str(binary),'managedCodexVersion':'0.162.1','socketPath':'/private/control.sock'}
            health.write_text(json.dumps(data));health.chmod(0o600)
            seed=m.managed_probe_binary(state,'42')
            self.assertEqual(seed,str(binary))
            with patch.object(m.subprocess,'check_output',return_value=json.dumps(dict(data,managedCodexVersion='0.162.2'))) as call:
                actual=m.daemon_version(seed)
            self.assertEqual(call.call_args.args[0],[str(binary),'app-server','daemon','version'])
            self.assertEqual(actual['managedCodexVersion'],'0.162.2')
            health.chmod(0o644)
            with self.assertRaisesRegex(RuntimeError,'private'):
                m.managed_probe_binary(state,'42')
            health.unlink();health.symlink_to(binary)
            with self.assertRaisesRegex(RuntimeError,'unsafe'):
                m.managed_probe_binary(state,'42')


if __name__=='__main__':unittest.main()
