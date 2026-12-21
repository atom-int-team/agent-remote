// Persisted adoption metadata and non-default-agent model resolution.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionRegistry } from "../packages/hub/dist/session-registry.js";
import { builtinHostAgents } from "../packages/hub/dist/config.js";

let failures = 0;
const check = (label, ok, detail = "") => {
  console.log(`  ${ok ? "ok  " : "FAIL"} ${label}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};

const stateDir = mkdtempSync(join(tmpdir(), "ma-history-restore-"));
const sessions = join(stateDir, "sessions");
mkdirSync(sessions);
const threadId = "01a01453-f7f6-71d2-a7a1-c30f4cfff175";
const history = { kind: "codex", threadId, through: 321 };
writeFileSync(join(sessions, "restored.meta.json"), JSON.stringify({
  sessionId: "restored",
  host: "localdev",
  cwd: "/old/work",
  title: "Old work",
  createdAt: Date.now(),
  createdBy: "phone",
  depth: 0,
  agent: "codex",
  history,
  agentSessionFile: threadId,
}));
writeFileSync(join(sessions, "restored.jsonl"), "");
// Adopted before the pi history format had that name, so recorded as "atom".
writeFileSync(join(sessions, "legacy.meta.json"), JSON.stringify({
  sessionId: "legacy",
  host: "localdev",
  cwd: "/old/pi",
  title: "Older work",
  createdAt: Date.now(),
  createdBy: "phone",
  depth: 0,
  agent: "pi",
  history: { kind: "atom", agent: "pi", threadId: "/home/p/.pi/agent/sessions/old.jsonl", through: 9 },
}));
writeFileSync(join(sessions, "legacy.jsonl"), "");

const host = {
  name: "localdev", runner: "local", sshAlias: "", defaultCwd: "~/",
  runnerPath: "", transport: "proxyjump", jobName: "test", agent: "pi",
  model: "anthropic/claude-host",
  agentDefs: builtinHostAgents({
    agents: { pi: { command: ["/does/not/exist", "--mode", "rpc"] } },
    codex: "/does/not/exist",
    shim_path: "/does/not/exist",
    codex_threads_path: "/does/not/exist",
  }),
};
const config = {
  server: { bind: "127.0.0.1", port: 0 },
  llm: { proxy: false, provider: "anthropic", apiKeyEnv: "ANTHROPIC_API_KEY", proxyPort: 8787, upstream: "", model: "anthropic/claude-global" },
  supervision: { renewBeforeMinutes: 15, idleTimeoutMinutes: 120, heartbeatSeconds: 20 },
  notify: { enabled: false, webhookFormat: "json", webhookHeaders: {}, debounceSeconds: 30, maxWakeupsPerHour: 6 },
  watches: { enabled: false, minIntervalSeconds: 60, defaultIntervalSeconds: 120, maxHours: 48, maxLive: 32, maxPerSession: 8, outputBytes: 2048, failuresBeforeAlarm: 5 },
  hosts: { localdev: host },
  agentControl: { enabled: false, port: 8788, hosts: [], maxDepth: 2, maxChildren: 4, maxLive: 8, readLimit: 200, readBytes: 32768 },
  stateDir,
  configPath: join(stateDir, "config.toml"),
};

const registry = new SessionRegistry(config, () => {});
const restored = registry.list().find((s) => s.sessionId === "restored");
check("the immutable history boundary survives a hub restart", restored?.history?.through === 321, JSON.stringify(restored?.history));
check("the restored Codex thread is exposed for active-row matching", restored?.codexThreadId === threadId, restored?.codexThreadId);
const legacy = registry.list().find((s) => s.sessionId === "legacy");
check("a binding recorded under the old \"atom\" name comes back as the pi format", legacy?.history?.kind === "pi" && legacy.history.through === 9, JSON.stringify(legacy?.history));

const fresh = await registry.create({ host: "localdev", agent: "codex", createdBy: "phone" });
const models = await registry.models(fresh.meta.sessionId);
check("Codex created on a Pi host starts on its own configured default", models.resolved === "openai/gpt-5.6-terra:medium", JSON.stringify(models.resolved));
check("the default's reasoning is visible before the child starts", models.reasoning === "medium", JSON.stringify(models));
check("configured Codex choices are selectable before or during a session", models.models.some((model) => model.id === "openai/gpt-5.6-terra"), JSON.stringify(models.models));

check("both GPT-6.2 models are listed before Codex starts",
  ["openai/gpt-6.2-sol", "openai/gpt-6.2-astra"].every(id => models.models.some(model => model.id === id)));

// Exercise native Pi adoption without starting an agent or allocating a host.
const piPath = "/home/p/.pi/agent/sessions/project/saved.jsonl";
const nativeCalls = [];
registry.openSession = async () => {};
registry.runCodexTool = async (hostName, args, agent) => {
  nativeCalls.push({ hostName, args, agent });
  const thread = { threadId: piPath, name: "Saved Pi work", cwd: "/work/pi", modified: 1, bytes: 2048 };
  return args[0] === "--inspect" ? { thread, through: 2047 } : { threads: [thread], hasMore: false };
};
const pi = await registry.adoptCodex("localdev", piPath, "pi");
check("Pi history resumes its native file with the correct agent", pi.session.meta.agent === "pi" && pi.session.meta.history.kind === "pi" && pi.session.meta.history.agent === "pi");
check("Pi adoption persists a frozen history boundary", pi.session.meta.history.through === 2047);
check("Pi inspection is routed to the requested reader", nativeCalls[0]?.agent === "pi" && nativeCalls[0]?.args[1] === piPath);
const piAgain = await registry.adoptCodex("localdev", piPath, "pi");
check("continuing an already-open Pi conversation reuses its session", piAgain.existing && piAgain.session === pi.session);
const piPage = await registry.codexHistoryPage("localdev", 20, undefined, "pi");
check("Pi history rows identify their live owner and agent", piPage.threads[0].activeSessionId === pi.session.meta.sessionId && piPage.threads[0].agent === "pi");
check("a Pi native file is not exposed as a Codex thread id", !registry.list().find((session) => session.sessionId === pi.session.meta.sessionId)?.codexThreadId);

await registry.shutdown();
console.log(`\nRESULT: ${failures === 0 ? "PASS" : `${failures} FAILURE(S)`}\n`);
process.exit(failures === 0 ? 0 : 1);
