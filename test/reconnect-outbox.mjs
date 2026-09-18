// A prompt sent into a socket that is open but dead.
//
// The bug: a suspended phone comes back holding a WebSocket the OS never
// closed. `readyState` is OPEN, `send()` succeeds, the bytes go nowhere, and
// `reconnectNow()` — the thing foregrounding the app calls — returned early on
// exactly that state and did nothing. The prompt was never queued (the socket
// looked fine), never retried, and never answered. Recovery waited on the hub's
// 30s heartbeat, twice, up to a minute later.
//
// Three pieces have to hold for that to stop being possible, and they are only
// worth anything together:
//
//   - the phone must PROVE the socket, not trust readyState, and replace it
//     when nothing answers;
//   - the prompt must outlive the socket, and the tab, so it can be re-sent;
//   - the hub must treat a re-send as the same prompt, or the fix trades a lost
//     message for a duplicated one — which is worse, because the agent acts on
//     it twice.
//
// This covers the first two directly and the third's contract by construction
// (the outbox re-sends with the SAME requestId, which is what the hub keys on).
//
//   node test/reconnect-outbox.mjs
import { build } from "esbuild";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let failures = 0;
const check = (label, ok, detail = "") => {
  console.log(`  ${ok ? "ok  " : "FAIL"} ${label}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};

// ── a localStorage that behaves like the real one, including failing ─────────
class FakeStorage {
  constructor() {
    this.map = new Map();
    this.failWrites = false;
  }
  getItem(k) {
    return this.map.has(k) ? this.map.get(k) : null;
  }
  setItem(k, v) {
    if (this.failWrites) throw new Error("QuotaExceededError");
    this.map.set(k, String(v));
  }
  removeItem(k) {
    this.map.delete(k);
  }
}

// ── a WebSocket that can be open and dead at the same time ──────────────────
const sockets = [];
class FakeSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  constructor(url) {
    this.url = url;
    this.readyState = FakeSocket.CONNECTING;
    this.sent = [];
    this.onopen = null;
    this.onmessage = null;
    this.onclose = null;
    this.onerror = null;
    sockets.push(this);
  }
  send(data) {
    if (this.readyState !== FakeSocket.OPEN) throw new Error("not open");
    this.sent.push(JSON.parse(data));
  }
  close() {
    this.readyState = FakeSocket.CLOSED;
  }
  /** Complete the handshake the way the hub does. */
  goLive() {
    this.readyState = FakeSocket.OPEN;
    this.onopen?.();
    this.deliver({ type: "authed", hosts: [], historyHosts: [], version: "test" });
  }
  deliver(msg) {
    this.onmessage?.({ data: JSON.stringify(msg) });
  }
  get types() {
    return this.sent.map((m) => m.type);
  }
}

// ── a clock we drive by hand ────────────────────────────────────────────────
const timers = new Map();
let nextTimer = 1;
let now = 1_700_000_000_000;
const fakeSetTimeout = (fn, ms) => {
  const id = nextTimer++;
  timers.set(id, { fn, at: now + ms });
  return id;
};
const fakeClearTimeout = (id) => timers.delete(id);
/** Advance far enough to fire everything due, in order. */
const advance = (ms) => {
  now += ms;
  for (const [id, t] of [...timers].sort((a, b) => a[1].at - b[1].at)) {
    if (t.at <= now) {
      timers.delete(id);
      t.fn();
    }
  }
};

const storage = new FakeStorage();
globalThis.localStorage = storage;
globalThis.WebSocket = FakeSocket;
globalThis.location = { protocol: "https:", host: "hub.example" };
globalThis.window = { setTimeout: fakeSetTimeout, clearTimeout: fakeClearTimeout };
globalThis.setTimeout = fakeSetTimeout;
globalThis.clearTimeout = fakeClearTimeout;
const realNow = Date.now;
Date.now = () => now;

const outdir = mkdtempSync(join(tmpdir(), "agent-remote-outbox-"));
await build({
  entryPoints: [
    new URL("../packages/client/src/outbox.ts", import.meta.url).pathname,
    new URL("../packages/client/src/transport.ts", import.meta.url).pathname,
  ],
  outdir,
  bundle: false,
  format: "esm",
  platform: "neutral",
});
const { Outbox } = await import(join(outdir, "outbox.js"));
const { Transport } = await import(join(outdir, "transport.js"));

console.log("reconnect + outbox");

// ── the outbox survives the tab ─────────────────────────────────────────────
{
  storage.map.clear();
  const a = new Outbox();
  a.add("req-1", "sess-1", "what is the status?");
  a.add("req-2", "sess-1", "and the other one?");
  check("an unacknowledged prompt is persisted", storage.map.size === 1);

  // The phone is killed by the OS and reopened.
  const b = new Outbox();
  check("it comes back after a tab kill", b.size === 2, `size=${b.size}`);
  check("with its text intact", b.get("req-1").message === "what is the status?");

  b.settle("req-1");
  const c = new Outbox();
  check("an acknowledged prompt does not come back", c.size === 1 && !c.get("req-1"));
}

// ── re-send, and give up eventually ─────────────────────────────────────────
{
  storage.map.clear();
  const o = new Outbox();
  o.add("req-a", "sess-1", "recent");
  const first = o.takeForResend();
  check("an unsettled prompt is offered for re-send", first.resend.length === 1);
  check("nothing recent is expired", first.expired.length === 0);
  check("attempts are counted", o.get("req-a").attempts === 2, `attempts=${o.get("req-a").attempts}`);

  advance(16 * 60_000); // past MAX_AGE_MS
  const second = o.takeForResend();
  check("a prompt too old to re-send is expired", second.expired.length === 1 && second.resend.length === 0);
  check("and is not silently kept", o.size === 0);

  // A device clock that jumps backwards must not immortalise an entry.
  o.add("req-b", "sess-1", "from the future");
  now -= 60 * 60_000;
  const third = o.takeForResend();
  check("a backwards clock jump expires rather than pins", third.expired.length === 1, JSON.stringify(third));
  now += 60 * 60_000;
}

// ── the outbox never takes the app down ─────────────────────────────────────
{
  storage.map.clear();
  storage.map.set("agent-remote.outbox", "{not json");
  let threw = false;
  try {
    const o = new Outbox();
    check("corrupt storage loads as empty", o.size === 0);
  } catch {
    threw = true;
  }
  check("corrupt storage does not throw", !threw);

  storage.map.clear();
  const o = new Outbox();
  storage.failWrites = true;
  let writeThrew = false;
  try {
    o.add("req-x", "sess-1", "no room on disk");
  } catch {
    writeThrew = true;
  }
  check("a full quota does not throw", !writeThrew);
  check("and the prompt is still tracked in memory", o.size === 1);
  storage.failWrites = false;

  storage.map.clear();
  storage.map.set("agent-remote.outbox", JSON.stringify([{ requestId: "ok", sessionId: "s", message: "m" }, { requestId: "bad" }, null]));
  const p = new Outbox();
  check("half-written entries are dropped, not replayed", p.size === 1 && p.get("ok").message === "m");
}

// ── the socket is proved, not trusted ───────────────────────────────────────
{
  sockets.length = 0;
  const states = [];
  let resumes = 0;
  const t = new Transport("token", {
    onMessage: () => {},
    onConnectionState: (s) => states.push(s),
    onResume: () => resumes++,
  });
  t.connect();
  const first = sockets[0];
  first.goLive();
  check("the socket authenticates", states.includes("online"));
  check("resume fires once connected", resumes === 1);

  // The phone suspends. The socket stays OPEN; the peer is gone.
  t.reconnectNow();
  check("foregrounding probes instead of assuming", first.types.includes("ping"), JSON.stringify(first.types));
  check("and does not replace the socket yet", sockets.length === 1);

  advance(3100);
  check("an unanswered probe replaces the socket", sockets.length === 2, `sockets=${sockets.length}`);
  check("the dead one is closed", first.readyState === FakeSocket.CLOSED);

  // The OS finally notices the old socket. It must not touch the new one.
  const replacement = sockets[1];
  first.onclose?.({ code: 1006 });
  check("a late close on the abandoned socket is ignored", first.onclose === null);
  replacement.goLive();
  check("the replacement connects", replacement.readyState === FakeSocket.OPEN);
  check("and resumes again", resumes === 2);
}

// ── a live socket is left alone ─────────────────────────────────────────────
{
  sockets.length = 0;
  const t = new Transport("token", { onMessage: () => {}, onConnectionState: () => {} });
  t.connect();
  const only = sockets[0];
  only.goLive();

  t.reconnectNow();
  check("a probe goes out", only.types.filter((x) => x === "ping").length === 1);
  only.deliver({ type: "pong" });
  advance(5000);
  check("an answered probe keeps the socket", sockets.length === 1, `sockets=${sockets.length}`);

  // Any frame proves liveness, not the pong specifically.
  t.reconnectNow();
  only.deliver({ type: "event", sessionId: "s", seq: 1, event: { type: "message_update" } });
  advance(5000);
  check("ordinary traffic also proves liveness", sockets.length === 1, `sockets=${sockets.length}`);
}

// ── a genuinely closed socket still reconnects at once ──────────────────────
{
  sockets.length = 0;
  const t = new Transport("token", { onMessage: () => {}, onConnectionState: () => {} });
  t.connect();
  const only = sockets[0];
  only.goLive();
  only.readyState = FakeSocket.CLOSED;

  t.reconnectNow();
  check("a closed socket is redialled without a probe", sockets.length === 2, `sockets=${sockets.length}`);
}

// ── the opening tail survives a lost socket ─────────────────────────────────
//
// A view opens at its tail, and only a tail attach says whether there is
// anything older; the view will not page until it knows. The re-attach on
// reconnect is otherwise a cursor resume, so a socket lost before the tail
// came back left the view waiting on an answer nothing would send.
{
  sockets.length = 0;
  const t = new Transport("token", { onMessage: () => {}, onConnectionState: () => {} });
  t.connect();
  const first = sockets[0];
  first.goLive();
  t.attach("sess-tail", 0, true);
  first.readyState = FakeSocket.CLOSED;
  t.reconnectNow();
  const second = sockets[1];
  second.goLive();
  const again = second.sent.find((m) => m.type === "attach");
  check("a reconnect before the tail arrives asks for it again", again?.tail === true && again.since === 0, JSON.stringify(again));

  second.deliver({ type: "attached", sessionId: "sess-tail", since: 90, seq: 99, gap: false, busy: false, before: 91, hasOlder: true });
  second.readyState = FakeSocket.CLOSED;
  t.reconnectNow();
  const third = sockets[2];
  third.goLive();
  const resume = third.sent.find((m) => m.type === "attach");
  check("once it has arrived, a reconnect is an ordinary resume", resume?.tail === false, JSON.stringify(resume));
}

// ── a session opened before the socket is up is attached once ───────────────
{
  sockets.length = 0;
  const t = new Transport("token", { onMessage: () => {}, onConnectionState: () => {} });
  t.connect();
  t.attach("sess-early", 0, true);
  sockets[0].goLive();
  const attaches = sockets[0].sent.filter((m) => m.type === "attach");
  check("it is attached once, with its tail", attaches.length === 1 && attaches[0].tail === true, JSON.stringify(attaches));
}

Date.now = realNow;
console.log(failures ? `\n${failures} check(s) failed` : "\nall checks passed");
process.exit(failures ? 1 : 0);
