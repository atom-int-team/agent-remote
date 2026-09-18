// Full web onboarding against an isolated sshd, plus session routing and restart.
// npm run build && node test/ssh-hosts.mjs [--shots /tmp/ssh-host-shots]
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, readdirSync, statSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer, connect } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { WebSocket } from 'ws';
import { loadConfig } from '../packages/hub/dist/config.js';
import { SessionRegistry, buildAgentArgv } from '../packages/hub/dist/session-registry.js';
import { SshHosts, sshConfigBlock, sshSetupPrompt } from '../packages/hub/dist/ssh-hosts.js';
import { createHttpServer } from '../packages/hub/dist/http.js';
import { attachWebSocket } from '../packages/hub/dist/ws-client.js';

for (const input of [
  { alias: '-oProxyCommand=bad' },
  { alias: '../escape' },
  { alias: 'lab', hostname: 'host\nProxyCommand bad' },
  { alias: 'lab', config: 'Host *\n HostName bad' },
  { alias: 'lab', config: 'Host lab\n HostName good\nHost other\n HostName bad' },
  { alias: 'lab', config: 'Host lab\n Match exec touch /tmp/should-not-exist' },
  { alias: 'lab', config: 'Host lab\n ProxyCommand bad' },
  { alias: 'lab', hostname: 'host', port: '65536' },
]) assert.throws(() => sshConfigBlock(input));
assert.match(sshConfigBlock({ alias: 'lab', hostname: 'login.example', user: 'me', jump: 'bastion' }), /ProxyJump bastion/);
console.log('PASS input validation scopes additions to one Host block');
assert.equal(sshSetupPrompt('Try ssh-copy-id? [y/N] '), 'access');
assert.equal(sshSetupPrompt('Try ssh-copy-id? [y/N] /usr/bin/ssh-copy-id: INFO: Source of keys: "key.pub"'), undefined);
assert.equal(sshSetupPrompt('Does the fingerprint match? [y/N] \n'), undefined);
assert.equal(sshSetupPrompt('user@host password: '), 'ssh');
assert.equal(sshSetupPrompt('Enter passphrase for key "key": '), 'ssh');
console.log('PASS setup distinguishes live prompts from completed output');

const temp = mkdtempSync(join(tmpdir(), 'ar-ssh-web-'));
const home = join(temp, 'home');
const stateDir = join(temp, 'state');
mkdirSync(home); mkdirSync(stateDir);
const clusterHome = join(temp, 'cluster-home');
mkdirSync(join(clusterHome, '.ssh'), { recursive: true });
const authKeys = join(clusterHome, '.ssh/authorized_keys');
writeFileSync(authKeys, '');
const hostKey = join(temp, 'host-key');
execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', hostKey]);
const portServer = createServer();
await new Promise(resolve => portServer.listen(0, '127.0.0.1', resolve));
const sshPort = portServer.address().port;
await new Promise(resolve => portServer.close(resolve));
const sshConfig = join(temp, 'sshd-config');
writeFileSync(sshConfig, `Port ${sshPort}\nListenAddress 127.0.0.1\nHostKey ${hostKey}\nPidFile ${temp}/sshd.pid\nAuthorizedKeysFile ${authKeys}\nStrictModes no\nPasswordAuthentication no\nKbdInteractiveAuthentication no\nUsePAM no\nAllowUsers ${userInfo().username}\nLogLevel ERROR\n`);
const daemon = spawn('/usr/sbin/sshd', ['-D', '-e', '-f', sshConfig]);
let sshLog = ''; daemon.stderr.on('data', chunk => sshLog += chunk);
let browser, server, wss, registry, hosts;
const oldPath = process.env.PATH;
const shots = process.argv.includes('--shots') ? process.argv[process.argv.indexOf('--shots') + 1] : undefined;
if (shots) mkdirSync(shots, { recursive: true });
const until = async (check, label, timeout = 15000) => {
  const end = Date.now() + timeout;
  while (Date.now() < end) { if (await check()) return; await delay(50); }
  throw new Error(`Timed out: ${label}\n${hosts?.current()?.output ?? ''}\n${sshLog}`);
};
const portOpen = () => new Promise(resolve => {
  const socket = connect(sshPort, '127.0.0.1');
  socket.on('connect', () => { socket.destroy(); resolve(true); });
  socket.on('error', () => resolve(false));
});
try {
  await until(portOpen, 'sshd listener');
  const configFile = join(temp, 'config.toml');
  writeFileSync(configFile, `[llm]\nproxy = false\n[agents.pi]\ncommand = ["python3", "${resolve('scripts/stub-agent.py')}", "--mode", "rpc"]\nsystem_prompt_args = ["--append-system-prompt", "{system_prompt}"]\n[hosts.hub]\nrunner = "local"\nagent = "pi"\ndefault_cwd = "${home}"\n[hosts.native]\nrunner = "login"\nssh_alias = "native"\nagent = "codex"\n`);
  const config = loadConfig(configFile); config.stateDir = stateDir;
  hosts = new SshHosts(stateDir, home);
  assert.equal(new SshHosts(stateDir, home, ['configured']).list()[0].status, 'pending', 'configured aliases require a fresh SSH check before Pi use');
  registry = new SessionRegistry(config, () => {}, hosts);
  assert.equal(registry.hostRoster().hostAgents.native.includes('pi'), false);
  const token = 'ssh-onboarding-fixture-token';
  server = createHttpServer({ root: resolve('packages/client/dist'), log: () => {} });
  wss = attachWebSocket({ server, registry, presence: { attach() {}, detach() {}, drop() {} }, token, version: 'test', log: () => {} });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const ws = new WebSocket(base.replace('http:', 'ws:') + '/ws');
  await once(ws, 'open');
  const closed = once(ws, 'close');
  ws.send(JSON.stringify({ type: 'ssh_setup', requestId: 'unauth', input: { alias: 'intruder', hostname: '127.0.0.1' } }));
  assert.equal((await closed)[0], 4401);
  assert.equal(existsSync(join(home, '.ssh')), false);
  console.log('PASS unauthenticated setup makes no changes');
  const unauthRemove = new WebSocket(base.replace('http:', 'ws:') + '/ws');
  await once(unauthRemove, 'open');
  const removeClosed = once(unauthRemove, 'close');
  unauthRemove.send(JSON.stringify({ type: 'ssh_remove', requestId: 'unauth-remove', alias: 'configured' }));
  assert.equal((await removeClosed)[0], 4401);
  assert.equal(readdirSync(stateDir).includes('host-removals'), false);
  assert.throws(() => hosts.remove('../escape'), /Invalid SSH alias/);
  assert.throws(() => hosts.remove('unknown'), /no longer registered/);
  console.log('PASS removal requires authentication and a registered, valid alias');

  browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, serviceWorkers: 'block' });
  await context.addInitScript(token => localStorage.setItem('agent-remote.token', token), token);
  const page = await context.newPage(); const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const openSetup = async () => {
    await page.locator('#hosts-nav').click();
    await page.locator('#hosts-sheet #add-host').click();
  };
  await page.goto(base);
  assert.equal(await page.locator('.sidebar-nav #add-host').count(), 0);
  assert.equal(await page.locator('#add-host').count(), 0, 'Add host lives in the Hosts card, not in the sidebar');
  await openSetup();
  await page.locator('#host-alias').fill('fixture');
  await page.locator('#host-input-mode').selectOption('form');
  await page.locator('#host-hostname').fill('127.0.0.1');
  await page.locator('#host-user').fill(userInfo().username);
  await page.locator('#host-port').fill(String(sshPort));
  await page.locator('#host-connect').click();
  await until(() => hosts.current()?.output.includes('Append it?'), 'append confirmation');
  await page.locator('#host-confirm-yes').click();
  await until(() => hosts.current()?.output.includes('Does the fingerprint match?'), 'fingerprint confirmation');
  const setupId = hosts.current().id;
  await page.reload();
  await openSetup();
  assert.equal(hosts.current().id, setupId, 'reconnect resumes the same setup without repeating writes');
  assert.equal(await page.locator('#host-details').evaluate(el => el.open), false, 'reopened setup shows the active prompt first');
  if (shots) await page.screenshot({ path: join(shots, 'fingerprint-desktop.png') });
  await page.locator('#host-confirm-yes').click();
  await until(() => hosts.current()?.output.includes('Try ssh-copy-id?'), 'copy-id prompt');
  await page.locator('#host-access').waitFor({ state: 'visible' });
  if (shots) await page.screenshot({ path: join(shots, 'access-choice-desktop.png') });
  assert.equal(await page.locator('#host-response-form').isVisible(), false, 'key-only onboarding does not request a password');
  await page.locator('#host-key-only').click();
  await until(() => hosts.current()?.running === false, 'pending registration');
  assert.equal(hosts.list()[0].status, 'pending');
  assert.equal(hosts.current().exitCode, 3);
  assert.match(hosts.current().output, /ssh-ed25519 /);
  await page.locator('#host-public-key').waitFor({ state: 'visible' });
  assert.equal(await page.locator('#host-public-key-value').inputValue(), readFileSync(join(home, '.ssh/id_agent_remote.pub'), 'utf8').trim());
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: base });
  await page.locator('#host-key-copy').click();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), readFileSync(join(home, '.ssh/id_agent_remote.pub'), 'utf8').trim());
  if (shots) await page.screenshot({ path: join(shots, 'public-key-desktop.png') });
  assert.equal(existsSync(join(stateDir, 'config.toml')), false);
  assert.equal(readFileSync(authKeys, 'utf8'), '', 'manual path does not mutate authorized_keys');
  const firstRecord = JSON.parse(readFileSync(join(stateDir, 'hosts/fixture.json')));
  assert.ok(firstRecord.wrote.includes(join(home, '.ssh/config')));
  await assert.rejects(registry.create({ host: 'hub', agent: 'pi', targetCluster: 'fixture' }), /not verified/);
  console.log('PASS form → fingerprint → public key → durable Pending');

  await page.reload();
  await openSetup();
  assert.match(await page.locator('#ssh-target-list').innerText(), /fixture[\s\S]*Pending/);
  // --verify must supply the missing next step, without modifying either key
  // file. Key comments are literal data even if they contain shell syntax.
  const publicFile = join(home, '.ssh/id_agent_remote.pub');
  const injected = join(temp, 'must-not-be-created');
  const literalComment = "literal's $(touch " + injected + ") `touch " + injected + "` __AR_KEY_BLOB__";
  const publicKey = readFileSync(publicFile, 'utf8').trim().split(/\s+/).slice(0, 2).join(' ') + ' ' + literalComment;
  writeFileSync(publicFile, publicKey + '\n');
  const privateBefore = readFileSync(join(home, '.ssh/id_agent_remote'));
  await page.locator('#host-key-verify').click();
  await until(() => !hosts.current()?.running && hosts.current()?.exitCode === 3, 'failed verification still prints append instructions');
  await page.locator('#host-command-copy').waitFor({ state: 'visible' });
  assert.equal(await page.locator('#host-public-key-value').inputValue(), publicKey);
  assert.deepEqual(readFileSync(join(home, '.ssh/id_agent_remote')), privateBefore);
  assert.equal(readFileSync(publicFile, 'utf8'), publicKey + '\n');
  assert.equal(readFileSync(authKeys, 'utf8'), '');
  await page.locator('#host-command-copy').click();
  const appendCommand = await page.evaluate(() => navigator.clipboard.readText());
  assert.ok(hosts.current().output.includes(appendCommand), 'web and CLI provide the identical command');
  assert.match(appendCommand, /^ssh 'fixture' 'sh -s'/);
  assert.equal(appendCommand.includes('PRIVATE KEY'), false);

  // Simulate the workstation's existing SSH login. Execute the exact copied
  // command in a separate temporary remote home, then verify with real sshd.
  const workstationBin = join(temp, 'workstation-bin'); mkdirSync(workstationBin);
  writeFileSync(join(workstationBin, 'ssh'), `#!/usr/bin/env python3\nimport os, sys\nassert sys.argv[1:] == ['fixture', 'sh -s']\nenv = dict(os.environ, HOME=${JSON.stringify(clusterHome)})\nos.execve('/bin/sh', ['sh', '-s'], env)\n`, { mode: 0o700 });
  const runAppend = () => execFileSync('sh', ['-c', appendCommand], { encoding: 'utf8', env: { ...process.env, PATH: `${workstationBin}:${oldPath}` } });
  const preserved = '# existing key\n' + readFileSync(hostKey + '.pub', 'utf8').trim();
  writeFileSync(authKeys, preserved); // No final newline: append must separate keys.
  assert.match(runAppend(), /Public key appended/);
  const appended = readFileSync(authKeys, 'utf8');
  assert.ok(appended.startsWith(preserved + '\n'));
  assert.ok(appended.includes('\n' + publicKey + '\n'));
  assert.equal(statSync(authKeys).mode & 0o777, 0o600);
  assert.equal(statSync(join(clusterHome, '.ssh')).mode & 0o777, 0o700);
  assert.equal(existsSync(injected), false, 'shell syntax in key comments must never execute');
  assert.match(runAppend(), /already registered/);
  assert.equal(readFileSync(authKeys, 'utf8'), appended, 'repeated commands do not duplicate keys');
  const restricted = preserved + '\nfrom="127.0.0.1",no-agent-forwarding ' + publicKey + '\n';
  writeFileSync(authKeys, restricted);
  assert.match(runAppend(), /existing restrictions were preserved/);
  assert.equal(readFileSync(authKeys, 'utf8'), restricted, 'an existing restricted key is never replaced by an unrestricted duplicate');
  console.log('PASS --verify prints a usable append command; quoted comments, existing keys and restrictions are preserved');
  await page.locator('#host-key-verify').click();
  await until(() => hosts.current()?.running === false && hosts.current()?.exitCode === 0, 'successful verification');
  assert.equal(hosts.list()[0].status, 'reachable');
  assert.deepEqual(JSON.parse(readFileSync(join(stateDir, 'hosts/fixture.json'))).wrote, firstRecord.wrote);
  // Run the exact instruction's read-only discovery block against this sshd.
  // The wrapper only redirects config/known_hosts to the fixture account.
  const discovery = readFileSync(resolve('skills/cluster-tunnels/references/discovery.md'), 'utf8').match(/```bash\n([\s\S]*?)\n```/)[1];
  const discoveryKeys = readFileSync(authKeys, 'utf8');
  const discoveryKnownHosts = readFileSync(join(home, '.ssh/known_hosts'), 'utf8');
  const facts = execFileSync('bash', ['-c', 'ssh() { /usr/bin/ssh -F "$AR_TEST_CONFIG" -o "UserKnownHostsFile=$AR_TEST_KNOWN_HOSTS" "$@"; }\n' + discovery], {
    encoding: 'utf8', timeout: 30000,
    env: { ...process.env, AGENT_REMOTE_TARGET_CLUSTER: 'fixture', AR_TEST_CONFIG: join(home, '.ssh/config'), AR_TEST_KNOWN_HOSTS: join(home, '.ssh/known_hosts') },
  });
  assert.ok(facts.includes(`user=${userInfo().username}`));
  assert.ok(facts.includes('location=login-node'));
  assert.equal(readFileSync(authKeys, 'utf8'), discoveryKeys);
  assert.equal(readFileSync(join(home, '.ssh/known_hosts'), 'utf8'), discoveryKnownHosts);
  console.log('PASS the Pi discovery instructions execute through real SSH without changing keys or known hosts');
  await page.locator('#host-use').click();
  assert.equal(await page.locator('#agent-value').innerText(), 'Pi');
  assert.equal(await page.locator('#host-value').innerText(), 'fixture · SSH');
  await page.locator('#agent-pick').click();
  await page.locator('[data-agent="codex"]').click();
  await page.reload();
  await page.locator('#agent-value').filter({ hasText: 'Codex' }).waitFor();
  assert.equal(await page.evaluate(() => localStorage.getItem('agent-remote.newSessionTarget')), null, 'changing agents clears the remembered SSH target');
  assert.equal(await page.locator('#start-chat').isEnabled(), true);
  await page.locator('#host-pick').click();
  assert.equal(await page.locator('[data-target="fixture"]').count(), 0, 'SSH targets are not offered to native agents');
  await page.keyboard.press('Escape');
  await page.locator('#agent-pick').click();
  await page.locator('[data-agent="pi"]').click();
  await page.locator('#host-pick').click();
  await page.locator('[data-target="fixture"]').click();
  await page.locator('#start-chat').click();
  await until(() => registry.list().some(s => s.targetCluster === 'fixture'), 'Pi session creation');
  const session = registry.list().find(s => s.targetCluster === 'fixture');
  assert.equal(session.host, 'hub'); assert.equal(session.agent, 'pi');
  assert.equal(session.cwd, join(stateDir, 'workspaces/ssh/fixture'));
  assert.match(buildAgentArgv(config.hosts.hub, { agent: 'pi', targetCluster: 'fixture', delegation: false }).at(-1), /ssh fixture/);
  await page.locator('.session-subtitle').filter({ hasText: 'fixture via hub' }).waitFor();
  const restored = new SessionRegistry(config, () => {}, hosts);
  assert.equal(restored.get(session.sessionId).meta.targetCluster, 'fixture');
  await restored.shutdown();
  console.log('PASS verified target available only to Pi; routing and restart keep the cluster');

  // A stale master must not conceal a revoked key.
  execFileSync('ssh', ['-F', join(home, '.ssh/config'), '-o', 'UserKnownHostsFile=' + join(home, '.ssh/known_hosts'), '-o', 'ControlPath=' + join(temp, 'master'), '-o', 'ControlMaster=yes', '-o', 'ControlPersist=60', '-fN', 'fixture']);
  writeFileSync(authKeys, '');
  await openSetup();
  await page.locator('[data-verify="fixture"]').click();
  await until(() => !hosts.current()?.running && hosts.current()?.exitCode === 3, 'revocation detected');
  assert.equal(hosts.list()[0].status, 'pending');
  execFileSync('ssh', ['-F', join(home, '.ssh/config'), '-o', 'ControlPath=' + join(temp, 'master'), '-O', 'exit', 'fixture'], { stdio: 'ignore' });
  console.log('PASS fresh verification detects revocation');

  // A real public-key-only SSH server must finish without inventing a password
  // prompt, then offer the portal/administrator path.
  await page.locator('#host-details > summary').click();
  await page.locator('#host-alias').fill('fixture');
  await page.locator('#host-input-mode').selectOption('existing');
  await page.locator('#host-connect').click();
  await page.locator('#host-password').click();
  await until(() => !hosts.current()?.running && hosts.current()?.exitCode === 3, 'key-only server rejects password login');
  assert.match(hosts.current().output, /Permission denied/);
  await page.locator('#host-public-key').waitFor({ state: 'visible' });
  assert.equal(await page.locator('#host-response-form').isVisible(), false);
  assert.equal(await page.locator('#host-confirm').isVisible(), false);
  console.log('PASS real ssh-copy-id falls back to a public key when the server rejects password login');

  // Simulate a site's password + OTP prompts; the final key login uses real sshd.
  const bin = join(temp, 'bin'); mkdirSync(bin);
  const password = 'fixture-password-do-not-echo'; const otp = '793241';
  writeFileSync(join(bin, 'ssh-copy-id'), `#!/usr/bin/env python3\nimport getpass, shutil, sys, time\nprint('fixture: authenticating', flush=True)\ntime.sleep(1)\np = getpass.getpass('Cluster password: ')\no = getpass.getpass('One-time code: ')\nif p != '${password}' or o != '${otp}': sys.exit(1)\nshutil.copyfile(sys.argv[sys.argv.index('-i') + 1], '${authKeys}')\n`, { mode: 0o700 });
  process.env.PATH = `${bin}:${oldPath}`;
	await page.locator('#host-details > summary').click();
  await page.locator('#host-alias').fill('fixture');
  await page.locator('#host-input-mode').selectOption('existing');
  await page.locator('#host-connect').click();
  await until(() => hosts.current()?.output.includes('Try ssh-copy-id?'), 'interactive provisioning');
  await page.locator('#host-password').click();
  await until(() => hosts.current()?.output.includes('fixture: authenticating'), 'authentication is connecting');
  assert.equal(await page.locator('#host-confirm').isVisible(), false, 'answered confirmations disappear');
  assert.equal(await page.locator('#host-access').isVisible(), false);
  assert.equal(await page.locator('#host-response-form').isVisible(), false, 'no password field until SSH asks');
  await until(() => hosts.current()?.output.includes('Cluster password:'), 'password prompt');
  await page.locator('#host-response').fill(password);
  await page.locator('#host-response-send').click();
  await until(() => hosts.current()?.output.includes('One-time code:'), 'OTP prompt');
  await context.setOffline(true);
  for (const socket of wss.clients) socket.terminate();
  await until(() => page.locator('#host-response-send').isDisabled(), 'offline input is disabled');
  assert.equal(await page.locator('#host-response').inputValue(), '');
  await context.setOffline(false);
  await until(async () => !(await page.locator('#host-response-send').isDisabled()), 'setup resumes after reconnect');
  await page.locator('#host-response').fill(otp);
  await page.locator('#host-response-send').click();
  await until(() => !hosts.current()?.running && hosts.current()?.exitCode === 0, 'provisioned key verified');
  assert.equal(hosts.current().output.includes(password), false);
  assert.equal(hosts.current().output.includes(otp), false);
  assert.equal(await page.locator('#host-response').inputValue(), '');
  const configText = readFileSync(join(home, '.ssh/config'), 'utf8');
  assert.equal(configText.split('# >>> agent-remote add-host fixture').length - 1, 1);
  console.log('PASS password/OTP bridge hides input; re-registration is idempotent');

  const removeArgs = ['fixture', '--ssh-home', home, '--state-dir', stateDir, '--yes'];
  const knownBeforeRemoval = readFileSync(join(home, '.ssh/known_hosts'));
  const recordBeforeRemoval = readFileSync(join(stateDir, 'hosts/fixture.json'));
  const authorizedBeforeRemoval = readFileSync(authKeys);
  await page.locator('[data-remove="fixture"]').click();
  await page.locator('#host-confirm-yes').filter({ hasText: 'Remove host' }).waitFor();
  assert.equal(hosts.current().kind, 'remove');
  assert.match(hosts.current().output, /Remove its marked Add Host block/);
  assert.equal(readFileSync(join(home, '.ssh/config'), 'utf8'), configText, 'opening removal does not alter SSH config');
  assert.deepEqual(readFileSync(join(stateDir, 'hosts/fixture.json')), recordBeforeRemoval);
  assert.equal(existsSync(join(stateDir, 'host-removals')), false, 'no writes before confirmation');
  assert.equal(await page.locator('#host-use').isVisible(), false);
  assert.equal(await page.locator('#host-response-form').isVisible(), false);
  assert.equal(await page.locator('[data-verify="fixture"]').isDisabled(), true);
  assert.throws(() => hosts.start({ alias: 'fixture', verify: true }), /already running/);
  if (shots) await page.screenshot({ path: join(shots, 'remove-confirmation.png') });
  await page.locator('#host-confirm-no').click();
  await until(() => !hosts.current()?.running, 'removal declined');
  await page.locator('#host-setup-status').filter({ hasText: 'Removal cancelled' }).waitFor();
  assert.equal(hosts.current().removalResult, 'cancelled');
  assert.equal(readFileSync(join(home, '.ssh/config'), 'utf8'), configText);
  assert.deepEqual(readFileSync(join(stateDir, 'hosts/fixture.json')), recordBeforeRemoval);

  await page.locator('[data-remove="fixture"]').click();
  await until(() => hosts.current()?.prompt === 'confirm', 'removal preview before an external edit');
  writeFileSync(join(home, '.ssh/config'), configText + '\n# user edited SSH config while reviewing\n');
  await page.locator('#host-confirm-yes').click();
  await until(() => !hosts.current()?.running, 'stale removal preview rejected');
  assert.equal(hosts.current().exitCode, 1);
  assert.match(hosts.current().output, /configuration or registration changed/);
  assert.deepEqual(readFileSync(join(stateDir, 'hosts/fixture.json')), recordBeforeRemoval);
  assert.equal(existsSync(join(stateDir, 'host-removals')), false);
  writeFileSync(join(home, '.ssh/config'), configText);

  await page.locator('[data-remove="fixture"]').click();
  await until(() => hosts.current()?.prompt === 'confirm', 'second removal preview');
  const removeId = hosts.current().id;
  await page.reload();
  await openSetup();
  assert.equal(hosts.current().id, removeId, 'reloading resumes the same pending removal');
  await page.locator('#host-confirm-yes').filter({ hasText: 'Remove host' }).waitFor();
  await page.locator('#host-confirm-yes').click();
  await until(() => !hosts.current()?.running && hosts.current()?.exitCode === 0, 'confirmed removal');
  await page.locator('#host-setup-status').filter({ hasText: 'fixture · Removed' }).waitFor();
  assert.equal(hosts.current().removalResult, 'removed');
  assert.equal(await page.evaluate(() => localStorage.getItem('agent-remote.newSessionTarget')), null, 'removed targets are cleared from the new-chat selection');
  assert.deepEqual(readFileSync(authKeys), authorizedBeforeRemoval);
  assert.equal(new SshHosts(stateDir, home, ['fixture']).list().some(r => r.alias === 'fixture'), false, 'removed targets stay hidden even when seeded from native host config');
  assert.ok(registry.get(session.sessionId), 'removing an SSH target preserves existing conversations');
  await page.locator('[data-verify="fixture"]').waitFor({ state: 'detached' });
  assert.equal(await page.locator('[data-remove="fixture"]').count(), 0);
  assert.equal(await page.locator('#host-use').isVisible(), false);
  execFileSync('bash', [resolve('scripts/add-host.sh'), 'fixture', '--ssh-home', home, '--host', '127.0.0.1', '--port', String(sshPort), '--user', userInfo().username, '--yes'], { env: { ...process.env, AGENT_REMOTE_STATE_DIR: stateDir } });
  assert.equal(hosts.list().find(r => r.alias === 'fixture').status, 'reachable', 'a removed alias can be registered again');
  assert.deepEqual(readFileSync(join(home, '.ssh/known_hosts')), knownBeforeRemoval);
  assert.deepEqual(readFileSync(join(home, '.ssh/id_agent_remote')), privateBefore);
  await page.locator('#host-setup-close').click();
  await openSetup();
  await page.locator('[data-verify="fixture"]').waitFor();
  await page.locator('#host-setup-status').filter({ hasText: 'fixture · Removed' }).waitFor();
  assert.equal(hosts.current().removalResult, 'removed', 're-registration does not change the completed removal result');
  console.log('PASS UI removal preview → decline → reconnect → confirm → refreshed list; sessions and keys preserved → re-register');

  for (const [width, theme] of [[320, 'light'], [390, 'dark'], [1280, 'dark']]) {
    await page.setViewportSize({ width, height: 844 });
    await page.emulateMedia({ colorScheme: theme });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    assert.equal(await page.locator('#host-setup-dialog').evaluate(el => el.scrollWidth <= el.clientWidth), true);
    if (shots) await page.screenshot({ path: join(shots, `host-setup-${width}-${theme}.png`) });
  }
  assert.deepEqual(errors, []);
  console.log('PASS mobile/desktop dialog and no browser errors');

  for (const selector of ['[data-verify="fixture"]', '[data-remove="fixture"]', '#host-setup-close']) {
    assert.equal((await page.locator(selector).boundingBox()).height, 28, 'desktop buttons are short in the vertical direction');
  }
  const touch = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  await touch.addInitScript(token => localStorage.setItem('agent-remote.token', token), token);
  const touchPage = await touch.newPage();
  await touchPage.goto(base);
  await touchPage.locator('#detail-region [data-toggle-sidebar]').click();
  await touchPage.locator('#hosts-nav').click();
  await touchPage.locator('#hosts-sheet #add-host').click();
  await touchPage.locator('[data-verify="fixture"]').waitFor();
  for (const selector of ['[data-verify="fixture"]', '[data-remove="fixture"]', '#host-setup-close']) {
    assert.equal((await touchPage.locator(selector).boundingBox()).height, 28, 'touch buttons retain the requested compact height');
  }
  assert.equal(await touchPage.locator('#host-setup-dialog').evaluate(el => el.scrollWidth <= el.clientWidth), true);
  if (shots) await touchPage.screenshot({ path: join(shots, 'host-setup-touch.png') });
  await touch.close();
  console.log('PASS 28px button height on desktop and touch screens');

  await page.locator('#host-setup-close').click();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator('#detail-region [data-toggle-sidebar]').click();
  assert.equal(await page.locator('#add-host').count(), 0);
  await page.locator('#hosts-nav').click();
  assert.equal(await page.locator('#hosts-sheet #add-host').isVisible(), true);
  if (shots) await page.screenshot({ path: join(shots, 'hosts-menu-phone.png') });
  await page.locator('#add-host').click();
  await page.setViewportSize({ width: 1280, height: 844 });
  console.log('PASS Add host lives in the Hosts card on desktop and phone');

  const beforeCancel = readFileSync(join(home, '.ssh/config'), 'utf8');
  await page.locator('#host-details > summary').click();
  await page.locator('#host-alias').fill('cancelled');
  await page.locator('#host-input-mode').selectOption('form');
  await page.locator('#host-hostname').fill('127.0.0.1');
  await page.locator('#host-port').fill(String(sshPort));
  await page.locator('#host-connect').click();
  await until(() => hosts.current()?.output.includes('Append it?'), 'cancellable setup');
  assert.throws(() => execFileSync(resolve('scripts/remove-host.sh'), removeArgs, { stdio: 'pipe' }), /Another host setup or removal is running/);
  const cancelledId = hosts.current().id;
  await page.locator('#host-cancel').click();
  await until(() => !hosts.current()?.running, 'cancelled setup finishes');
  assert.equal(hosts.current().exitCode, 130);
  assert.equal(readFileSync(join(home, '.ssh/config'), 'utf8'), beforeCancel);
  assert.equal(hosts.list().some(target => target.alias === 'cancelled'), false);
  assert.throws(() => hosts.input(cancelledId, 'late reply\n'), /no longer running/);
  console.log('PASS cancellation leaves an unapproved config unchanged and rejects late replies');

  // Reproduce the reported timeout before authentication. Configuration
  // resolution still uses real OpenSSH; only the failed connection is simulated.
  const timeoutBin = join(temp, 'timeout-bin'); mkdirSync(timeoutBin);
  const realSsh = execFileSync('sh', ['-c', 'command -v ssh'], { encoding: 'utf8', env: { ...process.env, PATH: oldPath } }).trim();
  writeFileSync(join(timeoutBin, 'ssh'), `#!/usr/bin/env python3\nimport os, sys\nif '-G' in sys.argv: os.execv(${JSON.stringify(realSsh)}, sys.argv)\nprint('ssh: connect to host 127.0.0.1 port ${sshPort}: Connection timed out', file=sys.stderr)\nsys.exit(255)\n`, { mode: 0o700 });
  process.env.PATH = `${timeoutBin}:${oldPath}`;
  const unusedIdentity = join(home, '.ssh/should-not-be-generated');
  const keysBefore = readFileSync(authKeys, 'utf8');
  await page.locator('#host-details > summary').click();
  await page.locator('#host-alias').fill('network');
  await page.locator('#host-input-mode').selectOption('paste');
  await page.locator('#host-config').fill(`Host network\n HostName 127.0.0.1\n Port ${sshPort}\n User ${userInfo().username}\n IdentityFile ${unusedIdentity}\n`);
  await page.locator('#host-connect').click();
  await page.locator('#host-confirm-yes').click();
  await until(() => !hosts.current()?.running && hosts.current()?.exitCode === 1, 'timeout stops onboarding');
  assert.equal(hosts.list().find(target => target.alias === 'network').status, 'error');
  assert.equal(existsSync(unusedIdentity), false, 'a network timeout must not generate a key');
  assert.equal(hosts.current().output.includes('Try ssh-copy-id?'), false);
  assert.equal(hosts.current().output.includes('key not accepted yet'), false);
  assert.equal(readFileSync(authKeys, 'utf8'), keysBefore);
  await page.locator('#host-setup-result').filter({ hasText: 'SSH connection failed; key acceptance was not verified' }).waitFor();
  await page.locator('#ssh-target-list').filter({ hasText: 'SSH connection failed; key acceptance was not verified' }).waitFor();
  assert.equal(await page.locator('#host-access').isVisible(), false);
  assert.equal(await page.locator('#host-response-form').isVisible(), false);
  assert.equal(await page.locator('#host-command-copy').isVisible(), false, 'network failures do not suggest appending keys');
  if (shots) await page.screenshot({ path: join(shots, 'network-error-desktop.png') });
  console.log('PASS timeout is a connection error; no key generated or installation offered');

  // The retry path must distinguish a real closed SSH port from rejected keys.
  process.env.PATH = oldPath;
  daemon.kill('SIGTERM');
  await until(async () => !(await portOpen()), 'sshd listener stopped');
  // A host that is not reachable offers the rest of setup, not another bare check.
  assert.equal(await page.locator('[data-verify="network"]').count(), 0);
  await page.locator('[data-finish="network"]').click();
  await until(() => !hosts.current()?.running && hosts.current()?.output.includes('Connection refused'), 'real refused connection on retry');
  assert.equal(hosts.current().exitCode, 1);
  assert.equal(hosts.list().find(target => target.alias === 'network').status, 'error');
  assert.equal(existsSync(unusedIdentity), false);
  console.log('PASS retry reports a real connection refusal without blaming key registration');
  await registry.close(session.sessionId);
  await context.close();
} finally {
  process.env.PATH = oldPath;
  hosts?.cancel();
  await browser?.close();
  if (wss) { for (const ws of wss.clients) ws.terminate(); wss.close(); }
  server?.close();
  await registry?.shutdown();
	if (registry) for (const entry of registry.hosts.values()) if (entry.config.runner === 'local') await entry.runner.shutdown();
  daemon.kill('SIGTERM');
  await delay(250);
  rmSync(temp, { recursive: true, force: true });
}
