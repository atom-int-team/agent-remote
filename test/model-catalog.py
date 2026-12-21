"""No API calls: exercise discovery framing, pagination, cache isolation and failure."""
import importlib.util
import json
import os
from pathlib import Path
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("catalog", Path(__file__).resolve().parents[1] / "cluster/model-catalog.py")
catalog = importlib.util.module_from_spec(spec)
spec.loader.exec_module(catalog)


class CatalogTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="model-catalog-")
        self.root = Path(self.temp.name)
        self.binary = self.root / "codex"
        self.binary.write_text('''#!/usr/bin/env python3
import json, sys
for line in sys.stdin:
    request = json.loads(line)
    if "id" not in request: continue
    method = request["method"]
    if method == "initialize": result = {}
    elif method == "model/list":
        cursor = request["params"].get("cursor")
        model = {"id": "astra-id", "model": "gpt-6-astra", "displayName": "GPT-6-Astra", "defaultReasoningEffort": "medium", "supportedReasoningEfforts": [{"reasoningEffort": "low", "description": "Quick"}, {"reasoningEffort": "medium"}, {"reasoningEffort": "max"}, {"reasoningEffort": "ultra"}], "inputModalities": ["text", "image"]}
        result = {"data": [model] if cursor else [{"model": "secret", "hidden": True}], "nextCursor": None if cursor else "second"}
    else: raise RuntimeError("unexpected method: " + method)
    print(json.dumps({"method": "unrelated/notification"}), flush=True)
    print(json.dumps({"id": request["id"], "result": result}), flush=True)
''')
        self.binary.chmod(0o755)

    def tearDown(self):
        self.temp.cleanup()

    def test_all_pages_and_native_capabilities(self):
        result, _ = catalog.discover(str(self.binary))
        self.assertEqual([m["id"] for m in result], ["gpt-6-astra"])
        self.assertEqual(result[0]["name"], "GPT-6 Astra")
        self.assertEqual(result[0]["reasoningLevels"], ["low", "medium", "max", "ultra"])
        self.assertEqual(result[0]["defaultReasoning"], "medium")

    def test_cache_refresh_and_failure_keep_original_timestamp(self):
        with patch.object(catalog, "discover", wraps=catalog.discover) as discover:
            first = catalog.catalog(str(self.binary), cache_dir=self.root / "cache")
            second = catalog.catalog(str(self.binary), cache_dir=self.root / "cache")
            self.assertEqual(discover.call_count, 1)
            self.assertEqual(second["catalog"]["source"], "cache")
            self.assertFalse(second["catalog"]["stale"])
            with patch.object(catalog, "discover", side_effect=TimeoutError("Timed out")):
                stale = catalog.catalog(str(self.binary), True, self.root / "cache")
            self.assertEqual(stale["models"], first["models"])
            self.assertEqual(stale["catalog"]["fetchedAt"], first["catalog"]["fetchedAt"])
            self.assertTrue(stale["catalog"]["stale"])
            catalog.catalog(str(self.binary), True, self.root / "cache")
            self.assertEqual(discover.call_count, 2)
            self.assertEqual(next((self.root / "cache").glob("*.json")).stat().st_mode & 0o777, 0o600)

    def test_batch_discovery_uses_existing_allocation_and_does_not_nest_steps(self):
        srun = self.root / "srun"
        srun.write_text('''#!/usr/bin/env python3
import os, sys
assert sys.argv[1:-2] == ["--jobid=123", "--overlap", "-N1", "-n1", "-c1", "--nodelist=node01"]
open(__file__ + ".called", "a").write("x")
os.execv(sys.argv[-2], sys.argv[-2:])
''')
        srun.chmod(0o755)
        env = {"PATH": str(self.root) + os.pathsep + os.environ["PATH"],
               "SLURM_JOB_ID": "123", "SLURMD_NODENAME": "node01",
               "SLURM_STEP_ID": "", "SLURM_STEPID": ""}
        with patch.dict(os.environ, env):
            self.assertEqual(catalog.discover(str(self.binary))[0][0]["id"], "gpt-6-astra")
            with patch.dict(os.environ, {"SLURM_STEP_ID": "0"}):
                self.assertEqual(catalog.discover(str(self.binary))[0][0]["id"], "gpt-6-astra")
        self.assertEqual((self.root / "srun.called").read_text(), "x")

    def test_wrapper_home_owns_window_and_cache_identity(self):
        node = self.root / "node"
        node.mkdir()
        model = {"slug": "gpt-6-astra", "context_window": 272000, "max_context_window": 872000}
        (node / "models_cache.json").write_text(json.dumps({"models": [model]}))
        (self.root / "models_cache.json").write_text(json.dumps({"models": [dict(model, context_window=128000)]}))
        self.binary.write_text(self.binary.read_text().replace('method == "initialize": result = {}',
            'method == "initialize": result = {"codexHome": %r}' % str(node)))
        cache = self.root / "cache"
        with patch.dict(os.environ, {"CODEX_HOME": str(self.root)}):
            result = catalog.catalog(str(self.binary), cache_dir=cache)
            self.assertEqual(result["models"][0]["contextWindow"], 272000)
            self.assertEqual(catalog.catalog(str(self.binary), cache_dir=cache)["catalog"]["source"], "cache")
            (node / "auth.json").write_text('{"account_id": "other"}')
            with patch.object(catalog, "discover", side_effect=TimeoutError("offline")):
                self.assertEqual(catalog.catalog(str(self.binary), cache_dir=cache)["models"], [])
            (node / "models_cache.json").unlink()
            self.assertIsNone(catalog.catalog(str(self.binary), cache_dir=cache)["models"][0]["contextWindow"])

    def test_empty_discovery_is_not_replaced_with_old_models(self):
        with patch.object(catalog, "discover", return_value=([], self.root)):
            result = catalog.catalog(str(self.binary), cache_dir=self.root / "cache")
        self.assertEqual(result["models"], [])
        self.assertFalse(result["catalog"]["stale"])

    def test_credentials_are_cache_boundaries_not_cache_contents(self):
        auth_home = self.root / "home"
        (auth_home / ".codex").mkdir(parents=True)
        auth = auth_home / ".codex/auth.json"
        with patch.object(catalog.Path, "home", return_value=auth_home), patch.dict(os.environ, {}, clear=False):
            auth.write_text('{"account":"first-private-credential"}')
            catalog.catalog(str(self.binary), cache_dir=self.root / "cache")
            auth.write_text('{"account":"second-private-credential"}')
            with patch.object(catalog, "discover", side_effect=RuntimeError("Offline")):
                result = catalog.catalog(str(self.binary), cache_dir=self.root / "cache")
            self.assertEqual(result["models"], [])
            self.assertTrue(result["catalog"]["stale"])
        for path in (self.root / "cache").glob("*.json"):
            self.assertNotIn("private-credential", path.read_text())

    def test_repeated_cursor_fails_instead_of_returning_partial_catalog(self):
        self.binary.write_text(self.binary.read_text().replace('None if cursor else "second"', '"second"'))
        with self.assertRaisesRegex(RuntimeError, "repeated"):
            catalog.discover(str(self.binary))

    def test_codex_selection_validates_both_fields_before_mutation(self):
        spec = importlib.util.spec_from_file_location("shim", Path(__file__).resolve().parents[1] / "cluster/codex-rpc-shim.py")
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        shim = module.Shim(SimpleNamespace(thread=None, model="gpt-5.5", reasoning="high", codex=str(self.binary)))
        shim.catalog_data = {"models": catalog.discover(str(self.binary))[0]}
        with patch.object(module, "emit") as emit:
            shim.set_model({"id": "bad", "modelId": "gpt-6-astra", "reasoning": "minimal"})
            self.assertFalse(emit.call_args.args[0]["success"])
            self.assertEqual((shim.model, shim.reasoning), ("gpt-5.5", "high"))
            shim.set_model({"id": "good", "modelId": "gpt-6-astra", "reasoning": "ultra"})
            self.assertTrue(emit.call_args.args[0]["success"])
            self.assertEqual((shim.model, shim.reasoning), ("gpt-6-astra", "ultra"))
            shim.set_reasoning({"id": "default", "level": "default"})
            self.assertEqual(shim.reasoning, "medium")


if __name__ == "__main__":
    unittest.main()
