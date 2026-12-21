// Exercise the actual hub wire frames and the browser transport's reconstructed list.
import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { createServer } from "node:http";
import { build } from "esbuild";
import { WebSocket } from "ws";
import { attachWebSocket } from "../packages/hub/dist/ws-client.js";

const bundle = await build({ entryPoints: ["packages/client/src/transport.ts"], bundle: true, write: false, format: "esm" });
const { Transport } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].contents).toString("base64")}`);
const sessions = Array.from({ length: 333 }, (_, index) => ({
  sessionId: `s-${index}`, title: `Session ${index}`, host: "lab", cwd: "/work", seq: 1,
  state: index < 5 ? "running" : "archived", createdAt: 1, lastActivity: 333 - index,
}));
let publish;
const registry = {
  list: () => sessions, hostRoster: () => ({ hosts: [], historyHosts: [] }), hostStatuses: () => [],
  subscribe: () => () => {}, subscribeRoster: listener => { publish = listener; return () => {}; },
  rename: (id, name) => { sessions.find(s => s.sessionId === id).title = name; },
  archive: () => { throw new Error("session is busy"); },
};
const server = createServer();
const wss = attachWebSocket({ server, registry, token: "test-token", presence: { drop() {} }, log() {}, version: "test" });
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
globalThis.window = globalThis;
globalThis.location = { protocol: "http:", host: `127.0.0.1:${server.address().port}` };
let modernSocket, wire;
globalThis.WebSocket = class extends WebSocket {
  constructor(url) {
    super(url);
    modernSocket = this;
    this.on("message", data => {
      const message = JSON.parse(data);
      if (message.type === "sessions" || message.type === "sessions_patch") wire = message;
    });
  }
};
const events = new EventEmitter();
const next = kind => once(events, kind, { signal: AbortSignal.timeout(3000) }).then(([value]) => value);
const transport = new Transport("test-token", {
  onConnectionState() {}, onMessage(msg) { if (msg.type === "sessions") events.emit("modern", msg.sessions); },
});
const legacy = new WebSocket(`ws://${location.host}/ws`);
legacy.on("message", data => {
  const msg = JSON.parse(data);
  if (msg.type === "authed") legacy.send(JSON.stringify({ type: "list" }));
  if (msg.type === "sessions") events.emit("legacy", msg.sessions);
});
async function push() {
  const lists = Promise.all([next("modern"), next("legacy")]);
  publish();
  const [modern, legacy] = await lists;
  assert.deepEqual(modern, sessions);
  assert.deepEqual(legacy, sessions);
  assert.equal(wire.type, "sessions_patch");
}
try {
  const initial = Promise.all([next("modern"), next("legacy")]);
  legacy.on("open", () => legacy.send(JSON.stringify({ type: "auth", token: "test-token" })));
  transport.connect();
  const [view] = await initial;
  assert.deepEqual(view, sessions);
  assert.equal(wire.type, "sessions");
  const fullBytes = Buffer.byteLength(JSON.stringify(wire));
  view[300].title = "optimistic rename";
  view.splice(22, 1);
  sessions[0].busy = true;
  await push();
  assert.deepEqual(wire.rows, [sessions[0], [1, 332]]);
  const patchBytes = Buffer.byteLength(JSON.stringify(wire));

  // Coalesced creation, deletion and a reorder spanning the archive.
  const moved = sessions.pop();
  sessions.splice(10, 1);
  sessions.unshift({ ...moved, sessionId: "new" }, moved);
  await push();
  assert.equal(wire.rows.filter(row => !Array.isArray(row)).length, 1);

  // Direct management replies replace the base, even between scheduled pushes.
  const renamed = next("modern");
  transport.send({ type: "rename", sessionId: "new", title: "renamed" });
  assert.deepEqual(await renamed, sessions);
  assert.equal(wire.type, "sessions");
  sessions[2].busy = false;
  await push();
  assert.deepEqual(wire.rows, [[0, 2], sessions[2], [3, sessions.length - 3]]);
  const rolledBack = next("modern");
  transport.send({ type: "archive", sessionId: sessions[2].sessionId });
  assert.deepEqual(await rolledBack, sessions);
  assert.equal(wire.type, "sessions", "a refused optimistic action restores the authoritative state");

  const closed = once(modernSocket, "close");
  transport.close();
  await closed;
  sessions.splice(0, 4);
  const reconnected = next("modern");
  transport.connect();
  assert.deepEqual(await reconnected, sessions);
  assert.equal(wire.type, "sessions");
  sessions.length = 0;
  await push();
  assert.deepEqual(wire.rows, []);
  console.log(`PASS roster ordering, optimistic edits, compatibility and reconnect; single-row push ${patchBytes} vs ${fullBytes} bytes`);
} finally {
  transport.close(); legacy.close();
  for (const socket of wss.clients) socket.terminate();
  wss.close();
  await new Promise(resolve => server.close(resolve));
}
