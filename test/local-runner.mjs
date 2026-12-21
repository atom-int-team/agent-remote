// Local runner isolation and protocol check; no Pi installation is needed.
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, statSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { connect } from 'node:net';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { loadConfig } from '../packages/hub/dist/config.js';
import { LocalRunner } from '../packages/hub/dist/hosts/local-runner.js';

const root = mkdtempSync(join(tmpdir(), 'ar-local-runner-'));
let runner, socket;
try {
  const configPath = join(root, 'config.toml');
  writeFileSync(configPath, '[shared_pi]\nenabled=false\n[llm]\nproxy=false\n[hosts.local]\nrunner="local"\n');
  const config = loadConfig(configPath);
  runner = new LocalRunner(config.hosts.local, { stateDir: root, idleTimeoutMinutes: 1, log() {} }, root);
  const handle = await runner.ensure(() => {});
  // A local runner has no allocation to give back: no idle exit (the link would
  // rebuild it a second later), and no outliving the hub either.
  const argv = runner.child.spawnargs;
  assert.equal(argv[argv.indexOf('--idle-timeout') + 1], '0');
  assert.equal(argv[argv.indexOf('--parent-pid') + 1], String(process.pid));
  assert.equal(handle.localPort, 0);
  assert.ok(handle.socketPath);
  assert.equal(statSync(dirname(handle.socketPath)).mode & 0o777, 0o700);
  assert.equal(statSync(handle.socketPath).mode & 0o777, 0o600);
  socket = connect({ path: handle.socketPath }); await once(socket, 'connect');
  const data = once(socket, 'data'); socket.write('{"type":"ping"}\n');
  assert.equal(JSON.parse(String((await data)[0])).type, 'pong');
  socket.destroy();
  await runner.shutdown();
  for (let i = 0; i < 100 && existsSync(dirname(handle.socketPath)); i++) await delay(50);
  assert.equal(existsSync(dirname(handle.socketPath)), false, 'runner removes its owned socket directory');
  console.log('PASS local runner uses a private Unix socket, speaks the runner protocol and cleans up');
} finally {
  socket?.destroy(); await runner?.shutdown();
  rmSync(root, { recursive: true, force: true });
}
