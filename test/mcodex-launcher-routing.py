#!/usr/bin/env python3
"""Generated launcher routing, with fake SSH/Python/scheduler; no remote calls."""
import contextlib
import importlib.util
import io
import json
import os
from pathlib import Path
import shlex
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('prepare', ROOT / 'scripts/prepare-mcodex-phone.py')
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)

LAUNCHER = '''#!/usr/bin/env bash
set -euo pipefail
MCODEX_PHONE_ACCESS=1
PERSISTENT=1
ACTION=start
ATTACH=${TEST_ATTACH:-auto}
NODE=cnode04
NODE_ARGS=(--nodelist="$NODE")
PARTITION=agent
CPUS=2
TIME=24:00:00
JOBNAME=codex
die() { printf '%s\\n' "$*" >&2; exit 1; }
# Management commands always address named jobs, even from an existing shell.
# A pending service job is reused too: repeated mcodex must not submit duplicates.
printf '%s\\n' "$NODE|$JOBNAME|$ATTACH"
'''
SERVICE = '''#!/usr/bin/env bash
mkdir -p "$STATE"
run_service() { timeout 30 "$CODEX" "$@" 7>&- & wait $!; }
run_service 30 app-server daemon version >"$STATE/job-$SLURM_JOB_ID.health" 2>&1
STARTED=0
STARTED=1
cleanup() {
    rm -f "$READY"
}
printf '%s\\n' "${SLURM_CPUS_PER_TASK:-2}"
while :; do
    case "$action" in
            update|restart)
                ;;
    esac
    break
done
'''
FAKE = r'''import json, os
from pathlib import Path
import sys
kind = Path(sys.argv[0]).name
if kind == 'hostname': print(os.environ['TEST_HOST'])
elif kind == 'squeue': pass
elif kind == 'sbatch':
    Path(os.environ['TEST_SUBMITTED']).touch()
    raise RuntimeError('a generated launcher must never submit locally')
elif kind == 'python with spaces' and len(sys.argv)>1 and sys.argv[1]=='-c':
    os.execv(sys.executable, [sys.executable, *sys.argv[1:]])
else:
    with open(os.environ['TEST_CALLS'], 'a') as out:
        out.write(json.dumps({'kind':kind,'args':sys.argv[1:]})+'\n')
    print(json.dumps({'status':'pending','jobId':'42','node':'cnode04'}))
'''


class LauncherRouting(unittest.TestCase):
    def test_login_direct_and_compute_ssh_route_without_local_submission(self):
        with tempfile.TemporaryDirectory(prefix='mcodex-routing-') as temp:
            root = Path(temp)
            source, output, binary = root / 'source', root / 'output', root / 'bin'
            source.mkdir()
            binary.mkdir()
            (source / 'mcodex').write_text(LAUNCHER)
            (source / 'persistent-job').write_text(SERVICE)
            with contextlib.redirect_stdout(io.StringIO()):
                module.prepare(source, output, login_host='login01', nodes=('cnode04', 'cnode05'))
            self.assertIn('app-server daemon version >"$STATE/job-$SLURM_JOB_ID.health"\n', (output / 'mcodex-persistent-job').read_text())
            for script in ('mcodex', 'mcodex-persistent-job'):
                subprocess.run(['bash', '-n', str(output / script)], check=True)
            generated = (output / 'mcodex-persistent-job').read_text()
            self.assertIn('mkdir -p "$STATE"\nSTATE=$(cd "$STATE" && pwd -P)\n', generated)
            self.assertIn('--attest', generated)
            self.assertLess(generated.index('--attest'), generated.index('STARTED=1'))
            self.assertIn('mcodex-node-maintenance.py', generated)
            self.assertIn('.handoff-maintenance.json', generated)
            self.assertTrue((output / 'mcodex-client-guard.py').exists())
            # Existing phone installs need neither a managed binary nor a guard
            # until the explicit batch-side handoff option is enabled.
            startup = generated[generated.index('# A crash never'):generated.index('STARTED=1')]
            normal_home = root / 'unguarded-home'
            normal_home.mkdir()
            startup_env = dict(os.environ, HOME=str(normal_home), CODEX_HOME=str(normal_home), CODEX='/normal/codex', CACHE_PYTHON='/definitely-not-installed/python', MCODEX_HANDOFF_ENABLED='0')
            startup_result = subprocess.run(['bash', '-c', 'set -euo pipefail\nDAEMON_CODEX="$CODEX"\nHANDOFF_SQLITE_ARGS=()\ndie() { exit 99; }\n' + startup + '\nprintf "%s|%s" "$DAEMON_CODEX" "${#HANDOFF_SQLITE_ARGS[@]}"'], env=startup_env, text=True, capture_output=True, check=True)
            self.assertEqual(startup_result.stdout, '/normal/codex|0')

            # Exercise the generated redirection with a stale-temp warning on stderr
            # rather than merely checking its spelling.
            health_line = next(line for line in (output / 'mcodex-persistent-job').read_text().splitlines() if 'app-server daemon version >' in line)
            payload = json.dumps({'status': 'running', 'managedCodexPath': '/managed/codex'})
            health_env = dict(os.environ, STATE=str(root), SLURM_JOB_ID='42', TEST_HEALTH=payload)
            health = subprocess.run(['bash', '-c', 'umask 077\nrun_service() { printf "%s\\n" "WARNING: failed to clean up stale arg0 temp dirs: File exists (os error 17)" >&2; printf "%s\\n" "$TEST_HEALTH"; }\n' + health_line], env=health_env, text=True, capture_output=True, check=True)
            self.assertIn('WARNING:', health.stderr)
            self.assertEqual(json.loads((root / 'job-42.health').read_text()), json.loads(payload))
            self.assertEqual((root / 'job-42.health').stat().st_mode & 0o777, 0o600)
            for name in ('hostname', 'squeue', 'sbatch', 'ssh', 'python with spaces'):
                path = binary / name
                path.write_text('#!' + sys.executable + '\n' + FAKE)
                path.chmod(0o700)
            for host, attach in [('login01', 'auto'), ('cnode04', 'auto'), ('cnode05', 'only')]:
                with self.subTest(host=host, attach=attach):
                    calls = root / 'calls'
                    calls.unlink(missing_ok=True)
                    env = dict(os.environ, PATH=str(binary) + os.pathsep + os.environ['PATH'],
                               CODEX_HISTORY_PYTHON=str(binary / 'python with spaces'),
                               TEST_HOST=host, TEST_ATTACH=attach, TEST_CALLS=str(calls),
                               TEST_SUBMITTED=str(root / 'submitted'))
                    result = subprocess.run(['bash', str(output / 'mcodex')], env=env, text=True,
                                            capture_output=True, timeout=10)
                    self.assertEqual(result.returncode, 0, result.stderr)
                    self.assertEqual(result.stdout.strip(), 'cnode04|codex-cnode04|only')
                    events = [json.loads(line) for line in calls.read_text().splitlines()]
                    self.assertEqual(len(events), 1)
                    event = events[0]
                    if host == 'login01':
                        self.assertEqual(event['kind'], 'python with spaces')
                        argv = event['args']
                    else:
                        self.assertEqual(event['kind'], 'ssh')
                        self.assertEqual(event['args'][:3], ['-T', '-oBatchMode=yes', 'login01'])
                        argv = shlex.split(event['args'][3])
                        self.assertEqual(argv.pop(0), str(binary / 'python with spaces'))
                    self.assertEqual(Path(argv[0]).name, 'mcodex-ensure.py')
                    self.assertIn('--login-host', argv)
                    self.assertEqual(argv[argv.index('--login-host') + 1], 'login01')
                    self.assertEqual('--probe' in argv, attach == 'only')
                    self.assertFalse((root / 'submitted').exists())

            # Without a baked login host, missing MCODEX_LOGIN_HOST fails closed,
            # while runtime MCODEX_LOGIN_HOST / MCODEX_NODES work without baking.
            unbaked = root / 'unbaked'
            with contextlib.redirect_stdout(io.StringIO()):
                module.prepare(source, unbaked)
            subprocess.run(['bash', '-n', str(unbaked / 'mcodex')], check=True)
            base_env = dict(os.environ, PATH=str(binary) + os.pathsep + os.environ['PATH'],
                            CODEX_HISTORY_PYTHON=str(binary / 'python with spaces'),
                            TEST_HOST='node99', TEST_ATTACH='auto', TEST_CALLS=str(root / 'calls-unbaked'),
                            TEST_SUBMITTED=str(root / 'submitted'))
            base_env.pop('MCODEX_LOGIN_HOST', None)
            base_env.pop('MCODEX_NODES', None)
            missing = subprocess.run(['bash', str(unbaked / 'mcodex')], env=base_env, text=True, capture_output=True, timeout=10)
            self.assertNotEqual(missing.returncode, 0)
            self.assertIn('MCODEX_LOGIN_HOST', missing.stderr)
            override_env = dict(base_env, MCODEX_LOGIN_HOST='head01', MCODEX_NODES='node99,node98')
            ok = subprocess.run(['bash', str(unbaked / 'mcodex')], env=override_env, text=True, capture_output=True, timeout=10)
            self.assertEqual(ok.returncode, 0, ok.stderr)
            override_event = json.loads((root / 'calls-unbaked').read_text().splitlines()[0])
            self.assertEqual(override_event['args'][:3], ['-T', '-oBatchMode=yes', 'head01'])


if __name__ == '__main__':
    unittest.main()
