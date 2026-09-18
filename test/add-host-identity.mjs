// Which login key add-host.sh records for a Host block. A block that names no
// IdentityFile gets OpenSSH's whole default list from `ssh -G`; the first entry,
// id_rsa, is not a choice, and generating an ED25519 key under that name only
// misleads. No sshd: every run stops at a port nothing listens on, before any
// key could be generated.
// node test/add-host-identity.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const root = mkdtempSync(join(tmpdir(), 'ar-add-host-identity-'));
const port = await new Promise(done => {
  const server = createServer().listen(0, '127.0.0.1', () => {
    const { port } = server.address();
    server.close(() => done(port));
  });
});
const home = (name, extra = '') => {
  const dir = join(root, name);
  mkdirSync(join(dir, '.ssh'), { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, '.ssh/config'), `Host plain\n    HostName 127.0.0.1\n    Port ${port}\n${extra}`, { mode: 0o600 });
  return dir;
};
const recorded = (dir, ...args) => {
  const state = join(dir, 'state');
  const run = spawnSync('bash', [resolve('scripts/add-host.sh'), 'plain', '--ssh-home', dir, ...args], {
    encoding: 'utf8', input: '', timeout: 60_000, env: { ...process.env, AGENT_REMOTE_STATE_DIR: state },
  });
  const record = join(state, 'hosts/plain.json');
  assert.ok(existsSync(record), `no record written:\n${run.stdout}\n${run.stderr}`);
  return JSON.parse(readFileSync(record, 'utf8')).identity;
};

try {
  let dir = home('defaults');
  assert.equal(recorded(dir), join(dir, '.ssh/id_ed25519'), 'registration');
  assert.equal(recorded(dir, '--verify'), join(dir, '.ssh/id_ed25519'), '--verify');
  assert.equal(existsSync(join(dir, '.ssh/id_rsa')), false);
  console.log('PASS a block naming no key uses the ED25519 default, not a misnamed id_rsa');

  dir = home('existing');
  writeFileSync(join(dir, '.ssh/id_rsa'), 'placeholder\n', { mode: 0o600 });
  assert.equal(recorded(dir), join(dir, '.ssh/id_rsa'));
  console.log('PASS an existing default key is the one used');

  dir = home('named', `    IdentityFile ${join(root, 'named', '.ssh/cluster_key')}\n`);
  assert.equal(recorded(dir), join(dir, '.ssh/cluster_key'));
  console.log('PASS a key the block names is kept');
} finally {
  rmSync(root, { recursive: true, force: true });
}
