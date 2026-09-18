// The phone learns about sessions it did not create, and they have names.
//
// Two gaps this covers, both found by using the thing rather than reading it:
//
//   - the hub only ever sent `sessions` as a REPLY (to list/create/close), and
//     the one push channel carries logged messages to whoever is ATTACHED. A
//     session an agent starts has nobody attached, so a child could run to
//     completion without the phone ever hearing it existed.
//   - every phone-created session was nameless, so the list read `lab ~/` on
//     every row and identified nothing.
//
// Needs the same hub as test/phase5-control-plane.mjs:
//
//   [server] port = 8099, token = "test-token-phase5-abcdef"
//   [agent_control] enabled = true, port = 8788
//   [hosts.localdev] runner = "local"
//
//   AGENT_REMOTE_STATE_DIR=/tmp/ma-phase5 node test/phase4-roster-push.mjs
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { WebSocket } from "ws";

const WS_URL = process.env.MA_URL ?? "ws://127.0.0.1:8099/ws";
const TOKEN = process.env.MA_TOKEN ?? "test-token-phase5-abcdef";
const CONTROL = process.env.MA_CONTROL ?? "http://127.0.0.1:8788";
const STATE_DIR = process.env.AGENT_REMOTE_STATE_DIR ?? join(homedir(), ".agent-remote");
const HOST = process.env.MA_HOST ?? "localdev";

let failures = 0;
const check = (label, ok, detail = "") => {
  console.log(`  ${ok ? "ok  " : "FAIL"} ${label}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};

/** A phone that records every unsolicited `sessions` the hub pushes at it. */
class Phone {
  constructor() {
    this.pushes = [];
    this.ws = new WebSocket(WS_URL);
    this.ready = new Promise((resolve) => {
      this.ws.on("open", () => this.ws.send(JSON.stringify({ type: "auth", token: TOKEN })));
      this.ws.on("message", (d) => {
        const m = JSON.parse(String(d));
        if (m.type === "authed") resolve();
        if (m.type === "sessions") this.pushes.push(m.sessions);
        if (m.type === "created") this.created = m.sessionId;
      });
    });
  }
  send(msg) { this.ws.send(JSON.stringify(msg)); }
  /** Wait for a push whose list satisfies `predicate`. */
  async waitFor(predicate, ms = 45_000) {
    const deadline = Date.now() + ms;
    for (;;) {
      const hit = this.pushes.find(predicate);
      if (hit) return hit;
      if (Date.now() > deadline) return undefined;
      await new Promise((r) => setTimeout(r, 200));
    }
  }
  close() { this.ws.close(); }
}

async function control(token, body) {
  const res = await fetch(`${CONTROL}/control`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

const phone = new Phone();
await phone.ready;

// ---- 1. a session the phone created gets named by its first prompt ---------
console.log("\nNAMING");
phone.send({ type: "create", host: HOST });
const parentId = await (async () => {
  for (let i = 0; i < 150 && !phone.created; i++) await new Promise((r) => setTimeout(r, 200));
  return phone.created;
})();
check("the phone created a session", !!parentId, parentId ?? "none");

{
  const meta = () => JSON.parse(readFileSync(join(STATE_DIR, "sessions", `${parentId}.meta.json`), "utf8"));
  check("it starts with no name at all — nothing to name it after yet", meta().title === undefined, JSON.stringify(meta().title));

  const PROMPT = "  Summarise   what the queue\nlooks like right now, in one line  ";
  phone.send({ type: "prompt", sessionId: parentId, message: PROMPT });

  const named = await phone.waitFor((list) => list.find((s) => s.sessionId === parentId)?.title);
  const title = named?.find((s) => s.sessionId === parentId)?.title;
  check("the first prompt names it", !!title, title ?? "still unnamed");
  check("whitespace is flattened to one line", !!title && !/\s\s|\n/.test(title), JSON.stringify(title));
  check("and the name is persisted, not just broadcast", meta().title === title, JSON.stringify(meta().title));

  // A second prompt must not rewrite the name: the session is still about the
  // thing it was opened for, and a renamed row moves under the user's thumb.
  phone.send({ type: "prompt", sessionId: parentId, message: "and now something completely different" });
  await new Promise((r) => setTimeout(r, 3000));
  check("a later prompt does not rename it", meta().title === title, JSON.stringify(meta().title));
}

// ---- 2. the push: a session the phone did NOT create ----------------------
console.log("\nPUSH");
{
  const parentToken = JSON.parse(readFileSync(join(STATE_DIR, "sessions", `${parentId}.meta.json`), "utf8")).controlToken;
  check("the parent has a control token to delegate with", !!parentToken);

  const before = phone.pushes.length;
  const started = await control(parentToken, { op: "session_start", host: HOST, task: "Reply with the single word: banana" });
  check("session_start succeeded", started.status === 200, started.body?.error ?? "");
  const childId = started.body.sessionId;

  // The point of the whole exercise: nobody asked for this list.
  const push = await phone.waitFor((list) => list.some((s) => s.sessionId === childId));
  check("the child arrives unasked-for, with no list request", !!push, `${phone.pushes.length - before} push(es) since`);

  const child = push?.find((s) => s.sessionId === childId);
  check("carrying the lineage the UI needs", child?.parentId === parentId && child?.createdBy === "agent", JSON.stringify(child?.parentId));
  check("and a name taken from the task", !!child?.title && child.title.includes("banana"), child?.title ?? "unnamed");

  // Closing is a roster change too, and the push must not still contain it.
  await control(parentToken, { op: "session_stop", sessionId: childId });
  const gone = await phone.waitFor((list) => !list.some((s) => s.sessionId === childId), 20_000);
  check("closing pushes a list the child is absent from", !!gone);
}

// ---- 3. coalescing --------------------------------------------------------
// Bringing a session up walks several states in quick succession. One push per
// transition per device is waste; this is the cheap guard against a regression
// that would only show up as phone battery.
console.log("\nCOALESCING");
{
  const before = phone.pushes.length;
  phone.send({ type: "create", host: HOST });
  await new Promise((r) => setTimeout(r, 8000));
  const pushes = phone.pushes.length - before;
  check("bringing a session up costs a handful of pushes, not one per event", pushes > 0 && pushes < 12, `${pushes} pushes`);
}

phone.close();
console.log(`\nRESULT: ${failures === 0 ? "PASS" : `${failures} FAILURE(S)`}\n`);
process.exit(failures === 0 ? 0 : 1);
