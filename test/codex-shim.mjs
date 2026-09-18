// The codex shim, translated against a recorded codex stream.
//
// docs/protocol.md §3 declares the hub's coupling to its agent as a subset —
// three commands in, eleven events out — precisely so another agent can be
// dropped in. This drives the real shim (no cluster, no codex, no model) with
// the event stream a live `codex exec --json` turn actually produced on cnode04
// on 2026-08-19, and checks what comes out the other side is that subset.
//
// The load-bearing assertions, in order of how much they would hurt:
//
//   - agent_end on EVERY exit path. It is the only signal a turn ended; without
//     it a session looks permanently busy forever after (§3.3).
//   - the thread id reaches the hub unasked, because the hub's one get_state
//     probe happens before any codex thread exists.
//   - message content is a §3.4 parts array, and tool errors are a sibling
//     isError flag rather than a marker inside the text.
//
//   node test/codex-shim.mjs
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { builtinHostAgents } from "../packages/hub/dist/config.js";

let failures = 0;
const check = (label, ok, detail = "") => {
  console.log(`  ${ok ? "ok  " : "FAIL"} ${label}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};

const SHIM = new URL("../cluster/codex-rpc-shim.py", import.meta.url).pathname;
const THREAD = "01a019f2-dde7-7022-9099-ba1af460e147";

/** Verbatim from the live probe, plus a failing command and a reasoning item. */
const RECORDED = [
  { type: "thread.started", thread_id: THREAD },
  { type: "turn.started" },
  { type: "item.completed", item: { id: "item_0", type: "reasoning", text: "Three commands, then summarise." } },
  { type: "item.completed", item: { id: "item_1", type: "agent_message", text: "I'll run the three commands sequentially." } },
  { type: "item.started", item: { id: "item_2", type: "command_execution", command: "/usr/bin/bash -lc hostname", aggregated_output: "", exit_code: null, status: "in_progress" } },
  { type: "item.completed", item: { id: "item_2", type: "command_execution", command: "/usr/bin/bash -lc hostname", aggregated_output: "/usr/bin/bash: warning: setlocale: LC_ALL: cannot change locale\ncnode04\n", exit_code: 0, status: "completed" } },
  { type: "item.started", item: { id: "item_3", type: "command_execution", command: "/usr/bin/bash -lc false", aggregated_output: "", exit_code: null, status: "in_progress" } },
  { type: "item.completed", item: { id: "item_3", type: "command_execution", command: "/usr/bin/bash -lc false", aggregated_output: "boom", exit_code: 1, status: "completed" } },
  // A kind this shim has never heard of must still be visible, not dropped.
  { type: "item.completed", item: { id: "item_4", type: "web_search", query: "slurm walltime" } },
  { type: "item.completed", item: { id: "item_5", type: "agent_message", text: "Observed: hostname cnode04." } },
  { type: "turn.completed", usage: { input_tokens: 63579, output_tokens: 277 } },
];

const dir = mkdtempSync(join(tmpdir(), "ma-shim-"));

/** A stand-in for codex: prints a canned stream, or fails, depending on argv. */
function fakeCodex({ lines = RECORDED, exitCode = 0, stderr = "" } = {}) {
  const path = join(dir, `codex-${Math.random().toString(36).slice(2)}`);
  const body = [
    "#!/usr/bin/env python3",
    "import sys, json",
    `ARGV_LOG = ${JSON.stringify(join(dir, "argv.json"))}`,
    "open(ARGV_LOG, 'w').write(json.dumps(sys.argv[1:]))",
    `LINES = ${JSON.stringify(lines.map((l) => JSON.stringify(l)))}`,
    "for l in LINES:",
    "    sys.stdout.write(l + '\\n'); sys.stdout.flush()",
    `sys.stderr.write(${JSON.stringify(stderr)})`,
    `sys.exit(${exitCode})`,
  ].join("\n");
  writeFileSync(path, body);
  chmodSync(path, 0o755);
  return path;
}

/** A stand-in for codex that holds the turn open, so a second prompt must queue. */
function slowCodex(seconds = 3) {
  const path = join(dir, `codex-slow-${Math.random().toString(36).slice(2)}`);
  const body = [
    "#!/usr/bin/env python3",
    "import sys, time, json",
    `time.sleep(${seconds})`,
    'print(json.dumps({"type": "item.completed", "item": {"id": "m", "type": "agent_message", "text": "done"}}), flush=True)',
  ].join("\n");
  writeFileSync(path, body);
  chmodSync(path, 0o755);
  return path;
}

/**
 * A stand-in for codex that answers, exits — and leaves a grandchild holding
 * the write end of its stdout.
 *
 * Not hypothetical: `codex exec` starts helpers (a sandbox, an MCP server) that
 * inherit its stdout, so the pipe outlives the process. Reading that pipe to
 * EOF to decide the turn is over means the turn never ends.
 */
function lingeringCodex(seconds = 30) {
  const path = join(dir, `codex-lingering-${Math.random().toString(36).slice(2)}`);
  const body = [
    "#!/usr/bin/env python3",
    "import sys, json, subprocess",
    'print(json.dumps({"type": "item.completed", "item": {"id": "m", "type": "agent_message", "text": "Pong!"}}), flush=True)',
    "# inherits our stdout, and outlives us",
    `subprocess.Popen([sys.executable, "-c", "import time; time.sleep(${seconds})"])`,
    "sys.exit(0)",
  ].join("\n");
  writeFileSync(path, body);
  chmodSync(path, 0o755);
  return path;
}

/**
 * Drive the shim without closing stdin, so the test can talk to a live turn.
 *
 * `drive` below ends stdin immediately, which is the right shape for a whole
 * turn but makes mid-turn behaviour — queueing, and what happens to a queue
 * when the process is killed — untestable.
 */
function driveLive(codexPath, extraArgs = []) {
  const proc = spawn("python3", [SHIM, "--codex", codexPath, ...extraArgs], { stdio: ["pipe", "pipe", "pipe"] });
  const events = [];
  let buf = "";
  proc.stdout.on("data", (d) => {
    buf += d;
    for (;;) {
      const nl = buf.indexOf("\n");
      if (nl === -1) break;
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (line.trim()) events.push(JSON.parse(line));
    }
  });
  const closed = new Promise((resolve) => proc.on("close", resolve));
  return {
    events,
    send: (c) => proc.stdin.write(`${JSON.stringify(c)}\n`),
    signal: (sig) => proc.kill(sig),
    closed,
    /** Resolve once `pred` holds over the events so far, or throw on timeout. */
    until: async (label, pred, timeoutMs = 15_000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (pred(events)) return true;
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error(`timed out waiting for ${label}; saw ${events.map((e) => e.type).join(",")}`);
    },
  };
}

/** Drive the shim: send commands, collect emitted events until it exits. */
function drive(codexPath, commands, extraArgs = []) {
  return new Promise((resolve, reject) => {
    const proc = spawn("python3", [SHIM, "--codex", codexPath, ...extraArgs], { stdio: ["pipe", "pipe", "pipe"] });
    const events = [];
    let buf = "";
    let stderr = "";
    proc.stdout.on("data", (d) => {
      buf += d;
      for (;;) {
        const nl = buf.indexOf("\n");
        if (nl === -1) break;
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (line.trim()) events.push(JSON.parse(line));
      }
    });
    proc.stderr.on("data", (d) => (stderr += d));
    proc.on("error", reject);
    proc.on("close", () => resolve({ events, stderr }));
    for (const c of commands) proc.stdin.write(`${JSON.stringify(c)}\n`);
    proc.stdin.end();
    setTimeout(() => proc.kill("SIGKILL"), 20_000).unref?.();
  });
}

// ---- a whole turn ----------------------------------------------------------
console.log("\nONE TURN");
const { events } = await drive(fakeCodex(), [{ type: "prompt", message: "run three commands" }]);
const types = events.map((e) => e.type);
{
  check("the turn is bracketed by agent_start and agent_end",
    types[0] === "agent_start" && types[types.length - 1] === "agent_end", types.join(","));
  check("exactly one of each", types.filter((t) => t === "agent_start").length === 1 && types.filter((t) => t === "agent_end").length === 1);

  // turn.started/turn.completed must NOT become a second pair — the process
  // boundary is the turn.
  check("codex's own turn.* did not become extra brackets", types.filter((t) => t.startsWith("agent_")).length === 2);

  check("no event type outside the declared eleven (plus the swallowed response)",
    types.every((t) => ["agent_start", "agent_end", "message_start", "message_end", "message_update",
      "tool_execution_start", "tool_execution_update", "tool_execution_end",
      "auto_retry_start", "compaction_start", "extension_error", "notice", "response"].includes(t)),
    [...new Set(types)].join(","));
}

// ---- the thread id ---------------------------------------------------------
console.log("\nTHREAD");
{
  const reported = events.find((e) => e.type === "response");
  check("the thread id is reported unasked", !!reported && reported.id === "agent-remote:get_state");
  check("as sessionFile, which comes back as --thread next spawn", reported?.data?.sessionFile === THREAD, reported?.data?.sessionFile);
  check("and only once", events.filter((e) => e.type === "response").length === 1);
}

// ---- messages --------------------------------------------------------------
console.log("\nMESSAGES");
{
  const ends = events.filter((e) => e.type === "message_end");
  check("one message per agent_message and reasoning item", ends.length === 3, `${ends.length}`);

  const texts = ends.flatMap((e) => e.message.content.filter((b) => b.type === "text").map((b) => b.text));
  check("assistant text survives verbatim", texts.includes("Observed: hostname cnode04."), texts.join(" | "));

  const thinking = ends.flatMap((e) => e.message.content.filter((b) => b.type === "thinking"));
  check("reasoning becomes a thinking block, not prose", thinking.length === 1 && thinking[0].thinking.includes("Three commands"));

  check("every message carries role assistant and a parts ARRAY (§3.4)",
    ends.every((e) => e.message.role === "assistant" && Array.isArray(e.message.content)));
}

// ---- tools -----------------------------------------------------------------
console.log("\nTOOLS");
{
  const starts = events.filter((e) => e.type === "tool_execution_start");
  const finished = events.filter((e) => e.type === "tool_execution_end");
  check("each command_execution start is paired with an end",
    starts.length === 2 && finished.filter((e) => e.toolName === "shell").length === 2, `${starts.length} start(s)`);
  check("started/ended agree on toolCallId", starts.every((s) => finished.some((f) => f.toolCallId === s.toolCallId)));

  const ok = finished.find((e) => e.toolCallId === "item_2");
  check("the locale warning is stripped from output", ok.result.content[0].text === "cnode04", JSON.stringify(ok.result.content[0].text));
  check("a zero exit is not an error", ok.isError === false);

  const bad = finished.find((e) => e.toolCallId === "item_3");
  check("a non-zero exit sets isError as a SIBLING flag (§3.4)", bad.isError === true && !/error/i.test(bad.result.content[0].text));

  const unknown = finished.find((e) => e.toolCallId === "item_4");
  check("an item type the shim has never seen still appears", !!unknown && unknown.toolName === "web_search", unknown?.toolName);
}

// ---- resume and get_state --------------------------------------------------
console.log("\nRESUME");
{
  const codex = fakeCodex();
  const { events: ev } = await drive(codex, [
    { type: "get_state", id: "before" },
    { type: "set_thinking_level", id: "reasoning", level: "high" },
    { type: "get_state", id: "after" },
    { type: "prompt", message: "carry on" },
  ], ["--thread", THREAD, "--model", "gpt-5.5", "--reasoning", "medium"]);
  const argv = JSON.parse((await import("node:fs")).readFileSync(join(dir, "argv.json"), "utf8"));
  check("resume permits arbitrary cwd and puts overrides before the subcommand",
    argv.join(" ") === `exec --skip-git-repo-check -s workspace-write -m gpt-5.5 -c model_reasoning_effort="high" --json resume ${THREAD} carry on`, argv.join(" "));

  const answered = ev.filter((e) => e.type === "response");
  check("an explicit get_state is answered with the thread we were given", answered[0]?.data?.sessionFile === THREAD, JSON.stringify(answered[0]?.data));
  check("get_state reports the initial reasoning override", answered[0]?.data?.thinkingLevel === "medium", JSON.stringify(answered[0]?.data));
  check("set_thinking_level changes the next turn", answered.find((e) => e.id === "after")?.data?.thinkingLevel === "high", JSON.stringify(answered));
}

// ---- failure paths ---------------------------------------------------------
// agent_end is the one event that must survive everything: without it the
// session is busy forever and session_wait never returns done.
console.log("\nFAILURE");
{
  const { events: ev } = await drive(fakeCodex({ lines: [], exitCode: 3, stderr: "codex: something broke\n" }), [{ type: "prompt", message: "x" }]);
  const t = ev.map((e) => e.type);
  check("a codex that fails still ends the turn", t[t.length - 1] === "agent_end", t.join(","));
  check("and says why, as a notice", ev.some((e) => e.type === "extension_error" && /exited 3/.test(e.error)), JSON.stringify(ev.find((e) => e.type === "extension_error")?.error));

  const { events: gone } = await drive(join(dir, "does-not-exist"), [{ type: "prompt", message: "x" }]);
  const gt = gone.map((e) => e.type);
  check("a codex that cannot be spawned still ends the turn", gt[gt.length - 1] === "agent_end", gt.join(","));

  const { events: junk } = await drive(fakeCodex({ lines: [{ type: "thread.started", thread_id: THREAD }] }), [{ type: "prompt", message: "x" }]);
  check("a stream with no items still ends the turn", junk.map((e) => e.type).includes("agent_end"));

  const { events: none } = await drive(fakeCodex(), [{ type: "prompt", message: "   " }]);
  check("an empty prompt runs nothing at all", none.length === 0, none.map((e) => e.type).join(","));
}

// ---- what the hub actually spawns -----------------------------------------
// The shim's own interface, from the other side. A regression here is silent:
// the hub spawns something that fails to parse its arguments, and every session
// on that host dies during startup with nothing saying why.
console.log("\nHUB ARGV");
{
  const { buildAgentArgv } = await import("../packages/hub/dist/session-registry.js");
  const base = {
    name: "lab", runner: "slurm", sshAlias: "lab", defaultCwd: "~/",
    runnerPath: "~/.agent-remote/bin/runner.py", transport: "proxyjump", jobName: "agent-remote",
    agent: "pi",
    agentDefs: builtinHostAgents({
      agents: { pi: { command: ["~/bin/pi", "--mode", "rpc"] } },
      codex: "~/.local/bin/codex",
      shim_path: "~/.agent-remote/bin/codex-rpc-shim.py",
      sandbox: "workspace-write",
    }),
  };

  const pi = buildAgentArgv(base, { delegation: true, model: "claude-haiku-4-5" });
  check("pi is unchanged by any of this",
    pi.slice(0, 5).join(" ") === "~/bin/pi --mode rpc --model claude-haiku-4-5" && pi.includes("--append-system-prompt"),
    pi.join(" "));

  const codex = buildAgentArgv(base, { agent: "codex", delegation: true, model: "gpt-5.5" });
  check("a codex host spawns the shim through python3", codex[0] === "python3" && codex[1].endsWith("codex-rpc-shim.py"), codex.join(" "));
  check("with the codex path, sandbox and model", codex.join(" ").includes("--codex ~/.local/bin/codex --sandbox workspace-write --model gpt-5.5"), codex.join(" "));
  // codex has no such flag; passing it would kill the child at argument parsing.
  check("and never --append-system-prompt, whatever the control plane says", !codex.includes("--append-system-prompt"));

  const reasoned = buildAgentArgv(base, { agent: "codex", delegation: false, model: "openai/gpt-5.6-sol:high" });
  check("a portable pin is split into Codex model and reasoning arguments",
    reasoned.join(" ").includes("--model gpt-5.6-sol --reasoning high") && !reasoned.includes("openai/gpt-5.6-sol:high"), reasoned.join(" "));

  const adopted = buildAgentArgv(base, { agent: "codex", delegation: false, resume: THREAD });
  check("an adopted thread becomes --thread", adopted.includes("--thread") && adopted[adopted.indexOf("--thread") + 1] === THREAD, adopted.join(" "));

  const resumed = buildAgentArgv(base, { delegation: false, resume: "/home/p/.pi/x.jsonl" });
  // The host default still applies when a session does not override it — which
  // is how every existing Pi session keeps working untouched.
  const byHostDefault = buildAgentArgv({ ...base, agent: "codex" }, { delegation: false });
  check("a host whose default is codex still spawns the shim", byHostDefault[0] === "python3", byHostDefault.join(" "));
  check("while pi gets the same binding as --session", resumed.includes("--session"), resumed.join(" "));

  const bare = buildAgentArgv(base, { agent: "codex", delegation: false });
  check("a fresh codex session asks to resume nothing", !bare.includes("--thread"), bare.join(" "));
}

// ---- a prompt that cannot be acted on yet ----------------------------------
//
// `codex exec` runs one turn and exits, so a message typed mid-answer waits for
// the next process instead of steering the current one. That wait is invisible
// — the user's words are already on screen and nothing else happens — which is
// indistinguishable from the message having been dropped. Say so instead.
console.log("\nQUEUEING");
{
  const live = driveLive(slowCodex(3));
  live.send({ type: "prompt", message: "first" });
  await live.until("the first turn to start", (ev) => ev.some((e) => e.type === "agent_start"));
  live.send({ type: "prompt", message: "second", streamingBehavior: "steer" });
  await live.until("the queue notice", (ev) => ev.some((e) => e.type === "notice"));

  const notice = live.events.find((e) => e.type === "notice");
  check("a prompt sent mid-turn says it is queued rather than going quiet", !!notice, JSON.stringify(notice));
  check("as info, not an error — nothing is broken", notice?.level === "info", notice?.level);
  check("and says why codex cannot take it now", /turn already running/.test(notice?.text ?? ""), notice?.text);

  live.send({ type: "prompt", message: "third" });
  await live.until("the second queue notice", (ev) => ev.filter((e) => e.type === "notice").length === 2);
  check("a deeper queue reports its depth", /2 waiting/.test(live.events.filter((e) => e.type === "notice")[1]?.text ?? ""),
    live.events.filter((e) => e.type === "notice")[1]?.text);

  live.signal("SIGKILL");
  await live.closed;
}

// A first prompt on an idle shim is not queued behind anything, and must not
// claim to be — a notice on every message is noise that trains you to ignore it.
{
  const { events: ev } = await drive(fakeCodex(), [{ type: "prompt", message: "run three commands" }]);
  check("an idle shim queues nothing and says nothing", !ev.some((e) => e.type === "notice"),
    JSON.stringify(ev.find((e) => e.type === "notice")));
}

// ---- a queue that will never run -------------------------------------------
//
// runner.py kills the whole process group on `close` and when the allocation is
// released. Anything still queued was acknowledged all the way back to the
// phone, so it must be named rather than disappearing with the process.
console.log("\nLOST QUEUE");
{
  const live = driveLive(slowCodex(10));
  live.send({ type: "prompt", message: "the one codex is already working on" });
  await live.until("the turn to start", (ev) => ev.some((e) => e.type === "agent_start"));
  live.send({ type: "prompt", message: "check the logs of the calculations" });
  live.send({ type: "prompt", message: "and then summarise them" });
  await live.until("both queue notices", (ev) => ev.filter((e) => e.type === "notice").length === 2);

  live.signal("SIGTERM");
  await live.closed;

  const lost = live.events.filter((e) => e.type === "notice" && e.level === "error");
  check("a SIGTERM names the messages it is taking with it", lost.length === 1, JSON.stringify(lost));
  check("counting them", /2 queued message\(s\)/.test(lost[0]?.text ?? ""), lost[0]?.text);
  check("and quoting them, so they can be sent again",
    /check the logs of the calculations/.test(lost[0]?.text ?? "") && /and then summarise them/.test(lost[0]?.text ?? ""),
    lost[0]?.text);
  check("the turn in flight is not also reported as queued",
    !/already working on/.test(lost[0]?.text ?? ""), lost[0]?.text);
}

// ---- a turn whose process exits but whose pipe does not --------------------
//
// The bug this exists to prevent, in the shape it reached the user: they asked
// codex "Ping", read "Pong!" on their phone, and the session stayed busy from
// then on. Every later message came back "Queued — codex cannot change a turn
// already running", and Stop did nothing, because there was no live process
// left to signal. The transcript held an agent_start with no agent_end, four
// minutes and counting.
//
// The turn ends when the PROCESS ends. Waiting for stdout to close instead
// hands that decision to whatever grandchild codex happened to leave holding
// the pipe.
console.log("\nA PIPE THAT OUTLIVES THE PROCESS");
{
  const live = driveLive(lingeringCodex(30));
  const started = Date.now();
  live.send({ type: "prompt", message: "Ping" });
  await live.until("the answer", (ev) => ev.some((e) => e.type === "message_end"));
  await live.until("the turn to END", (ev) => ev.some((e) => e.type === "agent_end"), 10_000);
  const took = Date.now() - started;
  check("agent_end arrives when codex exits, not when its pipe closes", took < 10_000, `${(took / 1000).toFixed(1)}s`);

  // The point of ending the turn: the session can be used again.
  live.send({ type: "prompt", message: "Ping again" });
  await live.until("a second turn", (ev) => ev.filter((e) => e.type === "agent_start").length === 2, 10_000);
  check("and the next message runs instead of queueing behind it",
    live.events.filter((e) => e.type === "notice" && /Queued/.test(e.text ?? "")).length === 0,
    JSON.stringify(live.events.filter((e) => e.type === "notice").map((e) => e.text)));
  check("the answer was not lost to the restructuring",
    live.events.some((e) => e.type === "message_end" && JSON.stringify(e.message).includes("Pong!")));
  live.signal("SIGKILL");
  await live.closed;
}

console.log(`\nRESULT: ${failures === 0 ? "PASS" : `${failures} FAILURE(S)`}\n`);
process.exit(failures === 0 ? 0 : 1);
