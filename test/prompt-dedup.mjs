// Re-sending a prompt must not run it twice.
//
// The phone now keeps unacknowledged prompts in a persistent outbox and re-
// sends them on every reconnect (outbox.ts), which is the only way a message
// lost into a half-open socket ever comes back. That trade is only worth making
// if the hub recognises the re-send: a duplicated prompt is worse than a lost
// one, because the agent acts on it — twice, against a real filesystem.
//
// The window that matters is not milliseconds wide. `registry.prompt` does not
// resolve until the child actually has the text, and when the allocation is
// cold that is minutes. That is precisely when a phone gives up and re-sends,
// so deduplicating only COMPLETED prompts would cover the easy case and miss
// the one this exists for. The in-flight test below is the real subject.
//
//   node test/prompt-dedup.mjs
import { createServer } from "node:http";
import { WebSocket } from "ws";
import { Presence } from "../packages/hub/dist/presence.js";
import { attachWebSocket } from "../packages/hub/dist/ws-client.js";

let failures = 0;
const check = (label, ok, detail = "") => {
  console.log(`  ${ok ? "ok  " : "FAIL"} ${label}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// A registry that records what it was asked to do and lets the test decide when
// — and whether — each prompt completes.
const calls = [];
let seq = 100;
const registry = {
  subscribe() {},
  subscribeRoster() {},
  hostRoster: () => ({ hosts: ["lab"], historyHosts: [] }),
  hostStatuses: () => [{ name: "lab", runner: "slurm", connected: true, sessions: 1, busy: 0, lastActivity: Date.now() }],
  list: () => [],
  prompt(sessionId, message) {
    const call = { sessionId, message };
    call.promise = new Promise((resolve, reject) => {
      call.accept = () => resolve({ type: "event", sessionId, seq: ++seq, event: {} });
      call.refuse = (why) => reject(new Error(why));
    });
    calls.push(call);
    return call.promise;
  },
  ensureAttached: async () => {},
};

const server = createServer();
await new Promise((r) => server.listen(0, "127.0.0.1", r));
attachWebSocket({ server, registry, presence: new Presence(), token: "t", version: "test", log: () => {} });
const url = `ws://127.0.0.1:${server.address().port}/ws`;

async function connect() {
  const ws = new WebSocket(url);
  const inbox = [];
  ws.on("message", (raw) => inbox.push(JSON.parse(String(raw))));
  await new Promise((r) => ws.on("open", r));
  ws.send(JSON.stringify({ type: "auth", token: "t" }));
  const deadline = Date.now() + 5000;
  while (!inbox.some((m) => m.type === "authed")) {
    if (Date.now() > deadline) throw new Error("never authed");
    await sleep(10);
  }
  return {
    inbox,
    prompt: (requestId, sessionId, message) => ws.send(JSON.stringify({ type: "prompt", requestId, sessionId, message })),
    close: () => ws.close(),
  };
}
const settled = (inbox, requestId) => inbox.find((m) => (m.type === "prompt_accepted" || m.type === "error") && m.requestId === requestId);
const waitFor = async (fn, what) => {
  const deadline = Date.now() + 5000;
  for (;;) {
    const hit = fn();
    if (hit) return hit;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(10);
  }
};

console.log("prompt dedup");

// ── the case that motivated this: a re-send while the first is still in flight
{
  calls.length = 0;
  const phone = await connect();
  phone.prompt("req-cold", "sess-1", "build the thing");
  await waitFor(() => calls.length === 1, "the first prompt to reach the registry");

  // The allocation is cold. Nothing has resolved. The phone reconnects and
  // re-sends the same prompt — on a NEW socket, because its old one died.
  const reconnected = await connect();
  reconnected.prompt("req-cold", "sess-1", "build the thing");
  await sleep(100);
  check("an in-flight prompt is not started again", calls.length === 1, `${calls.length} calls`);

  // Minutes later, the child finally has it.
  calls[0].accept();
  const a = await waitFor(() => settled(phone.inbox, "req-cold"), "the original ack");
  const b = await waitFor(() => settled(reconnected.inbox, "req-cold"), "the duplicate's ack");
  check("the original socket is acknowledged", a.type === "prompt_accepted");
  check("so is the re-send", b.type === "prompt_accepted");
  check("both name the same message", a.seq === b.seq, `${a.seq} vs ${b.seq}`);
  phone.close();
  reconnected.close();
}

// ── a re-send after the fact ────────────────────────────────────────────────
{
  calls.length = 0;
  const phone = await connect();
  phone.prompt("req-done", "sess-2", "already landed");
  await waitFor(() => calls.length === 1, "the prompt");
  calls[0].accept();
  const first = await waitFor(() => settled(phone.inbox, "req-done"), "the ack");

  const later = await connect();
  later.prompt("req-done", "sess-2", "already landed");
  const second = await waitFor(() => settled(later.inbox, "req-done"), "the replayed ack");
  check("a completed prompt is not run again", calls.length === 1, `${calls.length} calls`);
  check("and answers with the original seq", second.seq === first.seq, `${second.seq} vs ${first.seq}`);
  phone.close();
  later.close();
}

// ── a refusal is forgotten, so a genuine retry still works ──────────────────
{
  calls.length = 0;
  const phone = await connect();
  phone.prompt("req-fail", "sess-3", "into a dead link");
  await waitFor(() => calls.length === 1, "the prompt");
  calls[0].refuse("the runner link is down");
  const err = await waitFor(() => settled(phone.inbox, "req-fail"), "the refusal");
  check("a refusal comes back as an error", err.type === "error" && err.message.includes("runner link"));

  phone.prompt("req-fail", "sess-3", "into a dead link");
  await waitFor(() => calls.length === 2, "the retry");
  check("a refused prompt is not remembered as done", calls.length === 2, `${calls.length} calls`);
  calls[1].accept();
  phone.close();
}

// ── a reused id carrying different words is a NEW prompt, not a re-send ─────
//
// The regression this exists for. `requestId` came from a counter that restarted
// at zero on every page load, so the first prompt of a session was always
// `prompt:<id>:1` — the string the previous load had already spent on a
// different question. Matching on the id alone made the hub answer the new
// question with the old one's `seq`: the phone showed "sent", and the agent was
// never asked. The words are part of what makes a re-send a re-send.
{
  calls.length = 0;
  const before = await connect();
  before.prompt("prompt:sess-7:1", "sess-7", "what does runner.py do?");
  await waitFor(() => calls.length === 1, "the first question");
  calls[0].accept();
  const first = await waitFor(() => settled(before.inbox, "prompt:sess-7:1"), "the ack");
  before.close();

  // The tab was discarded and reopened. Same session, same minted id, entirely
  // different question.
  const reloaded = await connect();
  reloaded.prompt("prompt:sess-7:1", "sess-7", "now fix the walltime bug");
  await waitFor(() => calls.length === 2, "the second question to reach the agent");
  check("a reused id with new words still reaches the agent", calls.length === 2, `${calls.length} calls`);
  check("and it is the new question", calls[1]?.message === "now fix the walltime bug", calls[1]?.message);
  calls[1].accept();
  const second = await waitFor(() => settled(reloaded.inbox, "prompt:sess-7:1"), "its own ack");
  check("answered on its own turn, not the old one's", second.seq !== first.seq, `${second.seq} vs ${first.seq}`);
  reloaded.close();
}

// ── everything else is left alone ───────────────────────────────────────────
{
  calls.length = 0;
  const phone = await connect();
  phone.prompt("req-p", "sess-4", "one");
  await waitFor(() => calls.length === 1, "the first");
  calls[0].accept();
  phone.prompt("req-q", "sess-4", "two");
  await waitFor(() => calls.length === 2, "the second");
  calls[1].accept();
  check("different request ids are different prompts", calls.length === 2);

  // Same id, different session: a session is not another session's replay.
  phone.prompt("req-p", "sess-5", "one, elsewhere");
  await waitFor(() => calls.length === 3, "the other session's prompt");
  check("the same id in another session is not a duplicate", calls.length === 3, `${calls.length} calls`);
  calls[2].accept();

  // A client too old to send a requestId cannot be deduplicated, and must not
  // be silently dropped because of it.
  phone.prompt(undefined, "sess-6", "no id");
  await waitFor(() => calls.length === 4, "the untagged prompt");
  phone.prompt(undefined, "sess-6", "no id");
  await waitFor(() => calls.length === 5, "the second untagged prompt");
  check("untagged prompts are always run", calls.length === 5, `${calls.length} calls`);
  calls[3].accept();
  calls[4].accept();
  phone.close();
}

await new Promise((r) => server.close(r));
console.log(failures ? `\n${failures} check(s) failed` : "\nall checks passed");
process.exit(failures ? 1 : 0);
