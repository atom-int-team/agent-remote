// A hub transcript can become dormant without being deleted, survive a hub
// restart that way, and explicitly resume its agent-side context later.
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionRegistry } from "../packages/hub/dist/session-registry.js";
import { SessionLog } from "../packages/hub/dist/session-log.js";
import { builtinHostAgents } from "../packages/hub/dist/config.js";

let failures = 0;
const check = (label, ok, detail = "") => {
  console.log(`  ${ok ? "ok  " : "FAIL"} ${label}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const stateDir = mkdtempSync(join(tmpdir(), "ma-archive-"));
const agent = join(stateDir, "fake-agent.mjs");
const argvLog = join(stateDir, "argv.jsonl");
writeFileSync(
  agent,
  `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(argvLog)}, JSON.stringify(process.argv.slice(2)) + "\\n");
let buffer = "";
const emit = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let newline;
  while ((newline = buffer.indexOf("\\n")) >= 0) {
    const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
    if (!line.trim()) continue;
    const message = JSON.parse(line);
    if (message.type === "get_state") emit({ type: "response", id: message.id, success: true, data: { sessionFile: "/tmp/archive-context.jsonl" } });
    else if (message.type === "get_available_models") emit({ type: "response", id: message.id, success: true, data: { models: [] } });
    else if (message.type === "prompt") {
      emit({ type: "agent_start" });
      emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "done" }] } });
      emit({ type: "agent_end" });
    }
  }
});
`,
);
chmodSync(agent, 0o755);

const host = {
  name: "localdev", runner: "local", sshAlias: "", defaultCwd: stateDir,
  runnerPath: "", transport: "proxyjump", jobName: "archive-test", agent: "pi",
  agentDefs: builtinHostAgents({ agents: { pi: { command: [agent, "--mode", "rpc"] } } }),
};
const config = {
  server: { bind: "127.0.0.1", port: 0 },
  llm: { proxy: false, provider: "anthropic", apiKeyEnv: "ANTHROPIC_API_KEY", proxyPort: 8787, upstream: "" },
  supervision: { renewBeforeMinutes: 15, idleTimeoutMinutes: 120, heartbeatSeconds: 20 },
  notify: { enabled: false, webhookFormat: "json", webhookHeaders: {}, debounceSeconds: 30, maxWakeupsPerHour: 6 },
  watches: { enabled: false, minIntervalSeconds: 60, defaultIntervalSeconds: 120, maxHours: 48, maxLive: 32, maxPerSession: 8, outputBytes: 2048, failuresBeforeAlarm: 5 },
  hosts: { localdev: host },
  agentControl: { enabled: false, port: 8788, hosts: [], maxDepth: 2, maxChildren: 4, maxLive: 8, readLimit: 200, readBytes: 32768 },
  stateDir,
  configPath: join(stateDir, "config.toml"),
};

const running = async (registry, id) => {
  const deadline = Date.now() + 20_000;
  for (;;) {
    const summary = registry.list().find((session) => session.sessionId === id);
    if (summary?.state === "running" && ["agent started", "resumed"].includes(summary.detail)) return;
    if (Date.now() > deadline) throw new Error(`session did not run: ${summary?.state} ${summary?.detail}`);
    await sleep(100);
  }
};
const meta = (id) => JSON.parse(readFileSync(join(stateDir, "sessions", `${id}.meta.json`), "utf8"));
const spawns = () => existsSync(argvLog) ? readFileSync(argvLog, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse) : [];

let registry = new SessionRegistry(config, () => {});
const session = await registry.create({ host: "localdev", title: "Keep this context" });
const id = session.meta.sessionId;
await running(registry, id);
for (let i = 0; i < 50 && meta(id).agentSessionFile !== "/tmp/archive-context.jsonl"; i++) await sleep(50);

const answering = registry.prompt(id, "do one turn");
check("a delivered prompt appears busy in the roster", registry.list().find((item) => item.sessionId === id)?.busy === true);
await answering;
for (let i = 0; i < 100 && !registry.list().find((item) => item.sessionId === id)?.completedSeq; i++) await sleep(20);
const completedSeq = registry.list().find((item) => item.sessionId === id)?.completedSeq;
check("agent_end leaves a durable completion cursor", Number.isSafeInteger(completedSeq) && completedSeq > 0, String(completedSeq));
// Busy lasts one `get_state` past `agent_end`: the hub asks whether the agent is
// still compacting or retrying before it calls the session idle.
for (let i = 0; i < 100 && registry.list().find((item) => item.sessionId === id)?.busy !== false; i++) await sleep(20);
check("and clears the roster's working state", registry.list().find((item) => item.sessionId === id)?.busy === false);
check("the completion cursor is persisted", meta(id).completedSeq === completedSeq, JSON.stringify(meta(id)));

registry.rename(id, "  Renamed durable session  ");
check("rename updates the roster", registry.list().find((item) => item.sessionId === id)?.title === "Renamed durable session");
check("rename is persisted", meta(id).title === "Renamed durable session", JSON.stringify(meta(id)));

await registry.archive(id);
check("archive keeps the session in the roster", registry.list().some((item) => item.sessionId === id));
check("archive makes it history-only", registry.list().find((item) => item.sessionId === id)?.state === "archived");
check("archive is persisted", meta(id).archived === true, JSON.stringify(meta(id)));
await registry.ensureAttached(id);
await sleep(300);
check("opening archived history does not respawn an agent", spawns().length === 1, JSON.stringify(spawns()));

await registry.shutdown();
registry = new SessionRegistry(config, () => {});
check("archived state survives a hub restart", registry.list().find((item) => item.sessionId === id)?.state === "archived");
check("the completion cursor survives with it", registry.list().find((item) => item.sessionId === id)?.completedSeq === completedSeq);
check("the renamed title survives with it", registry.list().find((item) => item.sessionId === id)?.title === "Renamed durable session");

registry.get(id).lastEvent = Date.now() - 25 * 3600_000;
const resumedAt = Date.now();
await registry.resume(id);
await running(registry, id);
check("explicit resume grants a fresh activity window", registry.get(id).lastEvent >= resumedAt);
check("the resume activity survives a restart", new SessionLog(join(stateDir, "sessions"), registry.get(id).meta).lastEvent >= resumedAt);
check("resume clears the persisted archive marker", meta(id).archived === false, JSON.stringify(meta(id)));
check("resume reuses the recorded agent context", spawns().at(-1)?.includes("/tmp/archive-context.jsonl"), JSON.stringify(spawns().at(-1)));

await registry.close(id);
await registry.shutdown();
console.log(`\nRESULT: ${failures === 0 ? "PASS" : `${failures} FAILURE(S)`}\n`);
process.exit(failures === 0 ? 0 : 1);
