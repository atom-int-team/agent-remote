// A phone that closed mid-answer is not a phone that lost output.
//
// `attach` replays everything after the client's cursor, then reports whether
// the log could still reach back that far. The replay it reported from had
// already been through `collapseReplay`, which drops the superseded snapshots
// of a streaming message — and those sit at the front of exactly the replay a
// phone gets when it reconnects mid-answer. Every such reconnect was told
// "some output was lost" about a transcript the hub had just handed over
// whole, which is the one warning a user cannot check for themselves.
//
//   node test/reconnect-gap.mjs
import { WebSocket } from "ws";
import { createHttpServer } from "../packages/hub/dist/http.js";
import { attachWebSocket } from "../packages/hub/dist/ws-client.js";

let failures = 0;
const check = (label, ok, detail = "") => {
  console.log(`  ${ok ? "ok  " : "FAIL"} ${label}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};

const id = "11111111-1111-1111-1111-111111111111";
const snapshot = (seq, length) => ({
  type: "event", sessionId: id, seq, ts: 1,
  event: { type: "message_update", message: { role: "assistant", content: [{ type: "text", text: "x".repeat(length) }] } },
});
const done = (seq, text) => ({
  type: "event", sessionId: id, seq, ts: 1,
  event: { type: "message_end", message: { role: "assistant", content: [{ type: "text", text }] } },
});

// The log holds every seq from 101 on; the phone's cursor is 100. What it
// missed is one answer still being streamed, which is to say a run of
// snapshots that supersede each other and then the finished message.
const whole = [snapshot(101, 10), snapshot(102, 20), snapshot(103, 30), done(104, "the whole answer")];
// The same reconnect against a log that has since rotated: 101–103 are gone.
const holed = [done(104, "the whole answer")];

let replay = whole;
let publish;
const summary = { sessionId: id, host: "lab", cwd: "/work", agent: "pi", state: "running", seq: 104, createdAt: 1, lastActivity: 2 };
const session = { meta: summary, seq: 104, replay: async (since) => replay.filter((entry) => entry.seq > since), historyBefore: () => ({ entries: [], hasOlder: false }) };
const registry = {
  subscribe: listener => { publish = listener; return () => {}; }, subscribeRoster: () => () => {},
  hostRoster: () => ({ hosts: ["lab"], historyHosts: [], historyAgents: {} }),
  hostStatuses: () => [], list: () => [summary],
  get: (wanted) => (wanted === id ? session : undefined),
  isBusy: () => false, ensureAttached: async () => {},
  models: async (sessionId) => ({ sessionId, models: [], available: false, reasoningLevels: [] }),
};

const server = createHttpServer({ root: new URL("../packages/client/dist", import.meta.url).pathname, log: () => {} });
attachWebSocket({ server, registry, presence: { attach() {}, detach() {}, drop() {} }, token: "test-token", version: "test", log: () => {} });
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = server.address().port;

/** Attach at `since` and collect what the hub says and sends. */
async function attach(since) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  const messages = [];
  await new Promise((resolve, reject) => { ws.once("open", resolve); ws.once("error", reject); });
  ws.send(JSON.stringify({ type: "auth", token: "test-token" }));
  const attached = await new Promise((resolve) => {
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      messages.push(msg);
      if (msg.type === "welcome" || msg.type === "sessions") return;
      if (msg.type === "attached") setTimeout(() => resolve(msg), 50);
    });
    ws.send(JSON.stringify({ type: "attach", sessionId: id, since }));
  });
  ws.close();
  return { attached, entries: messages.filter((msg) => msg.type === "event") };
}

replay = whole;
const reconnect = await attach(100);
check("a phone that closed mid-answer is not warned about lost output", reconnect.attached.gap === false, `gap=${reconnect.attached.gap}`);
check(
  "and is given the finished answer it reconnected for",
  reconnect.entries.at(-1)?.event?.message?.content?.[0]?.text === "the whole answer",
  JSON.stringify(reconnect.entries.map((entry) => entry.seq)),
);
check("with the superseded snapshots still collapsed away", reconnect.entries.length < whole.length, `${reconnect.entries.length} of ${whole.length} entries`);

replay = holed;
const rotated = await attach(100);
check("a log that no longer reaches the cursor still says so", rotated.attached.gap === true, `gap=${rotated.attached.gap}`);

replay = whole;
const cold = await attach(0);
check("a first attach is never a gap", cold.attached.gap === false, `gap=${cold.attached.gap}`);

// A busy session publishes another event while the historical disk read
// yields. The phone drops every seq below the highest frame already received.
const arrived = done(105, "live answer");
replay = [done(103, "missed part"), done(104, "missed answer")];
session.replay = async since => {
  const rows = replay.filter(entry => entry.seq > since);
  if (since === 102) {
    await Promise.resolve();
    replay.push(arrived);
    session.seq = arrived.seq;
    publish(id, arrived);
  }
  return rows;
};
const concurrent = await attach(102);
check("the replay boundary describes the snapshot at attach", concurrent.attached.seq === 104);
check("disk replay reaches the phone before concurrent live events",
  concurrent.entries.map(e => e.seq).join(",") === "103,104,105", concurrent.entries.map(e => e.seq).join(","));

// Changing chats can detach a session before its disk read completes.
let started, finish;
const reading = new Promise(resolve => { started = resolve; });
session.replay = () => new Promise(resolve => { finish = resolve; started(); });
const switching = new WebSocket(`ws://127.0.0.1:${port}/ws`);
await new Promise((resolve, reject) => { switching.once("open", resolve); switching.once("error", reject); });
const received = [];
switching.on("message", raw => received.push(JSON.parse(raw.toString())));
const send = msg => switching.send(JSON.stringify(msg));
const barrier = () => new Promise(resolve => {
  const listener = raw => {
    if (JSON.parse(raw.toString()).type !== "pong") return;
    switching.off("message", listener);
    resolve();
  };
  switching.on("message", listener);
  send({ type: "ping" });
});
send({ type: "auth", token: "test-token" });
send({ type: "attach", sessionId: id, since: 102 });
await reading;
send({ type: "detach", sessionId: id });
await barrier();
finish(replay);
await barrier();
check("a completed disk read cannot reattach a chat that was closed",
  !received.some(msg => msg.type === "attached" || msg.type === "event"));
switching.close();

server.close();
console.log(failures ? `\n${failures} failed` : "\nall good");
process.exit(failures ? 1 : 0);
