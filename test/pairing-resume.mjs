// Pairing authentication and resume transitions through the real hub WebSocket API.
// npm run build && node test/pairing-resume.mjs [--shots /tmp/pairing-resume]
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import QRCode from 'qrcode-terminal/vendor/QRCode/index.js';
import { createHttpServer } from '../packages/hub/dist/http.js';
import { attachWebSocket } from '../packages/hub/dist/ws-client.js';

const shots = process.argv.includes('--shots') ? process.argv[process.argv.indexOf('--shots') + 1] : undefined;
if (shots) mkdirSync(shots, { recursive: true });
const id = '11111111-1111-1111-1111-111111111111';
const token = 'pairing-test-token';
let seq = 0;
const entries = Array.from({ length: 24 }, (_, index) => ({ type: 'event', sessionId: id, seq: ++seq,
  event: { type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: `Review step ${index + 1}. The conversation stays available while the agent is stopped. Resume when you are ready to continue working.` }] } },
}));
const summary = { sessionId: id, host: 'lab', cwd: '/work/agent-remote', title: 'Review the session controls', agent: 'codex', state: 'dead', detail: 'agent exited (code -15)', seq, createdAt: Date.now(), lastActivity: Date.now(), model: 'openai/gpt-5.6-terra' };
const session = { meta: summary, get seq() { return seq; }, replay: async () => [], historyBefore: () => ({ entries, hasOlder: false }) };
let emit;
let roster;
let resumeCalls = 0;
let rejectResume = false;
let dropResume = false;
const prompts = [];
const changeState = (state, detail) => {
  Object.assign(summary, { state, detail, seq: ++seq });
  emit(id, { type: 'status', sessionId: id, seq, state, detail });
  roster();
};
const registry = {
  subscribe: (listener) => { emit = listener; return () => {}; },
  subscribeRoster: (listener) => { roster = listener; return () => {}; },
  hostRoster: () => ({ hosts: ['lab'], historyHosts: ['lab'], historyAgents: { lab: 'codex' } }),
  hostStatuses: () => [], list: () => [summary], get: (wanted) => wanted === id ? session : undefined,
  isBusy: () => false, ensureAttached: async () => {},
  models: async (sessionId) => ({ sessionId, models: [], available: false, current: 'openai/gpt-5.6-terra', reasoning: 'medium', reasoningLevels: ['low', 'medium', 'high'] }),
  resume: async () => { resumeCalls++; if (dropResume) return; if (rejectResume) throw new Error('Host is unavailable'); changeState('starting', 'resuming on lab'); },
  prompt: async (sessionId, message) => { prompts.push({ sessionId, message }); return { seq }; },
  codexHistoryPage: async () => ({ threads: [{ host: 'lab', threadId: 'old-thread', name: 'Earlier conversation', cwd: '/work', bytes: 100, modified: Date.now() }], hasMore: false }),
  codexHistoryRead: async () => ({ entries: [{ seq: 1, kind: 'assistant', text: 'Earlier conversation content.' }], through: 1, hasOlder: false }),
};
const server = createHttpServer({ root: fileURLToPath(new URL('../packages/client/dist', import.meta.url)), log: () => {} });
const wss = attachWebSocket({ server, registry, presence: { attach() {}, detach() {}, drop() {} }, token, version: 'test', log: () => {} });
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch();
const errors = [];
const screenshot = async (page, name) => { if (shots) await page.screenshot({ path: join(shots, `${name}.png`), animations: 'disabled' }); };
const contextFor = async (width, colorScheme = 'light') => {
  const context = await browser.newContext({ viewport: { width, height: 844 }, hasTouch: width < 800, isMobile: width < 800, colorScheme, reducedMotion: 'reduce', serviceWorkers: 'block' });
  const page = await context.newPage();
  page.on('pageerror', (error) => errors.push(error.message));
  return { context, page };
};
const noOverflow = (page) => page.evaluate(() => document.documentElement.scrollWidth === innerWidth);
try {
  for (const [width, theme] of [[320, 'light'], [390, 'light'], [768, 'light'], [1280, 'light'], [1600, 'light'], [390, 'dark'], [1280, 'dark']]) {
    const { context, page } = await contextFor(width, theme);
    await page.goto(base);
    await page.locator('#scan').waitFor();
    assert.equal(await page.locator('#pairing-manual').evaluate((el) => el.open), width >= 600);
    assert.equal(await page.evaluate(() => document.activeElement?.id === 'token'), width >= 800, 'only desktop autofocuses the field');
    assert.ok(await noOverflow(page));
    await screenshot(page, `pairing-${width}-${theme}`);
    if (width < 600) await page.locator('#pairing-manual > summary').click();
    assert.equal(await page.locator('#save').isDisabled(), true);
    await page.locator('#token').fill('wrong-token');
    await page.locator('#save').click();
    await page.locator('#pairing-error').waitFor();
    assert.match(await page.locator('#pairing-error').innerText(), /not accepted/);
    assert.equal(await page.locator('#token').inputValue(), 'wrong-token');
    assert.equal(await page.evaluate(() => localStorage.getItem('agent-remote.token')), null, 'rejected token is never saved');
    await page.locator('#token').fill(` ${base}/#token=${token} `);
    assert.equal(await page.locator('#pairing-error').isVisible(), false);
    await screenshot(page, `pairing-manual-${width}-${theme}`);
    await page.locator('#token').press('Enter');
    await page.locator('#shell').waitFor();
    assert.equal(await page.evaluate(() => localStorage.getItem('agent-remote.token')), token);
    await context.close();
    console.log(`PASS pairing at ${width}px (${theme})`);
  }
  {
    const { context, page } = await contextFor(390);
    await context.addInitScript(() => { navigator.mediaDevices.getUserMedia = async () => { throw new DOMException('Denied', 'NotAllowedError'); }; });
    await page.goto(base);
    await page.locator('#scan').click();
    await page.locator('#pairing-error').waitFor();
    assert.match(await page.locator('#pairing-error').innerText(), /Camera access was denied/);
    assert.equal(await page.locator('#token').isVisible(), true);
    assert.equal(await page.locator('#scanner').isVisible(), false);
    assert.equal(await page.locator('#scan').isVisible(), true, 'camera remains retryable');
    await screenshot(page, 'camera-fallback-390');
    await context.close();
  }
  {
    const { context, page } = await contextFor(390);
    await context.addInitScript(() => { Object.defineProperty(navigator, 'mediaDevices', { value: undefined }); });
    await page.goto(base);
    assert.equal(await page.locator('#scan').isVisible(), false);
    assert.equal(await page.locator('#token').isVisible(), true, 'manual entry is available without a camera API');
    await context.close();
  }
  {
    const { context, page } = await contextFor(1280);
    await context.addInitScript(() => localStorage.setItem('agent-remote.token', 'expired-token'));
    await page.goto(base);
    await page.locator('#pairing-error').waitFor();
    assert.match(await page.locator('#pairing-error').innerText(), /not accepted/);
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    assert.equal(await page.locator('#token').isVisible(), true);
    await context.close();
  }
  {
    const { context, page } = await contextFor(390);
    await page.routeWebSocket('**/ws', (socket) => socket.onMessage(() => {}));
    await page.goto(base);
    await page.locator('#pairing-manual > summary').click();
    await page.locator('#token').fill(token);
    await page.locator('#save').click();
    assert.equal(await page.locator('#save').innerText(), 'Connecting…');
    assert.equal(await page.locator('#save').isDisabled(), true);
    assert.equal(await page.locator('#scan').isDisabled(), true);
    assert.equal(await page.evaluate(() => localStorage.getItem('agent-remote.token')), null);
    await page.locator('#pairing-error').waitFor({ timeout: 15000 });
    assert.match(await page.locator('#pairing-error').innerText(), /did not respond/);
    assert.equal(await page.locator('#save').isEnabled(), true);
    await context.close();
    console.log('PASS camera fallback, rejected stored token, authentication progress and timeout');
  }
  {
    const { context, page } = await contextFor(390);
    const qr = new QRCode(-1, 1);
    qr.addData(`${base}/#token=${token}`);
    qr.make();
    await context.addInitScript((matrix) => {
      navigator.mediaDevices.getUserMedia = async () => {
        const canvas = document.createElement('canvas');
        const size = 8;
        canvas.width = canvas.height = (matrix.length + 8) * size;
        const ctx = canvas.getContext('2d');
        const paint = () => {
          ctx.fillStyle = 'white'; ctx.fillRect(0, 0, canvas.width, canvas.height);
          ctx.fillStyle = 'black';
          matrix.forEach((row, y) => row.forEach((dark, x) => { if (dark) ctx.fillRect((x + 4) * size, (y + 4) * size, size, size); }));
        };
        paint();
        const stream = canvas.captureStream(10);
        const redraw = setInterval(paint, 100);
        stream.getTracks().forEach((track) => {
          const stop = track.stop.bind(track);
          track.stop = () => { clearInterval(redraw); stop(); };
        });
        return stream;
      };
    }, qr.modules);
    await page.goto(base);
    await page.locator('#scan').click();
    await page.locator('#shell').waitFor();
    assert.equal(await page.evaluate(() => localStorage.getItem('agent-remote.token')), token, 'a real QR frame pairs through the hub');
    await context.close();
    console.log('PASS QR decoding and authentication from a simulated camera');
  }
  for (const [width, theme] of [[320, 'light'], [390, 'light'], [768, 'light'], [1280, 'light'], [1600, 'light'], [390, 'dark'], [1280, 'dark']]) {
    summary.state = 'dead'; summary.detail = 'agent exited (code -15)'; summary.seq = seq;
    const { context, page } = await contextFor(width, theme);
    await context.addInitScript((value) => localStorage.setItem('agent-remote.token', value), token);
    await page.goto(`${base}/#/s/${id}`);
    await page.locator('#resume').waitFor();
    await page.locator('#reasoning-value').waitFor();
    await page.waitForFunction(() => document.querySelectorAll('#transcript .item').length >= 24);
    assert.match(await page.locator('#resume-status').innerText(), /Session stopped/);
    assert.equal(await page.locator('#resume-status').getAttribute('data-tone'), 'neutral');
    assert.equal(await page.locator('#session-status').getAttribute('data-tone'), 'neutral');
    assert.equal(await page.locator(`.session-open[data-id="${id}"] .status-failed`).count(), 0, 'stopped sessions have no red failure dot');
    const panel = await page.locator('.resume-panel').boundingBox();
    const button = await page.locator('#resume').boundingBox();
    assert.ok(panel.width <= 760);
    if (width < 600) {
      assert.ok(button.width >= panel.width - 28 && button.height >= 48);
      assert.ok((await page.locator('#model').boundingBox()).height >= 44);
    } else assert.ok(button.width < 200 && button.height >= 38);
    assert.ok(await noOverflow(page));
    await screenshot(page, `resume-${width}-${theme}`);
    // Track the node and reading position across failures, retries, and activation.
    await page.locator('#transcript').evaluate((el) => { el.scrollTop = 250; window.testTranscript = el; });
    const position = await page.locator('#transcript').evaluate((el) => el.scrollTop);
    rejectResume = true;
    await page.locator('#resume').click();
    await page.locator('#resume-error').waitFor();
    assert.match(await page.locator('#resume-error').innerText(), /Host is unavailable/);
    assert.equal(await page.locator('#resume').innerText(), 'Retry resume');
    rejectResume = false;
    const before = resumeCalls;
    await page.locator('#resume').click();
    await page.waitForFunction(() => document.querySelector('#resume-status').textContent.includes('Resuming on lab'));
    assert.equal(await page.locator('#resume').isDisabled(), true);
    assert.equal(await page.locator('#model').isDisabled(), true);
    assert.equal(resumeCalls, before + 1);
    changeState('queued', 'waiting for a machine');
    await page.waitForFunction(() => document.querySelector('#resume-status').textContent.includes('Waiting for a machine'));
    assert.equal(await page.locator('#transcript').evaluate((el) => el.scrollTop), position);
    await screenshot(page, `resuming-${width}-${theme}`);
    changeState('running', 'resumed');
    await page.locator('#input').waitFor();
    assert.equal(await page.evaluate(() => window.testTranscript === document.getElementById('transcript')), true);
    assert.equal(await page.locator('#transcript').evaluate((el) => el.scrollTop), position);
    await page.locator('#input').fill('Keep this draft while stopped');
    changeState('dead', 'agent exited (code 0)');
    await page.locator('#resume').waitFor();
    assert.match(await page.locator('#resume-status').innerText(), /Session ended/);
    assert.equal(await page.locator('#resume-status').getAttribute('data-tone'), 'neutral');
    await page.locator('#resume').click();
    await page.waitForFunction(() => document.querySelector('#resume-status').textContent.includes('Resuming on lab'));
    changeState('dead', 'agent exited (code 1)');
    await page.locator('#resume-error').waitFor();
    assert.equal(await page.locator('#resume').innerText(), 'Retry resume', 'failed startup can be retried');
    await page.locator('#resume').click();
    await page.waitForFunction(() => document.querySelector('#resume-status').textContent.includes('Resuming on lab'));
    changeState('running', 'resumed');
    await page.locator('#input').waitFor();
    assert.equal(await page.locator('#input').inputValue(), 'Keep this draft while stopped');
    if (width < 800) {
      if (await page.locator('.draft-preview').isVisible()) await page.locator('.draft-preview').click();
      await page.locator('#send').click();
    } else await page.locator('#input').press('Enter');
    await page.waitForFunction(() => document.querySelector('#input').value === '');
    assert.equal(prompts.at(-1)?.message, 'Keep this draft while stopped');
    if (width === 1280 && theme === 'light') {
      changeState('dead', 'agent exited (code 0)');
      await page.locator('#resume').waitFor();
      dropResume = true;
      await page.locator('#resume').click();
      await page.waitForFunction(() => document.querySelector('#resume').disabled);
      for (const client of wss.clients) client.terminate();
      await page.waitForFunction(() => document.querySelector('#resume')?.textContent === 'Retry resume');
      assert.match(await page.locator('#resume-error').innerText(), /still stopped/);
      dropResume = false;
    }
    await page.goto(`${base}/#/codex`);
    await page.locator('[data-thread="old-thread"]').click();
    await page.locator('#continue-codex').waitFor();
    await page.getByText('Earlier conversation content.', { exact: true }).waitFor();
    assert.ok((await page.locator('.resume-panel').boundingBox()).width <= 760);
    assert.ok(await noOverflow(page));
    await screenshot(page, `continue-${width}-${theme}`);
    await context.close();
    console.log(`PASS resume, retry, reading position and composer at ${width}px (${theme})`);
  }
  assert.deepEqual(errors, [], 'no browser runtime errors');
} finally {
  await browser.close();
  for (const client of wss.clients) client.terminate();
  await new Promise((resolve) => wss.close(resolve));
  await new Promise((resolve) => server.close(resolve));
}
