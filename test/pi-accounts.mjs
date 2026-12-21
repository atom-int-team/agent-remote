// Integration against an installed, pinned Pi SDK; no real credentials/provider requests.
// PI_TEST_PACKAGE=/path/to/pi/lib/node_modules/@earendil-works/pi-coding-agent node test/pi-accounts.mjs
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, statSync, chmodSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { once } from 'node:events';
import { chromium } from 'playwright';
import { WebSocket } from 'ws';
import { PiAccounts, PI_NOT_SIGNED_IN } from '../packages/hub/dist/pi-accounts.js';
import { discoverHubPi } from '../packages/hub/dist/shared-pi.js';
import { loadConfig } from '../packages/hub/dist/config.js';
import { createHttpServer } from '../packages/hub/dist/http.js';
import { attachWebSocket } from '../packages/hub/dist/ws-client.js';
import { SessionRegistry } from '../packages/hub/dist/session-registry.js';
import { Presence } from '../packages/hub/dist/presence.js';
import { baseChildEnv } from '../packages/hub/dist/hosts/host.js';

assert.ok(process.env.PI_TEST_PACKAGE, 'Set PI_TEST_PACKAGE to the installed Pi 0.85.1 package directory.');
const root = mkdtempSync(join(tmpdir(), 'ar-pi-accounts-'));
const env = { ...process.env };
// A provider key in the developer's own environment would make Pi ready from the start.
for (const key of Object.keys(process.env)) if (/API_KEY|OAUTH_TOKEN|AUTH_TOKEN/.test(key)) delete process.env[key];
const managers = [];
let browser, wss, server, registry;
const until = async (check, label) => {
  for (let i = 0; i < 200; i++) { if (await check()) return; await delay(50); }
  throw new Error(`Timed out: ${label}`);
};
const credentialPath = home => {
  const indexPath = join(home, 'state/pi-accounts/index.json');
  const index = existsSync(indexPath) ? JSON.parse(readFileSync(indexPath, 'utf8')) : undefined;
  const account = index?.accounts.find(a => a.provider === 'anthropic');
  return account && !account.legacy ? join(home, 'state/pi-accounts', account.id + '.json') : join(home, '.pi/agent/auth.json');
};
const credential = home => JSON.parse(readFileSync(credentialPath(home), 'utf8'));
const homeA = join(root, 'anna'), homeB = join(root, 'boris');
mkdirSync(homeA, { mode: 0o700 }); mkdirSync(homeB, { mode: 0o700 });
const installation = { version: '0.85.1', node: process.execPath,
  packageRoot: resolve(process.env.PI_TEST_PACKAGE), launcher: join(root, 'pi') };
writeFileSync(installation.launcher, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
const manifest = join(root, 'installation.json');
writeFileSync(manifest, JSON.stringify(installation), { mode: 0o644 });
const start = async home => {
  process.env.HOME = home; process.env.PI_CODING_AGENT_DIR = join(home, '.pi/agent');
  const manager = new PiAccounts(installation, true, join(home, 'state'), [{ host: 'shared-pi', agent: 'pi' }]); managers.push(manager); manager.refresh();
  await until(() => manager.snapshot().providers.length > 0 || manager.snapshot().error, 'provider metadata');
  assert.equal(manager.snapshot().error, undefined);
  return manager;
};
const beginKey = async manager => {
  manager.act({ action: 'add', provider: 'anthropic', method: 'api_key' });
  await until(() => manager.snapshot().operation?.prompt, 'API-key prompt');
  return manager.snapshot().operation;
};
try {
  process.env.AGENT_REMOTE_SHARED_PI = manifest;
  // Reproduce a hub that started before the administrator installed Pi.
  const early = new PiAccounts(undefined, true, root);
  rmSync(manifest);
  delete process.env.AGENT_REMOTE_SHARED_PI;
  early.refresh();
  assert.equal(early.snapshot().available, false);
  process.env.AGENT_REMOTE_SHARED_PI = manifest;
  writeFileSync(manifest, JSON.stringify(installation), { mode: 0o644 });
  early.refresh();
  assert.equal(early.snapshot().available, false); // Its runtime host still needs a restart.
  assert.match(early.snapshot().unavailableReason, /installed.*Restart your hub/);
  const disabled = new PiAccounts(undefined, false, root);
  disabled.refresh();
  assert.match(disabled.snapshot().unavailableReason, /turned off/);
  assert.deepEqual(discoverHubPi(root), { ...installation, scope: 'system' });
  chmodSync(manifest, 0o666);
  assert.throws(() => discoverHubPi(root), /writable/);
  early.refresh();
  assert.match(early.snapshot().unavailableReason, /could not be validated/);
  chmodSync(manifest, 0o644);
  early.refresh();
  assert.match(early.snapshot().unavailableReason, /installed.*Restart your hub/);
  console.log('PASS refresh distinguishes a later install, explicit opt-out and invalid permissions');
  const configPath = join(root, 'config.toml');
  writeFileSync(configPath, '[server]\nport=19082\n[llm]\nproxy=false\n');
  const config = loadConfig(configPath); config.stateDir = join(root, 'state');
  const sharedHost = config.hosts['shared-pi'];
  assert.deepEqual(config.hubPiHosts, [{ host: 'shared-pi', agent: 'pi' }]);
  assert.equal(sharedHost.runner, 'local');
  assert.deepEqual(Object.keys(sharedHost.agentDefs), ['pi']);
  assert.equal(sharedHost.agentDefs.pi.sshTargets, true);
  assert.equal(readFileSync(configPath, 'utf8').includes('[hosts.'), false);
  assert.equal(baseChildEnv(sharedHost, { llmProxyEnabled: true, controlEnabled: false }, { id: 'test', depth: 0 }).ANTHROPIC_API_KEY, undefined);
  writeFileSync(configPath, '[shared_pi]\nenabled=false\n[llm]\nproxy=false\n[hosts.mine]\nrunner="local"\n');
  assert.deepEqual(Object.keys(loadConfig(configPath).hosts), ['mine']);
  console.log('PASS shared Pi discovery, permissions, opt-out, host injection and private credentials');

  const a = await start(homeA), b = await start(homeB);
  assert.equal(a.snapshot().ready, false);
  assert.equal(await a.startRefusal('shared-pi', 'pi'), PI_NOT_SIGNED_IN);
  assert.equal(await a.startRefusal('elsewhere', 'pi'), undefined);
  console.log('PASS a signed-out Pi refuses new chats, on its own host only');
  const messages = []; a.subscribe(() => messages.push(JSON.stringify(a.snapshot())));
  let op = await beginKey(a);
  const input = { action: 'input', id: op.id, promptId: op.prompt.id, value: 'fixture-private-key-anna' };
  assert.throws(() => a.act({ ...input, promptId: 'stale' }), /no longer active/);
  a.act(input);
  assert.throws(() => a.act(input), /no longer active/);
  await until(() => a.snapshot().operation?.running === false, 'credential saved');
  assert.equal(a.snapshot().ready, true);
  assert.equal(b.snapshot().ready, false);
  assert.equal(await a.startRefusal('shared-pi', 'pi'), undefined);
  assert.equal(credential(homeA).anthropic.key, input.value);
  assert.equal(credential(homeB).anthropic, undefined);
  assert.equal(statSync(credentialPath(homeA)).mode & 0o777, 0o600);
  assert.equal(messages.join('').includes(input.value), false);
  op = await beginKey(b); b.act({ action: 'cancel', id: op.id });
  await until(() => b.snapshot().operation?.running === false, 'cancel');
  assert.equal(credential(homeB).anthropic, undefined);
  a.act({ action: 'remove', accountId: a.snapshot().accounts.find(a => a.provider === 'anthropic').id });
  await until(() => a.snapshot().operation?.running === false, 'logout');
  assert.equal(a.snapshot().ready, false);
  assert.equal(credential(homeA).anthropic, undefined);
  console.log('PASS real SDK login storage, cross-home separation, stale input rejection, cancellation and logout');

  // Anthropic offers no device code. Its browser sign-in starts offline and asks
  // for the final redirect address, so the paste path can be exercised without
  // visiting a provider. A provider that does offer a device code is given it
  // without a method prompt, and that path needs the provider to answer.
  a.act({ action: 'add', provider: 'anthropic', method: 'oauth' });
  await until(() => a.snapshot().operation?.prompt?.type === 'manual_code', 'manual callback');
  op = a.snapshot().operation;
  assert.ok(op.notices.some(n => n.type === 'auth_url'));
  a.act({ action: 'cancel', id: op.id });
  await until(() => a.snapshot().operation?.running === false, 'OAuth cancellation');
  assert.equal(a.snapshot().operation.notices.length, 0);
  console.log('PASS real OAuth browser sign-in with a pasted redirect, and cleanup without provider access');

  registry = new SessionRegistry(config, () => {});
  const token = 'fixture-pi-web-pairing-token';
  server = createHttpServer({ root: resolve('packages/client/dist'), log: () => {} });
  wss = attachWebSocket({ server, registry, presence: new Presence(), token, version: 'test', log: () => {}, piAccounts: a });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const unauth = new WebSocket(base.replace('http:', 'ws:') + '/ws');
  await once(unauth, 'open'); const closed = once(unauth, 'close');
  unauth.send(JSON.stringify({ type: 'pi_account_action', action: { action: 'add', provider: 'anthropic', method: 'api_key' } }));
  assert.equal((await closed)[0], 4401);

  browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, serviceWorkers: 'block' });
  await context.addInitScript(token => localStorage.setItem('agent-remote.token', token), token);
  const page = await context.newPage(); const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  // The status received by a stale hub must show the actual remedy in the UI.
  let staleStatus = true;
  await page.routeWebSocket('**/ws', route => {
    const upstream = route.connectToServer();
    upstream.onMessage(data => {
      const message = JSON.parse(String(data));
      route.send(staleStatus && message.type === 'pi_accounts'
        ? JSON.stringify({ type: 'pi_accounts', state: early.snapshot() }) : data);
    });
  });
  await page.goto(base);
  await page.locator('#settings').click(); await page.locator('#pi-accounts').click();
  await until(async () => /installed.*Restart your hub/.test(await page.locator('[data-status]').innerText()), 'restart guidance');
  staleStatus = false;
  await page.getByRole('button', { name: 'Refresh accounts', exact: true }).click();
  // Signed out, New chat says so instead of starting a chat that cannot answer.
  await until(async () => await page.locator('#new-chat-signin').isVisible(), 'New chat sign-in notice');
  assert.equal(await page.locator('#start-chat').isDisabled(), true);
  await page.getByRole('button', { name: 'Add account', exact: true }).click();
  const row = page.locator('.pi-provider').filter({ has: page.locator('strong', { hasText: /^Anthropic$/ }) });
  await row.getByRole('button', { name: 'Use API key' }).click();
  await page.locator('[data-reply]').fill('fixture-web-only-key');
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  await until(() => a.snapshot().accounts.some(p => p.provider === 'anthropic' && p.method === 'api_key'), 'UI login');
  await until(async () => await page.locator('#new-chat-signin').isHidden() && await page.locator('#start-chat').isEnabled(), 'New chat unblocked by signing in');
  assert.equal(credential(homeA).anthropic.key, 'fixture-web-only-key');
  assert.equal(await page.locator('body').innerText().then(text => text.includes('fixture-web-only-key')), false);
  assert.equal(await page.evaluate(() => JSON.stringify(localStorage).includes('fixture-web-only-key')), false);
  await page.getByRole('button', { name: 'Name this account', exact: true }).click();
  await page.getByLabel('Account name', { exact: true }).fill('Research — a long account name for mobile layout');
  await page.getByRole('button', { name: 'Save name', exact: true }).click();
  await until(async () => await page.locator('.pi-saved-account strong').innerText() === 'Research — a long account name for mobile layout', 'account renamed');
  await page.screenshot({path:'/tmp/pi-saved-accounts-desktop.png'});
  await page.setViewportSize({width:390,height:844});
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth),false);
  await page.screenshot({path:'/tmp/pi-saved-accounts-mobile.png'});
  await page.setViewportSize({width:1280,height:900});

  await page.locator('.pi-account-menu summary').first().click();
  await page.getByRole('button', { name: 'Remove', exact: true }).click();
  await page.getByRole('button', { name: 'Remove account', exact: true }).click();
  await until(() => !credential(homeA).anthropic, 'UI logout');
  // The notice's own button is the way back into the dialog.
  await until(async () => await page.locator('#new-chat-signin').isVisible(), 'notice returns after signing out');
  await page.locator('[data-close]').click();
  await page.locator('#new-chat-signin-open').click();
  await until(async () => await page.locator('.pi-accounts-dialog').isVisible(), 'Sign in opens Pi accounts');
  await page.getByRole('button', { name: 'Add account', exact: true }).click();
  await row.getByRole('button', { name: 'Use API key' }).click();
  await page.locator('[data-reply]').fill('fixture-unsent-disconnected-key');
  await context.setOffline(true);
  for (const client of wss.clients) client.terminate();
  await until(async () => await page.locator('[data-reply]').inputValue() === '', 'disconnect clears secret input');
  await context.setOffline(false);
  await until(async () => await page.locator('[data-reply]').isEnabled(), 'reconnect restores pending prompt');
  assert.equal(credential(homeA).anthropic, undefined);
  assert.equal(await page.locator('[data-reply]').inputValue(), '');
  await page.getByRole('button', { name: 'Cancel sign-in', exact: true }).click();
  await until(() => a.snapshot().operation?.running === false, 'UI cancellation');
  await page.screenshot({ path: '/tmp/agent-remote-pi-accounts-desktop.png' });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('button', { name: 'Add account', exact: true }).click();
  const bounds = await row.getByRole('button', { name: 'Use API key' }).boundingBox();
  assert.ok(bounds.height <= 30, `buttons stay compact: ${bounds.height}`);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  await page.screenshot({ path: '/tmp/agent-remote-pi-accounts-mobile.png' });
  assert.deepEqual(errors, []);
  console.log('PASS authenticated web sign-in/out, disconnect clears replies, prompt resumes, cancellation and compact desktop/mobile layout');

} finally {
  await browser?.close(); for (const client of wss?.clients ?? []) client.terminate();
  wss?.close(); server?.close(); await registry?.shutdown();
  for (const manager of managers) manager.shutdown();
  process.env = env;
  await delay(350); rmSync(root, { recursive: true, force: true });
}
