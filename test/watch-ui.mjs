import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { createHttpServer } from '../packages/hub/dist/http.js';
import { attachWebSocket } from '../packages/hub/dist/ws-client.js';
import { WatchRegistry } from '../packages/hub/dist/watches.js';
const stateDir = mkdtempSync(join(tmpdir(), 'watch-ui-')); const shots = '/tmp/agent-remote-watch-ui'; mkdirSync(shots, { recursive: true });
const id = '11111111-1111-1111-1111-111111111111';
const summary = { sessionId: id, title: 'Potential evaluation', host: 'lab', cwd: '/work', state: 'running', seq: 0, createdAt: 1, lastActivity: 2 };
const session = { meta: summary, state: 'running', seq: 0, replay: async () => [], historyBefore: () => ({ entries: [], before: 0, hasOlder: false }), reasoningAt: async () => [], stepsBetween: async () => ({ entries: [], omitted: 0 }) };
// A long title among the destinations must not push a phone-width form past the screen.
const other = { ...summary, sessionId: '22222222-2222-2222-2222-222222222222', title: 'Recover MatterSim LAMMPS builds and complete the GPU validation on every node', lastActivity: 1 };
const otherSession = { ...session, meta: other };
const registry = { subscribe: () => () => { }, subscribeRoster: () => () => { }, hostRoster: () => ({ hosts: ['lab'], historyHosts: [], historyAgents: {} }), hostStatuses: () => [{ name: 'lab', runner: 'slurm', connected: true, sessions: 1, busy: 0, lastActivity: Date.now() }], list: () => [summary, other], get: target => target === id ? session : target === other.sessionId ? otherSession : undefined, isBusy: () => false, isSettled: () => false, ensureAttached: async () => { }, models: async () => ({ sessionId: id, models: [], available: false, reasoningLevels: [] }) };
const config = { stateDir, hosts: { lab: { runner: 'slurm', sshAlias: 'fake' } }, watches: { enabled: true, minIntervalSeconds: 60, defaultIntervalSeconds: 120, maxHours: 48, maxLive: 32, maxPerSession: 8, outputBytes: 2048, failuresBeforeAlarm: 3 } };
// squeue as a cluster prints a queued job under SLURM_TIME_FORMAT=%s: its expected start, then the reason already in parentheses.
const startsAt = Math.floor(Date.now() / 1000) + 3 * 3600;
const exec = async () => ({ code: 0, stdout: `88403|PENDING|0:00|${startsAt}|(Resources)\n`, stderr: '' });
const watches = new WatchRegistry({ config, registry, notifier: { webhookConfigured: true, canReachUser: true, deliver: async () => { } }, log: () => { }, exec });
const seed = watches.create({ kind: 'slurm_job', host: 'lab', spec: { jobId: '88403' }, sink: 'session:' + id, sessionId: id, label: 'CNH training <review>' });
watches.get(seed.id).nextPollAt = 0; await watches.tick();
assert.equal(watches.get(seed.id).startsAt, startsAt * 1000);
const server = createHttpServer({ root: fileURLToPath(new URL('../packages/client/dist', import.meta.url)), log: () => { } });
const wss = attachWebSocket({ server, registry, watches, presence: { attach() { }, detach() { }, drop() { } }, token: 'test-token', version: 'test', log: () => { } });
await new Promise(r => server.listen(0, '127.0.0.1', r)); const browser = await chromium.launch();
try {
	for (const width of [390, 1280]) {
		const context = await browser.newContext({ viewport: { width, height: 850 } }); await context.addInitScript(() => localStorage.setItem('agent-remote.token', 'test-token'));
		const page = await context.newPage(); const errors = []; page.on('pageerror', e => errors.push(e.message));
		await page.goto('http://127.0.0.1:' + server.address().port); await page.waitForSelector('#watches-nav', { state: 'attached' });
		await page.waitForFunction(() => document.getElementById('watch-count')?.textContent === '1');
		await page.evaluate(() => document.getElementById('watches-nav').click()); await page.waitForSelector('.watch-row');
		const row = page.locator('.watch-row');
		assert.match(await row.innerText(), /CNH training <review>/);
		assert.equal(await page.locator('.watch-row review').count(), 0);
		assert.equal(await row.locator('.watch-state').innerText(), 'Queued');
		assert.match(await row.locator('.watch-meta').innerText(), /^lab · job 88403 · starts .+ · checked just now$/);
		assert.ok(await row.evaluate(el => el.getBoundingClientRect().height <= 64), 'a closed row is two compact lines');
		await row.locator('.watch-row-head').click(); assert.equal(await row.locator('.watch-row-head').getAttribute('aria-expanded'), 'true');
		assert.equal(await row.locator('.watch-result').innerText(), 'PENDING (Resources)');
		assert.match(await row.locator('.watch-facts').innerText(), /Expected start\s+.+, in 3h/);
		assert.equal(await page.getByRole('button', { name: 'Open chat', exact: true }).count(), 1);
		await page.getByRole('button', { name: 'Pause', exact: true }).click(); await page.getByRole('button', { name: 'Resume', exact: true }).waitFor(); assert.equal(watches.get(seed.id).status, 'paused');
		await page.waitForFunction(() => document.activeElement?.textContent === 'Resume');
		await page.getByRole('button', { name: 'Resume', exact: true }).click(); await page.getByRole('button', { name: 'Pause', exact: true }).waitFor(); assert.equal(watches.get(seed.id).status, 'active');
		await page.getByText('Add watch', { exact: true }).click(); await page.getByText('More options', { exact: true }).click();
		await page.locator('[name="target"]').fill('88404'); await page.locator('[name="label"]').fill('Draft remains during updates');
		watches.pause(seed.id, true); await page.getByRole('button', { name: 'Resume', exact: true }).waitFor();
		assert.equal(await page.locator('[name="target"]').inputValue(), '88404'); assert.equal(await page.locator('[name="label"]').inputValue(), 'Draft remains during updates'); assert.equal(await row.locator('.watch-row-head').getAttribute('aria-expanded'), 'true');
		watches.pause(seed.id, false); await page.getByRole('button', { name: 'Pause', exact: true }).waitFor();
		assert.equal(await page.locator('[data-hint]').innerText(), 'Slurm job 88404 on lab · notifies you');
		const fits = await page.locator('.watches-dialog').evaluate(el => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= innerWidth); assert.ok(fits, 'dialog fits viewport');
		await page.screenshot({ path: join(shots, `watches-${width}.png`) });
		if (width === 1280) {
			// One field: a number is a Slurm job, on the chat's cluster or the first one.
			await page.getByRole('button', { name: 'Start watching', exact: true }).click();
			await page.waitForFunction(() => document.querySelector('[name="target"]')?.value === '');
			const job = watches.snapshot().find(w => w.spec.jobId === '88404');
			assert.deepEqual([job?.host, job?.sink, job?.label], ['lab', 'phone', 'Draft remains during updates']);
			watches.cancel(job.watchId);
			// Anything else names a chat, the way the suggestions spell it.
			await page.locator('[name="target"]').fill('Potential evaluation · lab');
			assert.equal(await page.locator('[data-hint]').innerText(), 'Chat “Potential evaluation” · notifies you');
			await page.getByRole('button', { name: 'Start watching', exact: true }).click();
			await page.waitForFunction(() => document.querySelector('[name="target"]')?.value === '');
			const chat = watches.snapshot().find(w => w.kind === 'session');
			assert.equal(chat?.spec.sessionId, id);
			watches.cancel(chat.watchId);
			await page.locator('[name="target"]').fill('no such chat');
			assert.match(await page.locator('[data-hint]').innerText(), /pick a chat/);
			await page.keyboard.press('Escape'); await page.waitForSelector('.watches-dialog', { state: 'detached' });
			// The chat the seed reports to carries it: a count on its row, a way in from its header.
			await page.waitForFunction(() => document.querySelector('.session-watching')?.textContent === '1');
			await page.click(`.session-open[data-id="${id}"]`); await page.waitForSelector('#session-watches:not([hidden])');
			assert.equal(await page.locator('#session-watches').innerText(), '1');
			await page.click('#session-watches'); await page.waitForSelector('.watch-row');
			assert.equal(await page.locator('[data-scope]').isVisible(), true, 'opened on this chat');
			await page.locator('.watch-row-head').click();
			await page.getByRole('button', { name: 'Cancel watch', exact: true }).click(); await page.getByText('Nothing is being watched here', { exact: true }).waitFor(); assert.equal(watches.get(seed.id).status, 'cancelled');
			assert.equal(await page.locator('#watch-count').evaluate(el => el.hidden), true, 'no badge when nothing is watched');
			assert.equal(await page.locator('#session-watches').evaluate(el => el.hidden), true, 'nor a marker on the chat');
			await page.getByRole('button', { name: 'History', exact: true }).click(); await page.getByText('Cancelled', { exact: true }).first().waitFor();
		}
		await page.keyboard.press('Escape'); await page.waitForSelector('.watches-dialog', { state: 'detached' }); assert.equal(await page.locator('.watches-dialog').count(), 0); assert.deepEqual(errors, []); await context.close();
	}
	console.log('PASS live watch UI at phone/desktop widths: compact rows, expected start, in-place details, pause/resume with focus kept, one-field add for jobs and chats, chat markers, cancel, history, badge, escaped labels, draft preservation, keyboard dismissal');
} finally { await browser.close(); for (const ws of wss.clients) ws.terminate(); await new Promise(r => wss.close(r)); await new Promise(r => server.close(r)); rmSync(stateDir, { recursive: true, force: true }); }
