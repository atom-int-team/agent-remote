#!/usr/bin/env python3
"""deploy-cluster.sh against stub ssh/scp: what it would run, with no cluster.

Guards what an installing agent once had to patch into a private copy of the
script: a verification job sized and named for the site, the alias's own key on
the compute-node hop, a way to leave Codex out, and a config block that names a
renamed build after itself instead of calling it pi.
"""
import json
import os
from pathlib import Path
import subprocess
import shlex
import sys
import shutil
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / "scripts/deploy-cluster.sh"

# Records every call, then answers the few questions the script asks a cluster.
STUB = r'''#!/usr/bin/env python3
import json, os, sys
name = os.path.basename(sys.argv[0])
args = sys.argv[1:]
with open(os.environ["STUB_LOG"], "a") as log:
    log.write(json.dumps([name] + args) + "\n")
if name == "scp":
    sys.exit(0)
if "-G" in args:
    print("hostname login.example.org")
    print("identityfile ~/.ssh/id_cluster")
    print("identityfile ~/.ssh/id_absent")
    sys.exit(0)
command = args[-1] if args else ""
if command == "id -un":
    print("alice")
elif "sys.version_info" in command:
    print("3.11")
elif command.startswith("sbatch"):
    print("4242")
elif command.startswith("squeue"):
    print("RUNNING node07")
elif "python3 --version" in command:
    print("Python 3.6.8")
elif "--version" in command:
    print("0.85.1")
'''


class DeployCluster(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix="ar-deploy-cluster-")
        self.addCleanup(temp.cleanup)
        base = Path(temp.name)
        self.home = base / "home"
        (self.home / ".ssh").mkdir(parents=True)
        (self.home / ".ssh/id_cluster").write_text("not a real key\n")
        self.state = base / "state"
        stubs = base / "bin"
        stubs.mkdir()
        for name in ("ssh", "scp"):
            (stubs / name).write_text(STUB)
            (stubs / name).chmod(0o755)
        self.log = base / "calls.jsonl"
        self.env = {
            "PATH": "%s:/usr/bin:/bin" % stubs,
            "HOME": str(self.home),
            "STUB_LOG": str(self.log),
            "AGENT_REMOTE_STATE_DIR": str(self.state),
        }

    def deploy(self, *args):
        result = subprocess.run(["bash", str(SCRIPT), *args], env=self.env, capture_output=True, text=True, timeout=60)
        calls = [json.loads(line) for line in self.log.read_text().splitlines()] if self.log.exists() else []
        return result, calls

    def test_verification_job_and_node_hop_follow_the_host(self):
        result, calls = self.deploy(
            "lab", "--partition", "agent", "--cpus", "1", "--mem", "1G", "--account", "proj",
            "--job-name", "ar-test", "--agent-path", "/opt/mybuild/bin/mybuild",
            "--agent-config-dir", ".mybuild", "--no-codex")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        remote = [call[-1] for call in calls if call[0] == "ssh"]

        sbatch = next(command for command in remote if command.startswith("sbatch"))
        for part in ("-J ar-test-deploy-check", "-N 1", "-n 1", "-p agent", "-A proj", "-c 1", "--mem=1G"):
            self.assertIn(part, sbatch)

        hop = next(call for call in calls if call[0] == "ssh" and "-J" in call)
        self.assertEqual(hop[hop.index("-J") + 1], "lab")
        self.assertIn("alice@node07", hop)
        self.assertIn(str(self.home / ".ssh/id_cluster"), hop, "the alias's own key reaches the node hop")
        self.assertNotIn(str(self.home / ".ssh/id_absent"), hop, "defaults that do not exist are not offered")
        self.assertIn("StrictHostKeyChecking=accept-new", hop)
        self.assertIn("UserKnownHostsFile=%s/known_hosts_nodes" % self.state, hop, "node keys go to the hub's file")

        self.assertFalse(any(".local/bin/codex" in command or "codex --version" in command for command in remote),
                         "--no-codex neither looks for Codex nor verifies it")
        self.assertTrue(any(call[0] == "scp" and call[-1] == "lab:.mybuild/agent/extensions/agent-remote-sessions.js"
                            for call in calls), "extensions land in the build's own directory")

        printed = result.stdout
        for line in ('agent       = "mybuild"', "[hosts.lab.agents.mybuild]",
                     'command               = ["/opt/mybuild/bin/mybuild", "--mode", "rpc"]',
                     'history_dirs          = ["~/.mybuild/agent/sessions"]',
                     'job_name    = "ar-test"', 'account     = "proj"', "cpus        = 1", 'mem         = "1G"'):
            self.assertIn(line, printed)
        self.assertNotIn("[hosts.lab.agents.pi]", printed, "a renamed build is not declared as pi")
        self.assertNotIn("[hosts.lab.agents.codex]", printed)

    def test_pi_defaults_and_old_flag_names(self):
        result, calls = self.deploy("lab", "--atom-cli", "/opt/pi/bin/pi", "--no-models", "--dry-run")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        printed = result.stdout
        self.assertIn("using the path you gave: /opt/pi/bin/pi", printed)
        self.assertIn('agent       = "pi"', printed)
        self.assertIn('command = ["/opt/pi/bin/pi", "--mode", "rpc"]', printed)
        self.assertIn("cpus        = 1", printed)
        self.assertNotIn("job_name", printed, "the default job name is left to the hub's own default")
        self.assertFalse(any(call[0] == "ssh" and "-J" in call for call in calls), "a dry run reaches no node")

    def test_refuses_values_it_would_splice_into_commands(self):
        for args in (["--job-name", "a b"], ["--mem", "1G;id"], ["--cpus", "0"],
                     ["--account", "x'y"], ["--agent-config-dir", "../x"], ["--agent-config-dir", ".."]):
            result, _ = self.deploy("lab", *args, "--dry-run")
            self.assertEqual(result.returncode, 2, args)
            self.assertIn(args[0], result.stderr)

    def test_help_lists_the_new_options(self):
        result = subprocess.run(["bash", str(SCRIPT), "--help"], env=self.env, capture_output=True, text=True, timeout=30)
        self.assertEqual(result.returncode, 0)
        for option in ("--cpus", "--mem", "--account", "--job-name", "--no-codex"):
            self.assertIn(option, result.stdout)

    def test_native_helpers_are_opt_in_and_use_selected_python(self):
        result, calls = self.deploy("lab", "--no-codex", "--no-extension",
                                    "--with-mcodex", "--mcodex-python", "/opt/python/bin/python")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        destinations = [call[-1] for call in calls if call[0] == "scp"]
        for name in ("codex-app-server-shim.py", "codex_app_server.py", "codex-history-catalog.py", "mcodex-ensure.py", "mcodex-bridge.py"):
            self.assertIn("lab:.agent-remote/bin/" + name, destinations)
        commands = [call[-1] for call in calls if call[0] == "ssh"]
        self.assertTrue(any(command.startswith("/opt/python/bin/python -c") and "sys.version_info >= (3,9)" in command for command in commands))
        self.assertFalse(any("sbatch" in command or "mcodex stop" in command for command in commands))
        harden = next(command for command in commands if "native app state must be an owned nonsymlink directory" in command)
        code = shlex.split(harden)[2]
        app = self.home / ".agent-remote"
        app.mkdir(mode=0o775)
        app.chmod(0o775)
        checked = subprocess.run([sys.executable, "-c", code], env={**os.environ, "HOME": str(self.home)}, capture_output=True, text=True)
        self.assertEqual(checked.returncode, 0, checked.stderr)
        self.assertEqual(app.stat().st_mode & 0o777, 0o700)
        self.assertEqual((app / "codex-history-cache").stat().st_mode & 0o777, 0o700)
        shutil.rmtree(app)
        other = self.home / "unrelated-owned-directory"
        other.mkdir(mode=0o775)
        other.chmod(0o775)
        app.symlink_to(other, target_is_directory=True)
        refused = subprocess.run([sys.executable, "-c", code], env={**os.environ, "HOME": str(self.home)}, capture_output=True, text=True)
        self.assertNotEqual(refused.returncode, 0, "a symlink must be refused before chmod")
        self.assertEqual(other.stat().st_mode & 0o777, 0o775)
        self.log.unlink()
        result, calls = self.deploy("lab", "--no-codex", "--no-extension")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertFalse(any(call[0] == "scp" and "mcodex-ensure.py" in call[-1] for call in calls))


if __name__ == "__main__":
    unittest.main()
