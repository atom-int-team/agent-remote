// Exercise the extension in a real Pi process, with isolated fake auth
// and a fake discovery helper. No LLM request or real credentials are used.
//
//   MA_PI_BINARY=/path/to/pi node test/model-catalog-pi.mjs
//
// A Pi-family build resolves its config directory from its own env var, so name
// that too when the build is not Pi itself:
//
//   MA_PI_BINARY=atom-cli MA_PI_AGENT_DIR_ENV=ATOM_CLI_CODING_AGENT_DIR \
//     node test/model-catalog-pi.mjs
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const dir = mkdtempSync(join(tmpdir(), "pi-catalog-"));
const helper = join(dir, "catalog.py");
const fixture = { models: [{ id: "gpt-6.2-astra", name: "GPT-6.2 Astra", contextWindow: 272000, input: ["text", "image"], reasoningLevels: ["low", "medium", "high", "xhigh", "max", "ultra"], defaultReasoning: "medium", reasoningDescriptions: { medium: "Balanced" } }], catalog: { source: "live", fetchedAt: Date.now(), stale: false } };
// print JSON text, not Python's dictionary representation.
writeFileSync(helper, `print(${JSON.stringify(JSON.stringify(fixture))})\n`);
// OAuth-shaped, because that is the only sign-in Pi counts for openai-codex: an
// API key there leaves every model registered but none available. Unsigned and
// unexpired, so nothing is refreshed and nothing leaves the machine.
const b64 = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
const access = `${b64({ alg: "none", typ: "JWT" })}.${b64({ exp: Math.floor(Date.now() / 1000) + 3600, "https://api.openai.com/auth": { chatgpt_account_id: "test-account" } })}.test`;
writeFileSync(join(dir, "auth.json"), JSON.stringify({ "openai-codex": { type: "oauth", access, refresh: "test-only-no-network", expires: Date.now() + 3600_000, accountId: "test-account" } }));
const child = spawn(process.env.MA_PI_BINARY ?? "pi", ["--mode", "rpc", "--no-session", "--no-extensions", "--no-skills", "--model", "openai-codex/gpt-5.5", "-e", fileURLToPath(new URL("../cluster/model-catalog-extension.js", import.meta.url))], {
  cwd: dir, env: { ...process.env, [process.env.MA_PI_AGENT_DIR_ENV ?? "PI_CODING_AGENT_DIR"]: dir, AGENT_REMOTE_HOST: "test", AGENT_REMOTE_MODEL_CATALOG: helper }, stdio: ["pipe", "pipe", "pipe"],
});
const messages = [];
const closed = new Promise((resolve) => child.once("close", resolve));
let buffer = "", stderr = "", stdout = "";
child.stderr.on("data", (chunk) => { stderr += chunk; });
child.stdout.on("data", (chunk) => {
  stdout += chunk;
  buffer += chunk;
  for (;;) {
    const end = buffer.indexOf("\n");
    if (end < 0) break;
    const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
    try { messages.push(JSON.parse(line)); } catch {}
  }
});
let sequence = 0;
async function request(type, data = {}) {
  const id = `agent-remote:catalog-test:${++sequence}`;
  child.stdin.write(JSON.stringify(type === "extension" ? { type: "prompt", id, message: `/agent-remote-models ${JSON.stringify({ ...data, id })}` } : { type, ...data, id }) + "\n");
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`pi exited: ${stderr} ${stdout.slice(-2000)}`);
    assert.ok(!messages.some((m) => m.type === "agent_start"), "catalog commands must never start an LLM turn");
    const response = messages.find((m) => m.id === id);
    if (response) return response;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Timed out: ${type}; ${stderr}; ${JSON.stringify(messages).slice(-1000)}`);
}
try {
  const commands = await request("get_commands");
  assert.ok(commands.data.commands.some((command) => command.name === "agent-remote-models" && command.source === "extension"));
  const listed = await request("extension", { action: "list", refresh: true });
  assert.equal(listed.success, true, JSON.stringify(listed));
  const astra = listed.data.models.find((model) => model.id === "gpt-6.2-astra");
  assert.ok(astra, JSON.stringify(listed));
  assert.deepEqual(astra.reasoningLevels, ["low", "medium", "high", "xhigh"]);
  assert.equal(astra.defaultReasoning, "medium");
  assert.equal(astra.thinkingLevelMap.off, null);
  const selected = await request("extension", { action: "select", provider: "openai-codex", modelId: "gpt-6.2-astra", reasoning: "high" });
  assert.equal(selected.success, true, JSON.stringify(selected));
  const state = (await request("get_state")).data;
  assert.equal(state.model.id, "gpt-6.2-astra");
  assert.equal(state.thinkingLevel, "high");
  assert.equal(state.model.contextWindow, 272000);
  fixture.models[0].contextWindow = 335000;
  writeFileSync(helper, `print(${JSON.stringify(JSON.stringify(fixture))})\n`);
  const refreshed = await request("extension", { action: "list", refresh: true });
  assert.equal(refreshed.data.contextWindowUpdated, true);
  assert.equal((await request("get_session_stats")).data.contextUsage.contextWindow, 335000);
  assert.equal(refreshed.data.models.filter((m) => m.id === "gpt-6.2-astra").length, 1);
  assert.equal((await request("get_state")).data.thinkingLevel, "high");
  assert.ok(!messages.some((m) => m.type === "message_start" || m.type === "agent_start"));
  console.log("PASS real Pi catalog refresh, capability filtering, selection, and no LLM turn");
} finally {
  child.kill("SIGTERM");
  await closed;
}
