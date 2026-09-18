// A working directory is a path, and the phone's new-session bar is not a chat.
//
// The bar that creates a session — a host select, a text input, a primary
// button — looks exactly like the message composer one screen further in, so
// the first thing a newly enrolled colleague did was type a greeting into it.
// The hub took it: session created, allocation queued, compute node waited for,
// and only there did runner.py answer "cwd does not exist: прив". On the phone
// that surfaces as "Reconnecting" on a session that retries forever, with
// nothing tying it back to the word they typed.
//
// So the check belongs at create(), where it can still be a sentence.
//
//   node test/session-cwd.mjs        (no hub, no agent, no cluster)
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionRegistry } from "../packages/hub/dist/session-registry.js";
import { builtinHostAgents } from "../packages/hub/dist/config.js";

let failures = 0;
const check = (label, ok, detail = "") => {
  console.log(`  ${ok ? "ok  " : "FAIL"} ${label}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};

const stateDir = mkdtempSync(join(tmpdir(), "ar-cwd-"));
const host = {
  name: "localdev", runner: "local", sshAlias: "", defaultCwd: "~/",
  runnerPath: "", transport: "proxyjump", jobName: "cwd-test", agent: "pi",
  agentDefs: builtinHostAgents({ agents: { pi: { command: [join(stateDir, "no-such-agent"), "--mode", "rpc"] } } }),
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

const registry = new SessionRegistry(config, () => {});

/** The rejection message, or undefined when the session was created. */
async function refuse(cwd) {
  try {
    await registry.create({ host: "localdev", cwd });
    return undefined;
  } catch (err) {
    return err.message;
  }
}
const accepts = async (cwd) => (await registry.create({ host: "localdev", cwd })).meta.cwd;

console.log("\nWHAT A NEW USER TYPES INTO THE DIRECTORY BOX");
const greeting = await refuse("прив");
check("a greeting is refused at create, not on the compute node", greeting !== undefined);
check("and the message says what the box is for", /starts with \/ or ~/.test(greeting ?? ""), greeting);
check("the offending text is quoted back", (greeting ?? "").includes("прив"), greeting);
check("an English one too", (await refuse("hello there")) !== undefined);
check("and a bare relative path, which never worked either", (await refuse("projects/thesis")) !== undefined);

console.log("\nWHAT A DIRECTORY LOOKS LIKE");
check("absolute", (await accepts("/scratch/alice")) === "/scratch/alice");
check("home", (await accepts("~")) === "~");
check("under home", (await accepts("~/work")) === "~/work");
check("surrounding whitespace is not a syntax error", (await accepts("  ~/work  ")) === "~/work");

console.log("\nLEAVING IT EMPTY — THE DOCUMENTED WAY OUT");
check("falls back to the host default", (await accepts(undefined)) === "~/");
check("as does a box with only spaces in it", (await accepts("   ")) === "~/");

console.log(`\nRESULT: ${failures ? `FAIL (${failures})` : "PASS"}`);
process.exit(failures ? 1 : 0);
