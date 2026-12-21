// Nothing reaches an agent that is compacting outside a turn.
//
// The bug this exists to prevent: an agent ends its turn, emits `agent_end`,
// and only THEN compacts its context. The hub read `agent_end` as idle, a watch
// fired 0.8 s later, and the wake-up went out as a new prompt. The agent checked
// for compaction again before the running one had saved, started a second one
// over the same 267k tokens, and the prompt waited behind both for 11 minutes
// with nothing on screen but "Working…". The second compaction then crashed.
//
// Two agents, because the two Pi-family generations signal this differently:
//
//   - atom-cli 0.74 reports `isStreaming: false` while it compacts, never sends
//     `agent_settled`, and takes a prompt mid-compaction as a new turn. Only
//     holding the prompt until `compaction_end` is safe.
//   - Pi 0.85 keeps the run open (`isStreaming: true`) through post-turn work,
//     queues a steered prompt, and ends with `agent_settled`.
//
// Real registry, real runner.py, ssh-free `local` host, fake agents.
//
//   npx tsc -b packages/hub && node test/compaction-settle.mjs
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { SessionRegistry } = await import("../packages/hub/dist/session-registry.js");
const { builtinHostAgents } = await import("../packages/hub/dist/config.js");
const { projectEntries } = await import("../packages/hub/dist/projection.js");

let failures = 0;
const check = (label, ok, detail = "") => {
	console.log(`  ${ok ? "ok  " : "FAIL"} ${label}${detail ? ` — ${detail}` : ""}`);
	if (!ok) failures++;
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(predicate, label, ms = 10_000) {
	const deadline = Date.now() + ms;
	while (!predicate()) {
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
		await sleep(50);
	}
}

const dir = mkdtempSync(join(tmpdir(), "ar-compaction-"));

/**
 * A Pi-family agent that compacts after `agent_end`.
 *
 * The prompt "first" ends its turn and starts compacting; the compaction ends
 * when the test creates `release`. A prompt that arrives while it compacts is
 * what the real agents did with it: Pi 0.85 queues a steered one inside the
 * still-open run, atom-cli 0.74 starts a second compaction — recorded, so the
 * test can say it never happened.
 */
function fakeAgent(name, pi) {
	const path = join(dir, `${name}.mjs`);
	const log = join(dir, `${name}.log`);
	const release = join(dir, `${name}.release`);
	writeFileSync(
		path,
		`#!/usr/bin/env node
import { appendFileSync, existsSync, rmSync } from "node:fs";
const PI = ${pi};
const record = (entry) => appendFileSync(${JSON.stringify(log)}, JSON.stringify(entry) + "\\n");
const emit = (event) => process.stdout.write(JSON.stringify(event) + "\\n");
let runActive = false;
let compacting = false;
const queued = [];
let current = "fake/model";

function turn(text) {
  runActive = true;
  emit({ type: "agent_start" });
  emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text }] } });
  emit({ type: "agent_end" });
  if (!PI) runActive = false;
}
function settle() {
  runActive = false;
  emit({ type: "agent_settled" });
}

setInterval(() => {
  if (!compacting || !existsSync(${JSON.stringify(release)})) return;
  rmSync(${JSON.stringify(release)});
  compacting = false;
  emit({ type: "compaction_end", reason: "threshold", result: { summary: "s", tokensBefore: 1 }, aborted: false, willRetry: false });
  if (PI) {
    for (const message of queued.splice(0)) turn("steered " + message);
    settle();
  }
}, 50);

let buffer = "";
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let nl;
  while ((nl = buffer.indexOf("\\n")) >= 0) {
    const line = buffer.slice(0, nl);
    buffer = buffer.slice(nl + 1);
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.type === "get_state") {
      const [provider, id] = current.split("/");
      emit({ type: "response", id: msg.id, command: "get_state", success: true, data: {
        sessionFile: "/tmp/fake.jsonl", model: { id, provider, name: id }, thinkingLevel: "medium",
        isStreaming: PI ? runActive : false, isCompacting: compacting,
      } });
    } else if (msg.type === "get_commands") {
      emit({ type: "response", id: msg.id, success: true, data: { commands: [] } });
    } else if (msg.type === "set_model") {
      current = msg.provider + "/" + msg.modelId;
      emit({ type: "response", id: msg.id, command: "set_model", success: true, data: {} });
    } else if (msg.type === "set_thinking_level") {
      emit({ type: "response", id: msg.id, command: "set_thinking_level", success: true });
    } else if (msg.type === "prompt") {
      record({ kind: "prompt", message: msg.message, streamingBehavior: msg.streamingBehavior, compacting, at: Date.now() });
      if (compacting && PI && runActive && msg.streamingBehavior) {
        queued.push(msg.message);
        continue;
      }
      if (compacting) {
        record({ kind: "second-compaction" });
        emit({ type: "compaction_start", reason: "threshold" });
        continue;
      }
      if (msg.message === "first") {
        turn("answer");
        compacting = true;
        emit({ type: "compaction_start", reason: "threshold" });
      } else {
        turn("answer " + msg.message);
        if (PI) settle();
      }
    }
  }
});
process.stdin.on("end", () => process.exit(0));
`,
	);
	chmodSync(path, 0o755);
	const entries = () =>
		existsSync(log)
			? readFileSync(log, "utf8")
					.split("\n")
					.filter(Boolean)
					.map((line) => JSON.parse(line))
			: [];
	return { path, release: () => writeFileSync(release, ""), entries };
}

function registryFor(agentPath) {
	const host = {
		name: "localdev",
		runner: "local",
		sshAlias: "",
		defaultCwd: dir,
		runnerPath: "",
		transport: "proxyjump",
		jobName: "agent-remote-test",
		agent: "pi",
		agentDefs: builtinHostAgents({ agents: { pi: { command: [agentPath, "--mode", "rpc"] } } }),
	};
	const stateDir = mkdtempSync(join(dir, "state-"));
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
	return { registry: new SessionRegistry(config, () => {}), stateDir };
}

async function running(registry, id) {
	await until(() => {
		const s = registry.list().find((x) => x.sessionId === id);
		return s?.state === "running" && (s.detail === "agent started" || s.detail === "resumed");
	}, "the child to start", 20_000);
}

const registries = [];
try {
	const outcomes = projectEntries([
		{ type: "event", seq: 1, event: { type: "compaction_end", aborted: true } },
		{ type: "event", seq: 2, event: { type: "compaction_end", errorMessage: "Compaction provider unavailable" } },
		{ type: "event", seq: 3, event: { type: "compaction_end", result: { summary: "Shorter context" } } },
	], { maxEntries: 10, maxBytes: 4096 });
	check("agent readers see a cancelled compaction", outcomes.entries[0]?.text === "context compaction cancelled");
	check("agent readers see why compaction failed", outcomes.entries[1]?.text === "Compaction provider unavailable");
	check("successful compaction advances the cursor without an extra notice", outcomes.entries.length === 2 && outcomes.cursor === 3);

	console.log("\nATOM-CLI 0.74: COMPACTS WITH NO RUN OPEN");
	{
		const agent = fakeAgent("atom", false);
		const { registry, stateDir } = registryFor(agent.path);
		registries.push(registry);
		const id = (await registry.create({ host: "localdev", createdBy: "phone" })).meta.sessionId;
		await running(registry, id);

		await registry.prompt(id, "first");
		await until(() => agent.entries().some((e) => e.message === "first"), "the first prompt");
		await sleep(500);
		check("busy while it compacts after agent_end", registry.isBusy(id));
		check("and not reported as a streaming turn", !registry.isStreaming(id));

		const second = registry.prompt(id, "second");
		await sleep(800);
		check("a prompt sent mid-compaction is held", !agent.entries().some((e) => e.message === "second"));
		const log = readFileSync(join(stateDir, "sessions", `${id}.jsonl`), "utf8");
		check("and the transcript says why", log.includes("compacting its context; this message will be sent when it finishes"));

		agent.release();
		await second;
		// The runner's write acknowledgement can precede the agent reading it.
		await until(() => agent.entries().some((e) => e.message === "second"), "the held prompt to arrive");
		const sent = agent.entries().find((e) => e.message === "second");
		check("it goes once the compaction ends", sent !== undefined && sent.compacting === false, JSON.stringify(sent));
		check("no second compaction was started", !agent.entries().some((e) => e.kind === "second-compaction"));
		await until(() => !registry.isBusy(id), "idle after the second turn");
		check("idle again once the agent reports no run", !registry.isBusy(id));
		const { stages } = registry.timings.recent(1)[0];
		check("compaction wait is timed separately from opening the agent", stages.hold >= 500 && stages.open < stages.hold, JSON.stringify(stages));
	}

	console.log("\nPI 0.85: KEEPS THE RUN OPEN UNTIL agent_settled");
	{
		const agent = fakeAgent("pi", true);
		const { registry } = registryFor(agent.path);
		registries.push(registry);
		const id = (await registry.create({ host: "localdev", createdBy: "phone" })).meta.sessionId;
		await running(registry, id);

		await registry.prompt(id, "first");
		await until(() => registry.isStreaming(id), "get_state to report the open run");
		check("busy after agent_end while the run is still open", registry.isBusy(id));

		await registry.prompt(id, "second");
		// `prompt` resolves when the runner has written the line, not when the
		// agent has read it.
		await until(() => agent.entries().some((e) => e.message === "second"), "the second prompt");
		const sent = agent.entries().find((e) => e.message === "second");
		check("a prompt then steers the open run instead of waiting", sent?.streamingBehavior === "steer", JSON.stringify(sent));
		check("no second compaction was started", !agent.entries().some((e) => e.kind === "second-compaction"));

		agent.release();
		await until(() => !registry.isBusy(id), "agent_settled");
		check("idle once the agent settles", !registry.isBusy(id) && !registry.isStreaming(id));
	}
} catch (error) {
	check("run", false, error.message);
} finally {
	for (const registry of registries) await registry.shutdown?.();
}

console.log(`\nRESULT: ${failures ? `FAIL (${failures})` : "PASS"}`);
process.exit(failures ? 1 : 0);
