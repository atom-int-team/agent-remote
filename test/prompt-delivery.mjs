// Whether a prompt actually reached the agent — and whether anyone is told.
//
// The bug this exists to prevent: `entry.link.send()` returns true as soon as
// `socket.write` does not throw, and a half-open TCP connection through a dead
// `ssh -R` tunnel accepts bytes for up to three heartbeats. The hub read that
// as delivery, logged the user's message, answered `prompt_accepted`, and the
// phone showed a question that was never asked and never answered. Continuing a
// previous session is when it bit most, because that is when the tunnel and the
// allocation are being rebuilt underneath the conversation.
//
// So `send` is now acknowledged (docs/protocol.md §2, runner protocol 2). This
// drives the REAL runner.py over its real socket and checks the four things the
// hub now depends on:
//
//   - `hello` announces 2, which is what makes the hub wait at all — against an
//     older runner it must fall back to fire-and-forget rather than time out
//     every prompt.
//   - a line that reached the child is acknowledged, and one that did not is
//     REFUSED with the same id, so the hub can fail that prompt and no other.
//   - a line held for a child still starting says so (`queued`), because "the
//     child has it" and "the child will have it if it ever starts reading" are
//     different promises.
//   - a child that dies still holding queued lines names them, instead of
//     taking them to the grave.
//
//   node test/prompt-delivery.mjs
import { spawn } from "node:child_process";
import { createConnection } from "node:net";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { builtinHostAgents } from "../packages/hub/dist/config.js";

let failures = 0;
const check = (label, ok, detail = "") => {
  console.log(`  ${ok ? "ok  " : "FAIL"} ${label}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const RUNNER = new URL("../cluster/runner.py", import.meta.url).pathname;
const dir = mkdtempSync(join(tmpdir(), "ma-delivery-"));
const seen = join(dir, "seen.jsonl");

/**
 * A stand-in agent.
 *
 * `readyAfterMs` is the whole point of the parameter list: runner.py holds the
 * hub's commands until the child answers a readiness probe, and the window
 * where it is holding them is where a prompt can be lost.
 */
function fakeAgent({ readyAfterMs = 0, exitAfterMs = 0, everRead = true } = {}) {
  const path = join(dir, `agent-${Math.random().toString(36).slice(2)}.mjs`);
  writeFileSync(
    path,
    `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
const emit = (v) => process.stdout.write(JSON.stringify(v) + "\\n");
${exitAfterMs ? `setTimeout(() => process.exit(0), ${exitAfterMs});` : ""}
${everRead
  ? `setTimeout(() => {
  let buffer = "";
  process.stdin.on("data", (chunk) => {
    buffer += chunk;
    let nl;
    while ((nl = buffer.indexOf("\\n")) >= 0) {
      const line = buffer.slice(0, nl); buffer = buffer.slice(nl + 1);
      if (!line.trim()) continue;
      const message = JSON.parse(line);
      appendFileSync(${JSON.stringify(seen)}, line + "\\n");
      if (message.type === "get_state") emit({ type: "response", id: message.id, success: true, data: { sessionFile: "/tmp/x.jsonl" } });
    }
  });
}, ${readyAfterMs});`
  : "setInterval(() => {}, 1000);"}
`,
  );
  chmodSync(path, 0o755);
  return path;
}

/** Speak the runner's JSONL protocol over its real socket. */
async function connectRunner(agentPath) {
  const port = 34000 + Math.floor(Math.random() * 2000);
  const child = spawn("python3", [RUNNER, "--port", String(port), "--agent-command", agentPath,
    "--endpoint", join(dir, `endpoint-${port}.json`), "--idle-timeout", "0"], { stdio: ["ignore", "ignore", "pipe"] });
  let log = "";
  child.stderr.on("data", (d) => (log += d));

  let socket;
  for (let i = 0; i < 100 && !socket; i++) {
    await sleep(100);
    socket = await new Promise((resolve) => {
      const s = createConnection({ host: "127.0.0.1", port }, () => resolve(s));
      s.on("error", () => resolve(undefined));
    });
  }
  if (!socket) throw new Error(`runner never listened on ${port}\n${log}`);

  const messages = [];
  let buf = "";
  socket.on("data", (d) => {
    buf += d;
    for (;;) {
      const nl = buf.indexOf("\n");
      if (nl === -1) break;
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (line.trim()) messages.push(JSON.parse(line));
    }
  });

  return {
    messages,
    log: () => log,
    send: (o) => socket.write(`${JSON.stringify(o)}\n`),
    stop: () => { socket.destroy(); child.kill("SIGKILL"); },
    until: async (label, pred, timeoutMs = 20_000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const hit = pred(messages);
        if (hit) return hit;
        await sleep(25);
      }
      throw new Error(`timed out waiting for ${label}; saw ${messages.map((m) => m.type).join(",")}\n${log}`);
    },
  };
}

const readSeen = () =>
  (existsSync(seen) ? readFileSync(seen, "utf8") : "").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));

// ── the version, and an acknowledged send ─────────────────────────────────────
console.log("\nACKNOWLEDGEMENT");
{
  const runner = await connectRunner(fakeAgent());
  runner.send({ type: "hello" });
  const hello = await runner.until("hello", (m) => m.find((x) => x.type === "hello"));
  check("the runner announces protocol 2, which is what licenses the hub to wait",
    hello.protocol >= 2, String(hello.protocol));

  runner.send({ type: "open", sessionId: "s1", cwd: dir, argv: [process.execPath, fakeAgent()] });
  await runner.until("opened", (m) => m.find((x) => x.type === "opened"));

  runner.send({ type: "send", sessionId: "s1", id: "ack-1", line: JSON.stringify({ type: "prompt", message: "hello there" }) });
  const sent = await runner.until("the ack", (m) => m.find((x) => x.type === "sent"));
  check("a line that reached the child is acknowledged", sent.id === "ack-1", JSON.stringify(sent));
  check("and says it was not held back", sent.queued === false, JSON.stringify(sent));
  check("the child really did get it",
    readSeen().some((m) => m.type === "prompt" && m.message === "hello there"), JSON.stringify(readSeen()));

  // Fire-and-forget still works: a hub older than this sends no id and must not
  // be answered with an ack it will not recognise.
  const before = runner.messages.length;
  runner.send({ type: "send", sessionId: "s1", line: JSON.stringify({ type: "prompt", message: "unacknowledged" }) });
  await sleep(400);
  check("a send with no id is answered with nothing at all",
    runner.messages.slice(before).every((m) => m.type !== "sent"), JSON.stringify(runner.messages.slice(before)));

  runner.stop();
}

// ── a refusal the hub can pin on one prompt ───────────────────────────────────
console.log("\nREFUSAL");
{
  const runner = await connectRunner(fakeAgent());
  runner.send({ type: "hello" });
  await runner.until("hello", (m) => m.find((x) => x.type === "hello"));

  runner.send({ type: "send", sessionId: "ghost", id: "ack-2", line: "{}" });
  const err = await runner.until("the refusal", (m) => m.find((x) => x.type === "error"));
  check("a send to a session the runner does not have is refused", /no such session/.test(err.message), err.message);
  // Without the id the hub can only flip the session to "reconnecting", which
  // says nothing about the message and reaches the user as a banner at most.
  check("carrying the id, so the hub fails THAT prompt and no other", err.id === "ack-2", JSON.stringify(err));

  runner.stop();
}

// ── held for a child that is still starting ───────────────────────────────────
console.log("\nHELD");
{
  const runner = await connectRunner(fakeAgent());
  runner.send({ type: "hello" });
  await runner.until("hello", (m) => m.find((x) => x.type === "hello"));

  runner.send({ type: "open", sessionId: "s2", cwd: dir, argv: [process.execPath, fakeAgent({ readyAfterMs: 2500 })] });
  await sleep(300);
  runner.send({ type: "send", sessionId: "s2", id: "ack-3", line: JSON.stringify({ type: "prompt", message: "sent while starting" }) });

  const sent = await runner.until("the ack", (m) => m.find((x) => x.type === "sent" && x.id === "ack-3"));
  check("a line held for a child that is not reading yet is still acknowledged", !!sent, JSON.stringify(sent));
  check("but marked queued, because the child does not have it yet", sent.queued === true, JSON.stringify(sent));

  await runner.until("opened", (m) => m.find((x) => x.type === "opened"));
  await sleep(300);
  check("and it is flushed once the child starts reading",
    readSeen().some((m) => m.type === "prompt" && m.message === "sent while starting"), JSON.stringify(readSeen()));

  runner.stop();
}

// ── a child that dies holding the queue ───────────────────────────────────────
console.log("\nLOST ON DEATH");
{
  const runner = await connectRunner(fakeAgent());
  runner.send({ type: "hello" });
  await runner.until("hello", (m) => m.find((x) => x.type === "hello"));

  // Never reads stdin, then exits: the shape of an agent whose allocation went
  // away mid-startup. Whatever it was holding never reached anything.
  runner.send({ type: "open", sessionId: "s3", cwd: dir, argv: [process.execPath, fakeAgent({ everRead: false, exitAfterMs: 2000 })] });
  await sleep(300);
  runner.send({ type: "send", sessionId: "s3", id: "ack-4", line: JSON.stringify({ type: "prompt", message: "doomed" }) });
  await runner.until("the queued ack", (m) => m.find((x) => x.type === "sent" && x.id === "ack-4"));

  const lost = await runner.until("the loss report",
    (m) => m.find((x) => x.type === "error" && /never reached the agent/.test(x.message ?? "")));
  check("a child that dies holding queued commands says how many", /1 command\(s\)/.test(lost.message), lost.message);
  check("against the session they belonged to", lost.sessionId === "s3", JSON.stringify(lost));

  runner.stop();
}

// ── through the hub, which is what the phone actually talks to ────────────────
//
// The ordering is the assertion. `prompt()` used to log the user's message and
// answer `prompt_accepted` immediately after handing bytes to a socket; now
// nothing downstream of the send runs until the runner confirms the child has
// it. A prompt that fails leaves no trace claiming otherwise.
console.log("\nTHROUGH THE HUB");
{
  const { SessionRegistry } = await import("../packages/hub/dist/session-registry.js");
  const stateDir = mkdtempSync(join(tmpdir(), "ma-delivery-hub-"));
  const agent = fakeAgent();
  const host = {
    name: "localdev", runner: "local", sshAlias: "", defaultCwd: stateDir,
    runnerPath: "", transport: "proxyjump", jobName: "delivery-test", agent: "pi",
    agentDefs: builtinHostAgents({ agents: { pi: { command: [agent, "--mode", "rpc"] } } }),
  };
  const registry = new SessionRegistry({
    server: { bind: "127.0.0.1", port: 0 },
    llm: { proxy: false, provider: "anthropic", apiKeyEnv: "ANTHROPIC_API_KEY", proxyPort: 8787, upstream: "" },
    supervision: { renewBeforeMinutes: 15, idleTimeoutMinutes: 120, heartbeatSeconds: 20 },
    notify: { enabled: false, webhookFormat: "json", webhookHeaders: {}, debounceSeconds: 30, maxWakeupsPerHour: 6 },
    watches: { enabled: false, minIntervalSeconds: 60, defaultIntervalSeconds: 120, maxHours: 48, maxLive: 32, maxPerSession: 8, outputBytes: 2048, failuresBeforeAlarm: 5 },
    hosts: { localdev: host },
    agentControl: { enabled: false, port: 8788, hosts: [], maxDepth: 2, maxChildren: 4, maxLive: 8, readLimit: 200, readBytes: 32768 },
    stateDir,
    configPath: join(stateDir, "config.toml"),
  }, () => {});

  const session = await registry.create({ host: "localdev", title: "Delivery" });
  const id = session.meta.sessionId;
  const deadline = Date.now() + 20_000;
  for (;;) {
    const summary = registry.list().find((s) => s.sessionId === id);
    if (summary?.state === "running") break;
    if (Date.now() > deadline) throw new Error(`session did not run: ${summary?.state} ${summary?.detail}`);
    await sleep(100);
  }

  const before = readSeen().length;
  const echo = await registry.prompt(id, "did this land", { requestId: "delivery-request" });
  check("a prompt through the hub resolves", !!echo, JSON.stringify(echo?.event));
  check("the persisted user echo carries the browser request ID", echo?.event?.requestId === "delivery-request");
  check("having logged the user's message exactly once",
    (await session.replay(0)).filter((e) => e.type === "event" && e.event?.type === "user_message").length === 1);
  // Resolved AFTER the child had it, not before: the ack is the whole point.
  check("only after the child actually received it",
    readSeen().slice(before).some((m) => m.type === "prompt" && m.message === "did this land"),
    JSON.stringify(readSeen().slice(before)));

  // A session with no live child must fail loudly rather than log a message
  // into a transcript nothing will ever answer.
  await registry.archive(id);
  let refused = "";
  try {
    await registry.prompt(id, "into the void");
  } catch (err) {
    refused = String(err.message);
  }
  check("a prompt to a session with no agent is refused", !!refused, refused);
  check("and leaves no user message behind claiming it was sent",
    (await session.replay(0)).filter((e) => e.type === "event" && e.event?.type === "user_message").length === 1);

  await registry.close(id);
  await registry.shutdown();
}

console.log(`\nRESULT: ${failures === 0 ? "PASS" : `${failures} FAILURE(S)`}\n`);
process.exit(failures === 0 ? 0 : 1);
