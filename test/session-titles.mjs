// Real control server and persistence, fake agents: no model calls or allocations.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import { spawn } from "node:child_process";
import { loadConfig } from "../packages/hub/dist/config.js";
import { SessionRegistry } from "../packages/hub/dist/session-registry.js";
import { createControlServer } from "../packages/hub/dist/control.js";

const dir = mkdtempSync(join(tmpdir(), "ar-titles-"));
const listener = createServer();
await new Promise(resolve => listener.listen(0, "127.0.0.1", resolve));
const port = listener.address().port;
await new Promise(resolve => listener.close(resolve));
const path = join(dir, "config.toml");
writeFileSync(path, `[agent_control]\nenabled = true\nport = ${port}\n[hosts.lab]\nrunner = "local"\n`);
const config = loadConfig(path);
config.stateDir = dir;
let registry = new SessionRegistry(config, () => {});
registry.openSession = async () => {};
registry.prompt = async () => {};
const control = createControlServer({ config, registry, log: () => {} });
const url = `http://127.0.0.1:${port}`;
const create = async options => registry.create({ host: "lab", deferStart: true, ...options });
const token = session => registry.controlTokens.forSession(session.meta.sessionId).token;
const meta = session => JSON.parse(readFileSync(join(dir, "sessions", `${session.meta.sessionId}.meta.json`), "utf8"));
const post = async (session, body, bearer = token(session)) => {
  const response = await fetch(url + "/control", { method: "POST", headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: response.status, ...await response.json() };
};
const suggest = (session, title) => post(session, { op: "session_set_title", title });
const runPython = (script, env = {}) => new Promise((resolve, reject) => {
  const child = spawn("python3", ["-c", script], { env: { ...process.env, AGENT_REMOTE_CONTROL_URL: url, ...env } });
  let stdout = "", stderr = "";
  child.stdout.on("data", chunk => stdout += chunk);
  child.stderr.on("data", chunk => stderr += chunk);
  child.on("error", reject);
  child.on("close", code => code ? reject(new Error(stderr || `python exited ${code}`)) : resolve(stdout));
});
try {
  await control.start();
  const session = await create();
  registry.nameFromFirstPrompt(session, "Could you please help me check diamond NEP training convergence?");
  assert.equal(session.meta.titleSource, "fallback");
  const before = session.summary();
  const entries = await session.replay(0);
  const hello = await post(session, { op: "session_hello", version: "2026-09-17.1" });
  assert.equal(hello.needsTitle, true);
  assert.equal((await suggest(session, "  Diamond NEP\ntraining convergence  ")).updated, true);
  assert.equal(session.meta.title, "Diamond NEP training convergence");
  assert.equal(session.meta.titleSource, "generated");
  assert.equal(meta(session).titleSource, "generated");
  assert.equal((await suggest(session, "Another name")).updated, false);
  assert.deepEqual(await session.replay(0), entries);
  for (const key of ["seq", "lastActivity", "state", "completedSeq"]) assert.equal(session.summary()[key], before[key], key);
  assert.equal((await post(session, { op: "session_hello", version: "2026-09-17.1" })).needsTitle, false);
  console.log("ok: one generated title, persisted, without transcript/activity changes");

  for (const invalid of ["", " \n ", 42, {}, null]) assert.equal((await suggest(session, invalid)).status, 400);
  const other = await create();
  assert.equal((await post(other, { op: "session_set_title", sessionId: session.meta.sessionId, title: "hijack" })).status, 400);
  assert.equal(other.meta.title, undefined);
  assert.equal((await post(other, { op: "session_set_title", title: "hijack" }, "invalid")).status, 401);

  registry.nameFromFirstPrompt(other, "Keep this exact title");
  registry.rename(other.meta.sessionId, other.meta.title); // Same text still means the user chose it.
  assert.equal(other.meta.titleSource, "user");
  assert.equal((await suggest(other, "Late suggestion")).updated, false);
  registry.rename(session.meta.sessionId, "User renamed generated title");
  assert.equal((await suggest(session, "Another late suggestion")).updated, false);
  const parentNamed = await create({ parentId: session.meta.sessionId, createdBy: "agent", title: "Parent chose this" });
  assert.equal(parentNamed.meta.titleSource, "parent");
  assert.equal((await suggest(parentNamed, "Overwrite parent")).updated, false);
  const childResponse = await post(session, { op: "session_start", task: "Check diamond training", watch: false });
  assert.equal(childResponse.status, 200);
  const child = registry.get(childResponse.sessionId);
  assert.equal(child.meta.titleSource, "fallback");
  assert.equal((await suggest(child, "Diamond training diagnostics")).updated, true);
  console.log("ok: caller scope, validation, manual rename race, and parent naming");

  const long = await create();
  assert.equal((await suggest(long, "🔬".repeat(80))).title, "🔬".repeat(59) + "…");
  registry.nameFromFirstPrompt(long, "The fallback arrives after the generated name");
  assert.equal(long.meta.titleSource, "generated");
  const archived = await create();
  const oldToken = token(archived);
  await registry.archive(archived.meta.sessionId);
  const archivedSummary = archived.summary();
  assert.equal((await post(archived, { op: "session_set_title", title: "Late title" }, oldToken)).status, 401);
  assert.deepEqual(archived.summary(), archivedSummary);

  // Use the actual extension lifecycle with the real control server.
  const pi = await create();
  process.env.AGENT_REMOTE_CONTROL_URL = url;
  process.env.AGENT_REMOTE_CONTROL_TOKEN = token(pi);
  const extension = await import("../cluster/agent-sessions-extension.js?title-test");
  const hooks = new Map(), tools = new Map();
  extension.default({ on: (name, callback) => hooks.set(name, callback), registerTool: tool => tools.set(tool.name, tool) });
  await hooks.get("session_start")();
  const naming = await hooks.get("before_agent_start")({ systemPrompt: "Original instructions" });
  assert.ok(naming.systemPrompt.startsWith("Original instructions"));
  assert.ok(naming.systemPrompt.includes("Session naming:"));
  assert.ok(!(await hooks.get("before_agent_start")({ systemPrompt: "Original" })).systemPrompt.includes("Session naming:"));
  await tools.get("session_set_title").execute("title", { title: "Проверка сходимости обучения NEP" });
  assert.equal(pi.meta.title, "Проверка сходимости обучения NEP");
  await hooks.get("session_start")();
  assert.ok(!(await hooks.get("before_agent_start")({ systemPrompt: "Original" })).systemPrompt.includes("Session naming:"));
  console.log("ok: Pi/Atom lifecycle, one hint, Unicode title, no hint after restart");

  const codex = await create();
  const shimPath = new URL("../cluster/codex-rpc-shim.py", import.meta.url).pathname;
  const script = `import importlib.util, json\nspec = importlib.util.spec_from_file_location("shim", ${JSON.stringify(shimPath)})\nmod = importlib.util.module_from_spec(spec)\nspec.loader.exec_module(mod)\nshim = object.__new__(mod.Shim)\nshim.title_checked = False\nfirst = shim.title_prompt("Check diamond NEP convergence")\nsecond = shim.title_prompt("Continue")\nprint(json.dumps([first, second]))`;
  const env = { AGENT_REMOTE_CONTROL_TOKEN: token(codex) };
  const [prompt, second] = JSON.parse(await runPython(script, env));
  assert.ok(prompt.startsWith("Check diamond NEP convergence"));
  assert.ok(prompt.includes("[agent-remote session metadata]"));
  assert.ok(!prompt.includes(token(codex)));
  assert.equal(second, "Continue");
  // Execute exactly the code supplied to the agent, with only its chosen title substituted.
  const code = prompt.split("python3 - <<'AGENT_REMOTE_TITLE'\n")[1].split("\nAGENT_REMOTE_TITLE")[0];
  const response = JSON.parse(await runPython(code.replace("YOUR CONCISE TITLE", "Diamond NEP convergence analysis"), env));
  assert.equal(response.updated, true);
  assert.equal(codex.meta.title, "Diamond NEP convergence analysis");
  assert.equal(JSON.parse(await runPython(script, env))[0], "Check diamond NEP convergence");
  assert.equal(JSON.parse(await runPython(script, { AGENT_REMOTE_CONTROL_TOKEN: "" }))[0], "Check diamond NEP convergence");
  assert.equal(JSON.parse(await runPython(script, { AGENT_REMOTE_CONTROL_TOKEN: "invalid" }))[0], "Check diamond NEP convergence");
  const cancellation = `import importlib.util\nfrom types import SimpleNamespace\nspec = importlib.util.spec_from_file_location("shim", ${JSON.stringify(shimPath)})\nmod = importlib.util.module_from_spec(spec)\nspec.loader.exec_module(mod)\nshim = mod.Shim(SimpleNamespace(thread=None, model=None, reasoning=None))\nshim.turn_active = True\ndef during_lookup(prompt):\n    shim.abort()\n    return prompt\nshim.title_prompt = during_lookup\nshim.run_turn("Stop before spawning")`;
  assert.deepEqual((await runPython(cancellation)).trim().split("\n").map(JSON.parse), [{ type: "agent_start" }, { type: "agent_end" }]);
  console.log("ok: Codex uses existing credentials, no repeated hint, missing/refused control stays inert");

  // Unknown historical provenance must not be guessed from the title's text.
  const legacy = await create({ title: "Historical manual title" });
  const persisted = meta(legacy);
  delete persisted.titleSource;
  writeFileSync(join(dir, "sessions", `${legacy.meta.sessionId}.meta.json`), JSON.stringify(persisted));
  await control.stop();
  await registry.shutdown();
  registry = new SessionRegistry(config, () => {});
  for (const saved of [session, other, parentNamed, child, pi, codex, legacy]) {
    assert.equal(registry.needsGeneratedTitle(saved.meta.sessionId), false);
    assert.equal(registry.setGeneratedTitle(saved.meta.sessionId, "Do not overwrite").updated, false);
    assert.equal(registry.get(saved.meta.sessionId).meta.title, saved.meta.title);
  }
  console.log("ok: manual, parent, generated, and legacy titles stay protected after hub restart");
} finally {
  await control.stop().catch(() => {});
  await registry.shutdown();
  rmSync(dir, { recursive: true, force: true });
}
