// Changing the model from the phone.
//
// The feature is two halves that must agree, and the interesting failures are
// all in the seam between them:
//
//   - the LIVE switch — `set_model` to the running child, so the conversation
//     continues on the new model instead of starting over
//   - the PIN — the same choice written down and handed to the next child as
//     `--model`, because a walltime handover spawns a fresh agent and would
//     otherwise quietly put the session back on the default model, hours later,
//     with nothing connecting the two
//
// What it checks, in order of how much each would hurt if wrong:
//
//   - a REFUSED model is not pinned. Persisting optimistically turns "that
//     model does not exist" into a child that will not start at the next
//     renewal.
//   - the picker's round trips never reach the transcript. They are `response`
//     objects on the same stdout as the answers, and the only thing separating
//     them is the `agent-remote:` id prefix (docs/protocol.md §3.2).
//   - a host default reaches a session created LATER, as a spawn argument.
//   - a model typed without its provider resolves against what the agent
//     actually offers, and an ambiguous one is refused rather than guessed.
//
// Real registry, real runner.py, real ssh-free `local` host, fake agent.
//
//   npx tsc -b packages/hub && node test/model-switch.mjs
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { SessionRegistry } = await import("../packages/hub/dist/session-registry.js");
const { splitModel, matchModel, toModelOption, isUnsupportedChatGptCodexModel, ModelPrefs } = await import("../packages/hub/dist/model-prefs.js");
const { builtinHostAgents } = await import("../packages/hub/dist/config.js");

let failures = 0;
const check = (label, ok, detail = "") => {
  console.log(`  ${ok ? "ok  " : "FAIL"} ${label}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};

const dir = mkdtempSync(join(tmpdir(), "ma-model-"));
const AGENT = join(dir, "fake-agent.mjs");
const LOG = join(dir, "agent-log.jsonl");

/**
 * An agent that satisfies docs/protocol.md §3 plus the three model commands.
 *
 * It records its own argv and every command it is sent, which is the only way
 * to check the half of this feature that happens at spawn — by the time a
 * replacement child exists, the switch that caused it is long gone.
 */
writeFileSync(
  AGENT,
  `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
const LOG = ${JSON.stringify(LOG)};
const MODELS = [
  { id: "gpt-5.5", name: "GPT-5.5", provider: "openai", contextWindow: 400000, reasoning: true, defaultReasoning: "medium", thinkingLevelMap: { xhigh: "xhigh" } },
  { id: "claude-opus-5", name: "Claude Opus 5", provider: "anthropic", contextWindow: 200000 },
  // Same id from two providers: the case where guessing would be worst.
  { id: "shared-id", name: "Shared A", provider: "openai" },
  { id: "shared-id", name: "Shared B", provider: "anthropic" },
  // Old agent releases still enumerate these even though ChatGPT auth no
  // longer accepts them. The hub, rather than this fake agent, must remove them.
  { id: "gpt-5.1", name: "GPT-5.1", provider: "openai-codex" },
  { id: "gpt-5.1-codex-max", name: "GPT-5.1 Codex Max", provider: "openai-codex" },
  { id: "gpt-5.2-codex", name: "GPT-5.2 Codex", provider: "openai-codex" },
  { id: "gpt-5.3-codex", name: "GPT-5.3 Codex", provider: "openai-codex" },
  { id: "gpt-5.4-mini", name: "GPT-5.4 Mini", provider: "openai-codex" },
  { id: "gpt-5.3-codex-spark", name: "GPT-5.3 Codex Spark", provider: "openai-codex" },
  { id: "gpt-5.5", name: "GPT-5.5", provider: "openai-codex" },
  { id: "gpt-5.6-terra", name: "GPT-5.6 Terra", provider: "openai-codex" },
];
const record = (obj) => appendFileSync(LOG, JSON.stringify(obj) + "\\n");
record({ kind: "argv", argv: process.argv.slice(2) });

// --model on the command line is the pin arriving at a fresh child.
const flag = process.argv.indexOf("--model");
let current = flag > 0 ? process.argv[flag + 1] : "openai/gpt-5.5";
let thinkingLevel = current.includes(":") ? current.split(":").pop() : "medium";
current = current.split(":")[0];

const emit = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const asModel = (id) => {
  const slash = id.indexOf("/");
  const provider = slash > 0 ? id.slice(0, slash) : "openai";
  const rest = slash > 0 ? id.slice(slash + 1) : id;
  const known = MODELS.find((m) => m.provider === provider && m.id === rest);
  return known ?? { id: rest, provider, name: rest };
};

let buf = "";
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, nl).replace(/\\r$/, "");
    buf = buf.slice(nl + 1);
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    record({ kind: "command", msg });
    if (msg.type === "get_commands") {
      emit({ type: "response", id: msg.id, success: true, data: { commands: [] } });
    } else if (msg.type === "get_state") {
      emit({ type: "response", id: msg.id, command: "get_state", success: true, data: { sessionFile: "/tmp/fake/session.jsonl", model: asModel(current), thinkingLevel } });
    } else if (msg.type === "get_session_stats") {
      emit({ type: "response", id: msg.id, success: true, data: { contextUsage: { tokens: 84000, contextWindow: 200000 } } });
    } else if (msg.type === "get_available_models") {
      emit({ type: "response", id: msg.id, command: "get_available_models", success: true, data: { models: MODELS } });
    } else if (msg.type === "set_model") {
      const found = MODELS.find((m) => m.provider === msg.provider && m.id === msg.modelId);
      if (!found) {
        emit({ type: "response", id: msg.id, command: "set_model", success: false, error: \`Model not found: \${msg.provider}/\${msg.modelId}\` });
      } else {
        current = msg.provider + "/" + msg.modelId;
        emit({ type: "response", id: msg.id, command: "set_model", success: true, data: found });
      }
    } else if (msg.type === "set_thinking_level") {
      if (msg.level === "minimal") {
        emit({ type: "response", id: msg.id, success: false, error: "test reasoning refusal" });
        continue;
      }
      thinkingLevel = msg.level === "off" ? "high" : msg.level;
      emit({ type: "response", id: msg.id, command: "set_thinking_level", success: true });
    } else if (msg.type === "prompt") {
      emit({ type: "agent_start" });
      emit({ type: "message_end", message: { role: "assistant", provider: asModel(current).provider, model: asModel(current).id, content: [{ type: "text", text: "on " + current }] } });
      emit({ type: "agent_end" });
    }
  }
});
process.stdin.on("end", () => process.exit(0));
`,
);
chmodSync(AGENT, 0o755);

const host = {
  name: "localdev",
  runner: "local",
  sshAlias: "",
  defaultCwd: dir,
  runnerPath: "",
  transport: "proxyjump",
  jobName: "agent-remote-test",
  agent: "pi",
  agentDefs: builtinHostAgents({
    agents: { pi: { command: [AGENT, "--mode", "rpc"] } },
    codex: "codex",
    shim_path: "shim.py",
    codex_threads_path: "threads.py",
  }),
};

const config = {
  server: { bind: "127.0.0.1", port: 0 },
  llm: { proxy: false, provider: "anthropic", apiKeyEnv: "ANTHROPIC_API_KEY", proxyPort: 8787, upstream: "", model: "anthropic/claude-from-config" },
  supervision: { renewBeforeMinutes: 15, idleTimeoutMinutes: 120, heartbeatSeconds: 20 },
  notify: { enabled: false, webhookFormat: "json", webhookHeaders: {}, debounceSeconds: 30, maxWakeupsPerHour: 6 },
  watches: { enabled: false, minIntervalSeconds: 60, defaultIntervalSeconds: 120, maxHours: 48, maxLive: 32, maxPerSession: 8, outputBytes: 2048, failuresBeforeAlarm: 5 },
  hosts: { localdev: host },
  agentControl: { enabled: false, port: 8788, hosts: [], maxDepth: 2, maxChildren: 4, maxLive: 8, readLimit: 200, readBytes: 32768 },
  stateDir: dir,
  configPath: join(dir, "config.toml"),
};

const commands = () =>
  existsSync(LOG)
    ? readFileSync(LOG, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l))
    : [];
const sent = () => commands().filter((e) => e.kind === "command").map((e) => e.msg);
const spawns = () => commands().filter((e) => e.kind === "argv").map((e) => e.argv);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Wait for the CHILD, not for the host.
 *
 * `running` is reported twice on the way up and the first one is the runner
 * saying it is listening — the child does not exist yet. Waiting on state alone
 * raced every model command in this file into "the agent is not running", which
 * is exactly the window the phone taps into when a session is still coming up.
 */
async function running(registry, id, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const s = registry.list().find((x) => x.sessionId === id);
    if (s?.state === "running" && (s.detail === "agent started" || s.detail === "resumed")) return s;
    if (Date.now() > deadline) throw new Error(`session never opened a child (last: ${s?.state} ${s?.detail ?? ""})`);
    await sleep(150);
  }
}

const metaOnDisk = (id) => JSON.parse(readFileSync(join(dir, "sessions", `${id}.meta.json`), "utf8"));

// ── pure: how a model string is taken apart and matched ──────────────────────

console.log("\nMODEL STRINGS");
{
  const ref = splitModel("anthropic/claude-opus-5");
  check("provider/id splits", ref?.provider === "anthropic" && ref?.modelId === "claude-opus-5" && !ref?.thinking);
  const think = splitModel("anthropic/claude-opus-5:high");
  check("a :thinking suffix is taken off the id", think?.modelId === "claude-opus-5" && think?.thinking === "high", JSON.stringify(think));
  check("a bare id has no provider to split", splitModel("gpt-5.5") === undefined);
  // A model id that contains a colon must survive: only a bare word suffix is
  // a thinking level.
  const colon = splitModel("openrouter/vendor/model:free-tier-2");
  check("a colon inside an id is not a thinking level", colon?.modelId === "vendor/model:free-tier-2", JSON.stringify(colon));

  const list = [
    toModelOption({ id: "gpt-5.5", name: "GPT-5.5", provider: "openai", reasoning: true, thinkingLevelMap: { xhigh: "xhigh" } }),
    toModelOption({ id: "claude-opus-5", name: "Claude Opus 5", provider: "anthropic" }),
    toModelOption({ id: "shared-id", name: "Shared A", provider: "openai" }),
    toModelOption({ id: "shared-id", name: "Shared B", provider: "anthropic" }),
  ];
  check("an agent's model flattens to provider/id", list[0].id === "openai/gpt-5.5");
  check("reasoning levels come from the model's own metadata", list[0].reasoningLevels.join(",") === "off,minimal,low,medium,high,xhigh", list[0].reasoningLevels.join(","));
  check("an exact id matches", matchModel("anthropic/claude-opus-5", list)?.id === "anthropic/claude-opus-5");
  check("a bare id matches one provider", matchModel("gpt-5.5", list)?.id === "openai/gpt-5.5");
  check("a display name matches", matchModel("Claude Opus 5", list)?.id === "anthropic/claude-opus-5");
  check("a bare id offered twice is refused, not guessed", matchModel("shared-id", list) === "ambiguous");
  check("something nobody offers matches nothing", matchModel("gpt-9", list) === undefined);
  check("retired ChatGPT models are identified", ["gpt-5.1", "gpt-5.1-codex-max", "gpt-5.2-codex", "gpt-5.3-codex", "gpt-5.3-codex-spark", "gpt-5.4-mini"]
    .every((id) => isUnsupportedChatGptCodexModel(`openai-codex/${id}`)));
  check("the API-key provider is not filtered", !isUnsupportedChatGptCodexModel("openai/gpt-5.1"));
  check("supported ChatGPT models remain", ["gpt-5.5", "gpt-5.6-terra"]
    .every((id) => !isUnsupportedChatGptCodexModel(`openai-codex/${id}`)));
}

console.log("\nHOST DEFAULTS");
{
  const prefs = new ModelPrefs(dir, { localdev: "pi" });
  check("no default until one is set", prefs.forHost("localdev") === undefined);
  prefs.setHost("localdev", "openai/gpt-5.5");
  prefs.setHost("localdev", "openai/gpt-codex", "codex");
  const restored = new ModelPrefs(dir, { localdev: "pi" });
  check("a default survives a hub restart", restored.forHost("localdev") === "openai/gpt-5.5");
  check("Codex and Pi defaults on one host stay isolated",
    restored.forHost("localdev", "codex") === "openai/gpt-codex" && restored.forHost("localdev", "pi") === "openai/gpt-5.5");
  prefs.setHost("localdev", undefined);
  check("clearing Pi's default leaves the Codex default intact",
    new ModelPrefs(dir, { localdev: "pi" }).forHost("localdev") === undefined
      && new ModelPrefs(dir, { localdev: "pi" }).forHost("localdev", "codex") === "openai/gpt-codex");
  prefs.setHost("localdev", undefined, "codex");

  // Simulate a choice persisted before ChatGPT retired this family. It stays
  // on disk for reversibility, but the registry must not use it to spawn.
  prefs.setHost("localdev", "openai-codex/gpt-5.1");

  const legacyDir = mkdtempSync(join(tmpdir(), "ma-model-legacy-"));
  writeFileSync(join(legacyDir, "model-prefs.json"), JSON.stringify({ hosts: { lab: "anthropic/old", site2: "openai/old" } }));
  const legacy = new ModelPrefs(legacyDir, { lab: "pi", site2: "codex" });
  check("legacy host-only defaults migrate to each host's configured agent",
    legacy.forHost("lab", "pi") === "anthropic/old"
      && legacy.forHost("lab", "codex") === undefined
      && legacy.forHost("site2", "codex") === "openai/old");
}

// ── live: through the registry, the runner and the child ─────────────────────

const registry = new SessionRegistry(config, () => {});
let exitCode = 0;
try {
  console.log("\nA LIVE SESSION");
  const session = await registry.create({ host: "localdev", createdBy: "phone" });
  const id = session.meta.sessionId;
  await running(registry, id);

  check(
    "an unpinned session starts on the configured model",
    spawns()[0]?.join(" ").includes("--model anthropic/claude-from-config"),
    spawns()[0]?.join(" "),
  );

  // The startup `get_state` probe is the only chance to learn what an unpinned
  // session came up on. Without it the phone has nothing but "default" to show
  // for a session whose child is queued or between walltime handovers.
  for (let waited = 0; waited < 40 && !registry.list().find((s) => s.sessionId === id)?.observedModel; waited++) {
    await sleep(50);
  }
  check(
    "the model the child reported is remembered, unasked",
    registry.list().find((s) => s.sessionId === id)?.observedModel === "anthropic/claude-from-config",
    registry.list().find((s) => s.sessionId === id)?.observedModel,
  );
  check("and survives a hub restart, as an observation and not a pin",
    metaOnDisk(id).observedModel === "anthropic/claude-from-config" && metaOnDisk(id).model === undefined,
    JSON.stringify({ observed: metaOnDisk(id).observedModel, pin: metaOnDisk(id).model }));

  const activityBeforeUsage = registry.list().find(s => s.sessionId === id);
  for (let i = 0; i < 40 && !registry.list().find(s => s.sessionId === id)?.contextUsage?.tokens; i++) await sleep(50);
  const usageSummary = registry.list().find(s => s.sessionId === id);
  check("context stats reach the real session roster", usageSummary.contextUsage?.tokens === 84000);
  check("context refreshes do not advance activity or transcript cursors", usageSummary.seq === activityBeforeUsage.seq && usageSummary.lastActivity === activityBeforeUsage.lastActivity);
  check("runtime context is not written into metadata", metaOnDisk(id).contextUsage === undefined);

  const info = await registry.models(id);
  const modelIds = info.models.map((m) => m.id);
  check("the picker lists what the AGENT offers, not what config says", info.models.length === 6 && info.available, JSON.stringify(modelIds));
  check("retired ChatGPT models are absent from the picker", !modelIds.some(isUnsupportedChatGptCodexModel), JSON.stringify(modelIds));
  check("current and plan-eligible ChatGPT models remain in the picker",
    ["openai-codex/gpt-5.5", "openai-codex/gpt-5.6-terra"].every((model) => modelIds.includes(model)),
    JSON.stringify(modelIds));
  check("and what it is on right now", info.current === "anthropic/claude-from-config", info.current);
  check("and its current reasoning level", info.reasoning === "medium", info.reasoning);
  check("with nothing pinned yet", info.pinned === undefined && info.resolved === "anthropic/claude-from-config");
  check("a retired saved default is ignored", info.hostDefault === undefined && !spawns()[0]?.join(" ").includes("gpt-5.1"), JSON.stringify(info));

  console.log("\nPROGRESSIVE MODEL DISCOVERY");
  const originalCatalog = registry.readModelCatalog;
  const originalRpc = registry.rpc;
  let finishCatalog, finishState;
  registry.readModelCatalog = () => new Promise(resolve => { finishCatalog = resolve; });
  registry.rpc = (sessionId, command, ...rest) => command.type === "get_state"
    ? new Promise(resolve => { finishState = resolve; })
    : originalRpc.call(registry, sessionId, command, ...rest);
  const updates = [];
  const pendingModels = registry.models(id, false, snapshot => updates.push(snapshot));
  check("cached models and reasoning are published before remote replies", updates[0]?.models.length === info.models.length && updates[0]?.reasoning === "medium" && updates[0]?.refreshing === true);
  check("catalog and state requests start together", !!finishCatalog && !!finishState);
  finishState({ data: { model: { provider: "anthropic", id: "claude-from-config" }, thinkingLevel: "high" } });
  await Promise.resolve();
  await Promise.resolve();
  check("current reasoning arrives while the catalog is still pending", updates.at(-1)?.reasoning === "high" && updates.at(-1)?.refreshing === true);
  finishCatalog({ models: info.models, catalog: { source: "live", stale: false } });
  check("the final answer completes the refresh", !(await pendingModels).refreshing);
  const reverseUpdates = [];
  const reverse = registry.models(id, false, snapshot => reverseUpdates.push(snapshot));
  finishCatalog({ models: info.models.slice(0, 2), catalog: { source: "live", stale: false } });
  await Promise.resolve();
  await Promise.resolve();
  check("catalog choices arrive while state is still pending", reverseUpdates.at(-1)?.models.length === 2);
  finishState({ data: { thinkingLevel: "medium" } });
  await reverse;
  registry.readModelCatalog = originalCatalog;
  registry.rpc = originalRpc;
  await registry.models(id);

  console.log("\nSWITCHING");
  await registry.setModel(id, "openai/gpt-5.5");
  await sleep(350);
  check("a new model cannot inherit the old context percentage", registry.list().find(s => s.sessionId === id)?.contextUsage?.state === "waiting");
  const set = sent().filter((m) => m.type === "set_model");
  check("the running child is switched", set.length === 1 && set[0].provider === "openai" && set[0].modelId === "gpt-5.5", JSON.stringify(set[0]));
  check("the choice is pinned to the session", metaOnDisk(id).model === "openai/gpt-5.5:medium");
  check("and shows on the summary the phone draws", registry.list().find((s) => s.sessionId === id)?.model === "openai/gpt-5.5:medium");
  check("the child agrees about what it is on", (await registry.models(id)).current === "openai/gpt-5.5");

  const beforeRetired = sent().filter((m) => m.type === "set_model").length;
  let retired;
  try {
    await registry.setModel(id, "openai-codex/gpt-5.1");
  } catch (err) {
    retired = err.message;
  }
  check("a retired ChatGPT model is refused before reaching the agent", /retired.*ChatGPT/i.test(retired ?? ""), retired);
  check("and is neither sent nor pinned",
    sent().filter((m) => m.type === "set_model").length === beforeRetired && metaOnDisk(id).model === "openai/gpt-5.5:medium");

  // The hub's proxy fronts ONE provider. A model from another goes out from the
  // compute node directly, on whatever credentials are there — legitimate, and
  // invisible until a turn fails with an auth error nobody can place.
  config.llm.proxy = true;
  const warned = await registry.models(id);
  check("crossing providers under the hub's proxy is called out", /key is for anthropic/.test(warned.detail ?? ""), warned.detail);
  config.llm.proxy = false;
  check("and nothing is said when the hub holds no key at all", (await registry.models(id)).detail === undefined);

  // The one that turns a typo into a session that will not restart hours later.
  let refused;
  try {
    await registry.setModel(id, "openai/gpt-9");
  } catch (err) {
    refused = err.message;
  }
  check("a model the agent refuses is reported", /not found/i.test(refused ?? ""), refused);
  check("and NOT pinned", metaOnDisk(id).model === "openai/gpt-5.5:medium");

  await registry.setModel(id, "Claude Opus 5");
  check("a model named by hand resolves against the agent's list", metaOnDisk(id).model === "anthropic/claude-opus-5:medium");

  let ambiguous;
  try {
    await registry.setModel(id, "shared-id");
  } catch (err) {
    ambiguous = err.message;
  }
  check("an ambiguous name is refused", /more than one provider/.test(ambiguous ?? ""), ambiguous);

  await registry.setModel(id, "openai/gpt-5.5:high");
  const thinking = sent().filter((m) => m.type === "set_thinking_level");
  check("a :thinking suffix becomes its own command", thinking.at(-1)?.level === "high");
  check("and stays on the pin, for the next spawn", metaOnDisk(id).model === "openai/gpt-5.5:high");

  await registry.setReasoning(id, "low");
  const reasoning = sent().filter((m) => m.type === "set_thinking_level");
  check("reasoning changes without another model switch", reasoning.at(-1)?.level === "low", JSON.stringify(reasoning));
  check("the separate reasoning choice is restart-safe", metaOnDisk(id).model === "openai/gpt-5.5:low");
  check("and get_state confirms it", (await registry.models(id)).reasoning === "low");

  console.log("\nWHAT THE USER SEES");
  const replayed = await registry.get(id).replay(0);
  const responses = replayed.filter((e) => e.type === "event" && e.event?.type === "response");
  check("none of that reached the transcript", responses.length === 0, `${responses.length} response events logged`);

  console.log("\nREASONING FAILURE AND PERSISTENCE");
  const oldPin = metaOnDisk(id).model;
  let effortRefusal;
  try { await registry.setModel(id, "openai/gpt-5.5:minimal", true); } catch (err) { effortRefusal = err.message; }
  check("a rejected effort fails the combined selection", /reasoning refusal/.test(effortRefusal ?? ""), effortRefusal);
  check("a rejected effort is never saved", metaOnDisk(id).model === oldPin);
  check("a partial legacy switch restores the original effort", (await registry.models(id)).reasoning === "low");
  let unsupported;
  try { await registry.setReasoning(id, "ultra"); } catch (err) { unsupported = err.message; }
  check("model capabilities reject unsupported effort before the agent", /does not support/.test(unsupported ?? ""));
  let clamped;
  try { await registry.setReasoning(id, "off"); } catch (err) { clamped = err.message; }
  check("silent effort coercion is detected", /did not confirm/.test(clamped ?? ""));
  check("a coerced effort is rolled back and not persisted", metaOnDisk(id).model === oldPin && (await registry.models(id)).reasoning === "low");
  const recommended = await registry.setReasoning(id, "default");
  check("Model default resolves to the advertised effort", recommended.reasoning === "medium" && recommended.pinned.endsWith(":medium"));
  await Promise.all([registry.setReasoning(id, "high"), registry.setReasoning(id, "low")]);
  check("concurrent devices serialize settings changes", (await registry.models(id)).reasoning === "low" && metaOnDisk(id).model.endsWith(":low"));
  await registry.setModel(id, "anthropic/claude-opus-5");
  check("switching models preserves reasoning in the restart pin", metaOnDisk(id).model === "anthropic/claude-opus-5:low");

  console.log("\nTHE NEXT SESSION");
  await registry.setModel(id, "anthropic/claude-opus-5", true);
  check("a host default is written where the config file is not", JSON.parse(readFileSync(join(dir, "model-prefs.json"), "utf8")).hosts.localdev["pi"] === "anthropic/claude-opus-5:low");

  const second = await registry.create({ host: "localdev", createdBy: "phone" });
  await running(registry, second.meta.sessionId);
  const secondArgv = spawns()[1]?.join(" ");
  check("a session created afterwards STARTS on it", secondArgv?.includes("--model anthropic/claude-opus-5"), secondArgv);
  check("without being pinned itself — it follows the default", metaOnDisk(second.meta.sessionId).model === undefined);

  console.log("\nA MODEL CHOSEN FOR A CHILD");
  // The gap this closes: a delegating parent could only ever start children on
  // the host default. The session this came from ran on gpt-6-astra and spawned
  // two long audits on gpt-5.6-terra, with no way to ask for anything else.
  const chosen = await registry.create({ host: "localdev", createdBy: "agent", parentId: id, model: "openai/gpt-5.5:high" });
  await running(registry, chosen.meta.sessionId);
  const chosenArgv = spawns()[2]?.join(" ");
  check("a child starts on the model it was given", chosenArgv?.includes("--model openai/gpt-5.5:high"), chosenArgv);
  check("and owns that pin, so a walltime handover keeps it", metaOnDisk(chosen.meta.sessionId).model === "openai/gpt-5.5:high");

  // Deliberate: inheriting would let one expensive selection propagate across
  // every child a session starts, four at a time, with nobody having asked.
  const defaulted = await registry.create({ host: "localdev", createdBy: "agent", parentId: chosen.meta.sessionId });
  check("a child given no model does NOT inherit its parent's", metaOnDisk(defaulted.meta.sessionId).model === undefined);
  await registry.close(defaulted.meta.sessionId);
  await registry.close(chosen.meta.sessionId);

  // Refusals happen before an allocation is asked for: the alternative is a
  // queue wait spent on a child that cannot start.
  const refuse = async (model) => {
    try {
      const bad = await registry.create({ host: "localdev", createdBy: "agent", parentId: id, model });
      await registry.close(bad.meta.sessionId);
      return undefined;
    } catch (err) { return err.message; }
  };
  const unknown = await refuse("openai/gpt-9");
  check("an unrunnable model is refused", /is not a model/.test(unknown ?? ""), unknown);
  check("and the refusal names what it could have asked for", /openai\/gpt-5\.5/.test(unknown ?? ""), unknown);
  const bareOk = await registry.create({ host: "localdev", createdBy: "agent", parentId: id, model: "gpt-5.6-terra" });
  check("a bare id resolves against what the agent offers", metaOnDisk(bareOk.meta.sessionId).model === "openai-codex/gpt-5.6-terra", metaOnDisk(bareOk.meta.sessionId).model);
  await registry.close(bareOk.meta.sessionId);
  check("an ambiguous bare id is refused, not guessed", /more than one provider/.test((await refuse("shared-id")) ?? ""));
  // Two providers serving one id is not hypothetical here: `gpt-5.5` is offered
  // by the API-key provider and the ChatGPT one, and they authenticate and bill
  // differently. Picking one silently is the worst available answer.
  check("even for an id two REAL providers serve", /more than one provider/.test((await refuse("gpt-5.5")) ?? ""));
  check("an effort the model does not support is refused", /does not support reasoning level/.test((await refuse("openai/gpt-5.5:ultra")) ?? ""));
  check("a retired ChatGPT model is refused", /retired/.test((await refuse("openai-codex/gpt-5.4")) ?? ""));

  console.log("\nOVER THE SOCKET");
  // Everything above went straight at the registry. This is the path the phone
  // uses, and it has its own failure mode: a refusal must come back TAGGED with
  // the session, or the picker cannot tell whose error it is and the message
  // lands in an unrelated transcript.
  const { attachWebSocket } = await import("../packages/hub/dist/ws-client.js");
  const { createServer } = await import("node:http");
  const { WebSocket } = await import("ws");
  const server = createServer();
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  attachWebSocket({ server, registry, presence: { attach() {}, detach() {}, drop() {} }, token: "wire-test-token", version: "test", log: () => {} });

  const ws = new WebSocket(`ws://127.0.0.1:${server.address().port}/ws`);
  const inbox = [];
  ws.on("message", (raw) => inbox.push(JSON.parse(String(raw))));
  await new Promise((r) => ws.on("open", r));
  const waitFor = async (pred, what) => {
    const deadline = Date.now() + 15000;
    for (;;) {
      const hit = inbox.find(pred);
      if (hit) return hit;
      if (Date.now() > deadline) throw new Error(`no ${what} arrived — saw ${inbox.map((m) => m.type).join(",")}`);
      await sleep(50);
    }
  };
  ws.send(JSON.stringify({ type: "auth", token: "wire-test-token" }));
  await waitFor((m) => m.type === "authed", "authed");

  ws.send(JSON.stringify({ type: "models", sessionId: id }));
  const preview = await waitFor((m) => m.type === "models" && m.refreshing, "cached models");
  check("the socket sends a usable snapshot before completion", preview.models.length === 6);
  const listed = await waitFor((m) => m.type === "models" && !m.refreshing, "models");
  check("the phone can ask what a session can run on", listed.sessionId === id && listed.models.length === 6);

  inbox.length = 0;
  ws.send(JSON.stringify({ type: "set_model", sessionId: id, model: "openai/gpt-5.5" }));
  const switched = await waitFor((m) => m.type === "models", "models after set_model");
  check("a switch confirms with the same shape", switched.pinned === "openai/gpt-5.5:low" && switched.current === "openai/gpt-5.5");
  const roster = await waitFor((m) => m.type === "sessions", "roster push");
  check("and the roster push carries the pin to every device", roster.sessions.find((x) => x.sessionId === id)?.model === "openai/gpt-5.5:low");

  inbox.length = 0;
  ws.send(JSON.stringify({ type: "set_reasoning", sessionId: id, level: "xhigh" }));
  const reasoned = await waitFor((m) => m.type === "models", "models after set_reasoning");
  check("the phone can change reasoning independently", reasoned.reasoning === "xhigh" && reasoned.pinned === "openai/gpt-5.5:xhigh", JSON.stringify(reasoned));

  inbox.length = 0;
  ws.send(JSON.stringify({ type: "set_model", sessionId: id, model: "openai/gpt-9" }));
  const err = await waitFor((m) => m.type === "error", "error");
  check("a refusal comes back tagged with the session", err.sessionId === id && /not found/i.test(err.message), JSON.stringify(err));

  ws.close();
  await new Promise((r) => server.close(r));

  await registry.close(id);
  await registry.close(second.meta.sessionId);

  console.log("\nAN AGENT WITH NATIVE DEFAULTS");
  const nativeDir = mkdtempSync(join(tmpdir(), "ma-native-default-"));
  const nativeRegistry = new SessionRegistry({ ...config, stateDir: nativeDir, llm: { ...config.llm, model: undefined } }, () => {});
  try {
    const native = await nativeRegistry.create({ host: "localdev", createdBy: "phone" });
    await running(nativeRegistry, native.meta.sessionId);
    await nativeRegistry.setModel(native.meta.sessionId, "anthropic/claude-opus-5", false);
    const defaults = JSON.parse(readFileSync(join(nativeDir, "model-prefs.json"), "utf8"));
    check("an unchecked default box preserves the agent's original default", defaults.hosts.localdev["pi"] === "openai/gpt-5.5:medium");
    await nativeRegistry.close(native.meta.sessionId);
  } finally { await nativeRegistry.shutdown(); }
} catch (err) {
  console.log(`  FAIL threw — ${err.stack}`);
  failures++;
} finally {
  await registry.shutdown();
}

if (failures) console.log(`\nspawns:\n${spawns().map((a) => `  ${a.join(" ")}`).join("\n")}`);
console.log(`\nRESULT: ${failures === 0 ? "PASS" : `FAIL (${failures})`}`);
process.exit(failures === 0 ? 0 : 1);
