// Notifications, phase 4: an agent creating a watch, and being woken by it.
//
// This is the phase the whole "waiting is a watch, not a held turn" argument in
// docs/agent-control-plane.md was written for. A parent that needs to wait out
// a six-hour job creates a watch, ENDS ITS TURN, and is woken — instead of
// pinning itself mid-turn for hours, burning context on nothing and dying with
// its allocation.
//
// Two halves, both offline:
//
//   - the hub's three verbs, against a stand-in registry, with the scoping
//     rules that keep delegation safe. The one worth staring at: a child may
//     not aim a watch at its parent. `session_say` already forbids prompting
//     upwards, and a watch is a prompt that arrives later — without this it
//     would be the same escalation on a delay.
//   - the tools the model sees, against a stand-in control port: registered
//     only where the hub can actually hold a watch, sending the right op, and
//     telling the agent the one thing it will otherwise get wrong, which is
//     that it should now stop.
//
//   node test/phase4-agent-watches.mjs        (no hub, no cluster)
import { createServer } from "node:http";
import { createServer as createSocketServer } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createControlServer } from "../packages/hub/dist/control.js";
import { WatchRegistry } from "../packages/hub/dist/watches.js";

let failures = 0;
const check = (label, ok, detail = "") => {
  console.log(`  ${ok ? "ok  " : "FAIL"} ${label}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};

const freePort = () =>
  new Promise((resolve) => {
    const probe = createSocketServer();
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });

// ── a session tree: the phone's session, its child, and an unrelated one ──────
//
//   parent  ─ child
//   stranger
const state = mkdtempSync(join(tmpdir(), "ma-phase4-"));
const sessionOf = (id, parentId) => ({
  meta: { sessionId: id, host: "lab", cwd: "~/", parentId, title: id },
  seq: 1,
  state: "running",
  detail: undefined,
  summary: () => ({ sessionId: id, host: "lab", parentId }),
  async replay() {
    return [];
  },
});
const sessions = new Map([
  ["parent", sessionOf("parent")],
  ["child", sessionOf("child", "parent")],
  ["stranger", sessionOf("stranger")],
]);
const tokens = new Map([
  ["tok-parent", { sessionId: "parent", depth: 0, token: "tok-parent" }],
  ["tok-child", { sessionId: "child", depth: 1, token: "tok-child" }],
]);

const registry = {
  controlTokens: { lookup: (t) => tokens.get(t) },
  get: (id) => sessions.get(id),
	list: () => [...sessions.values()].map(s => ({ ...s.meta, state: s.state })),
	setTask(id, patch) { const s = sessions.get(id); s.meta.task = { ...s.meta.task, ...patch }; return s.meta.task; },
	clearQueuedPrompt(id) { sessions.get(id).meta.pendingPrompt = undefined; },
	queuePrompt(id, message) { sessions.get(id).meta.pendingPrompt = message; },
  hostNames: () => ["lab"],
  isSettled: () => false,
  isBusy: () => false,
  subtree(id) {
    const out = [];
    const walk = (sid) => {
      const s = sessions.get(sid);
      if (!s) return;
      out.push(s);
      for (const [k, v] of sessions) if (v.meta.parentId === sid) walk(k);
    };
    walk(id);
    return out;
  },
  // Archived and dead sessions leave the quota, exactly as in the real registry —
  // which is what makes `session_stop` free a child slot.
  children: (id) => [...sessions.values()].filter(
    (s) => s.meta.parentId === id && s.state !== "archived" && s.state !== "dead",
  ),
  agentCreated: () => [],
  // session_start reads the host's model menu: one model, with reasoning levels.
  modelMenu: (host) => ({ host, defaultEffort: "high", models: [{ id: "openai-codex/gpt-5.6-sol", efforts: ["low", "medium", "high"] }] }),
  // As in the real registry: busy or waiting children, or a watch the control plane counts.
  setDependencyProbe(probe) { this.dependencyProbe = probe; },
  hasPendingDependencies(id) {
    return this.children(id).some((s) => s.meta.pendingPrompt || s.meta.task?.status === "waiting") || (this.dependencyProbe?.(id) ?? false);
  },
  subscribe: () => () => {},
  async prompt() {},
  async close(id) {
    sessions.delete(id);
  },
  // Archiving keeps the record and takes it out of the quota — the two things
  // `session_stop` needs and `close` does not do.
  async archive(id) {
    const s = sessions.get(id);
    if (s) s.state = "archived";
  },
  // Enough of `create` for session_start: the child must be findable by the
  // time the auto-watch reads its seq for `sinceSeq`.
	async create({ host, cwd, title, parentId, model, task, pendingPrompt }) {
    const id = `child-${sessions.size}`;
    const session = sessionOf(id, parentId);
		session.meta.task = task;
		session.meta.pendingPrompt = pendingPrompt;
    session.meta.host = host ?? "lab";
    session.meta.cwd = cwd ?? "~/";
    session.meta.title = title ?? id;
    // The real registry validates and normalises here; this only has to prove
    // the control plane carried the choice through and reported it back.
    if (model !== undefined) session.meta.model = model;
    sessions.set(id, session);
    return session;
  },
};

const config = (watchesOn = true) => ({
  stateDir: state,
  hosts: { lab: { name: "lab", runner: "slurm", sshAlias: "lab" } },
  agentControl: { enabled: true, port: 0, hosts: ["lab"], maxDepth: 2, maxChildren: 4, maxLive: 8, readLimit: 200, readBytes: 32768 },
  watches: {
    enabled: watchesOn,
    minIntervalSeconds: 60,
    defaultIntervalSeconds: 120,
    maxHours: 48,
    maxLive: 32,
    maxPerSession: 8,
    outputBytes: 2048,
    failuresBeforeAlarm: 5,
  },
});

const notifier = { sent: [], webhookConfigured: true, canReachUser: true, async deliver(n, sink) { this.sent.push({ ...n, sink }); } };

const cfg = config();
cfg.agentControl.port = await freePort();
const watches = new WatchRegistry({ config: cfg, registry, notifier, log: () => {}, exec: async () => ({ code: 0, stdout: "", stderr: "" }) });
const control = createControlServer({ config: cfg, registry, watches, log: () => {} });
await control.start();
const URL_BASE = `http://127.0.0.1:${cfg.agentControl.port}`;

/** One control call as one session. */
async function call(token, body) {
  const res = await fetch(`${URL_BASE}/control`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

// ---- 1. the shape the whole phase exists for --------------------------------
console.log("\nCREATE");
{
  const res = await call("tok-parent", { op: "watch_create", kind: "slurm_job", spec: { jobId: "8213" } });
  check("a parent may watch a job", res.body.ok === true, res.body.error);
  check("the sink defaults to the caller itself", res.body.watch?.sink === "session:parent", res.body.watch?.sink);
  check("the host defaults to the caller's own", res.body.watch?.host === "lab", res.body.watch?.host);
  check("and it comes back with an id to cancel by", Boolean(res.body.watch?.watchId), res.body.watch?.watchId);
}

// ---- 2. the escalation this must not allow ----------------------------------
console.log("\nSCOPING");
{
  const up = await call("tok-child", { op: "watch_create", kind: "slurm_job", spec: { jobId: "1" }, sink: "session:parent" });
  check("a child may not aim a watch at its parent", up.status === 403, `${up.status} ${up.body.error}`);
  check("and the refusal says why", /only drive the sessions it started/.test(up.body.error ?? ""), up.body.error);

  const sideways = await call("tok-parent", { op: "watch_create", kind: "slurm_job", spec: { jobId: "1" }, sink: "session:stranger" });
  check("nor at an unrelated session", sideways.status === 403, `${sideways.status}`);

  const down = await call("tok-parent", { op: "watch_create", kind: "slurm_job", spec: { jobId: "1" }, sink: "session:child" });
  check("a parent may aim one at a session it started", down.body.ok === true, down.body.error);

  const unseen = await call("tok-child", { op: "watch_create", kind: "session", spec: { sessionId: "stranger" } });
  check("a session watch may only target the caller's own subtree", unseen.status === 404, `${unseen.status} ${unseen.body.error}`);

  const own = await call("tok-child", { op: "watch_create", kind: "session", spec: { sessionId: "child" } });
  check("watching itself is fine", own.body.ok === true, own.body.error);

  const elsewhere = await call("tok-parent", { op: "watch_create", kind: "command", host: "elsewhere", spec: { command: "true" } });
  check("a host outside the allowlist is refused by name", /not available here/.test(elsewhere.body.error ?? ""), elsewhere.body.error);
}

// ---- 3. list and cancel ------------------------------------------------------
console.log("\nLIST AND CANCEL");
{
  const mine = await call("tok-parent", { op: "watch_list" });
  const theirs = await call("tok-child", { op: "watch_list" });
  // The parent made two that stuck: the job watch, and the one sinked into its
  // child. The three refusals above created nothing, which is the point of them.
  check("a session sees the watches it created", mine.body.watches.length === 2, `${mine.body.watches.length}`);
  check("and only those", theirs.body.watches.length === 1, `${theirs.body.watches.length}`);
  check(
    "a summary carries what a caller needs to reason about it",
    ["watchId", "kind", "spec", "sink", "intervalSeconds", "expiresAt", "failing"].every((k) => k in mine.body.watches[0]),
    Object.keys(mine.body.watches[0]).join(","),
  );
  check(
    "and never this file's bookkeeping",
    !("nextPollAt" in mine.body.watches[0]) && !("failures" in mine.body.watches[0]),
    Object.keys(mine.body.watches[0]).join(","),
  );

  const stolen = await call("tok-child", { op: "watch_cancel", watchId: mine.body.watches[0].watchId });
  check("a session may not cancel another's watch", stolen.status === 404, `${stolen.status}`);

  const own = await call("tok-parent", { op: "watch_cancel", watchId: mine.body.watches[0].watchId });
  check("but may cancel its own", own.body.ok === true, own.body.error);
  const after = await call("tok-parent", { op: "watch_list" });
  check("and it is gone", after.body.watches.length === 1, `${after.body.watches.length}`);
}

// ---- 4. a hub that cannot hold watches ---------------------------------------
console.log("\nWATCHES OFF");
{
  const offCfg = config(false);
  offCfg.agentControl.port = await freePort();
  const off = createControlServer({ config: offCfg, registry, log: () => {} });
  await off.start();
  const res = await fetch(`http://127.0.0.1:${offCfg.agentControl.port}/control`, {
    method: "POST",
    headers: { authorization: "Bearer tok-parent", "content-type": "application/json" },
    body: JSON.stringify({ op: "watch_create", kind: "slurm_job", spec: { jobId: "1" } }),
  });
  const body = await res.json();
  // Not a 404: an agent reads "no such verb" as its own spelling mistake and
  // burns turns rephrasing before it gives up.
  check("the verb refuses rather than vanishing", body.ok === false && res.status !== 404, `${res.status}`);
  check("naming the config key that would fix it", /\[watches\] enabled/.test(body.error ?? ""), body.error);
  check("and what to do instead meanwhile", /session_read/.test(body.error ?? ""), body.error);
  await off.stop();
}

// ---- 6. the watch nobody had to remember ------------------------------------
//
// The mechanism was never the missing part. `watch_create` existed, the system
// prompt said to use it and end the turn, and a parent still delegated two long
// audits, said "the audits are underway", ended its turn and stopped — the work
// sat finished for eleven minutes until the user thought to ask. So the watch is
// now the default, and forgetting is not available.
console.log("\nAUTO-WATCH ON DELEGATION");
{
  const before = watches.list({ sessionId: "parent" }).length;
  const res = await call("tok-parent", { op: "session_start", task: "audit the CN3 potentials" });
  check("a delegating parent gets a child", res.body.ok === true && !!res.body.sessionId, res.body.error);
  check("and a watch it never asked for", typeof res.body.watchId === "string", String(res.body.watchId));

  const mine = watches.list({ sessionId: "parent" });
  check("charged to the parent, not the child", mine.length === before + 1, `${mine.length}`);
  const w = mine.find((x) => x.id === res.body.watchId);
  check("it watches the child", w?.spec?.sessionId === res.body.sessionId, w?.spec?.sessionId);
  // The direction matters: control.ts refuses a child aiming a watch at its
  // parent, so this only works because the PARENT owns it.
  check("and wakes the parent", w?.sink === "session:parent", w?.sink);
  check("firing once, when the child settles", w?.oneShot === true && w?.notifyOn === "terminal", `${w?.oneShot}/${w?.notifyOn}`);

  // The ordering in sessionStart is load-bearing: `prompt()` marks the child
  // busy synchronously, so a watch created after it cannot see an idle child
  // and fire before the child has even been given its task.
  check("and cannot fire before the child has answered", watches.get(res.body.watchId)?.firedAt === undefined);
}

console.log("\nCHOOSING THE CHILD'S MODEL");
{
  const withModel = await call("tok-parent", { op: "session_start", task: "audit this", model: "openai-codex/gpt-5.6-sol:high" });
  check("the choice reaches the registry", withModel.body.ok === true, withModel.body.error);
  check("and comes back so the agent can report it", withModel.body.model === "openai-codex/gpt-5.6-sol:high", String(withModel.body.model));

  const without = await call("tok-parent", { op: "session_start", task: "audit that" });
  check("naming no model leaves the host default to decide", without.body.model === undefined, String(without.body.model));

  // Hand the child slots back: max_children is 4 and the sections below need them.
  for (const started of [withModel, without]) {
    await call("tok-parent", { op: "session_stop", sessionId: started.body.sessionId });
  }
}

console.log("\nSTOPPING A CHILD YOURSELF IS NOT NEWS");
{
  const started = await call("tok-parent", { op: "session_start", task: "one that gets called off" });
  const watchId = started.body.watchId;
  check("the child came up watched", typeof watchId === "string", String(watchId));

  const stopped = await call("tok-parent", { op: "session_stop", sessionId: started.body.sessionId });
  check("the parent may stop it", stopped.body.ok === true, stopped.body.error);
  // `registry.close` unlinks the transcript from disk — it is what the phone's
  // "remove" calls. An agent tidying up after itself must not destroy the record
  // of the work it just delegated, which is what the tool's own description
  // promises and what the user went looking for and could not find.
  const after = sessions.get(started.body.sessionId);
  check("the transcript survives being stopped", after !== undefined);
  check("archived rather than removed", after?.state === "archived", after?.state);
  // observeSession reads a session that is gone as a terminal answer, so left
  // in place this watch fires "closed before it answered" — waking the parent
  // to report its own decision, and spending one of its six hourly wake-ups.
	check("and its own watch goes with it", watches.get(watchId)?.status === "cancelled");

  const before = notifier.sent.length;
  await watches.tick();
  check("so nothing wakes it", notifier.sent.length === before, `${notifier.sent.length - before} wake-up(s)`);
}

console.log("\nAUTO-WATCH, DECLINED AND DEGRADED");
{
  const res = await call("tok-parent", { op: "session_start", task: "fire and forget", watch: false });
  check("watch:false starts the child anyway", res.body.ok === true && !!res.body.sessionId, res.body.error);
  check("and creates no watch", res.body.watchId === undefined, String(res.body.watchId));

  // The property that matters when the quota is gone: the child is already
  // running and already has its task. Losing the wake-up costs a poll; losing
  // the child would cost the work.
  const full = config();
  full.agentControl.port = await freePort();
  full.watches.maxPerSession = 0;
  // Headroom: the checks above already spent child slots against this parent,
  // and the quota under test here is the watch one, not the child one.
  full.agentControl.maxChildren = 16;
  const tightWatches = new WatchRegistry({ config: full, registry, notifier, log: () => {}, exec: async () => ({ code: 0, stdout: "", stderr: "" }) });
  const tightControl = createControlServer({ config: full, registry, watches: tightWatches, log: () => {} });
  await tightControl.start();
  const tight = await fetch(`http://127.0.0.1:${full.agentControl.port}/control`, {
    method: "POST",
    headers: { authorization: "Bearer tok-parent", "content-type": "application/json" },
    body: JSON.stringify({ op: "session_start", task: "still worth starting" }),
  }).then((r) => r.json());
  check("a spent watch quota does not cost the caller its child", tight.ok === true && !!tight.sessionId, tight.error);
  check("it just comes back unwatched", tight.watchId === undefined, String(tight.watchId));
  await tightControl.stop();

  // Same again with watches off entirely: the hub holds none, and delegation
  // has to keep working exactly as it did before any of this existed.
  const off = config(false);
  off.agentControl.port = await freePort();
  off.agentControl.maxChildren = 16;
  const offControl = createControlServer({ config: off, registry, watches: undefined, log: () => {} });
  await offControl.start();
  const noWatch = await fetch(`http://127.0.0.1:${off.agentControl.port}/control`, {
    method: "POST",
    headers: { authorization: "Bearer tok-parent", "content-type": "application/json" },
    body: JSON.stringify({ op: "session_start", task: "no watches on this hub" }),
  }).then((r) => r.json());
  check("a hub with watches off still delegates", noWatch.ok === true && !!noWatch.sessionId, noWatch.error);
  check("and says so by omitting the watch", noWatch.watchId === undefined, String(noWatch.watchId));
  await offControl.stop();
}

await control.stop();
watches.stop();
rmSync(state, { recursive: true, force: true });

// ── the other half: what the model is handed ─────────────────────────────────

const EXTENSION = new URL("../cluster/agent-sessions-extension.js", import.meta.url).href;
const requests = [];
let reply = { status: 200, body: { ok: true } };
const stub = createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    requests.push({ auth: req.headers.authorization, body: JSON.parse(raw || "{}") });
    const payload = JSON.stringify(reply.body);
    res.writeHead(reply.status, { "content-type": "application/json", "content-length": Buffer.byteLength(payload) });
    res.end(payload);
  });
});
await new Promise((r) => stub.listen(0, "127.0.0.1", r));

process.env.AGENT_REMOTE_CONTROL_URL = `http://127.0.0.1:${stub.address().port}`;
process.env.AGENT_REMOTE_CONTROL_TOKEN = "test-control-token";

async function load(tag) {
  const mod = await import(`${EXTENSION}?${tag}`);
  const tools = new Map();
  mod.default({ registerTool: (t) => tools.set(t.name, t) });
  return tools;
}

console.log("\nTOOLS");
{
  delete process.env.AGENT_REMOTE_WATCHES;
  const without = await load("nowatch");
  check("a hub without watches registers no watch tools", !without.has("watch_create"), [...without.keys()].join(","));
  check("but still registers the session ones", without.has("session_start"));

  process.env.AGENT_REMOTE_WATCHES = "1";
  const tools = await load("watch");
  check("a hub with them registers all three", ["watch_create", "watch_list", "watch_cancel"].every((n) => tools.has(n)));

  const run = async (name, params) => {
    requests.length = 0;
    try {
      const result = await tools.get(name).execute("call-1", params, undefined, undefined, {});
      return { text: result.content[0].text, sent: requests[0] };
    } catch (err) {
      return { error: err.message, sent: requests[0] };
    }
  };

  reply = {
    status: 200,
    body: {
      ok: true,
      op: "watch_create",
      watch: {
        watchId: "w_ab12",
        kind: "slurm_job",
        host: "lab",
        spec: { jobId: "8213" },
        sink: "session:me",
        intervalSeconds: 120,
        oneShot: true,
        expiresAt: Date.now() + 3600_000,
        failing: false,
      },
    },
  };
  const created = await run("watch_create", { kind: "slurm_job", spec: { jobId: "8213" } });
  check("watch_create sends the right op", created.sent?.body.op === "watch_create", created.sent?.body.op);
  check("with the kind and spec", created.sent?.body.spec?.jobId === "8213", JSON.stringify(created.sent?.body.spec));
  check("bearing the token", created.sent?.auth === "Bearer test-control-token", created.sent?.auth);
  // The one thing an agent gets wrong here, and the whole point of the phase.
  check("and the result tells it to end its turn", /End your turn/.test(created.text ?? ""), created.text?.split("\n")[1]);
  check("naming the id to cancel by", /w_ab12/.test(created.text ?? ""));

  reply.body.watch.sink = "phone";
  const forUser = await run("watch_create", { kind: "slurm_job", spec: { jobId: "8213" }, sink: "phone" });
  check("a phone-sinked watch does not tell it to stop", !/End your turn/.test(forUser.text ?? ""), forUser.text?.split("\n")[1]);

  reply = {
    status: 200,
    body: {
      ok: true,
      op: "watch_list",
      watches: [
        { watchId: "w_1", kind: "slurm_job", host: "lab", spec: { jobId: "8213" }, sink: "session:me", failing: false },
        { watchId: "w_2", kind: "command", host: "lab", spec: { command: "tail run.log" }, sink: "phone", lastState: "exit:0", failing: true },
      ],
    },
  };
  const listed = await run("watch_list", {});
  check("a watch with no reading yet says so", /not checked yet/.test(listed.text ?? ""), listed.text?.split("\n")[0]);
  // Silence is what a watch with nothing to report looks like, so a broken one
  // has to be named out loud or it is invisible.
  check("and a failing one is named as failing", /FAILING/.test(listed.text ?? ""), listed.text?.split("\n")[1]);

  reply = { status: 400, body: { ok: false, code: "bad_request", error: "match is not a valid regular expression: Unterminated group" } };
  const refused = await run("watch_create", { kind: "command", spec: { command: "x", match: "([" } });
  check("a hub refusal reaches the model verbatim", refused.error === reply.body.error, refused.error);
}

stub.close();
console.log(`\nRESULT: ${failures ? `${failures} FAILURE(S)` : "PASS"}\n`);
process.exit(failures ? 1 : 0);
