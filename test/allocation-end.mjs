// An allocation that ends is not every session on it dying.
//
// 2026-09-11: the hub let an unused allocation lapse, walltime SIGTERMed the
// runner, and each of its nine idle children reported exit 143 — which the hub
// read as nine crashes: nine "… died" pushes, nine sessions moved to History.
// This drives the real registry and notifier with that evening's runner
// messages, and with the cases that must still be reported.
//
//   npm run build --workspace packages/hub && node test/allocation-end.mjs
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SessionRegistry } from '../packages/hub/dist/session-registry.js';
import { SessionLog } from '../packages/hub/dist/session-log.js';
import { Notifier } from '../packages/hub/dist/notify.js';
import { Presence } from '../packages/hub/dist/presence.js';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const MIN = 60_000;
const stateDir = mkdtempSync(join(tmpdir(), 'allocation-end-'));
const config = {
  stateDir, hosts: {}, llm: { proxy: false, proxyPort: 8787 },
  supervision: { heartbeatSeconds: 20, idleGraceMinutes: 30, renewBeforeMinutes: 15 },
  watches: { enabled: false }, agentControl: { enabled: false, port: 8788 },
};
const registry = new SessionRegistry(config, () => {});
const posts = [];
const notifier = new Notifier({
  config: { enabled: true, webhookUrl: 'http://webhook.invalid/notify', webhookFormat: 'json', webhookHeaders: {}, debounceSeconds: 0, maxWakeupsPerHour: 2 },
  registry, presence: new Presence(), log() {}, deathWindowMs: 10,
  post: async (_url, init) => { posts.push(JSON.parse(init.body)); return { ok: true, status: 200 }; },
});
notifier.start();

/** A slurm host whose runner reported this walltime, with nothing behind it. */
function host(name, expiresAt) {
  registry.hosts.set(name, { config: { name, runner: 'slurm' }, runner: {}, link: { expiresAt, connected: true, send: () => true } });
}
/** An attached session whose agent is idle, as a lapsing allocation's children are. */
function session(id, hostName) {
  const s = new SessionLog(join(stateDir, 'sessions'), { sessionId: id, host: hostName, cwd: '/', createdAt: Date.now() - 3600_000 });
  registry.sessions.set(id, s);
  registry.status(s, 'running', 'test');
  registry.opened.add(id);
  return s;
}
const exited = (hostName, id, code) => registry.onRunnerMessage(hostName, { type: 'exited', sessionId: id, code, seq: 5 });

try {
  // Walltime on the allocation the supervisor let lapse, a minute from its end.
  host('lab', Date.now() + MIN);
  const lapsed = ['l1', 'l2', 'l3'].map(id => session(id, 'lab'));
  for (const s of lapsed) exited('lab', s.meta.sessionId, 143);
  await sleep(40);
  for (const s of lapsed) {
    assert.equal(s.state, 'reconnecting', 'a lapsed session stays live');
    assert.equal(s.detail, 'the allocation reached its time limit');
  }
  assert.equal(posts.length, 0, `nothing is notified: ${JSON.stringify(posts)}`);
  console.log('PASS: walltime on an idle allocation is neither a death nor a notification');

  // An agent mid-turn at walltime lost its work, and that is news.
  const busy = session('l4', 'lab');
  registry.streaming.add('l4');
  exited('lab', 'l4', 143);
  await sleep(40);
  assert.equal(busy.state, 'dead');
  assert.equal(posts.length, 1);
  assert.match(posts[0].title, /died/);
  console.log('PASS: a turn cut off by walltime is still reported');

  // Hours from walltime: a crash, and a SIGTERM nobody on the hub asked for.
  host('far', Date.now() + 3 * 60 * MIN);
  const crashed = session('f1', 'far');
  const killed = session('f2', 'far');
  exited('far', 'f1', 137);
  exited('far', 'f2', 143);
  await sleep(40);
  assert.equal(crashed.state, 'dead');
  assert.equal(killed.state, 'dead');
  assert.equal(posts.length, 2, 'two deaths together are one notification');
  assert.equal(posts[1].title, '2 sessions died');
  console.log('PASS: crashes and unexplained SIGTERMs are deaths, reported once');

  // The runner's idle release says so first; the exits after it are its own doing.
  host('idle', Date.now() + 3 * 60 * MIN);
  const released = session('i1', 'idle');
  registry.onRunnerMessage('idle', { type: 'shutting_down', reason: 'idle' });
  exited('idle', 'i1', 143);
  await sleep(40);
  assert.equal(released.state, 'reconnecting');
  assert.equal(released.detail, 'runner released the allocation (idle)');
  assert.equal(posts.length, 2);
  // A new runner on that host starts the account over.
  registry.onRunnerMessage('idle', { type: 'hello', protocol: 2, jobId: '43', node: 'node2', expiresAt: null, pid: 1, sessions: [] });
  const later = session('i2', 'idle');
  exited('idle', 'i2', 143);
  await sleep(40);
  assert.equal(later.state, 'dead', 'a release does not excuse the next runner');
  assert.equal(posts.length, 3);
  console.log('PASS: an idle release is not a death, and does not outlive its runner');
} finally {
  notifier.stop();
  rmSync(stateDir, { recursive: true, force: true });
}
