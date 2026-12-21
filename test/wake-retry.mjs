// Wake-up delivery when the recipient cannot be reached.
//
// A cluster login node stopped answering for four hours. One queued wake-up was
// retried on every one-second tick — 351 ssh attempts, up to 24 a minute, at a
// login node already refusing connections — while every other recipient
// waited behind it, and the user heard nothing. What it carried was a "cannot
// be checked" alarm about that same host, so it arrived after recovery, stale.
//
// And a wake-up for a delegated child was worse: one failed resume threw it
// away and marked the child failed, so the parent heard "failed" about a child
// whose job had actually finished.
//
//   node test/wake-retry.mjs        (no hub, no cluster, no ssh)
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Notifier } from '../packages/hub/dist/notify.js';
import { DelegationScheduler } from '../packages/hub/dist/delegation.js';

const stateDir = mkdtempSync(join(tmpdir(), 'wake-retry-'));
let now = 1_000_000;
const posted = [];
const attempts = { far: 0, near: 0 };
let farDown = true, release;
const sessions = new Map([
	['far', { meta: { sessionId: 'far', title: 'NEB on mycluster' }, state: 'running' }],
	['near', { meta: { sessionId: 'near', title: 'Training on lab' }, state: 'running' }],
]);
let busy = new Set();
const registry = {
	get: id => sessions.get(id),
	isBusy: id => busy.has(id),
	prompt: async id => {
		attempts[id]++;
		if (id === 'near') return;
		if (release) return new Promise(resolve => { const r = release; release = undefined; r(resolve); });
		if (farDown) throw new Error('open: squeue failed on mycluster: Connection timed out during banner exchange');
	},
};
const opts = { config: { enabled: true, maxWakeupsPerHour: 50, webhookUrl: 'http://hook', webhookFormat: 'json', webhookHeaders: {} }, registry, presence: {}, log: () => { }, stateDir, now: () => now, post: async (_url, init) => { posted.push(JSON.parse(init.body)); return { ok: true, status: 200 }; } };
let notifier = new Notifier(opts);
const wake = (to, watchId, event = 'watch_fired', title = watchId) => notifier.deliver({ event, title, body: 'body', watchId }, { kind: 'session', sessionId: to });
const settle = () => { now += 1_000; return notifier.flushWakeups(); };

try {
	// ---- backoff -------------------------------------------------------------
	await wake('far', 'w1');
	await settle();
	assert.equal(attempts.far, 1);
	for (let i = 0; i < 20; i++) await settle();
	assert.equal(attempts.far, 1, 'twenty one-second ticks later, still one attempt: it backs off');
	now += 35_000; await settle();
	assert.equal(attempts.far, 2, 'and tries again once the backoff has passed');
	now += 25_000; await settle();
	assert.equal(attempts.far, 2, 'the second wait is longer than the first');
	now += 50_000; await settle();
	assert.equal(attempts.far, 3);
	console.log('PASS a failing delivery backs off exponentially instead of retrying every tick');

	// ---- the user hears about it, once --------------------------------------
	assert.equal(posted.length, 1, 'three failures in a row reach the phone');
	assert.equal(posted[0].event, 'wake_failing');
	assert.equal(posted[0].sessionId, 'far');
	assert.match(posted[0].body, /banner exchange/);
	now += 3 * 3_600_000; await settle();
	assert.equal(attempts.far, 4);
	assert.equal(posted.length, 1, 'and only once');
	console.log('PASS a stuck wake-up is reported to the user once, with the reason');

	// ---- the backoff survives a restart ------------------------------------
	notifier.stop(); notifier = new Notifier(opts);
	await settle();
	assert.equal(attempts.far, 4, 'a restarted hub does not reset the backoff');
	console.log('PASS the retry schedule is persisted with the inbox');

	// ---- one stuck host does not hold up the rest ----------------------------
	farDown = false;
	let unblock;
	release = resolve => { unblock = resolve; };
	await wake('near', 'w2');
	now += 3 * 3_600_000;
	const flushing = notifier.flushWakeups();
	await new Promise(r => setImmediate(r));
	assert.equal(attempts.far, 5, 'the slow delivery is in flight');
	assert.equal(attempts.near, 1, 'and the other recipient was not made to wait for it');
	unblock();
	await flushing;
	assert.equal(posted.at(-1).event, 'wake_recovered', 'the recovery is said out loud too');
	assert.match(posted.at(-1).body, /4 failed attempts/);
	console.log('PASS deliveries to different recipients run independently, and recovery is announced');

	// ---- an alarm the watch has already answered is not delivered -----------
	busy = new Set(['near']);
	await wake('near', 'w3', 'watch_failing', 'w3 cannot be checked');
	await wake('near', 'w3', 'watch_recovered', 'w3 is working again');
	await wake('near', 'w4', 'watch_failing', 'w4 cannot be checked');
	await wake('near', 'w4', 'watch_fired', 'w4: COMPLETED');
	const prompted = [];
	registry.prompt = async (id, message) => { prompted.push(message); };
	busy = new Set();
	await settle();
	assert.equal(prompted.length, 1);
	assert.doesNotMatch(prompted[0], /cannot be checked|working again/, 'a failure the watch has since recovered from is moot');
	assert.match(prompted[0], /w4: COMPLETED/, 'and a firing replaces the pending failure');
	console.log('PASS a queued "cannot be checked" is dropped once its watch answers again');
} finally {
	notifier.stop();
	rmSync(stateDir, { recursive: true, force: true });
}

// ---- a delegated child keeps its wake-up -------------------------------------
{
	let resumeFails = true;
	const calls = [];
	const child = { meta: { sessionId: 'child', createdBy: 'agent', parentId: 'parent', pendingPrompt: '[automated wake-up from the hub, not the user]\n[w5] endpoint relaxations: TIMEOUT', pendingOrigin: 'wake', task: { id: 't', status: 'queued' } }, state: 'archived' };
	const reg = {
		list: () => [{ sessionId: 'child', createdBy: 'agent', parentId: 'parent', state: child.state, task: child.meta.task, lastActivity: 0 }],
		get: id => (id === 'child' ? child : undefined),
		agentCreated: () => [child],
		isBusy: () => false,
		setTask: (_id, patch) => { child.meta.task = { ...child.meta.task, ...patch }; },
		resume: async () => { calls.push('resume'); if (resumeFails) throw new Error('squeue failed on mycluster: ssh timed out after 45000ms'); child.state = 'running'; },
		prompt: async (_id, message, opts) => { calls.push(`prompt:${opts.origin}`); },
		setWakeRetry: (_id, retry) => { child.meta.wakeRetry = retry; },
		clearQueuedPrompt: () => { child.meta.pendingPrompt = undefined; child.meta.wakeRetry = undefined; },
		archive: async () => { calls.push('archive'); },
	};
	const logs = [];
	const scheduler = new DelegationScheduler(reg, { agentControl: { maxLive: 4, maxChildren: 4 } }, m => logs.push(m));
	const drain = () => new Promise(r => setTimeout(r, 10));
	await scheduler.tick(); await drain();
	assert.deepEqual(calls, ['resume']);
	assert.ok(child.meta.pendingPrompt, 'the wake-up is kept');
	assert.equal(child.meta.task.status, 'waiting', 'and the child is still waiting, not failed');
	assert.match(child.meta.task.remainingWork, /could not be resumed/);
	assert.ok(!calls.includes('archive'));
	await scheduler.tick(); await drain();
	assert.deepEqual(calls, ['resume'], 'the retry waits out its backoff');
	child.meta.wakeRetry.at = 0;
	resumeFails = false;
	await scheduler.tick(); await drain();
	assert.deepEqual(calls, ['resume', 'resume', 'prompt:wake']);
	assert.equal(child.meta.pendingPrompt, undefined, 'and is delivered once the host answers');
	assert.equal(child.meta.task.remainingWork, undefined, 'clearing the note the failure left');
	console.log('PASS a delegated child keeps a wake-up it could not receive, and gets it later');
}

// Real metadata persistence and archive behavior: resume succeeds, sending fails.
{
	const { mkdirSync, writeFileSync, readFileSync } = await import('node:fs');
	const { loadConfig } = await import('../packages/hub/dist/config.js');
	const { SessionRegistry } = await import('../packages/hub/dist/session-registry.js');
	const dir = mkdtempSync(join(tmpdir(), 'child-wake-retry-'));
	const configPath = join(dir, 'config.toml');
	writeFileSync(configPath, '[shared_pi]\nenabled=false\n[llm]\nproxy=false\n[hosts.local]\nrunner="local"\n');
	const config = loadConfig(configPath);
	config.stateDir = dir;
	config.agentControl.maxLive = 4;
	config.agentControl.maxChildren = 4;
	mkdirSync(join(dir, 'sessions'));
	const metaPath = join(dir, 'sessions/child.meta.json');
	writeFileSync(metaPath, JSON.stringify({ sessionId: 'child', host: 'local', agent: 'pi', cwd: dir, createdAt: Date.now(), createdBy: 'agent', parentId: 'parent', archived: true, pendingPrompt: 'Job 42 timed out', pendingOrigin: 'wake', task: { id: 'task', status: 'queued' } }));
	let reg = new SessionRegistry(config, () => {});
	let attempts = 0, down = true;
	const notifications = [];
	const sink = { deliver: async (n, target) => { assert.equal(target.kind, 'phone'); notifications.push(n); } };
	const wire = () => {
		reg.resume = async () => { reg.get('child').state = 'running'; };
		reg.prompt = async (_id, message) => { attempts++; assert.equal(message, 'Job 42 timed out'); if (down) throw new Error('runner send timed out'); };
		return new DelegationScheduler(reg, config, () => {}, sink);
	};
	let scheduler = wire();
	const drain = () => new Promise(r => setImmediate(r));
	try {
		reg.get('child').state = 'archived';
		await scheduler.tick(); await drain();
		assert.equal(reg.get('child').state, 'running');
		assert.equal(reg.get('child').meta.task.status, 'waiting');
		await scheduler.tick(); await drain();
		assert.equal(attempts, 1);
		assert.equal(reg.get('child').meta.pendingPrompt, 'Job 42 timed out', 'cleanup must not archive and erase the queued wake');
		const retry = JSON.parse(readFileSync(metaPath, 'utf8')).wakeRetry;
		assert.equal(retry.failures, 1);
		await reg.shutdown();
		reg = new SessionRegistry(config, () => {}); scheduler = wire();
		assert.deepEqual(reg.get('child').meta.wakeRetry, retry);
		await scheduler.tick(); await drain();
		assert.equal(attempts, 1, 'restart respects the persisted deadline');
		for (let i = 0; i < 3; i++) {
			reg.setWakeRetry('child', { ...reg.get('child').meta.wakeRetry, at: 0 });
			await scheduler.tick(); await drain();
		}
		assert.equal(attempts, 4);
		assert.deepEqual(notifications.map(n => n.event), ['wake_failing'], 'child failure is announced once');
		await reg.shutdown();
		reg = new SessionRegistry(config, () => {}); scheduler = wire();
		assert.equal(reg.get('child').meta.wakeRetry.alarmed, true);
		down = false;
		reg.setWakeRetry('child', { ...reg.get('child').meta.wakeRetry, at: 0 });
		await scheduler.tick(); await drain();
		assert.deepEqual(notifications.map(n => n.event), ['wake_failing', 'wake_recovered']);
		assert.equal(reg.get('child').meta.pendingPrompt, undefined);
		assert.equal(JSON.parse(readFileSync(metaPath, 'utf8')).wakeRetry, undefined);
		assert.equal(reg.get('child').meta.task.remainingWork, undefined);
		console.log('PASS resumed child retains failed sends through cleanup/restart, alerts once, and recovers');
	} finally { await reg.shutdown(); rmSync(dir, { recursive: true, force: true }); }
}
