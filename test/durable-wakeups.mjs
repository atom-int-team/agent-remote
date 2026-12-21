import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Notifier } from '../packages/hub/dist/notify.js';
const stateDir = mkdtempSync(join(tmpdir(), 'wake-inbox-')); let now = 1000, busy = true, fail = false; const prompts = [];
const registry = { get: id => id === 'parent' ? { meta: { sessionId: id }, state: 'running' } : undefined, isBusy: () => busy, prompt: async (id, message, opts) => { if (fail) throw new Error('disconnected'); prompts.push({ id, message, opts }); } };
const opts = { config: { enabled: true, maxWakeupsPerHour: 1 }, registry, presence: {}, log: () => { }, stateDir, now: () => now };
let notifier = new Notifier(opts);
const send = id => notifier.deliver({ event: 'watch_fired', title: id, body: 'Verified result', watchId: id }, { kind: 'session', sessionId: 'parent' });
try {
	await send('a'); await send('b'); await send('a'); now += 1000; await notifier.flushWakeups(); assert.equal(prompts.length, 0);
	notifier.stop(); notifier = new Notifier(opts); busy = false; fail = true; await notifier.flushWakeups(); assert.equal(prompts.length, 0);
	fail = false; await notifier.flushWakeups(); assert.equal(prompts.length, 0, 'a failed delivery backs off instead of retrying on the next tick'); now += 35_000; await notifier.flushWakeups(); assert.equal(prompts.length, 1); assert.match(prompts[0].message, /\[a\]/); assert.match(prompts[0].message, /\[b\]/); assert.equal(prompts[0].opts.origin, 'wake');
	await send('a'); now += 1000; await notifier.flushWakeups(); assert.equal(prompts.length, 1);
	await send('c'); now += 1000; await notifier.flushWakeups(); assert.equal(prompts.length, 1);
	notifier.stop(); notifier = new Notifier(opts); now += 3600001; await notifier.flushWakeups(); assert.equal(prompts.length, 2); assert.match(prompts[1].message, /\[c\]/);
	console.log('PASS durable batched wakeups, busy-parent deferral, restart/retry, consumed-event deduplication, and retained hourly overflow');
} finally { notifier.stop(); rmSync(stateDir, { recursive: true, force: true }); }
