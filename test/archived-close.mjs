// A reconnect closes only the archived sessions the runner still holds.
//
// reattachAll used to send `close` for every archived session on the host,
// on every reconnect: 177 of them to a cluster host each time, 32 to the hub's local
// runner every two hours, each answered "no such session".
//
//   node test/archived-close.mjs        (no hub, no cluster)
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SessionRegistry } from '../packages/hub/dist/session-registry.js';
import { SessionLog } from '../packages/hub/dist/session-log.js';
import { RunnerLink } from '../packages/hub/dist/runner-link.js';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const stateDir = mkdtempSync(join(tmpdir(), 'archived-close-'));
const config = {
  stateDir, hosts: {}, llm: { proxy: false, proxyPort: 8787 },
  supervision: { heartbeatSeconds: 20, idleGraceMinutes: 30, renewBeforeMinutes: 15 },
  watches: { enabled: false }, agentControl: { enabled: false, port: 8788 },
};
const registry = new SessionRegistry(config, () => {});

const HELD = '11111111-1111-4111-8111-111111111111';     // archived while the link was down; child survived
const GONE = '22222222-2222-4222-8222-222222222222';     // archived long ago; runner never heard of it
const ALSO_GONE = '33333333-3333-4333-8333-333333333333';

// A runner that holds HELD, and records every command it is sent.
const received = [];
const peers = new Set();
const tcp = createServer(socket => {
  peers.add(socket);
  socket.on('error', () => {});
  let buffer = '';
  socket.on('data', chunk => {
    buffer += chunk;
    for (let nl; (nl = buffer.indexOf('\n')) >= 0;) {
      const msg = JSON.parse(buffer.slice(0, nl));
      buffer = buffer.slice(nl + 1);
      received.push(msg);
      if (msg.type === 'hello') {
        socket.write(JSON.stringify({ type: 'hello', protocol: 2, jobId: '42', node: 'node1', expiresAt: null, pid: 1,
          sessions: [{ sessionId: HELD, pid: 7, cwd: '/', alive: true, exitCode: null, seq: 3 }] }) + '\n');
      }
    }
  });
});
await new Promise(resolve => tcp.listen(0, '127.0.0.1', resolve));

const host = {
  config: { name: 'h', runner: 'slurm', agent: 'pi', agentDefs: {} },
  ensure: async () => ({ localPort: tcp.address().port, node: 'node1', jobId: '42', expiresAt: null }),
  disconnect: async () => {}, shutdown: async () => {}, childEnv: () => ({}),
};
const link = new RunnerLink(host, {
  heartbeatSeconds: 20, log() {}, shouldRebuild: () => false,
  onMessage: msg => registry.onRunnerMessage('h', msg),
  onLinkState: (up, detail) => registry.onLinkState('h', up, detail),
  onReconnect: async () => {},
});
registry.hosts.set('h', { config: host.config, runner: host, link });

for (const id of [HELD, GONE, ALSO_GONE]) {
  const s = new SessionLog(join(stateDir, 'sessions'), { sessionId: id, host: 'h', cwd: '/', createdAt: Date.now() - 3600_000 });
  registry.sessions.set(id, s);
  registry.status(s, 'archived', 'history only');
}

try {
  assert.equal(link.holds(HELD), false, 'nothing is held before there is a runner to hold it');
  await link.ensure(() => {});
  assert.equal(link.holds(HELD), true, 'known from the handshake, before anything else runs');
  assert.equal(link.holds(GONE), false);

  await registry.reattachAll('h');
  await sleep(100);
  const closes = received.filter(m => m.type === 'close').map(m => m.sessionId);
  assert.deepEqual(closes, [HELD], 'close only what the runner holds');
  assert.equal(received.some(m => m.type === 'open'), false, 'an archived session is never reattached');

  // A pong refreshes the list: once the runner has let HELD go, it is not closed again.
  for (const socket of peers) socket.write(JSON.stringify({ type: 'pong', jobId: '42', node: 'node1', expiresAt: null, now: Date.now(), idleSeconds: 0, sessions: [] }) + '\n');
  await sleep(100);
  assert.equal(link.holds(HELD), false, 'a pong replaces the list');
  received.length = 0;
  await registry.reattachAll('h');
  await sleep(100);
  assert.deepEqual(received.filter(m => m.type === 'close'), []);

  console.log('PASS reconnect closes only archived sessions the runner still holds');
} finally {
  await link.close();
  for (const socket of peers) socket.destroy();
  await new Promise(resolve => tcp.close(resolve));
  rmSync(stateDir, { recursive: true, force: true });
}
