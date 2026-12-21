// Control plane, phase 3: the tools the agent actually sees.
//
// The live check is the one in docs/agent-control-plane.md — from the phone,
// "start an agent on lab and have it check the queue". That needs a cluster and
// a model. This covers everything between the model and the hub, against a
// stand-in control server on loopback, so a wrong verb, a dropped token or an
// unreadable refusal is caught on a laptop:
//
//   - the extension registers NOTHING without its environment variable, which
//     is the only thing keeping it out of interactive Pi on the same
//     account
//   - each tool sends the right op, with the right fields, bearing the token
//   - a hub refusal reaches the model verbatim, as a failed tool call
//   - projected entries come back as lines a model can read, carrying the
//     cursor it must pass back
//   - the tunnel being down says so, rather than "fetch failed"
//
//   npm run build && node test/phase5-agent-tools.mjs        (no cluster)
import { createServer } from "node:http";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../packages/hub/dist/config.js";
import { createControlServer } from "../packages/hub/dist/control.js";
import { SessionRegistry, buildAgentArgv } from "../packages/hub/dist/session-registry.js";

let failures = 0;
const check = (label, ok, detail = "") => {
  console.log(`  ${ok ? "ok  " : "FAIL"} ${label}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};

const EXTENSION = new URL("../cluster/agent-sessions-extension.js", import.meta.url).href;
const TOKEN = "test-control-token";

/** Load the extension against the current environment and collect its tools. */
async function load(tag) {
  // ESM caches by specifier, and this module reads process.env at module scope
  // on purpose (a child's environment is fixed when it spawns). A query suffix
  // is what lets one test see both the inert and the live shape.
  const mod = await import(`${EXTENSION}?${tag}`);
  const tools = new Map();
  mod.default({ registerTool: (t) => tools.set(t.name, t) });
  return tools;
}

// ---- 0. inert without the environment --------------------------------------
console.log("\nINERT");
{
  delete process.env.AGENT_REMOTE_CONTROL_URL;
  delete process.env.AGENT_REMOTE_CONTROL_TOKEN;
  const tools = await load("inert");
  check("no control URL → not one tool is registered", tools.size === 0, `${tools.size} registered`);

  // Half the quartet is not enough: without a token every call would 401, and a
  // tool that always fails is worse than no tool.
  process.env.AGENT_REMOTE_CONTROL_URL = "http://127.0.0.1:1";
  const halfway = await load("halfway");
  check("URL but no token → still nothing", halfway.size === 0, `${halfway.size} registered`);
}

// ---- a stand-in for the hub's control port ---------------------------------
const requests = [];
/** What the next call gets back. Tests set this before calling. */
let reply = { status: 200, body: { ok: true } };

const server = createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    requests.push({
      path: req.url,
      auth: req.headers.authorization,
      body: JSON.parse(raw || "{}"),
    });
    const payload = JSON.stringify(reply.body);
    res.writeHead(reply.status, { "content-type": "application/json", "content-length": Buffer.byteLength(payload) });
    res.end(payload);
  });
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const PORT = server.address().port;

process.env.AGENT_REMOTE_CONTROL_URL = `http://127.0.0.1:${PORT}`;
process.env.AGENT_REMOTE_CONTROL_TOKEN = TOKEN;
process.env.AGENT_REMOTE_DEPTH = "1";
const tools = await load("live");

/** Run one tool and hand back its text, or the error it threw. */
async function run(name, params, signal) {
  requests.length = 0;
  try {
    const result = await tools.get(name).execute("call-1", params, signal, undefined, {});
    return { text: result.content[0].text, details: result.details, sent: requests[0] };
  } catch (err) {
    return { error: err.message, sent: requests[0] };
  }
}

// ---- 1. registration -------------------------------------------------------
console.log("\nREGISTRATION");
{
  const expected = [
	  "session_set_title", "session_result", "session_start", "sessions_list", "models_list", "session_read", "session_wait", "session_say", "session_stop",
    // Codex history: read-only discovery, plus the one that turns a thread into
    // a session. See docs/agent-control-plane.md.
    "codex_threads", "codex_read", "codex_adopt",
  ];
  check("every control verb has a tool", expected.every((n) => tools.has(n)), [...tools.keys()].join(", "));
  check("and nothing beyond them", tools.size === expected.length, `${tools.size} tools`);

  const bad = [...tools.values()].filter(
    (t) => !t.description || !t.label || t.parameters?.type !== "object" || !t.promptSnippet,
  );
  check("each carries a description, a label, a prompt snippet and an object schema", bad.length === 0, bad.map((t) => t.name).join(", "));

  // Custom tools missing from the system prompt's tool list are still callable,
  // but the model has to guess they exist. This is what makes them discoverable.
  check(
    "session_start's schema requires only the task",
    JSON.stringify(tools.get("session_start").parameters.required) === '["task"]',
  );
  check("it tells the agent what depth it is at", tools.get("session_start").description.includes("depth 1"));
  check("session_start exposes a configured agent name without restricting custom agents",
    tools.get("session_start").parameters.properties.agent?.type === "string"
    && tools.get("session_start").parameters.properties.agent.enum === undefined);
  check(
    "and steers it away from salloc",
    tools.get("session_start").promptGuidelines.some((g) => /salloc|sbatch/.test(g)),
  );

  // Effort is a decision of its own. As a `:suffix` on a free-text model string
  // it was one a model could leave unmade without noticing — which is exactly
  // what happened: `gpt-6-astra` with no level ran at the model's own default,
  // xhigh, and the parent could not see it afterwards.
  const startParams = tools.get("session_start").parameters.properties;
  check("session_start takes effort as an enum, not a suffix to remember",
    Array.isArray(startParams.effort?.enum) && startParams.effort.enum.includes("xhigh"),
    JSON.stringify(startParams.effort?.enum));
  check("and says omitting it is the host default, not the model's own",
    /host's default/.test(startParams.effort?.description ?? "") && /most expensive/.test(startParams.effort?.description ?? ""),
    startParams.effort?.description);
  check("effortReason exists so an escalation can be justified",
    startParams.effortReason?.type === "string");
  check("the guidance states the cost policy, not just the mechanics",
    tools.get("session_start").promptGuidelines.some((g) => /host default/.test(g) && /routine/.test(g)),
    tools.get("session_start").promptGuidelines.join(" | "));
}

// ---- 1b. codex history -----------------------------------------------------
// Reading history must create nothing. Adoption is the only one of the three
// that starts a session, and it must ask for the codex agent explicitly or the
// hub would hand the thread to Pi, which cannot resume it.
console.log("\nCODEX HISTORY");
{
  reply = { status: 200, body: { ok: true, op: "codex_threads", host: "lab", threads: [
    { threadId: "01a0-aaaa", name: "fix the NEB recalc", cwd: "/beegfs/home/p/diamond", bytes: 647000, modified: Date.now() - 3600_000 },
  ] } };
  const listed = await run("codex_threads", {});
  check("codex_threads sends the op and nothing else", listed.sent?.body.op === "codex_threads", JSON.stringify(listed.sent?.body));
  check("and renders the thread id, name and cwd", /01a0-aaaa/.test(listed.text) && /fix the NEB recalc/.test(listed.text) && /diamond/.test(listed.text), listed.text);

  reply = { status: 200, body: { ok: true, op: "codex_read", threadId: "01a0-aaaa", host: "lab", cursor: 42, truncated: true,
    entries: [{ seq: 6, kind: "user", text: "check the queue" }, { seq: 10, kind: "assistant", text: "Two jobs." }] } };
  const read = await run("codex_read", { threadId: "01a0-aaaa", since: 3 });
  check("codex_read passes threadId and since", read.sent?.body.threadId === "01a0-aaaa" && read.sent?.body.since === 3);
  check("and says how to continue reading", /since=42/.test(read.text), read.text);

  reply = { status: 200, body: { ok: true, op: "session_start", sessionId: "new-1", host: "lab", cwd: "/home/p" } };
  const adopted = await run("codex_adopt", { threadId: "01a0-aaaa", task: "carry on where we left off" });
  check("codex_adopt goes through session_start", adopted.sent?.body.op === "session_start", adopted.sent?.body.op);
  check("carrying the threadId", adopted.sent?.body.threadId === "01a0-aaaa");
  check("and asking for codex explicitly", adopted.sent?.body.agent === "codex", adopted.sent?.body.agent);
  check("the reply names both the thread and the new session", /01a0-aaaa/.test(adopted.text) && /new-1/.test(adopted.text), adopted.text);
}

// ---- 2. the wire ------------------------------------------------------------
console.log("\nWIRE");
{
  reply = { status: 200, body: { ok: true, op: "session_start", sessionId: "child-1", host: "lab", cwd: "/home/u", agent: "pi" } };
  const started = await run("session_start", { task: "check the queue", host: "lab" });
  check("session_start posts to /control", started.sent?.path === "/control", started.sent?.path);
  check("bearing the token", started.sent?.auth === `Bearer ${TOKEN}`, started.sent?.auth);
  check("with op and task", started.sent?.body.op === "session_start" && started.sent?.body.task === "check the queue");
  check("the reply names the new session", started.text?.includes("child-1") && started.text?.includes("lab"), started.text ?? started.error);
  check("and says it is not ready yet", /minutes|coming up/.test(started.text ?? ""), started.text);
  check("omitting agent preserves the host default and reports what the hub chose",
    !("agent" in started.sent.body) && started.details.agent === "pi" && /with agent pi/.test(started.text));

  for (const agent of ["codex", "pi"]) {
    reply.body.agent = agent;
    const selected = await run("session_start", { task: "Inspect ~/binaries/ and report back", host: "lab", agent });
    check(`session_start forwards ${agent} and reports the resolved agent`,
      selected.sent?.body.agent === agent && selected.details?.agent === agent && selected.text?.includes(`with agent ${agent}`),
      selected.text ?? selected.error);
  }

  reply.body.agent = "pi";
  const resolved = await run("session_start", { task: "Inspect ~/binaries/", agent: "codex" });
  check("the result reports the actual agent, even if it differs from the request", /with agent pi/.test(resolved.text) && !/with agent codex/.test(resolved.text));
  delete reply.body.agent;
  const legacy = await run("session_start", { task: "Inspect ~/binaries/", agent: "codex" });
  check("an older hub reply does not invent a confirmed agent", legacy.text?.includes("child-1") && !/with agent/.test(legacy.text));

  reply = { status: 200, body: { ok: true, op: "session_start", sessionId: "child-2", host: "lab", cwd: "/home/u", agent: "pi", model: "openai-codex/gpt-6-astra:xhigh", effort: "xhigh" } };
  const escalated = await run("session_start", { task: "audit the labels", effort: "xhigh", effortReason: "a silent virial-sign error invalidates the fit" });
  check("session_start forwards effort and its reason", escalated.sent?.body.effort === "xhigh"
    && /virial-sign/.test(escalated.sent?.body.effortReason ?? ""), JSON.stringify(escalated.sent?.body));
  check("and the reply states the effort the child actually got",
    /gpt-6-astra:xhigh/.test(escalated.text ?? ""), escalated.text);

  // The pin the hub resolved is the one to report. A parent told only "on
  // <model>" cannot tell a chosen effort from a default it never made.
  reply = { status: 200, body: { ok: true, op: "session_start", sessionId: "child-3", host: "lab", cwd: "/home/u", agent: "pi", model: "openai-codex/gpt-6-astra:medium", effort: "medium" } };
  const filled = await run("session_start", { task: "prepare the dataset", model: "openai-codex/gpt-6-astra" });
  check("an unqualified model comes back with the effort the hub filled in",
    /gpt-6-astra:medium/.test(filled.text ?? ""), filled.text);

  reply = { status: 400, body: { ok: false, code: "bad_request", error: 'effort "xhigh" is above this host\'s default (medium) — pass effortReason naming the specific risk that needs it, or omit effort to take the default' } };
  const unjustified = await run("session_start", { task: "prepare the dataset", effort: "xhigh" });
  check("an unjustified escalation is refused in the hub's own words",
    /effortReason/.test(unjustified.error ?? ""), unjustified.error);

  reply = { status: 200, body: { ok: true, op: "session_say" } };
  const said = await run("session_say", { sessionId: "child-1", message: "also check the partitions" });
  check("session_say carries sessionId and message", said.sent?.body.sessionId === "child-1" && said.sent?.body.message === "also check the partitions");

  reply = { status: 200, body: { ok: true, op: "session_stop" } };
  const stopped = await run("session_stop", { sessionId: "child-1" });
  check("session_stop names the session it closed", stopped.text?.includes("child-1"), stopped.text ?? stopped.error);

  // The hub caps this itself; sending it something it will only clamp wastes a
  // round trip and makes the tool's own promise a lie.
  reply = { status: 200, body: { ok: true, op: "session_wait", done: false, seq: 0, entries: [], state: "queued", streaming: false, truncated: false } };
  const waited = await run("session_wait", { sessionId: "child-1", timeoutSeconds: 600 });
  check("session_wait clamps timeoutSeconds to the hub's cap", waited.sent?.body.timeoutSeconds === 60, String(waited.sent?.body.timeoutSeconds));
	check("and reports that a queued session is still working", /No idle state reached/.test(waited.text ?? ""), waited.text);
}

// ---- 3. reading -------------------------------------------------------------
console.log("\nREADING");
{
  reply = {
    status: 200,
    body: {
      ok: true,
      op: "session_read",
      seq: 19,
      state: "running",
      streaming: false,
      truncated: false,
      entries: [
        { seq: 12, kind: "user", text: "check the queue" },
        { seq: 17, kind: "tool", text: "bash → 3 jobs pending" },
        { seq: 19, kind: "assistant", text: "Three jobs are queued." },
      ],
    },
  };
  const read = await run("session_read", { sessionId: "child-1", since: 5 });
  check("since is passed through", read.sent?.body.since === 5);
  check("entries render one per line with their seq", (read.text.match(/^\[\d+\] /gm) ?? []).length === 3, read.text);
  check("the assistant's answer survives intact", read.text.includes("Three jobs are queued."));
  check("and the cursor to continue from is stated", read.text.includes("since=19"), read.text);
  check("the raw body stays in details for rendering", read.details?.entries?.length === 3);

  reply.body.truncated = true;
  const capped = await run("session_read", { sessionId: "child-1" });
  check("a capped read says to continue rather than to ask for more", /capped: call session_read again with since=19/.test(capped.text), capped.text);

  // Silence means two different things, and only the state distinguishes them.
  reply = { status: 200, body: { ok: true, op: "session_read", seq: 3, state: "queued", streaming: false, truncated: false, entries: [] } };
  const quiet = await run("session_read", { sessionId: "child-1", since: 3 });
  check("an empty read from the queue explains the silence", /allocation is not up yet/.test(quiet.text), quiet.text);
  check("and keeps the cursor where it was", quiet.text.includes("3"), quiet.text);

  reply = { status: 200, body: { ok: true, op: "sessions_list", sessions: [
    { sessionId: "child-1", host: "lab", agent: "codex", state: "running", title: "check the queue", createdBy: "agent", parentId: "me", lastActivity: Date.now() - 5000 },
  ] } };
  const listed = await run("sessions_list", {});
  check("sessions_list prints the full id, not a prefix", listed.text.includes("child-1"), listed.text);
  check("with host, state and its parent", /\[running\]/.test(listed.text) && /lab/.test(listed.text) && /child of me/.test(listed.text), listed.text);
  check("and the actual agent running the session", /agent=codex/.test(listed.text), listed.text);

  // The hub's own `detail` for a healthy session is the string "agent started".
  // A label of ours reading "started by agent" sat next to it saying something
  // entirely different, so the two must not both be in play.
  check("and no wording that collides with the hub's own status detail", !/started by agent/.test(listed.text), listed.text);

  reply = { status: 200, body: { ok: true, op: "sessions_list", sessions: [] } };
  const empty = await run("sessions_list", {});
  check("an empty list is a sentence, not an empty string", empty.text.length > 0, JSON.stringify(empty.text));

  reply = { status: 200, body: { ok: true, op: "sessions_list", sessions: [
    { sessionId: "child-1", host: "lab", agent: "pi", state: "running", model: "openai-codex/gpt-6-astra:xhigh", createdBy: "agent", lastActivity: Date.now() },
  ] } };
  const withModel = await run("sessions_list", {});
  check("a listed session says what it is running on, effort included",
    /model=openai-codex\/gpt-6-astra:xhigh/.test(withModel.text), withModel.text);
}

// ---- 3b. the menu ----------------------------------------------------------
// Until this existed the agent named models from memory and found out it was
// wrong only when session_start refused one.
console.log("\nMODELS");
{
  reply = { status: 200, body: { ok: true, op: "models_list", host: "lab", agent: "pi",
    default: "openai-codex/gpt-5.6-sol:high", defaultEffort: "high", models: [
      { id: "openai-codex/gpt-5.6-sol", name: "GPT-5.6 Sol", efforts: ["low", "medium", "high", "xhigh"], rank: 1, contextWindow: 272000, isDefault: true, cost: { input: 5, output: 30 } },
      { id: "openai-codex/gpt-6-astra", name: "GPT-6 Astra", efforts: ["low", "medium", "high", "xhigh"], contextWindow: 272000 },
    ] } };
  const menu = await run("models_list", {});
  check("models_list sends the op with the host left to the hub", menu.sent?.body.op === "models_list", JSON.stringify(menu.sent?.body));
  check("it names the default pin, effort included", /openai-codex\/gpt-5.6-sol:high/.test(menu.text), menu.text);
  check("says what an unqualified model resolves to", /high effort/.test(menu.text) && /effortReason/.test(menu.text), menu.text);
  check("lists each model with its efforts", /gpt-6-astra/.test(menu.text) && /low, medium, high, xhigh/.test(menu.text), menu.text);
  check("marks the host default", /\(host default\)/.test(menu.text), menu.text);
  check("prints a published price and does not invent a missing one",
    /\$5\/30 per Mtok/.test(menu.text) && !/\$0/.test(menu.text), menu.text);
  check("and warns that an unpriced model is not a free one", /subscription route/.test(menu.text), menu.text);
}

// ---- 4. refusals ------------------------------------------------------------
// The hub's refusals are written to be read by an agent: they say what was
// refused and what would work instead. Anything this file wrapped around them
// would only get in the way.
console.log("\nREFUSALS");
{
  reply = { status: 403, body: { ok: false, code: "forbidden", error: 'host "hpc2" is not available here — allowed: lab, localdev' } };
  const refused = await run("session_start", { task: "x", host: "hpc2" });
  check("a refusal is thrown, so Pi marks the call failed", !!refused.error);
  check("with the hub's own words, unaltered", refused.error === 'host "hpc2" is not available here — allowed: lab, localdev', refused.error);

  reply = { status: 429, body: { ok: false, code: "quota", error: "already running 4 sessions (max_children is 4) — stop one with session_stop before starting another" } };
  const quota = await run("session_start", { task: "x" });
  check("a quota refusal names the way out", /session_stop/.test(quota.error ?? ""), quota.error);

  reply = { status: 500, body: "not json at all" };
  const garbage = await run("sessions_list", {});
  check("a non-JSON error still throws something readable", /HTTP 500/.test(garbage.error ?? ""), garbage.error);
}

// ---- 5. the tunnel, and cancellation ---------------------------------------
console.log("\nTRANSPORT FAILURE");
{
  const controller = new AbortController();
  controller.abort();
  reply = { status: 200, body: { ok: true, op: "sessions_list", sessions: [] } };
  const cancelled = await run("sessions_list", {}, controller.signal);
  check("an aborted call reports cancellation, not a network fault", /cancelled/.test(cancelled.error ?? ""), cancelled.error);

  // This port only exists because of an `ssh -R` that gets torn down and
  // rebuilt. "fetch failed" sends an agent looking at its own code.
  await new Promise((r) => server.close(r));
  const down = await run("sessions_list", {});
  check("an unreachable hub blames the tunnel and says to retry", /ssh tunnel/.test(down.error ?? "") && /retry/.test(down.error ?? ""), down.error);
  check("and names the URL it tried", down.error?.includes(`127.0.0.1:${PORT}`), down.error);
}

// Exercise the real control endpoint and persisted agent selection. Suppress
// process startup and prompt delivery so this never runs a model or cluster job.
console.log("\nAGENT SELECTION THROUGH THE HUB");
{
  const stateDir = mkdtempSync(join(tmpdir(), "ar-agent-selection-"));
  const configPath = join(stateDir, "config.toml");
  writeFileSync(configPath, `[agent_control]\nenabled = true\nport = ${PORT}\n[hosts.lab]\nrunner = "local"\nagent = "pi"\n`);
  const config = loadConfig(configPath);
  config.stateDir = stateDir;
  const registry = new SessionRegistry(config, () => {});
  registry.openSession = async () => {};
  const prompts = [];
  registry.prompt = async (sessionId, task) => { prompts.push({ sessionId, task }); };
  const control = createControlServer({ config, registry, log: () => {} });
  try {
    const parent = await registry.create({ host: "lab" });
    process.env.AGENT_REMOTE_CONTROL_TOKEN = registry.controlTokens.forSession(parent.meta.sessionId).token;
    await control.start();
    const integratedTools = await load("real-hub");
    const start = (params) => integratedTools.get("session_start").execute("start", params);
    for (const requested of ["codex", undefined]) {
      const expected = requested ?? "pi";
      const task = "Inspect ~/binaries/ and report back";
      const result = await start({ agent: requested, task });
      const child = registry.get(result.details.sessionId);
      check(`${requested ?? "host default"}: response and session metadata agree on ${expected}`,
        result.details.agent === expected && child?.meta.agent === expected, result.content[0].text);
      check(`${expected}: the original task reaches the child`,
        prompts.some((prompt) => prompt.sessionId === child?.meta.sessionId && prompt.task === task));
      const argv = buildAgentArgv(config.hosts.lab, { agent: child?.meta.agent, delegation: false });
      check(`${expected}: the recorded agent selects the correct executable`,
        expected === "codex" ? argv.some((arg) => arg.endsWith("codex-rpc-shim.py")) : argv[0] === "pi", argv.join(" "));
    }
    const before = registry.children(parent.meta.sessionId).length;
    let refusal;
    try { await start({ agent: "missing-agent", task: "Inspect ~/binaries/" }); }
    catch (error) { refusal = error.message; }
    check("an unsupported agent is refused without creating a Pi fallback",
      refusal?.includes('cannot run agent "missing-agent"') && registry.children(parent.meta.sessionId).length === before, refusal);
  } finally {
    await control.stop();
    await registry.shutdown();
    rmSync(stateDir, { recursive: true, force: true });
  }
}

// The whole point of the effort work, through the real hub: what a child ends
// up running on, who decided it, and whether anyone can see it afterwards.
console.log("\nEFFORT THROUGH THE HUB");
{
  const stateDir = mkdtempSync(join(tmpdir(), "ar-effort-"));
  const configPath = join(stateDir, "config.toml");
  writeFileSync(configPath, `[agent_control]\nenabled = true\nport = ${PORT}\n`
    + `[hosts.lab]\nrunner = "local"\nagent = "pi"\n`
    + `[hosts.lab.agents.pi]\nmodel = "openai-codex/gpt-5.6-sol:high"\n`
    + `models = ["openai-codex/gpt-5.6-sol", "openai-codex/gpt-6-astra"]\n`
    + `reasoning_levels = ["low", "medium", "high", "xhigh"]\n`
    + `[hosts.plain]\nrunner = "local"\nagent = "pi"\n`
    + `[hosts.plain.agents.pi]\nmodel = "test/wanted"\nmodels = ["test/wanted"]\n`);
  const config = loadConfig(configPath);
  config.stateDir = stateDir;
  const registry = new SessionRegistry(config, () => {});
  registry.openSession = async () => {};
  registry.prompt = async () => {};
  const control = createControlServer({ config, registry, log: () => {} });
  try {
    const parent = await registry.create({ host: "lab" });
    process.env.AGENT_REMOTE_CONTROL_TOKEN = registry.controlTokens.forSession(parent.meta.sessionId).token;
    await control.start();
    const live = await load("effort-hub");
    const start = (params) => live.get("session_start").execute("start", params);
    const failed = async (params) => { try { await start(params); return undefined; } catch (error) { return error.message; } };

    // The exact shape of the session that prompted all this.
    const bare = await start({ task: "prepare the dataset", model: "openai-codex/gpt-6-astra" });
    check("a model with no effort is resolved, not left to the model's own default",
      bare.details.model === "openai-codex/gpt-6-astra:high" && bare.details.effort === "high", bare.details.model);
    check("and the pin is stored canonically, so a respawn keeps that effort",
      registry.get(bare.details.sessionId)?.meta.model === "openai-codex/gpt-6-astra:high");
    check("the tool result says which effort that was",
      /gpt-6-astra:high/.test(bare.content[0].text), bare.content[0].text);

    const cheaper = await start({ task: "shuffle some files", effort: "low" });
    check("effort alone means the host's model at that effort",
      cheaper.details.model === "openai-codex/gpt-5.6-sol:low", cheaper.details.model);

    const refusal = await failed({ task: "audit the labels", effort: "xhigh" });
    check("an escalation with no reason is refused, naming the default it is above",
      /above this host's default \(high\)/.test(refusal ?? "") && /effortReason/.test(refusal ?? ""), refusal);
    const suffix = await failed({ task: "audit the labels", model: "openai-codex/gpt-6-astra:xhigh" });
    check("and the same escalation written as a :suffix is refused too",
      /effortReason/.test(suffix ?? ""), suffix);
    const conflict = await failed({ task: "x", model: "openai-codex/gpt-6-astra:low", effort: "high", effortReason: "irrelevant" });
    check("two different efforts in one call are refused rather than silently ranked",
      /name the effort once/.test(conflict ?? ""), conflict);

    const justified = await start({ task: "audit the labels", model: "openai-codex/gpt-6-astra", effort: "xhigh",
      effortReason: "a silent virial-sign error would invalidate every fit after it" });
    check("a justified escalation is allowed", justified.details.model === "openai-codex/gpt-6-astra:xhigh", justified.details.model);
    check("and the reason is kept with the session, not just in the log",
      /virial-sign/.test(registry.get(justified.details.sessionId)?.meta.effortReason ?? ""),
      registry.get(justified.details.sessionId)?.meta.effortReason);

    // An agent that has never claimed to have reasoning levels must not be
    // handed one: a pin carrying a level it cannot confirm fails verification
    // at spawn, and the child dies holding an allocation.
    const plain = await start({ task: "run the script", host: "plain", model: "test/wanted" });
    check("a host whose agent advertises no efforts keeps the bare pin",
      plain.details.model === "test/wanted" && plain.details.effort === undefined, plain.details.model);
    const noLevels = await failed({ task: "run the script", host: "plain", effort: "low" });
    check("and asking for an effort there is refused now, not discovered at spawn",
      /does not advertise reasoning levels/.test(noLevels ?? ""), noLevels);

    // The commonest delegation of all names no model, so the policy has to reach
    // it: without this it would govern every call except the usual one.
    const plainest = await start({ task: "summarise the log" });
    check("a child with no model at all still resolves to a full pin at spawn",
      (await registry.models(plainest.details.sessionId)).resolved === "openai-codex/gpt-5.6-sol:high",
      (await registry.models(plainest.details.sessionId)).resolved);

    const menu = await live.get("models_list").execute("menu", {});
    check("models_list answers for the caller's own host",
      menu.details.host === "lab" && menu.details.default === "openai-codex/gpt-5.6-sol:high", JSON.stringify(menu.details.default));
    check("ranking follows the configured ladder, not the model's name",
      menu.details.models[0].id === "openai-codex/gpt-5.6-sol" && menu.details.models[0].rank === 1
      && menu.details.models[0].isDefault === true, JSON.stringify(menu.details.models));
    check("and every model reports the efforts it offers",
      menu.details.models.every((model) => model.efforts?.includes("xhigh")), JSON.stringify(menu.details.models));
  } finally {
    await control.stop();
    await registry.shutdown();
    rmSync(stateDir, { recursive: true, force: true });
  }
}

// Rounding a DEFAULT, not a request: "medium" landing on a model that offers
// only high and xhigh must not quietly buy xhigh.
// The knob exists to bound what DELEGATION costs without touching the sessions
// the user drives themselves, so it has to beat the effort written into the
// host default — and only for agent-created sessions.
console.log("\nDELEGATION EFFORT KNOB");
{
  const stateDir = mkdtempSync(join(tmpdir(), "ar-effort-knob-"));
  const configPath = join(stateDir, "config.toml");
  writeFileSync(configPath, `[agent_control]\nenabled = true\nport = 0\ndelegation_effort = "low"\n`
    + `[hosts.lab]\nrunner = "local"\nagent = "pi"\n`
    + `[hosts.lab.agents.pi]\nmodel = "openai-codex/gpt-5.6-sol:high"\n`
    + `models = ["openai-codex/gpt-5.6-sol"]\nreasoning_levels = ["low", "medium", "high", "xhigh"]\n`);
  const config = loadConfig(configPath);
  config.stateDir = stateDir;
  const registry = new SessionRegistry(config, () => {});
  registry.openSession = async () => {};
  try {
    const parent = await registry.create({ host: "lab" });
    const child = await registry.create({ host: "lab", parentId: parent.meta.sessionId, createdBy: "agent", deferStart: true });
    check("a delegated child takes the configured delegation effort over the host default's own",
      (await registry.models(child.meta.sessionId)).resolved === "openai-codex/gpt-5.6-sol:low",
      (await registry.models(child.meta.sessionId)).resolved);
    check("the user's own sessions are left on the host default",
      (await registry.models(parent.meta.sessionId)).resolved === "openai-codex/gpt-5.6-sol:high",
      (await registry.models(parent.meta.sessionId)).resolved);
  } finally {
    await registry.shutdown();
    rmSync(stateDir, { recursive: true, force: true });
  }
}

console.log("\nEFFORT ROUNDING");
{
  const { nearestLevel } = await import("../packages/hub/dist/model-prefs.js");
  check("an offered level is taken as it is", nearestLevel("medium", ["low", "medium", "high"]) === "medium");
  check("a missing one rounds down", nearestLevel("high", ["low", "medium", "xhigh"]) === "medium",
    nearestLevel("high", ["low", "medium", "xhigh"]));
  check("and only rounds up when nothing cheaper exists",
    nearestLevel("medium", ["high", "xhigh"]) === "high", nearestLevel("medium", ["high", "xhigh"]));
  check("\"off\" is not treated as the cheap end of the ladder",
    nearestLevel("medium", ["off", "high"]) === "high", nearestLevel("medium", ["off", "high"]));
  check("no advertised levels means no level at all", nearestLevel("medium", []) === undefined);
}

console.log(`\nRESULT: ${failures === 0 ? "PASS" : `${failures} FAILURE(S)`}\n`);
process.exit(failures === 0 ? 0 : 1);
