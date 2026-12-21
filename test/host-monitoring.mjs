// Host observations, unfinished work, and recovery must survive independently.
// npm run typecheck && node test/host-monitoring.mjs
import assert from 'node:assert/strict';
import { createServer as tcpServer } from 'node:net';
import { createServer as httpServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { SessionRegistry } from '../packages/hub/dist/session-registry.js';
import { SessionLog } from '../packages/hub/dist/session-log.js';
import { RunnerLink } from '../packages/hub/dist/runner-link.js';
import { attachWebSocket } from '../packages/hub/dist/ws-client.js';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(fn, label) {
  for (let n = 0; n < 150; n++) { if (fn()) return; await sleep(20); }
  throw new Error(`Timed out: ${label}`);
}
const stateDir = mkdtempSync(join(tmpdir(), 'host-monitoring-'));
const config = {
  stateDir, hosts: {}, llm: { proxy: false, proxyPort: 8787 },
  supervision: { heartbeatSeconds: 20, idleGraceMinutes: 30, renewBeforeMinutes: 15 },
  watches: { enabled: false }, agentControl: { enabled: false, port: 8788 },
};
const registry = new SessionRegistry(config, () => {});
const fixtures = [];
const server = httpServer();
const wss = attachWebSocket({ server, registry, token: 'host-test', version: 'test', log() {}, presence: { drop() {}, attach() {}, detach() {} } });
let phone;
async function runner(name, wanted = () => registry.allocationWanted(name)) {
  const peers = new Set();
  let peer, ensures = 0, reconnects = 0;
  const tcp = tcpServer(socket => {
    peer = socket; peers.add(socket);
    socket.on('error', () => {});
    socket.on('close', () => peers.delete(socket));
    socket.on('data', () => socket.write(JSON.stringify({ type: 'hello', protocol: 2, jobId: '42', node: 'node1', expiresAt: Date.now() + 3600_000, sessions: [] }) + '\n'));
  });
  await new Promise(resolve => tcp.listen(0, '127.0.0.1', resolve));
  const host = {
    config: { name, runner: 'slurm', agent: 'pi', agentDefs: {} },
    ensure: async () => { ensures++; return { localPort: tcp.address().port, node: 'node1', jobId: '42', expiresAt: Date.now() + 3600_000 }; },
    disconnect: async () => {}, shutdown: async () => {}, childEnv: () => ({}),
  };
  const link = new RunnerLink(host, {
    heartbeatSeconds: 20, log() {}, shouldRebuild: wanted,
    onMessage: msg => registry.onRunnerMessage(name, msg),
    onLinkState: (up, detail) => registry.onLinkState(name, up, detail),
    onStatusChange: () => registry.emitHosts(),
    onReconnect: async () => { reconnects++; },
  });
  registry.hosts.set(name, { config: host.config, runner: host, link });
  const fixture = { host, link, ensures: () => ensures, reconnects: () => reconnects,
    drop: () => peer.destroy(),
    emit: msg => peer.write(JSON.stringify(msg) + '\n'),
    cleanup: async () => { await link.close(); for (const s of peers) s.destroy(); await new Promise(resolve => tcp.close(resolve)); },
  };
  fixtures.push(fixture);
  await link.ensure(() => {});
  await until(() => !!peer, 'runner connected');
  return fixture;
}
function session(id, host) {
  const s = new SessionLog(join(stateDir, 'sessions'), { sessionId: id, host, cwd: '/', createdAt: Date.now() - 3600_000 });
  registry.sessions.set(id, s);
  registry.status(s, 'running', 'test');
  registry.opened.add(id);
  registry.streaming.add(id);
  registry.awaitingTurn.add(id);
  return s;
}
function stateReply(id, streaming) {
  const s = registry.get(id);
  registry.onAgentLine(id, s.runnerSeq + 1, JSON.stringify({ type: 'response', id: 'agent-remote:get_state', data: { isStreaming: streaming } }));
}

try {
  const a = await runner('a');
  const b = await runner('b');
  session('a-turn', 'a'); session('b-turn', 'b');
  a.drop();
  await until(() => !a.link.connected, 'outage');
  assert.equal(registry.opened.has('b-turn'), true);
  assert.equal(registry.isBusy('b-turn'), true);
  assert.equal(registry.allocationWanted('b'), true);
  assert.equal(registry.isStreaming('a-turn'), false);
  assert.equal(registry.isBusy('a-turn'), true);
  await until(() => a.ensures() === 2 && a.link.connected, 'quiet busy turn recovers');
  console.log('PASS: outages are scoped to one host and quiet unfinished turns recover');

  stateReply('a-turn', false);
  assert.equal(registry.isBusy('a-turn'), false);
  assert.equal(registry.allocationWanted('a'), false);
  registry.streaming.add('a-turn');
  registry.onLinkState('a', false, 'another outage');
  stateReply('a-turn', true);
  assert.equal(registry.isBusy('a-turn'), true);
  assert.equal(registry.interruptedTurns.has('a-turn'), false);
  registry.onRunnerMessage('a', { type: 'shutting_down', reason: 'idle' });
  assert.equal(registry.opened.has('b-turn'), true);
  assert.equal(registry.isBusy('b-turn'), true);
  stateReply('a-turn', false);
  console.log('PASS: current state reconciles interrupted work; shutdown leaves other hosts intact');

  // The reconnection probe is required even when all metadata is cached, and
  // must follow replay so buffered state cannot override the current answer.
  const sent = [];
  const send = b.link.send.bind(b.link);
  b.link.send = command => { sent.push(command); return true; };
  await registry.reattachAll('b');
  assert.equal(sent.length, 0, 'already-opened sessions are not disturbed by delayed recovery');
  registry.onLinkState('b', false, 'reconcile cached session');
  registry.agentSessionFiles.set('b-turn', '/saved/context');
  registry.observedModels.set('b-turn', 'test/model');
  registry.onRunnerMessage('b', { type: 'opened', sessionId: 'b-turn', resumed: true, pid: 1, seq: 10 });
  assert.deepEqual(sent.map(command => command.type), ['attach', 'send']);
  assert.equal(JSON.parse(sent[1].line).type, 'get_state');
  stateReply('b-turn', false);
  assert.equal(registry.isBusy('b-turn'), false);
  b.link.send = send;
  console.log('PASS: cached sessions reconcile after replay and already-recovered sessions stay intact');

  registry.streaming.add('a-turn');
  registry.onLinkState('a', false, 'outage before archive');
  await registry.archive('a-turn');
  assert.equal(registry.isBusy('a-turn'), false);
  assert.equal(registry.allocationWanted('a'), false);
  console.log('PASS: archiving interrupted work releases its hold');

  const warm = await runner('renew-warm', () => true);
  warm.host.renew = async () => { throw new Error('queue unavailable'); };
  await assert.rejects(warm.link.renew(() => {}), /queue unavailable/);
  assert.equal(warm.link.connected, true);
  assert.equal(warm.ensures(), 1);
  const failed = await runner('renew-failed', () => true);
  failed.host.renew = async () => { failed.drop(); await sleep(30); throw new Error('replacement failed'); };
  await assert.rejects(failed.link.renew(() => {}), /replacement failed/);
  await until(() => failed.link.connected && failed.reconnects() === 1, 'failed renewal recovers');
  assert.equal(failed.ensures(), 2);

  const socketFailure = await runner('renew-socket', () => true);
  const ensure = socketFailure.host.ensure;
  let rejectSocket = true;
  const unused = tcpServer();
  await new Promise(resolve => unused.listen(0, '127.0.0.1', resolve));
  const closedPort = unused.address().port;
  await new Promise(resolve => unused.close(resolve));
  socketFailure.host.ensure = async () => {
    const handle = await ensure();
    if (rejectSocket) { rejectSocket = false; return { ...handle, localPort: closedPort }; }
    return handle;
  };
  socketFailure.host.renew = async () => {};
  await assert.rejects(socketFailure.link.renew(() => {}), /cannot reach the runner/);
  await until(() => socketFailure.link.connected && socketFailure.reconnects() === 1, 'replacement socket failure recovers');

  const preparing = await runner('renew-preparing', () => true);
  let finishPreparation;
  preparing.host.renew = () => new Promise(resolve => { finishPreparation = resolve; });
  const renewal = preparing.link.renew(() => {});
  let usable = false;
  const useOld = preparing.link.ensure(() => {}).then(() => { usable = true; });
  try { await until(() => usable, 'old allocation usable while replacement is queued'); }
  finally { finishPreparation(); await renewal; await useOld; }
  console.log('PASS: failed renewal preserves a usable old link or starts recovery after losing it');

  const race = await runner('manual-race', () => true);
  race.drop(); await until(() => !race.link.connected, 'race outage');
  await race.link.ensure(() => {});
  await until(() => race.reconnects() === 1, 'manual recovery reattaches sessions');
  assert.equal(race.ensures(), 2);
  assert.equal(race.link.connected, true);
  console.log('PASS: reconnect backoff does not tear down a manually recovered link');

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const messages = [];
  phone = new WebSocket(`ws://127.0.0.1:${server.address().port}/ws`);
  phone.on('message', data => messages.push(JSON.parse(String(data))));
  phone.on('open', () => phone.send(JSON.stringify({ type: 'auth', token: 'host-test' })));
  await until(() => messages.some(m => m.type === 'authed'), 'phone authenticated');
  const empty = await runner('empty', () => false);
  const latest = () => messages.filter(m => m.type === 'host_status').at(-1)?.hosts.find(h => h.name === 'empty');
  const expiry = Date.now() + 120_000;
  empty.emit({ type: 'pong', jobId: '99', node: 'node9', expiresAt: expiry, now: Date.now(), sessions: [], idleSeconds: 0 });
  await until(() => latest()?.jobId === '99', 'heartbeat host push without sessions');
  const seen = latest().lastSeenAt;
  assert.equal(latest().allocationState, 'active');
  empty.drop();
  await until(() => latest()?.connected === false, 'empty host outage push');
  assert.equal(latest().allocationState, 'unknown');
  assert.equal(latest().node, 'node9');
  assert.equal(latest().expiresAt, expiry);
  assert.equal(latest().lastSeenAt, seen);
  await empty.link.ensure(() => {});
  await until(() => latest()?.connected === true, 'empty host recovery push');
  empty.emit({ type: 'shutting_down', reason: 'idle' });
  await until(() => latest()?.allocationState === 'released', 'explicit release push');
  empty.drop();
  await until(() => latest()?.connected === false, 'released socket down');
  assert.equal(latest().allocationState, 'released');
  console.log('PASS: empty hosts publish heartbeat, outage, recovery and release; outages retain last-known facts');
} finally {
  phone?.terminate();
  for (const socket of wss.clients) socket.terminate();
  await new Promise(resolve => wss.close(resolve));
  if (server.listening) await new Promise(resolve => server.close(resolve));
  await registry.shutdown();
  for (const f of fixtures) await f.cleanup();
  rmSync(stateDir, { recursive: true, force: true });
}
