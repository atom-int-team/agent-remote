// A Pi found through its manifest: the host the hub makes of it, which hosts it
// checks before starting a chat, and the installer helper that writes the
// manifest. No real Pi, no network, no browser.
// npm run build && node test/hub-pi.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

if (existsSync('/opt/agent-remote/pi/installation.json')) {
  console.log('SKIP a system-wide Pi is installed on this machine, and it wins over a personal one');
  process.exit(0);
}
const root = mkdtempSync(join(tmpdir(), 'ar-hub-pi-'));
const state = join(root, 'state');
process.env.AGENT_REMOTE_STATE_DIR = state;
delete process.env.AGENT_REMOTE_SHARED_PI;
const { loadConfig } = await import('../packages/hub/dist/config.js');
const { SessionRegistry } = await import('../packages/hub/dist/session-registry.js');
const { PiAccounts, PI_NOT_SIGNED_IN } = await import('../packages/hub/dist/pi-accounts.js');

const pkg = join(state, 'pi/lib/node_modules/@earendil-works/pi-coding-agent');
mkdirSync(join(pkg, 'dist'), { recursive: true });
mkdirSync(join(state, 'bin'), { recursive: true });
chmodSync(state, 0o700);
writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: '@earendil-works/pi-coding-agent', version: '0.85.1' }));
writeFileSync(join(pkg, 'dist/cli.js'), '#!/usr/bin/env node\n', { mode: 0o755 });
const launcher = join(state, 'bin/pi');
writeFileSync(launcher, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
const helper = resolve('scripts/pi-manifest.mjs');
const publish = (program, node = process.execPath) => spawnSync(process.execPath, [helper, state, node, launcher, program], { encoding: 'utf8' });
const configPath = join(root, 'config.toml');
const config = text => { writeFileSync(configPath, text); return loadConfig(configPath); };
const piAgent = `[agents.pi]\ncommand = [${JSON.stringify(launcher)}, "--mode", "rpc"]\n`;

try {
  const stray = join(root, 'stray-pi');
  writeFileSync(stray, '#!/bin/sh\n', { mode: 0o755 });
  assert.equal(publish(stray).status, 3);
  assert.equal(config('[llm]\nproxy = false\n[hosts.box]\nrunner = "local"\n').hubPi, undefined);
  // Ubuntu's user-private-group umask (002) leaves what npm made group-writable.
  // The helper tightens its own state directory before the hub's check sees it.
  chmodSync(join(state, 'pi/lib'), 0o775);
  chmodSync(join(pkg, 'dist/cli.js'), 0o775);
  const published = publish(join(pkg, 'dist/cli.js'));
  assert.equal(published.status, 0, published.stderr);
  assert.equal(statSync(join(state, 'pi/lib')).mode & 0o777, 0o755);
  assert.equal(statSync(join(pkg, 'dist/cli.js')).mode & 0o777, 0o755);
  // Outside the state directory it changes nothing, and names what is wrong.
  const foreign = join(root, 'nvm');
  mkdirSync(foreign, { mode: 0o775 });
  chmodSync(foreign, 0o775);
  writeFileSync(join(foreign, 'node'), '', { mode: 0o755 });
  const refused = publish(join(pkg, 'dist/cli.js'), join(foreign, 'node'));
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /nvm is writable by other users/);
  assert.equal(statSync(foreign).mode & 0o777, 0o775);
  console.log("PASS the helper publishes a manifest for Pi's package and refuses anything else");

  // Nothing declared: the hub adds a host for its Pi, and checks that host.
  let loaded = config('[llm]\nproxy = false\n');
  assert.equal(loaded.hubPi.scope, 'personal');
  assert.deepEqual(Object.keys(loaded.hosts), ['hub']);
  assert.equal(loaded.hosts.hub.agentDefs.pi.command[0], launcher);
  assert.deepEqual(loaded.hubPiHosts, [{ host: 'hub', agent: 'pi' }]);

  // The installers configured Pi before the manifest existed. That host is Pi's
  // host, and a cluster running a Pi of its own is not checked.
  loaded = config(`[llm]\nproxy = false\n${piAgent}[hosts.hub]\nrunner = "local"\nagent = "pi"\n[hosts.cluster]\nrunner = "login"\nssh_alias = "cluster"\nagent = "pi"\n`);
  assert.deepEqual(Object.keys(loaded.hosts).sort(), ['cluster', 'hub']);
  assert.deepEqual(loaded.hubPiHosts, [{ host: 'hub', agent: 'pi' }]);

  // A name already taken gets a suffix, as it always did for a system install.
  loaded = config('[llm]\nproxy = false\n[hosts.hub]\nrunner = "local"\nagent = "codex"\n');
  assert.deepEqual(loaded.hubPiHosts, [{ host: 'hub-2', agent: 'pi' }]);

  // Behind the proxy a configured host is handed the hub's key, so its sign-in
  // says nothing. The synthesized host keeps its own credentials either way.
  loaded = config(`${piAgent}[hosts.hub]\nrunner = "local"\nagent = "pi"\n`);
  assert.equal(loaded.llm.proxy, true);
  assert.deepEqual(loaded.hubPiHosts, []);
  loaded = config('[hosts.box]\nrunner = "local"\nagent = "codex"\n');
  assert.deepEqual(loaded.hubPiHosts, [{ host: 'hub', agent: 'pi' }]);

  assert.equal(config('[pi]\nenabled = false\n[hosts.box]\nrunner = "local"\n').hubPi, undefined);
  assert.equal(config('[shared_pi]\nenabled = false\n[hosts.box]\nrunner = "local"\n').hubPi, undefined);
  console.log('PASS a found Pi becomes one host, reuses a configured one, and is checked only where its own login applies');

  // A manifest someone else could rewrite chooses code the hub would run. It is
  // skipped and reported, without taking the other hosts down.
  const manifest = join(state, 'pi/installation.json');
  chmodSync(manifest, 0o666);
  loaded = config('[llm]\nproxy = false\n[hosts.box]\nrunner = "local"\n');
  assert.equal(loaded.hubPi, undefined);
  assert.match(loaded.hubPiError, /writable/);
  assert.deepEqual(Object.keys(loaded.hosts), ['box']);
  chmodSync(manifest, 0o644);
  console.log('PASS an untrustworthy manifest is reported and skipped');

  loaded = config('[llm]\nproxy = false\n[hosts.box]\nrunner = "local"\n');
  const registry = new SessionRegistry(loaded, () => {});
  registry.startCheck = async (host, agent) => (host === 'hub' && agent === 'pi' ? PI_NOT_SIGNED_IN : undefined);
  await assert.rejects(registry.create({ host: 'hub', agent: 'pi' }), /not signed in/);
  assert.equal(registry.list().length, 0);
  await registry.shutdown();

  // This package cannot really load, so the bridge fails: not knowing is not a no.
  const unknown = new PiAccounts(loaded.hubPi, true, state, loaded.hubPiHosts);
  assert.equal(await unknown.startRefusal('hub', 'pi'), undefined);
  assert.equal(await unknown.startRefusal('box', 'codex'), undefined);
  unknown.shutdown();
  console.log('PASS a refused chat is never created, and an unknown sign-in never blocks one');
} finally {
  rmSync(root, { recursive: true, force: true });
}
