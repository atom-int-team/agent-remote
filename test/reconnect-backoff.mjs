// A rebuild that keeps failing slows down, and says why on the phone.
//
// On a cluster a full home quota failed every rebuild the same way, and the loop
// resubmitted every 30 s for 34 minutes — 66 sbatch calls — while the sessions
// showed only "reconnecting — connection closed".
//
//   node test/reconnect-backoff.mjs        (no hub, no cluster; ~4 s)
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { RunnerLink, reconnectDelay, rebuildFailureDetail } from '../packages/hub/dist/runner-link.js';

// ── schedule ────────────────────────────────────────────────────────────────
assert.deepEqual([0, 1, 2, 3, 4, 5].map(reconnectDelay), [1000, 2000, 5000, 10_000, 20_000, 30_000],
  'the first minute of retries is unchanged, so a blip still recovers quickly');
assert.deepEqual([6, 7, 8, 50].map(reconnectDelay), [60_000, 120_000, 300_000, 300_000],
  'past the first minute the loop slows to 1, 2 and then 5 minutes');
let attempts = 0;
for (let waited = 0; waited < 34 * 60_000; attempts++) waited += reconnectDelay(attempts);
assert.ok(attempts <= 15, `a 34-minute outage costs ${attempts} attempts, not 66`);

// ── status line ─────────────────────────────────────────────────────────────
const quota = 'could not write the job script to mycluster: cat: write error: Disk quota exceeded';
assert.equal(rebuildFailureDetail(quota), `${quota} — retrying`);
assert.equal(rebuildFailureDetail('runner never published\n--- job 7 log ---\nTraceback ...'),
  'runner never published — retrying', 'an attached job log stays out of the status');
const long = rebuildFailureDetail('x'.repeat(500));
assert.ok(long.length < 220 && long.endsWith('… — retrying'), 'a long reason is cut short');

// ── the loop itself ─────────────────────────────────────────────────────────
const hello = { type: 'hello', protocol: 2, jobId: '1', node: 'n', sessions: [], expiresAt: null, pid: 1 };

async function outage(failures, wanted = () => true, settleMs = 3500) {
  const sockets = new Set();
  const server = createServer(socket => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.on('data', () => socket.write(JSON.stringify(hello) + '\n'));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  let ensures = 0;
  const details = [];
  const link = new RunnerLink({
    config: { name: 'test' },
    ensure: async () => {
      if (ensures++ === 0) return { localPort: server.address().port, jobId: '1' };
      throw failures[Math.min(ensures - 2, failures.length - 1)];
    },
    disconnect: async () => {},
  }, {
    heartbeatSeconds: 20, log() {}, onMessage() {}, onReconnect: async () => {},
    onLinkState: (up, detail) => { if (!up) details.push(detail); },
    shouldRebuild: wanted,
  });
  try {
    await link.ensure(() => {});
    assert.equal(link.connected, true);
    for (const socket of sockets) socket.destroy(); // the runner goes away
    await new Promise(resolve => setTimeout(resolve, settleMs));
    return { details, ensures };
  } finally {
    await link.close();
    await new Promise(resolve => server.close(resolve));
  }
}

{
  // Attempts at +1 s and +3 s fail identically: one status, not one per attempt.
  const { details, ensures } = await outage([new Error(quota)]);
  assert.equal(ensures, 3, 'two rebuild attempts in the first 3.5 s');
  assert.deepEqual(details, ['connection closed', `${quota} — retrying`]);
}
{
  // An absent allocation is not reported as "retrying": dormancy speaks for it.
  let asks = 0;
  const absent = Object.assign(new Error('mcodex is no longer running on n; the next message starts it again'), { code: 'allocation_absent' });
  // Wanted at the drop and for the first attempt (+1 s), not for the second (+3 s).
  const { details, ensures } = await outage([absent], () => asks++ < 2);
  assert.equal(ensures, 2, 'one rebuild attempt, which found the allocation absent');
  assert.equal(details[0], 'connection closed');
  assert.ok(!details.some(d => d.includes('retrying')), `no retry status for an absent allocation: ${JSON.stringify(details)}`);
  assert.match(details.at(-1), /your next message reconnects/, 'then dormancy, with its own message');
}

console.log('PASS reconnect backoff slows past the first minute and reports each distinct failure once');
