// Removing a session removes it, including from the disk.
//
// `close` is what the app calls Delete, and it used to write `closed: true`
// into the meta and stop there: gone from every client, resident on the disk
// for good. One real account had 86 such transcripts holding 1.4 GB, none of
// them reachable by anything. This pins the fix, and pins the line either side
// of it — archive must still keep everything, because archive is the
// reversible half of the pair and a session resumed from it needs its
// transcript intact.
//
//   npm run build && node test/session-delete.mjs      (no cluster, no network)
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionRegistry } from "../packages/hub/dist/session-registry.js";
import { builtinHostAgents } from "../packages/hub/dist/config.js";

let failures = 0;
const check = (label, ok, detail = "") => {
  console.log(`  ${ok ? "ok  " : "FAIL"} ${label}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const stateDir = mkdtempSync(join(tmpdir(), "ar-delete-"));
const agent = join(stateDir, "fake-agent.mjs");
writeFileSync(
  agent,
  `#!/usr/bin/env node
let buffer = "";
const emit = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let newline;
  while ((newline = buffer.indexOf("\\n")) >= 0) {
    const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
    if (!line.trim()) continue;
    const message = JSON.parse(line);
    if (message.type === "get_state") emit({ type: "response", id: message.id, success: true, data: { sessionFile: "/tmp/delete-context.jsonl" } });
    else if (message.type === "get_available_models") emit({ type: "response", id: message.id, success: true, data: { models: [] } });
  }
});
`,
);
chmodSync(agent, 0o755);

const host = {
  name: "localdev", runner: "local", sshAlias: "", defaultCwd: stateDir,
  runnerPath: "", transport: "proxyjump", jobName: "delete-test", agent: "pi",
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
const metaPath = (id) => join(stateDir, "sessions", `${id}.meta.json`);
const logPath = (id) => join(stateDir, "sessions", `${id}.jsonl`);

let registry = new SessionRegistry(config, () => {});

// ── archive keeps everything ───────────────────────────────────────────────
console.log("\narchive");
const kept = await registry.create({ host: "localdev", title: "Keep me" });
const keptId = kept.meta.sessionId;
await running(registry, keptId);
await registry.archive(keptId);
check("the transcript is still on disk", existsSync(logPath(keptId)));
check("and so is its meta", existsSync(metaPath(keptId)));
check("it is still in the roster as history", registry.list().find((s) => s.sessionId === keptId)?.state === "archived");

// ── delete removes everything ──────────────────────────────────────────────
console.log("\ndelete");
const doomed = await registry.create({ host: "localdev", title: "Delete me" });
const doomedId = doomed.meta.sessionId;
await running(registry, doomedId);
check("the transcript exists before deleting", existsSync(logPath(doomedId)));
const bytes = readFileSync(logPath(doomedId)).length;

await registry.close(doomedId);
check("the transcript is gone from the disk", !existsSync(logPath(doomedId)), `was ${bytes} B`);
check("the meta is gone too", !existsSync(metaPath(doomedId)));
check("and it has left the roster", !registry.list().some((s) => s.sessionId === doomedId));
check("the session that was only archived is untouched", existsSync(logPath(keptId)) && existsSync(metaPath(keptId)));

// ── and it stays gone ──────────────────────────────────────────────────────
console.log("\nacross a restart");
await registry.shutdown();
registry = new SessionRegistry(config, () => {});
check("the deleted session does not come back", !registry.list().some((s) => s.sessionId === doomedId));
check("the archived one does", registry.list().find((s) => s.sessionId === keptId)?.state === "archived");
check("nothing of the deleted session is left in the directory", !existsSync(logPath(doomedId)) && !existsSync(metaPath(doomedId)));

// ── a session id is not a path ─────────────────────────────────────────────
// The id is minted by the hub, but `discard` builds a filesystem path out of
// it, so the guard that keeps it from being a delete-anything primitive is
// worth holding still. A traversing id must not reach outside the directory —
// and here it should not resolve to a session at all.
console.log("\nthe id is not a path");
{
  const sentinel = join(stateDir, "sessions", "important.jsonl");
  writeFileSync(sentinel, "not a session\n");
  let refused = false;
  try {
    await registry.close("../important");
  } catch {
    refused = true;
  }
  check("a traversing id is refused", refused);
  check("and the file it aimed at survives", existsSync(sentinel));
}

await registry.shutdown();
console.log(`\n${failures ? `${failures} FAILED` : "all checks passed"}\n`);
process.exit(failures ? 1 : 0);
