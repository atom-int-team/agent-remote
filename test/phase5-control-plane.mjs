// Control plane acceptance (docs/agent-control-plane.md, phase 1).
//
// Drives the hub the way a delegating agent will: create a session over the
// phone's WebSocket, pick up the control token the hub minted for it, then use
// ONLY the control port from there — start a child, read it back projected,
// prompt it, and check that scoping refuses everything it should.
//
// Needs a hub whose config has:
//
//   [server]  port = 8099, token = "test-token-phase5-abcdef"
//   [agent_control]  enabled = true, port = 8788, max_depth = 2, max_children = 2
//   [hosts.localdev]  runner = "local"
//
//   AGENT_REMOTE_STATE_DIR=/tmp/ma-phase5 node packages/hub/dist/index.js --config <that>
//   AGENT_REMOTE_STATE_DIR=/tmp/ma-phase5 node test/phase5-control-plane.mjs
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { WebSocket } from "ws";

const WS_URL = process.env.MA_URL ?? "ws://127.0.0.1:8099/ws";
const TOKEN = process.env.MA_TOKEN ?? "test-token-phase5-abcdef";
const CONTROL = process.env.MA_CONTROL ?? "http://127.0.0.1:8788";
const STATE_DIR = process.env.AGENT_REMOTE_STATE_DIR ?? join(homedir(), ".agent-remote");
const HOST = process.env.MA_HOST ?? "localdev";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
function check(label, ok, detail = "") {
  console.log(`  ${ok ? "ok  " : "FAIL"} ${label}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
}

/** One control call. Returns {status, body}. */
async function control(token, body, path = "/control") {
  const res = await fetch(CONTROL + path, {
    method: body ? "POST" : "GET",
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body ? { "content-type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
}

// ---- 0. the port is up, and says nothing useful without a token ------------
console.log("\nTRANSPORT");
{
  const res = await fetch(`${CONTROL}/healthz`);
  check("/healthz is reachable without a token", res.ok);
  const anon = await control(undefined, undefined, "/sessions");
  check("no token → 401", anon.status === 401, anon.body?.code);
  const bogus = await control("not-a-real-token", undefined, "/sessions");
  check("bad token → 401", bogus.status === 401, bogus.body?.code);
}

// ---- 1. create the "parent" session the way the phone does -----------------
const parentId = await new Promise((resolve, reject) => {
  const ws = new WebSocket(WS_URL);
  ws.on("open", () => ws.send(JSON.stringify({ type: "auth", token: TOKEN })));
  ws.on("message", (d) => {
    const m = JSON.parse(String(d));
    if (m.type === "authed") ws.send(JSON.stringify({ type: "create", host: HOST, title: "phase5 parent" }));
    if (m.type === "created") { ws.close(); resolve(m.sessionId); }
    if (m.type === "error") reject(new Error(m.message));
  });
  setTimeout(() => reject(new Error("no session created in 30s")), 30_000);
});
console.log(`\nPARENT ${parentId.slice(0, 8)}`);

// The token is minted at create and persisted in the session meta — exactly
// what phase 2 will inject into the child's environment.
const meta = JSON.parse(readFileSync(join(STATE_DIR, "sessions", `${parentId}.meta.json`), "utf8"));
check("a control token was minted and persisted", typeof meta.controlToken === "string" && meta.controlToken.length > 20);
check("a phone-created session is its own root", meta.rootId === parentId && meta.parentId === undefined);
check("depth 0, createdBy phone", meta.depth === 0 && meta.createdBy === "phone");
const parentToken = meta.controlToken;

// ---- 2. sessions_list is scoped to the caller's own subtree ----------------
console.log("\nSCOPE");
{
  const { body } = await control(parentToken, undefined, "/sessions");
  const ids = (body.sessions ?? []).map((s) => s.sessionId);
  check("GET /sessions lists the caller itself", ids.includes(parentId));
  check("and nothing else yet", ids.length === 1, `${ids.length} session(s)`);
}

// ---- 3. session_start ------------------------------------------------------
console.log("\nDELEGATION");
const started = await control(parentToken, {
  op: "session_start",
  host: HOST,
  task: "Reply with the single word: banana",
});
check("session_start returns immediately with a sessionId", started.status === 200 && !!started.body.sessionId, started.body.error ?? "");
const childId = started.body.sessionId;

{
  const { body } = await control(parentToken, undefined, "/sessions");
  const child = (body.sessions ?? []).find((s) => s.sessionId === childId);
  check("the child appears in the parent's subtree", !!child);
  check("with parentId, rootId and createdBy set", child?.parentId === parentId && child?.rootId === parentId && child?.createdBy === "agent");

  const childMeta = JSON.parse(readFileSync(join(STATE_DIR, "sessions", `${childId}.meta.json`), "utf8"));
  check("the child got its own token at depth 1", childMeta.depth === 1 && childMeta.controlToken && childMeta.controlToken !== parentToken);
}

// ---- 3b. the fork-bomb guards ---------------------------------------------
console.log("\nQUOTAS  (needs max_children = 2, max_depth = 2)");
const disposable = [];
{
  const second = await control(parentToken, { op: "session_start", host: HOST, task: "say nothing" });
  check("a second child is allowed", second.status === 200, second.body?.error ?? "");
  if (second.body.sessionId) disposable.push([parentToken, second.body.sessionId]);

  const third = await control(parentToken, { op: "session_start", host: HOST, task: "say nothing" });
  check("a third child is refused by the per-parent quota", third.status === 429 && third.body?.code === "quota", third.body?.error);

  // Depth: the child may delegate once more, its own child may not.
  const childToken = JSON.parse(readFileSync(join(STATE_DIR, "sessions", `${childId}.meta.json`), "utf8")).controlToken;
  const grand = await control(childToken, { op: "session_start", host: HOST, task: "say nothing" });
  check("a child at depth 1 may still delegate", grand.status === 200, grand.body?.error ?? "");
  if (grand.body.sessionId) {
    disposable.push([childToken, grand.body.sessionId]);
    const grandToken = JSON.parse(readFileSync(join(STATE_DIR, "sessions", `${grand.body.sessionId}.meta.json`), "utf8")).controlToken;
    const great = await control(grandToken, { op: "session_start", host: HOST, task: "say nothing" });
    check("a grandchild at max_depth is refused", great.status === 403 && great.body?.code === "forbidden", great.body?.error);

    // Scope is a subtree, not a flat list: the grandchild is visible to the
    // root, and the root is invisible to the grandchild.
    const fromRoot = await control(parentToken, undefined, "/sessions");
    check("the root sees the whole subtree", (fromRoot.body.sessions ?? []).some((s) => s.sessionId === grand.body.sessionId));
    const fromGrand = await control(grandToken, undefined, "/sessions");
    check("a grandchild sees only itself", (fromGrand.body.sessions ?? []).length === 1);
    const upward = await control(grandToken, { op: "session_read", sessionId: parentId });
    check("and cannot read its way up the tree", upward.status === 404, upward.body?.code);
  }

  for (const [token, id] of disposable) await control(token, { op: "session_stop", sessionId: id });
}

// ---- 4. refusals -----------------------------------------------------------
console.log("\nREFUSALS");
{
  const r = await control(parentToken, { op: "session_say", sessionId: parentId, message: "talk to yourself" });
  check("a session may not prompt itself/its parent → 403", r.status === 403, r.body?.code);

  const r2 = await control(parentToken, { op: "session_start", task: "x", host: "no-such-host" });
  check("unknown host → 403 naming the allowed ones", r2.status === 403 && /allowed/.test(r2.body?.error ?? ""), r2.body?.error);

  const r3 = await control(parentToken, { op: "session_start", task: "x", host: HOST, profile: "big" });
  check("a profile request is refused, not silently ignored", r3.status === 400 && r3.body?.code === "unsupported", r3.body?.error);

  const r4 = await control(parentToken, { op: "session_read", sessionId: "00000000-0000-0000-0000-000000000000" });
  check("reading a session outside the subtree → 404", r4.status === 404, r4.body?.code);

  const r5 = await control(parentToken, { op: "nonsense" });
  check("an unknown op → 400", r5.status === 400, r5.body?.code);
}

// ---- 5. session_wait + session_read, projected -----------------------------
console.log("\nREAD-BACK");
{
  // The child is coming up in the background; wait for it to settle.
  let waited = { body: {} };
  for (let i = 0; i < 6; i++) {
    waited = await control(parentToken, { op: "session_wait", sessionId: childId, timeoutSeconds: 20 });
    if (waited.body?.done && waited.body?.state === "running") break;
  }
  check("session_wait answers with a state and a cursor", waited.status === 200 && typeof waited.body.seq === "number", JSON.stringify(waited.body?.state));

  const read = await control(parentToken, { op: "session_read", sessionId: childId });
  check("session_read returns projected entries", read.status === 200 && Array.isArray(read.body.entries));
  const kinds = new Set((read.body.entries ?? []).map((e) => e.kind));
  check("every entry is a projected kind, never a raw event", [...kinds].every((k) => ["user", "assistant", "tool", "status", "notice"].includes(k)), [...kinds].join(","));
  check("the task shows up as the first user prompt", (read.body.entries ?? []).some((e) => e.kind === "user" && /banana/.test(e.text)));
  const raw = JSON.stringify(read.body);
  check("no message_update snapshots leaked into the projection", !raw.includes("message_update"));
  console.log(`    ${(read.body.entries ?? []).length} entries, ${raw.length} bytes, state=${read.body.state}, streaming=${read.body.streaming}`);
  for (const e of (read.body.entries ?? []).slice(0, 8)) {
    console.log(`      [${e.seq}] ${e.kind}: ${e.text.slice(0, 70).replace(/\n/g, " ")}`);
  }

  // The cursor must be usable: reading again from it returns only what is new.
  const again = await control(parentToken, { op: "session_read", sessionId: childId, since: read.body.seq });
  check("re-reading from the returned cursor does not repeat everything", (again.body.entries ?? []).length < Math.max(1, (read.body.entries ?? []).length));

  // Truncation drops the NEWEST entries and hands back a cursor that recovers
  // them — the opposite would silently swallow the start of an answer.
  const capped = await control(parentToken, { op: "session_read", sessionId: childId, limit: 1 });
  check("a cap truncates and says so", capped.body.entries?.length === 1 && capped.body.truncated === true);
  const rest = await control(parentToken, { op: "session_read", sessionId: childId, since: capped.body.seq });
  const seen = [...(capped.body.entries ?? []), ...(rest.body.entries ?? [])].map((e) => e.seq);
  check("reading on from the cap loses nothing", seen.length >= (read.body.entries ?? []).length && new Set(seen).size === seen.length, seen.join(","));
}

// ---- 6. session_say --------------------------------------------------------
console.log("\nSTEERING");
{
  const said = await control(parentToken, { op: "session_say", sessionId: childId, message: "and now the word: kiwi" });
  check("session_say to an owned child is accepted", said.status === 200, said.body?.error ?? "");
  await sleep(2000);
  const read = await control(parentToken, { op: "session_read", sessionId: childId });
  check("the second prompt is in the transcript", (read.body.entries ?? []).some((e) => e.kind === "user" && /kiwi/.test(e.text)));
}

// ---- 7. session_stop -------------------------------------------------------
console.log("\nTEARDOWN");
{
  const childMeta = JSON.parse(readFileSync(join(STATE_DIR, "sessions", `${childId}.meta.json`), "utf8"));
  const stopped = await control(parentToken, { op: "session_stop", sessionId: childId });
  check("session_stop on an owned child succeeds", stopped.status === 200, stopped.body?.error ?? "");

  const { body } = await control(parentToken, undefined, "/sessions");
  check("the child is gone from the subtree", !(body.sessions ?? []).some((s) => s.sessionId === childId));

  const revoked = await control(childMeta.controlToken, undefined, "/sessions");
  check("a closed session's token is revoked → 401", revoked.status === 401, revoked.body?.code);
}

console.log(`\nRESULT: ${failures === 0 ? "PASS" : `${failures} FAILURE(S)`}\n`);
process.exit(failures === 0 ? 0 : 1);
