import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { RunnerLink } from '../packages/hub/dist/runner-link.js';

const hello = { type: 'hello', protocol: 2, jobId: '123', node: 'compute', sessions: [], expiresAt: null, pid: 1 };
async function scenario(reply, expectedError, expectedTypes = ['hello', 'sessions']) {
  const sockets = new Set();
  let requests = 0;
  const server = createServer(socket => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.on('data', () => {
      requests++;
      if (reply === null) return;
      if (reply === 'close') { socket.destroy(); return; }
      // Fragmented hello followed by another event in the same packet.
      socket.write(reply.slice(0, 7));
      setTimeout(() => socket.write(reply.slice(7)), 20);
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const states = [], messages = [];
  let disconnects = 0;
  const link = new RunnerLink({
    config: { name: 'test' },
    ensure: async () => ({ localPort: server.address().port, jobId: '123' }),
    disconnect: async () => { disconnects++; },
  }, {
    heartbeatSeconds: 20, log() {}, onMessage: m => messages.push(m),
    onLinkState: up => states.push(up), onReconnect: async () => {}, shouldRebuild: () => false,
  });
  try {
    const first = link.ensure(() => {});
    const second = link.ensure(() => {});
    assert.equal(link.connected, false);
    if (expectedError) {
      await Promise.all([assert.rejects(first, expectedError), assert.rejects(second, expectedError)]);
      assert.equal(link.connected, false);
      assert.equal(states.includes(true), false);
      assert.equal(disconnects, 1);
    } else {
      await Promise.all([first, second]);
      await new Promise(resolve => setTimeout(resolve, 20));
      assert.equal(link.connected, true);
      assert.deepEqual(messages.map(m => m.type), expectedTypes);
      assert.equal(requests, 1);
      assert.deepEqual(states, [true]);
    }
  } finally {
    await link.close();
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => server.close(resolve));
  }
}
await scenario(JSON.stringify(hello) + '\n{"type":"sessions","sessions":[]}\n');
await scenario(JSON.stringify({ ...hello, jobId: 'wrong' }) + '\n', /job mismatch/);
await scenario('HTTP/1.1 200 OK\r\n', /invalid runner handshake/);
await scenario('{"type":"hello"}\n', /expected runner hello/);
await scenario('{"type":"sessions","sessions":[]}\n' + JSON.stringify(hello) + '\n', undefined, ['sessions', 'hello']);
await scenario(JSON.stringify({ type: 'line', sessionId: 'busy', seq: 1, line: 'x'.repeat(2 * 1024 * 1024) }) + '\n' + JSON.stringify(hello) + '\n', undefined, ['line', 'hello']);
await scenario('close', /closed before hello/);
await scenario(null, /handshake timed out/);
console.log('runner handshake: success, fragmentation, replay, concurrent ensure, wrong job, invalid listener, close, and timeout passed');
