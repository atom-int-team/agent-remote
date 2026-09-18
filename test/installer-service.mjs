// install.sh and restart-hub.sh around a systemd-managed hub, with a stand-in
// systemctl so no real service is touched: the unit is written once and an
// edited one is left alone, and a restart goes to the service that owns the
// hub rather than racing it with a second process.
// npm run build && node test/installer-service.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { join, resolve } from 'node:path';

const repo = resolve('.');
const root = mkdtempSync(join(tmpdir(), 'ar-installer-service-'));
const home = join(root, 'home');
const bin = join(root, 'bin');
const log = join(root, 'systemctl.log');
mkdirSync(home, { recursive: true });
mkdirSync(bin);
writeFileSync(join(bin, 'systemctl'), `#!/bin/bash
printf '%s\\n' "$*" >> "$STUB_LOG"
case "$*" in
  "--user show-environment") exit 0 ;;
  "--user is-active --quiet agent-remote.service") [[ "$STUB_MODE" == user ]] && exit 0 || exit 3 ;;
  "--user show agent-remote.service -p WorkingDirectory --value") echo "$STUB_REPO" ;;
  "is-active --quiet agent-remote@"*) [[ "$STUB_MODE" == instance ]] && exit 0 || exit 3 ;;
esac
exit 0
`, { mode: 0o755 });
writeFileSync(join(bin, 'loginctl'), '#!/bin/sh\necho Linger=yes\n', { mode: 0o755 });

const env = mode => {
  const vars = { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}`, STUB_LOG: log, STUB_MODE: mode, STUB_REPO: repo };
  delete vars.AGENT_REMOTE_STATE_DIR;
  return vars;
};
const install = () => spawnSync('bash', ['scripts/install.sh', '--skip-build', '--agent', 'none', '--port', '18499'], { encoding: 'utf8', env: env('user'), timeout: 120_000 });
const unit = join(home, '.config/systemd/user/agent-remote.service');
const calls = () => (existsSync(log) ? readFileSync(log, 'utf8') : '');

try {
  let run = install();
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(run.stdout, /wrote .*agent-remote\.service/);
  const written = readFileSync(unit, 'utf8');
  assert.match(written, new RegExp(`WorkingDirectory=${repo.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  run = install();
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(run.stdout, /already up to date/);
  assert.equal(readFileSync(unit, 'utf8'), written);
  const edited = written.replace('RestartSec=5', 'RestartSec=5\nEnvironment=MY_SETTING=1');
  writeFileSync(unit, edited);
  run = install();
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(run.stdout, /left exactly as it is/);
  assert.match(run.stdout, /-Environment=MY_SETTING=1/);
  assert.equal(readFileSync(unit, 'utf8'), edited);
  assert.match(calls(), /--user enable --now agent-remote\.service/);
  console.log('PASS install.sh writes the unit once, reports it unchanged, and leaves an edited one alone');

  writeFileSync(log, '');
  run = spawnSync('bash', ['scripts/restart-hub.sh'], { encoding: 'utf8', env: env('user'), timeout: 60_000 });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(run.stdout, /restarting it there/);
  assert.match(calls(), /^--user restart agent-remote\.service$/m);
  assert.equal(existsSync(join(home, '.agent-remote/hub.pid')), false, 'no second hub was started');
  console.log('PASS restart-hub.sh hands a systemd user hub to systemctl');

  writeFileSync(log, '');
  run = spawnSync('bash', ['scripts/restart-hub.sh'], { encoding: 'utf8', env: env('instance'), timeout: 60_000 });
  assert.equal(run.status, 1);
  assert.match(run.stderr, new RegExp(`sudo systemctl restart agent-remote@${userInfo().username}\\.service`));
  assert.doesNotMatch(calls(), /restart/);
  assert.equal(existsSync(join(home, '.agent-remote/hub.pid')), false, 'nothing was stopped or started');
  console.log('PASS restart-hub.sh refuses a multi-user instance and names the command');
} finally {
  rmSync(root, { recursive: true, force: true });
}
