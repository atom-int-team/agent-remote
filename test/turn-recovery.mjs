// Deterministic runner events exercise the real registry, prompt delivery and disk log.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionRegistry } from "../packages/hub/dist/session-registry.js";
import { SessionLog } from "../packages/hub/dist/session-log.js";
import { builtinHostAgents } from "../packages/hub/dist/config.js";

const root = mkdtempSync(join(tmpdir(), "turn-recovery-"));
const registries = [];
const tick = () => new Promise(resolve => setImmediate(resolve));
async function until(predicate) {
  for (let i = 0; i < 100; i++) { if (predicate()) return; await tick(); }
  throw new Error("recovery did not settle");
}
function fixture(dir = mkdtempSync(join(root, "state-"))) {
  const host = { name: "test", runner: "local", agent: "pi", defaultCwd: dir,
    agentDefs: builtinHostAgents({ agents: { pi: { command: ["unused"] } } }) };
  const config = { stateDir: dir, hosts: { test: host }, llm: { proxy: false, proxyPort: 0 },
    supervision: { heartbeatSeconds: 20, idleGraceMinutes: 30, renewBeforeMinutes: 15 },
    watches: { enabled: false }, agentControl: { enabled: false, port: 0 } };
  const registry = new SessionRegistry(config, () => {}); registries.push(registry);
  const id = "session";
  let session = registry.get(id);
  if (!session) {
    const meta = { sessionId: id, host: "test", agent: "pi", cwd: dir, createdAt: Date.now(),
      agentSessionFile: "/saved/conversation.jsonl", workflowVersion: "2026-09-17.1" };
    session = new SessionLog(join(dir, "sessions"), meta);
    registry.sessions.set(id, session); registry.persistMeta(meta);
    registry.agentSessionFiles.set(id, meta.agentSessionFile);
  }
  let seq = session.runnerSeq;
  const f = { dir, registry, session, id, prompts: [], held: [], streaming: false,
    compacting: false, autoStart: true, holdState: false, reject: false, file: "/saved/conversation.jsonl" };
  f.event = event => registry.onRunnerMessage("test", { type: "line", sessionId: id, seq: ++seq, line: JSON.stringify(event) });
  f.reply = command => f.event({ type: "response", id: command.id, success: true,
    data: { isStreaming: f.streaming, isCompacting: f.compacting, sessionFile: f.file } });
  const link = { connected: true, jobId: "old-job", close: async () => {}, send(msg) {
    if (msg.type !== "send") return true;
    const command = JSON.parse(msg.line);
    if (command.type === "get_state") {
      if (f.holdState) f.held.push(command);
      else queueMicrotask(() => f.reply(command));
    } else if (command.type === "prompt") {
      if (f.reject) return false;
      f.prompts.push(command);
      queueMicrotask(() => {
        if (msg.id) registry.onRunnerMessage("test", { type: "sent", id: msg.id, sessionId: id, queued: false });
        if (f.autoStart) { f.streaming = true; f.event({ type: "agent_start" }); }
      });
    }
    return true;
  } };
  registry.hosts.get("test").link = link;
  registry.runnerProtocol.set("test", 2);
  registry.status(session, "running", "test");
  registry.opened.add(id);
  f.begin = () => { f.streaming = true; f.event({ type: "agent_start" }); };
  f.end = () => { f.streaming = false; f.event({ type: "agent_end" }); f.event({ type: "agent_settled" }); };
  f.drop = (replacement = true) => {
    registry.onLinkState("test", false, replacement ? "switching to the replacement allocation" : "connection lost");
    link.connected = false;
  };
  f.open = (resumed = false) => {
    link.connected = true; link.jobId = resumed ? "old-job" : "new-job";
    if (!resumed) { seq = 0; f.streaming = false; }
    registry.runnerProtocol.set("test", 2);
    registry.onRunnerMessage("test", { type: "opened", sessionId: id, resumed, seq, pid: 123 });
  };
  f.notices = async () => (await session.replay(0)).filter(e => e.event?.type === "notice").map(e => e.event.text);
  f.recovery = () => registry.metas.get(id)?.recovery;
  // Reconnect a restored recovery without starting a real cluster allocation.
  registry.ensureAttached = async () => f.open(true);
  return f;
}

try {
  {
    const f = fixture();
    const registry = f.registry;
    registry.opened.delete(f.id);
    const entry = registry.hosts.get("test");
    entry.link.ensure = async () => {};
    const send = entry.link.send;
    let open;
    entry.link.send = msg => {
      if (msg.type !== "open") return send(msg);
      open();
      return true;
    };
    const runner = frame => registry.onRunnerMessage("test", { ...frame, sessionId: f.id });
    open = () => runner({ type: "error", message: "cwd does not exist" });
    // The error can arrive inside send(), before prompt registers its waiter.
    await assert.rejects(registry.prompt(f.id, "first attempt"), /cwd does not exist/);
    assert.equal(f.prompts.length, 0);
    open = () => {
      runner({ type: "error", transient: true, message: "session is still starting" });
      setImmediate(() => f.open(false));
    };
    const retry = registry.prompt(f.id, "retry");
    await until(() => f.prompts.length === 1);
    await retry;
    assert.equal(f.prompts[0].message, "retry");

    registry.opened.delete(f.id);
    const wait = () => registry.waitUntilOpened(f.id, 180_000);
    const closed = Promise.all([assert.rejects(wait(), /closed/), assert.rejects(wait(), /closed/)]);
    runner({ type: "closed" });
    await closed;
    // A close following an open in the same socket read still wins.
    open = () => {};
    await registry.openSession(f.session);
    const quickClose = assert.rejects(wait(), /closed|ended/);
    f.open(false);
    runner({ type: "closed" });
    await quickClose;
    assert.equal(registry.openWaiters.size, 0);
  }
  {
    const f = fixture();
    f.registry.opened.delete(f.id);
    const entry = f.registry.hosts.get("test");
    let report, release, opens = 0;
    entry.link.ensure = callback => { report = callback; return new Promise(resolve => { release = resolve; }); };
    entry.link.send = frame => { if (frame.type === "open") opens++; return true; };
    const preparing = f.registry.openSession(f.session);
    await until(() => !!report);
    const deleted = assert.rejects(f.registry.waitUntilOpened(f.id, 180_000), /closed/);
    await f.registry.close(f.id);
    report("starting", "link ready");
    release();
    await Promise.all([preparing, deleted]);
    assert.equal(opens, 0, "a late link cannot restart a deleted child");
  }
  {
    const f = fixture();
    f.registry.opened.delete(f.id);
    const archived = assert.rejects(f.registry.waitUntilOpened(f.id, 180_000), /history only/);
    await f.registry.archive(f.id);
    await archived;
    f.registry.opened.add(f.id); // native deferred-detach adapter
    await assert.rejects(f.registry.waitUntilOpened(f.id, 180_000), /history only/);
  }
  {
    const f = fixture();
    f.registry.opened.delete(f.id);
    const stopped = assert.rejects(f.registry.waitUntilOpened(f.id, 180_000), /shutting down/);
    await f.registry.shutdown();
    await stopped;
    assert.equal(f.registry.openWaiters.size, 0);
  }
  {
    const f = fixture();
    const line = seq => f.registry.onRunnerMessage("test", { type: "line", sessionId: f.id, seq, line: JSON.stringify({ type: "notice", text: "runner output" }) });
    line(500);
    f.open(false);
    const restore = () => new SessionLog(join(f.dir, "sessions"), f.session.meta);
    assert.equal(restore().runnerSeq, 0, "persist the new child's cursor before its first output");
    line(9); line(7);
    assert.equal(restore().runnerSeq, 9, "a late replay line does not decrease the current child's cursor");
  }
  {
    const f = fixture(); f.begin(); f.drop();
    const saved = JSON.parse(readFileSync(join(f.dir, "sessions/session.meta.json")));
    assert.equal(saved.recovery.status, "pending");
    assert.equal(saved.recovery.sessionFile, f.file);
    assert.match((await f.notices())[0], /allocation is being replaced/);
    f.open(); await until(() => f.prompts.length === 1 && !f.recovery());
    assert.match(f.prompts[0].message, /not the user/);
    assert.match(f.prompts[0].message, /submitted jobs/);
    assert.deepEqual((await f.notices()).map(t => t.split(" — ")[0]), ["Agent interrupted", "Work resumed"]);
    f.open(true); await tick();
    assert.equal(f.prompts.length, 1, "duplicate open cannot send another continuation");
    const restored = new SessionLog(join(f.dir, "sessions"), f.session.meta);
    assert.equal((await restored.replay(0)).filter(e => e.event?.type === "notice").length, 2, "notices survive reload");
    assert.equal((await restored.replay(0)).filter(e => e.event?.type === "user_message").length, 0);
    f.end();
  }
  {
    const f = fixture(); f.begin(); f.drop(false); f.open(true); await tick(); await tick();
    assert.equal(f.prompts.length, 0, "surviving active agent is never steered");
    assert.equal(f.recovery(), undefined);
    assert.deepEqual(await f.notices(), [], "ordinary connection loss has no reload notice");
    f.end();
  }
  {
    const f = fixture(); f.begin(); f.drop(false); f.end(); f.open(true); await tick();
    assert.equal(f.prompts.length, 0, "completion during outage cancels recovery");
  }
  {
    const f = fixture(); f.drop(); f.open(); await tick();
    assert.equal(f.prompts.length, 0, "idle sessions are not prompted");
    assert.deepEqual(await f.notices(), []);
  }
  {
    const f = fixture(); f.begin(); f.drop(); f.holdState = true; f.open();
    await f.registry.prompt(f.id, "Change the plan");
    for (const command of f.held) f.reply(command);
    await tick();
    assert.equal(f.prompts.length, 1);
    assert.match(f.prompts[0].message, /newer instruction/);
    assert.match(f.prompts[0].message, /Change the plan/);
    assert.equal(f.recovery(), undefined);
    f.end();
  }
  {
    const f = fixture(); f.begin(); f.drop(); f.holdState = true; f.open();
    await f.registry.abort(f.id);
    for (const command of f.held) f.reply(command);
    await tick(); f.drop(); f.open(); await tick();
    assert.equal(f.prompts.length, 0, "Stop cancels pending recovery across another reconnect");
    assert.equal(f.recovery(), undefined);
  }
  {
    const f = fixture(); f.begin(); f.drop(); await f.registry.archive(f.id); await tick();
    assert.equal(f.recovery(), undefined);
    assert.equal(f.prompts.length, 0);
  }
  {
    const f = fixture(); f.begin(); f.drop(); f.compacting = true; f.open();
    await tick(); await tick(); assert.equal(f.prompts.length, 0);
    f.compacting = false; f.event({ type: "compaction_end" });
    await until(() => f.prompts.length === 1); f.end();
  }
  {
    const f = fixture(); f.begin(); f.drop(); f.file = "/wrong/history.jsonl"; f.open();
    await until(() => f.recovery()?.status === "failed");
    assert.equal(f.prompts.length, 0, "never continue a blank or different conversation");
    assert.match((await f.notices()).at(-1), /saved conversation could not be verified/);
    f.open(true); await tick(); assert.equal(f.prompts.length, 0, "failure cannot loop");
  }
  {
    const f = fixture(); f.begin(); f.drop(); f.reject = true; f.open();
    await until(() => f.recovery()?.status === "failed");
    assert.match((await f.notices()).at(-1), /Automatic continuation failed/);
    assert.equal(f.registry.isBusy(f.id), false);
    assert.equal((await f.notices()).some(t => t.startsWith("Work resumed")), false);
  }
  {
    const f = fixture(); f.begin(); f.drop(); await f.registry.shutdown();
    const g = fixture(f.dir);
    g.registry.ensureAttached = async () => g.open(false);
    await until(() => g.prompts.length === 1 && !g.recovery());
    assert.equal(g.prompts.length, 1, "persisted pending recovery resumes without a phone");
    g.end();
  }
  {
    const f = fixture(); f.begin(); f.drop(); f.autoStart = false; f.open();
    await until(() => f.prompts.length === 1); await tick();
    assert.equal(f.recovery()?.status, "sending");
    await f.registry.shutdown();
    const g = fixture(f.dir);
    await until(() => g.recovery()?.status === "failed");
    assert.equal(g.prompts.length, 0, "ambiguous delivery is not replayed to the same process");
    assert.match((await g.notices()).at(-1), /could not be confirmed/);
  }
  {
    const f = fixture(); f.begin(); f.registry.renewing.add("test");
    f.registry.onRunnerMessage("test", { type: "exited", sessionId: f.id, code: 143, seq: 100 });
    assert.notEqual(f.session.state, "dead", "planned SIGTERM must not archive unfinished work");
    assert.equal(f.recovery()?.status, "pending");
    f.open(); await until(() => f.prompts.length === 1); f.end();
  }
  {
    const f = fixture(); f.begin(); f.drop();
    f.registry.onRunnerMessage("test", { type: "error", sessionId: f.id, message: "the agent exited during startup" });
    assert.equal(f.recovery()?.status, "failed");
    assert.equal(f.registry.isBusy(f.id), false);
    assert.match((await f.notices()).at(-1), /Automatic continuation failed/);
  }
  {
    const f = fixture(); f.begin(); f.drop(); f.compacting = true; f.open();
    await tick(); await tick();
    f.compacting = false; f.event({ type: "compaction_end" }); f.begin();
    await tick();
    assert.equal(f.prompts.length, 0, "compaction drained its own queued turn");
    f.end();
  }
  console.log("PASS turn recovery, durable notices, surviving agents, completion, user/Stop/archive races, compaction, history verification, failures and restart deduplication");
} finally {
  for (const registry of registries) await registry.shutdown();
  rmSync(root, { recursive: true, force: true });
}
