// npm run build && node test/host-monitoring-ui.mjs
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { createHttpServer } from '../packages/hub/dist/http.js';
import { attachWebSocket } from '../packages/hub/dist/ws-client.js';

const now = Date.now();
let hosts = [{ name: 'lab', runner: 'slurm', connected: true, allocationState: 'active',
  sessions: 9, busy: 0, lastActivity: now, node: 'cnode04', jobId: '42', expiresAt: now + 5 * 60_000, lastSeenAt: now }];
let changed;
const registry = {
  subscribe: () => () => {}, subscribeRoster: () => () => {},
  subscribeHosts: fn => { changed = fn; return () => {}; },
  hostStatuses: () => hosts, list: () => [],
  hostRoster: () => ({ hosts: ['lab'], historyHosts: [], hostAgents: { lab: ['pi'] }, defaultAgents: { lab: 'pi' } }),
};
const server = createHttpServer({ root: new URL('../packages/client/dist', import.meta.url).pathname, log() {} });
const wss = attachWebSocket({ server, registry, token: 'host-ui', version: 'test', log() {}, presence: { drop() {} } });
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const browser = await chromium.launch();
try {
  const context = await browser.newContext();
  await context.addInitScript(() => localStorage.setItem('agent-remote.token', 'host-ui'));
  const page = await context.newPage();
  await page.clock.install({ time: new Date(now) });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(`http://127.0.0.1:${server.address().port}`, { waitUntil: 'networkidle' });
  const listHeight = () => page.locator('#list').evaluate(el => el.getBoundingClientRect().height);
  const listBefore = await listHeight();
  await page.locator('#hosts-nav').click();
  await page.waitForFunction(() => document.getElementById('hosts-count')?.textContent === '1 connected');
  // The hosts float over the sidebar: looking at them costs the list nothing.
  assert.equal(await listHeight(), listBefore);
  assert.equal(await page.locator('#hosts-nav').getAttribute('aria-expanded'), 'true');
  // This roster does not offer host setup, so the card must not either.
  assert.equal(await page.locator('#add-host').isVisible(), false);
  console.log('PASS: the hosts card opens over the list and offers no setup the hub lacks');
  const facts = () => page.locator('#tunnels').innerText();
  assert.match(await facts(), /9 sessions/);
  const before = await facts();
  await page.clock.setSystemTime(new Date(now + 2 * 60_000));
  // Only the UI timer runs here: no host or roster messages are sent.
  await page.clock.runFor(30_000);
  assert.notEqual(await facts(), before);
  assert.match(await facts(), /2m left/);
  console.log('PASS: quiet host countdown advances without server updates');

  hosts = [{ ...hosts[0], connected: false, allocationState: 'unknown', busy: 1 }];
  changed();
  await page.waitForFunction(() => document.getElementById('tunnels')?.textContent.includes('allocation unknown'));
  assert.match(await facts(), /cnode04/);
  assert.match(await facts(), /last known walltime/);
  assert.match(await facts(), /last seen working/);
  assert.doesNotMatch(await facts(), /no allocation/);
  assert.equal(await page.locator('#tunnels .status-working').count(), 0);
  console.log('PASS: outage retains last-known allocation and marks observations uncertain');

  hosts = [{ ...hosts[0], allocationState: 'released' }];
  changed();
  await page.waitForFunction(() => document.getElementById('tunnels')?.textContent.includes('runner stopped'));
  assert.doesNotMatch(await facts(), /left/);
  hosts = [{ ...hosts[0], connected: true, allocationState: 'active', expiresAt: now - 60_000, busy: 0 }];
  changed();
  await page.waitForFunction(() => document.getElementById('tunnels')?.textContent.includes('expired'));
  assert.doesNotMatch(await facts(), /expired left/);
  console.log('PASS: confirmed shutdown and expired walltime have distinct labels');

  await context.setOffline(true);
  for (const ws of wss.clients) ws.terminate();
  await page.waitForFunction(() => document.getElementById('hosts-count')?.textContent === 'last known status');
  assert.match(await facts(), /status stale/);
  assert.equal(await page.locator('#tunnels .status-connected').count(), 0);
  console.log('PASS: lost hub connection cannot leave live-looking host indicators');

  await page.keyboard.press('Escape');
  assert.equal(await page.locator('#hosts-sheet').count(), 0);
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'hosts-nav');
  assert.deepEqual(errors, []);
  console.log('PASS: Escape closes the hosts card back to its row');
} finally {
  await browser.close();
  for (const ws of wss.clients) ws.terminate();
  await new Promise(resolve => wss.close(resolve));
  await new Promise(resolve => server.close(resolve));
}
