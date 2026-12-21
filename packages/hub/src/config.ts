/**
 * Config loading and validation.
 *
 * Two rules this file exists to enforce:
 *  - The SSH config is the host registry. We take an alias and nothing else —
 *    no hostname, port, key path or ProxyJump chain. OpenSSH resolves those.
 *  - There is no way to end up running without auth. See auth.ts.
 */

import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { parse as parseToml } from "smol-toml";
import {
	type AgentDefinition,
	type AgentOverride,
	builtinAgents,
	mergeAgent,
	parseAgentTable,
} from "./agents.js";
import { isReasoningLevel } from "./model-prefs.js";
import { DEFAULT_AGENT, type AgentName, type ReasoningLevel } from "./protocol.js";
import { discoverHubPi, type HubPi } from "./shared-pi.js";

export type RunnerMode = "local" | "login" | "slurm" | "mcodex";

/**
 * How the hub reaches a runner on a compute node.
 *
 * "proxyjump" — `ssh -J <login> <user>@<node>`. Simplest, and what most Slurm
 *               sites permit (pam_slurm_adopt).
 * "reverse"   — the job dials OUT: the allocation opens `ssh -R` back to the
 *               login node and the hub forwards to that login-node port. The
 *               answer where compute nodes accept no inbound connection at all
 *               — on `site-b` their sshd rejects the very key the login node
 *               accepts, and firewalld drops every other port.
 */
export type SlurmTransport = "proxyjump" | "reverse";

export interface HostConfig {
 mcodexNodes?: string[];
 mcodexLoginHost?: string;
 mcodexNewSessions?:boolean;
 /** Development gate until the installed daemon passes handoff acceptance. */
 mcodexHandoff?: boolean;
 mcodexPython?:string;
 mcodexNode?: string;
 mcodexEnsurePath?: string;
 publicHost?: string;
	/** This host uses personal provider credentials rather than the hub proxy. */
	ownCredentials?: boolean;
	name: string;
	runner: RunnerMode;
	/** Alias in ~/.ssh/config. Unused for runner="local". */
	sshAlias: string;
	/**
	 * Cluster-side username. Auto-detected via `ssh <alias> echo $USER` when
	 * absent — needed because compute nodes are not in ~/.ssh/config and OpenSSH
	 * would otherwise use the local username for the ProxyJump's final hop.
	 */
	sshUser?: string;
	defaultCwd: string;
	/** Path to runner.py on the cluster. Written by scripts/deploy-cluster.sh. */
	runnerPath: string;
	model?: string;
	/**
	 * The DEFAULT agent for sessions on this host — a key of `agentDefs`.
	 *
	 * Overridable per session (`CreateOptions.agent`), which is what lets one
	 * allocation carry children of different agents.
	 */
	agent: AgentName;
	/**
	 * Every agent this host can run, fully resolved.
	 *
	 * Global `[agents.<name>]` merged with this host's own
	 * `[hosts.<h>.agents.<name>]`, so nothing downstream has to know that two
	 * layers existed. Resolved at load rather than at spawn because a typo in a
	 * binary path should stop the hub starting, not surface as a dead session
	 * twenty minutes into a queue wait.
	 */
	agentDefs: Record<string, AgentDefinition>;
	// Slurm-only
	transport: SlurmTransport;
	/**
	 * Host the compute node dials back to for transport="reverse", as the
	 * COMPUTE NODE resolves it. Defaults to the login node's own `hostname -f`.
	 */
	relayHost?: string;
	/** Cluster-side key for that hop. It is a key on the cluster, not on the hub. */
	relayIdentity?: string;
	partition?: string;
	cpus?: number;
	mem?: string;
	walltime?: string;
	account?: string;
	sbatchExtra?: string[];
	jobName: string;
}

/**
 * Letting a session start and drive other sessions — docs/agent-control-plane.md.
 *
 * Off by default, and deliberately so: enabling it opens a second front door
 * onto the session registry, and on a shared compute node the forward that
 * carries it lands on a loopback port other jobs can see.
 */
export interface AgentControlConfig {
	enabled: boolean;
	/** Loopback port on the hub. Never bound to anything but 127.0.0.1. */
	port: number;
	/** Hosts a session may be started on. Empty means every configured host. */
	hosts: string[];
	/** 0 = phone-created only; a child at max_depth may not start another. */
	maxDepth: number;
	/** Live children one session may have at once. */
	maxChildren: number;
	/** Live agent-created sessions across the whole hub. */
	maxLive: number;
	/**
	 * Reasoning effort a delegated child starts on when nobody names one.
	 *
	 * Without this, "no effort given" means "whatever the model defaults to",
	 * and for a model whose own default is its top rung that is the most
	 * expensive setting on the hub, chosen by nobody. A parent that asked for
	 * `openai-codex/gpt-6-astra` and got xhigh had not decided to spend that —
	 * it had decided nothing at all.
	 *
	 * Unset falls back to the effort on the host's configured model, then to
	 * `medium`. An explicit `effort` always wins over this.
	 */
	delegationEffort?: ReasoningLevel;
	/** Projected entries one `session_read` may return. */
	readLimit: number;
	/**
	 * Bytes one `session_read` may return.
	 *
	 * Capping entries alone is not enough — a single tool result can be a
	 * megabyte, and the whole point of the projection is not to detonate the
	 * caller's context window.
	 */
	readBytes: number;
}

/**
 * Telling you something happened when you are not looking at it —
 * docs/notifications.md.
 *
 * A **notification** is one delivery of one answer to one sink. It is kept
 * apart from the **watch** that asked the question (see `WatchConfig`) so that
 * new things to watch never touch delivery, and new places to deliver never
 * touch watching.
 *
 * Off by default. A notification system nobody asked for is a notification
 * system that gets muted, and the policy knobs below are as much the design as
 * the plumbing is — see "Policy" in docs/notifications.md.
 */
export interface NotifyConfig {
	enabled: boolean;
	/**
	 * Where a `phone` notification goes.
	 *
	 * Web Push is phase 3 and needs VAPID keys, a service worker and a PWA the
	 * user has added to their home screen. A URL is twenty lines and reaches
	 * ntfy, a Telegram bot or a laptop, so it is the sink that exists first.
	 * Absent means session sinks still work and nothing else does.
	 */
	webhookUrl?: string;
	/**
	 * "json" posts the whole notification as an object; "text" posts just the
	 * body, with the title in a `Title` header — which is exactly ntfy's shape.
	 */
	webhookFormat: "json" | "text";
	/** Extra headers, for whatever the far end authenticates with. */
	webhookHeaders: Record<string, string>;
	/**
	 * Quiet after a turn ends before it counts as "waiting for you".
	 *
	 * A turn that pauses between tool calls must not buzz a pocket, and the
	 * agent goes briefly idle between them.
	 */
	debounceSeconds: number;
	/**
	 * Local hours during which nothing is delivered to a webhook, as
	 * [from, to). Wraps past midnight. Session sinks ignore it — an agent is not
	 * asleep, and the whole point of waking one is that you are.
	 */
	quietHours?: { from: number; to: number };
	/**
	 * Wake-ups one session may be given per hour.
	 *
	 * A watch that wakes an agent that creates a watch is a loop with a token
	 * bill attached, and it is the one failure mode here that costs real money.
	 */
	maxWakeupsPerHour: number;
	/**
	 * Web Push to paired devices — phase 3 of docs/notifications.md.
	 *
	 * On by default, because the cost of being ready is one key pair generated
	 * once and nothing else until a device actually subscribes. A `phone` sink
	 * prefers a subscribed device and falls back to `webhook_url`.
	 */
	webPush: boolean;
	/**
	 * VAPID `sub` — how a push service reaches whoever runs this hub if it
	 * misbehaves. RFC 8292 §2.1 requires a `mailto:` or `https:` URI, and Apple
	 * rejects anything else, so this defaults to `server.public_url` rather than
	 * to a friendly string that would fail at the first delivery.
	 */
	vapidSubject?: string;
}

/**
 * Persistent questions the hub asks on your behalf — docs/notifications.md.
 *
 * The hub watches rather than a spawned agent because the unit of work is one
 * `squeue`, not a full LLM turn: it costs no tokens, survives walltime and a
 * hub restart, occupies no allocation, and cannot be wrong about what it read.
 */
export interface WatchConfig {
	enabled: boolean;
	/**
	 * Floor on any watch's poll interval.
	 *
	 * A `command` watch is a shell on a login node. The floor, the jitter and
	 * the backoff below are what stop a badly specified one from becoming a
	 * hammering loop that gets the account noticed.
	 */
	minIntervalSeconds: number;
	defaultIntervalSeconds: number;
	/** A watch older than this expires whether it fired or not. */
	maxHours: number;
	/** Live watches hub-wide, and per creating session. */
	maxLive: number;
	maxPerSession: number;
	/** Bytes of a `command` watch's output to keep and report. */
	outputBytes: number;
	/**
	 * Consecutive poll failures before the watch says so.
	 *
	 * A watch that has been failing for an hour looks exactly like a watch with
	 * nothing to report, and that is the risk with the most evidence behind it
	 * in this repo — see docs/notifications.md.
	 */
	failuresBeforeAlarm: number;
}

export interface Config {
	server: {
		bind: string;
		port: number;
		token?: string;
		/**
		 * PEM paths. When both are set the hub serves HTTPS itself, so no nginx
		 * or other terminator is needed in front of it.
		 */
		tlsCert?: string;
		tlsKey?: string;
		/**
		 * Origin a phone reaches this hub at, when that is not the address the
		 * hub itself binds. Behind a terminating proxy the two differ in every
		 * component — scheme, host and port — so the pairing URL cannot be
		 * derived from the listener, and a QR built from it points nowhere.
		 * Affects the printed pairing URL only; nothing is bound or dialled.
		 */
		publicUrl?: string;
	};
	llm: {
		/**
		 * Whether the hub proxies model traffic and injects the key.
		 *
		 * Turn it off when the agent already has its own working credentials on
		 * the cluster (an OAuth subscription, a site proxy, a wrapper script). The
		 * hub then injects nothing and stays out of the way.
		 */
		proxy: boolean;
		provider: string;
		apiKeyEnv: string;
		proxyPort: number;
		upstream: string;
		model?: string;
	};
	supervision: {
		renewBeforeMinutes: number;
		idleTimeoutMinutes: number;
		/** How long after the last activity a host still counts as in use. */
		idleGraceMinutes: number;
		/** Archive inactive conversations after this many hours; zero disables it. */
		autoArchiveHours: number;
		heartbeatSeconds: number;
	};
	/**
	 * Agents any host may run — the built-ins, plus whatever `[agents.<name>]`
	 * declares. Hosts carry their own resolved copies; this is what a host with
	 * no overrides of its own inherits.
	 */
	agents: Record<string, AgentDefinition>;
	hosts: Record<string, HostConfig>;
	agentControl: AgentControlConfig;
	notify: NotifyConfig;
	watches: WatchConfig;
	/** ~/.agent-remote — token, session logs, state. */
	stateDir: string;
	configPath: string;
	/** Pi installed on this machine, found through its manifest. Authentication is per Unix user. */
	hubPi?: HubPi;
	hubPiEnabled?: boolean;
	/** Why a manifest was present but not used, for the startup log. */
	hubPiError?: string;
	/**
	 * Host/agent pairs that run `hubPi` with this user's own credentials: the
	 * pairs whose sign-in the hub can check before it starts a chat.
	 */
	hubPiHosts?: Array<{ host: string; agent: string }>;
}

/**
 * Token, session logs and runner state.
 *
 * Overridable so a test or a second instance can run without colliding with the
 * user's real state.
 */
export const DEFAULT_STATE_DIR = process.env.AGENT_REMOTE_STATE_DIR
	? resolve(process.env.AGENT_REMOTE_STATE_DIR)
	: join(homedir(), ".agent-remote");
export const DEFAULT_CONFIG_PATH = join(DEFAULT_STATE_DIR, "config.toml");

class ConfigError extends Error {}

function asRecord(value: unknown, where: string): Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new ConfigError(`[${where}] must be a table`);
	}
	return value as Record<string, unknown>;
}

function str(table: Record<string, unknown>, key: string, where: string, fallback?: string): string {
	const v = table[key];
	if (v === undefined) {
		if (fallback !== undefined) return fallback;
		throw new ConfigError(`[${where}] is missing required key "${key}"`);
	}
	if (typeof v !== "string") throw new ConfigError(`[${where}] "${key}" must be a string`);
	return v;
}

function num(table: Record<string, unknown>, key: string, where: string, fallback: number): number {
	const v = table[key];
	if (v === undefined) return fallback;
	if (typeof v !== "number" || !Number.isFinite(v)) {
		throw new ConfigError(`[${where}] "${key}" must be a number`);
	}
	return v;
}

/** `~/x` → `$HOME/x`. Config files are hand-written; tildes are expected. */
function expandHome(p: string): string {
	return p.startsWith("~/") ? join(homedir(), p.slice(2)) : p;
}

/** Whether an agent command starts this Pi: its launcher, or a file inside its package. */
function runsHubPi(program: string, pi: HubPi): boolean {
	const path = expandHome(program);
	if (!isAbsolute(path)) return false;
	try {
		const real = realpathSync(path);
		return real === realpathSync(pi.launcher) || real.startsWith(`${pi.packageRoot}/`);
	} catch {
		return false;
	}
}

function bool(table: Record<string, unknown>, key: string, where: string, fallback?: boolean): boolean {
	const v = table[key];
	if (v === undefined && fallback !== undefined) return fallback;
	if (typeof v !== "boolean") throw new ConfigError(`[${where}] "${key}" must be true or false`);
	return v;
}

/**
 * A reasoning effort named in config, refused by name rather than ignored.
 *
 * A typo here is silent in the worst way: the hub would fall back to a default
 * the user thought they had overridden, and the bill would be the only clue.
 */
function reasoningLevel(table: Record<string, unknown>, key: string, where: string): ReasoningLevel | undefined {
	const v = table[key];
	if (v === undefined) return undefined;
	if (!isReasoningLevel(v)) {
		throw new ConfigError(`[${where}] "${key}" must be one of: off, minimal, low, medium, high, xhigh, max, ultra`);
	}
	return v;
}

function strArray(table: Record<string, unknown>, key: string, where: string): string[] | undefined {
	const v = table[key];
	if (v === undefined) return undefined;
	if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) {
		throw new ConfigError(`[${where}] "${key}" must be an array of strings`);
	}
	return v as string[];
}

function strMap(table: Record<string, unknown>, key: string, where: string): Record<string, string> {
	const v = table[key];
	if (v === undefined) return {};
	const t = asRecord(v, `${where}.${key}`);
	for (const [k, value] of Object.entries(t)) {
		if (typeof value !== "string") throw new ConfigError(`[${where}] "${key}.${k}" must be a string`);
	}
	return t as Record<string, string>;
}

/**
 * `quiet_hours = [23, 8]` — 23:00 until 08:00 local, wrapping past midnight.
 *
 * A pair rather than two keys because the two are meaningless apart: half a
 * range configured is a range nobody can predict.
 */
function quietHours(table: Record<string, unknown>, where: string): { from: number; to: number } | undefined {
	const v = table.quiet_hours;
	if (v === undefined) return undefined;
	if (!Array.isArray(v) || v.length !== 2 || v.some((h) => typeof h !== "number" || !Number.isInteger(h) || h < 0 || h > 23)) {
		throw new ConfigError(`[${where}] quiet_hours must be two whole hours 0-23, e.g. [23, 8]`);
	}
	const [from, to] = v as [number, number];
	if (from === to) throw new ConfigError(`[${where}] quiet_hours [${from}, ${to}] is an empty range — omit the key instead`);
	return { from, to };
}

/** Slurm wants HH:MM:SS or D-HH:MM:SS. A typo here costs a queue round trip. */
function validateWalltime(value: string, where: string): string {
	if (!/^(\d+-)?\d{1,2}:\d{2}:\d{2}$/.test(value)) {
		throw new ConfigError(`[${where}] walltime "${value}" is not Slurm format (HH:MM:SS or D-HH:MM:SS)`);
	}
	return value;
}

/** A declared agent starts from nothing; `command` is then required. */
function emptyAgent(name: string): AgentDefinition {
	return { name, command: [], modelArgs: [], resumeArgs: [], systemPromptArgs: [], models: [] };
}

/**
 * Legacy per-host agent keys, and what they mean now.
 *
 * `atom_cli`, `codex`, `shim_path`, `sandbox`, `codex_model`, `codex_models` and
 * `codex_threads_path` predate `[agents]`. They are per-HOST — the same binary
 * lives in different places on different clusters — which is why the generalised
 * form needs `[hosts.<h>.agents.<name>]` as well as a global table, and why
 * these keep working rather than being deprecated into a migration chore.
 *
 * They are refused when the same agent is also declared globally, because at
 * that point which one wins is a guess, and guessing about a binary path shows
 * up as a dead session rather than an error. `atom_cli` is the exception, and
 * the inverse: it named the binary of a built-in that no longer exists, so it
 * now needs the global block it relocates.
 */
const LEGACY_AGENT_KEYS: Record<string, string> = {
	atom_cli: "atom-cli",
	codex: "codex",
	shim_path: "codex",
	sandbox: "codex",
	codex_model: "codex",
	codex_models: "codex",
	codex_threads_path: "codex",
};

/** The definition the former `atom-cli` built-in expanded to, for configs that relied on it. */
const LEGACY_ATOM_CLI_BLOCK = [
	"[agents.atom-cli]",
	'command               = ["atom-cli", "--mode", "rpc"]',
	'model_args            = ["--model", "{model}"]',
	'resume_args           = ["--session", "{resume}"]',
	'system_prompt_args    = ["--append-system-prompt", "{system_prompt}"]',
	'model_catalog_command = "agent-remote-models"',
	'history               = "pi"',
	'history_path          = "~/.agent-remote/bin/pi-threads.py"',
	'history_dirs          = ["~/.atom-cli/agent/sessions"]',
].map((line) => `    ${line}`).join("\n");

function resolveHostAgents(
	globals: Record<string, AgentDefinition>,
	declaredGlobally: Set<string>,
	t: Record<string, unknown>,
	where: string,
	fail: (message: string) => never,
): Record<string, AgentDefinition> {
	const overrides: Record<string, AgentOverride> = {};

	for (const [key, agentName] of Object.entries(LEGACY_AGENT_KEYS)) {
		if (t[key] === undefined || key === "atom_cli") continue;
		if (declaredGlobally.has(agentName)) {
			fail(
				`[${where}] "${key}" cannot be combined with a global [agents.${agentName}] block.\n` +
					`Move it into [${where}.agents.${agentName}] instead.`,
			);
		}
	}

	// atom_cli: one binary path, the rest of the command line unchanged. What it
	// relocates is no longer built in, and conjuring the recipe here would keep a
	// private build's defaults in every public install — so the config declares
	// it once, and a config that still leans on the old built-in is told exactly
	// what to add instead of spawning something nobody declared.
	if (t.atom_cli !== undefined) {
		const base = globals["atom-cli"];
		if (!base) {
			fail(
				`[${where}] atom_cli names the binary of an agent this config does not declare.\n` +
					`atom-cli is no longer built in. Declare what it used to expand to:\n\n${LEGACY_ATOM_CLI_BLOCK}\n\n` +
					`or replace atom_cli with a [${where}.agents.<name>] block for the agent you run.`,
			);
		}
		overrides["atom-cli"] = { command: [str(t, "atom_cli", where), ...base.command.slice(1)] };
	}

	// codex: the shim's command line is assembled from three separately
	// configurable parts, so it is rebuilt rather than patched positionally.
	const codexKeys = ["codex", "shim_path", "sandbox", "codex_model", "codex_models", "codex_threads_path"];
	if (codexKeys.some((key) => t[key] !== undefined)) {
		const override: AgentOverride = {};
		if (t.codex !== undefined || t.shim_path !== undefined || t.sandbox !== undefined) {
			override.command = [
				"python3",
				str(t, "shim_path", where, "~/.agent-remote/bin/codex-rpc-shim.py"),
				"--codex",
				str(t, "codex", where, "~/.local/bin/codex"),
				"--sandbox",
				str(t, "sandbox", where, "workspace-write"),
			];
		}
		if (t.codex_model !== undefined) override.model = str(t, "codex_model", where) || undefined;
		if (t.codex_models !== undefined) override.models = strArray(t, "codex_models", where);
		if (t.codex_threads_path !== undefined) override.historyPath = str(t, "codex_threads_path", where);
		overrides.codex = override;
	}

	// The general form. Wins over the legacy keys above, which is the order that
	// makes "move it into the nested table" sound advice.
	const hostAgents = t.agents ? asRecord(t.agents, `${where}.agents`) : {};
	for (const [name, value] of Object.entries(hostAgents)) {
		const sub = `${where}.agents.${name}`;
		const parsed = parseAgentTable(asRecord(value, sub), sub, fail);
		if (!globals[name] && !parsed.command) {
			fail(`[${sub}] is a new agent, so it must set command = [...]`);
		}
		overrides[name] = { ...overrides[name], ...parsed };
	}

	const out: Record<string, AgentDefinition> = {};
	for (const [name, def] of Object.entries(globals)) out[name] = mergeAgent(def, overrides[name]);
	for (const [name, override] of Object.entries(overrides)) {
		if (!out[name]) out[name] = mergeAgent(emptyAgent(name), override);
	}
	for (const [name, def] of Object.entries(out)) {
		if (def.command.length === 0) fail(`[${where}] agent "${name}" has no command`);
		// Only pi-threads.py takes them; the codex reader would refuse the flag
		// on every history request instead of once, here.
		if (def.historyDirs?.length && def.history !== "pi") {
			fail(`[${where}] agent "${name}" sets history_dirs, which only history = "pi" reads`);
		}
	}
	return out;
}

/**
 * The built-in agents, with the per-host binary overrides the legacy keys mean.
 *
 * Exported for tests and for anything that builds a `HostConfig` by hand rather
 * than by parsing TOML: `agentDefs` is not optional, and a host missing it can
 * spawn nothing at all. Takes the legacy key names (`atom_cli`, `codex`,
 * `shim_path`, `sandbox`) so a fixture reads the way a config file does.
 */
export function builtinHostAgents(legacy: Record<string, unknown> = {}): Record<string, AgentDefinition> {
	return resolveHostAgents(builtinAgents(), new Set(), legacy, "hosts.<inline>", (message) => {
		throw new ConfigError(message);
	});
}

export function loadConfig(configPath = DEFAULT_CONFIG_PATH): Config {
	if (!existsSync(configPath)) {
		throw new ConfigError(
			`no config at ${configPath}\n\n` +
				`  mkdir -p ${DEFAULT_STATE_DIR}\n` +
				`  cp config/agent-remote.example.toml ${configPath}\n\n` +
				`then edit it — at minimum set one [hosts.<name>] block.`,
		);
	}

	let raw: Record<string, unknown>;
	try {
		raw = asRecord(parseToml(readFileSync(configPath, "utf8")), "config");
	} catch (err) {
		throw new ConfigError(`${configPath} is not valid TOML: ${(err as Error).message}`);
	}

	const serverTable = raw.server ? asRecord(raw.server, "server") : {};
	const llmTable = raw.llm ? asRecord(raw.llm, "llm") : {};
	const supTable = raw.supervision ? asRecord(raw.supervision, "supervision") : {};
	const hostsTable = raw.hosts ? asRecord(raw.hosts, "hosts") : {};
	const controlTable = raw.agent_control ? asRecord(raw.agent_control, "agent_control") : {};
	const agentsTable = raw.agents ? asRecord(raw.agents, "agents") : {};
	const notifyTable = raw.notify ? asRecord(raw.notify, "notify") : {};
	const watchTable = raw.watches ? asRecord(raw.watches, "watches") : {};
	// `[shared_pi]` is the name from before a personal install was found the same way.
	const piWhere = raw.pi ? "pi" : "shared_pi";
	const piTable = raw[piWhere] ? asRecord(raw[piWhere], piWhere) : {};
	const hubPiEnabled = bool(piTable, "enabled", piWhere, true);
	const stateDir = resolve(DEFAULT_STATE_DIR);
	let hubPi: HubPi | undefined;
	let hubPiError: string | undefined;
	if (hubPiEnabled) {
		try {
			hubPi = discoverHubPi(stateDir);
		} catch (err) {
			// A manifest named explicitly is a deployment decision, and a broken one
			// should stop the hub. One merely found should not take every other host
			// down with it.
			if (process.env.AGENT_REMOTE_SHARED_PI) throw new ConfigError((err as Error).message);
			hubPiError = (err as Error).message;
		}
	}

	const fail = (message: string): never => {
		throw new ConfigError(message);
	};

	// Global agents: the built-ins, then whatever the config declares over them.
	// Declaring `[agents.codex]` refines the built-in rather than replacing it,
	// so naming one key does not silently discard the other seven.
	const agents: Record<string, AgentDefinition> = builtinAgents();
	const declaredGlobally = new Set<string>();
	for (const [name, value] of Object.entries(agentsTable)) {
		const where = `agents.${name}`;
		const override = parseAgentTable(asRecord(value, where), where, fail);
		const base = agents[name] ?? emptyAgent(name);
		if (!agents[name] && !override.command) {
			throw new ConfigError(`[${where}] is a new agent, so it must set command = [...]`);
		}
		agents[name] = mergeAgent(base, override);
		declaredGlobally.add(name);
	}

	const hosts: Record<string, HostConfig> = {};
	for (const [name, value] of Object.entries(hostsTable)) {
		const where = `hosts.${name}`;
		const t = asRecord(value, where);
		const runner = str(t, "runner", where) as RunnerMode;
		if (runner !== "local" && runner !== "login" && runner !== "slurm" && runner !== "mcodex") {
			throw new ConfigError(`[${where}] runner must be "local", "login" or "slurm" (got "${runner}")`);
		}
		// A local runner has nothing to ssh to; every other mode must name an alias.
		const sshAlias = runner === "local" ? "" : str(t, "ssh_alias", where);

		const agentDefs = resolveHostAgents(agents, declaredGlobally, t, where, fail);
		// A host still naming an atom_cli binary ran that agent when it named no
		// other, and keeps doing so; everything else defaults to Pi.
		const agent = str(t, "agent", where, t.atom_cli !== undefined ? "atom-cli" : DEFAULT_AGENT) as AgentName;
		if (!agentDefs[agent]) {
			const known = Object.keys(agentDefs).sort().join(", ");
			throw new ConfigError(
				`[${where}] agent "${agent}" is not defined — known agents: ${known}.\n` +
					`Declare it with an [agents.${agent}] block naming its command.`,
			);
		}

		const host: HostConfig = {
			name,
			runner,
			sshAlias,
			sshUser: t.ssh_user === undefined ? undefined : str(t, "ssh_user", where),
			defaultCwd: str(t, "default_cwd", where, "~/"),
			runnerPath: str(t, "runner_path", where, "~/.agent-remote/bin/runner.py"),
			transport: "proxyjump",
			model: t.model === undefined ? undefined : str(t, "model", where),
			jobName: str(t, "job_name", where, "remote"),
			agent,
			agentDefs,
            mcodexNewSessions: bool(t,"mcodex_new_sessions",where,true),
            mcodexHandoff: bool(t,"mcodex_handoff",where,false),
            mcodexPython: t.mcodex_python === undefined ? "python3" : str(t,"mcodex_python",where),
            mcodexNodes: t.mcodex_nodes === undefined ? undefined : strArray(t, "mcodex_nodes", where),
            mcodexLoginHost: t.mcodex_login_host === undefined ? undefined : str(t, "mcodex_login_host", where),
            mcodexEnsurePath: t.mcodex_ensure_path === undefined ? undefined : str(t, "mcodex_ensure_path", where),
            mcodexNode: t.mcodex_node === undefined ? undefined : str(t, "mcodex_node", where),
		};

		if (runner === "slurm" || runner === "mcodex") {
			const transport = str(t, "transport", where, "proxyjump");
			if (transport !== "proxyjump" && transport !== "reverse") {
				throw new ConfigError(`[${where}] transport must be "proxyjump" or "reverse" (got "${transport}")`);
			}
			host.transport = transport;
			host.relayHost = t.relay_host === undefined ? undefined : str(t, "relay_host", where);
			host.relayIdentity = t.relay_identity === undefined ? undefined : str(t, "relay_identity", where);
			host.partition = str(t, "partition", where);
			host.cpus = num(t, "cpus", where, 1);
			host.mem = str(t, "mem", where, "2G");
			host.walltime = validateWalltime(str(t, "walltime", where, "24:00:00"), where);
			host.account = t.account === undefined ? undefined : str(t, "account", where);
			host.sbatchExtra = strArray(t, "sbatch_extra", where);
		}
		hosts[name] = host;
	}

    // Hidden node identities keep native thread/ownership state node scoped.
    for (const host of Object.values(hosts)) {
        if (host.mcodexLoginHost !== undefined && (host.mcodexLoginHost === "base" || !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(host.mcodexLoginHost))) {
            fail(`host ${host.name}: invalid mcodex_login_host`);
        }
        if (!host.mcodexNodes?.length) continue;
        if (host.runner === "local") fail(`host ${host.name}: mcodex_nodes requires an SSH host`);
        if (new Set(host.mcodexNodes).size !== host.mcodexNodes.length) fail(`host ${host.name}: duplicate mcodex node`);
        for (const node of host.mcodexNodes) {
            if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(node)) fail(`host ${host.name}: invalid mcodex node`);
            const name = `${host.name}@${node}`;
            if (hosts[name]) fail(`hidden mcodex host ${name} conflicts with a configured host`);
            const codex = host.agentDefs.codex!;
            hosts[name] = { ...host, name, runner: "mcodex", publicHost: host.name, mcodexNode: node,
                mcodexNodes: undefined, jobName: "codex", ownCredentials: true, agent: "codex",
                agentDefs: { codex: { ...codex, command: [host.mcodexPython ?? "python3", "~/.agent-remote/bin/codex-app-server-shim.py"],
                    modelArgs: [], systemPromptArgs: [], resumeArgs: [["--thread", "{resume}"]], sshTargets: false } } };
        }
    }

	const hubPiHosts: Array<{ host: string; agent: string }> = [];
	if (hubPi) {
		// A host the config already declares for this Pi is its host. The
		// installers wrote one before the manifest existed, and synthesizing a
		// second would list the same program twice.
		for (const host of Object.values(hosts)) {
			if (host.runner !== "local") continue;
			for (const def of Object.values(host.agentDefs)) {
				if (def.command[0] && runsHubPi(def.command[0], hubPi)) hubPiHosts.push({ host: host.name, agent: def.name });
			}
		}
		if (hubPiHosts.length === 0) {
			// `shared-pi` predates personal installs. Renaming it would orphan every
			// conversation already recorded under that host.
			const base = hubPi.scope === "system" ? "shared-pi" : "hub";
			let name = base;
			for (let suffix = 2; hosts[name]; suffix++) name = `${base}-${suffix}`;
			const agentDefs = resolveHostAgents({}, new Set(), { agents: { pi: {
				command: [hubPi.launcher, "--mode", "rpc"], ssh_targets: true,
				model_args: ["--model", "{model}"], resume_args: ["--session", "{resume}"],
				system_prompt_args: ["--append-system-prompt", "{system_prompt}"],
			} } }, `hosts.${name}`, fail);
			hosts[name] = { name, runner: "local", sshAlias: "", defaultCwd: "~/", agent: "pi", agentDefs, ownCredentials: true,
				runnerPath: "", transport: "proxyjump", jobName: "remote" };
			hubPiHosts.push({ host: name, agent: "pi" });
		}
	}

	if (Object.keys(hosts).length === 0) {
		throw new ConfigError(`${configPath} defines no hosts — add at least one [hosts.<name>] block`);
	}

	const bind = str(serverTable, "bind", "server", "127.0.0.1");
	const config: Config = {
		server: {
			bind,
			port: num(serverTable, "port", "server", 8080),
			token: serverTable.token === undefined ? undefined : str(serverTable, "token", "server"),
			tlsCert: serverTable.tls_cert === undefined ? undefined : expandHome(str(serverTable, "tls_cert", "server")),
			tlsKey: serverTable.tls_key === undefined ? undefined : expandHome(str(serverTable, "tls_key", "server")),
			publicUrl:
				serverTable.public_url === undefined
					? undefined
					: str(serverTable, "public_url", "server").replace(/\/+$/, ""),
		},
		llm: {
			proxy: llmTable.proxy === undefined ? true : bool(llmTable, "proxy", "llm"),
			provider: str(llmTable, "provider", "llm", "anthropic"),
			apiKeyEnv: str(llmTable, "api_key_env", "llm", "ANTHROPIC_API_KEY"),
			proxyPort: num(llmTable, "proxy_port", "llm", 8787),
			upstream: str(llmTable, "upstream", "llm", "https://api.anthropic.com").replace(/\/+$/, ""),
			model: llmTable.model === undefined ? undefined : str(llmTable, "model", "llm"),
		},
		supervision: {
			renewBeforeMinutes: num(supTable, "renew_before_minutes", "supervision", 15),
			idleTimeoutMinutes: num(supTable, "idle_timeout_minutes", "supervision", 120),
			idleGraceMinutes: num(supTable, "idle_grace_minutes", "supervision", 30),
			autoArchiveHours: num(supTable, "auto_archive_hours", "supervision", 0),
			heartbeatSeconds: num(supTable, "heartbeat_seconds", "supervision", 20),
		},
		agents,
		hosts,
		agentControl: {
			enabled: bool(controlTable, "enabled", "agent_control", false),
			port: num(controlTable, "port", "agent_control", 8788),
			hosts: strArray(controlTable, "hosts", "agent_control") ?? [],
			maxDepth: num(controlTable, "max_depth", "agent_control", 2),
			maxChildren: num(controlTable, "max_children", "agent_control", 4),
			maxLive: num(controlTable, "max_live", "agent_control", 8),
			delegationEffort: reasoningLevel(controlTable, "delegation_effort", "agent_control"),
			readLimit: num(controlTable, "read_limit", "agent_control", 200),
			readBytes: num(controlTable, "read_bytes", "agent_control", 32768),
		},
		notify: {
			enabled: bool(notifyTable, "enabled", "notify", true),
			webhookUrl: notifyTable.webhook_url === undefined ? undefined : str(notifyTable, "webhook_url", "notify"),
			webhookFormat: str(notifyTable, "webhook_format", "notify", "json") as "json" | "text",
			webhookHeaders: strMap(notifyTable, "webhook_headers", "notify"),
			debounceSeconds: num(notifyTable, "debounce_seconds", "notify", 30),
			quietHours: quietHours(notifyTable, "notify"),
			maxWakeupsPerHour: num(notifyTable, "max_wakeups_per_hour", "notify", 6),
			webPush: bool(notifyTable, "web_push", "notify", true),
			vapidSubject: notifyTable.vapid_subject === undefined ? undefined : str(notifyTable, "vapid_subject", "notify"),
		},
		watches: {
			enabled: bool(watchTable, "enabled", "watches", false),
			minIntervalSeconds: num(watchTable, "min_interval_seconds", "watches", 60),
			defaultIntervalSeconds: num(watchTable, "default_interval_seconds", "watches", 120),
			maxHours: num(watchTable, "max_hours", "watches", 48),
			maxLive: num(watchTable, "max_live", "watches", 32),
			maxPerSession: num(watchTable, "max_per_session", "watches", 8),
			outputBytes: num(watchTable, "output_bytes", "watches", 2048),
			failuresBeforeAlarm: num(watchTable, "failures_before_alarm", "watches", 5),
		},
		stateDir,
		configPath,
		hubPi,
		hubPiEnabled,
		hubPiError,
	};
	// Behind the LLM proxy an agent is handed the hub's key, so whether Pi is
	// signed in says nothing about whether that host's chats can answer.
	config.hubPiHosts = hubPiHosts.filter(pair => config.hosts[pair.host]?.ownCredentials || !config.llm.proxy);

	// A host allowlist naming something that does not exist is a typo that would
	// otherwise show up as an unexplained refusal, minutes into a delegation.
	for (const name of config.agentControl.hosts) {
		if (!config.hosts[name]) {
			throw new ConfigError(`[agent_control] hosts names "${name}", which is not a configured host`);
		}
	}
	if (config.agentControl.port === config.llm.proxyPort) {
		throw new ConfigError(`[agent_control] port ${config.agentControl.port} is already the LLM proxy port`);
	}
	if (config.agentControl.port === config.server.port) {
		throw new ConfigError(`[agent_control] port ${config.agentControl.port} is already the server port`);
	}

	// Validated here rather than at the point of use: a typo in this key would
	// otherwise surface only when somebody scans an unreadable QR code.
	if (config.server.publicUrl !== undefined) {
		let parsed: URL;
		try {
			parsed = new URL(config.server.publicUrl);
		} catch {
			throw new ConfigError(
				`[server] public_url must be an absolute URL such as "https://agent.example.org" (got "${config.server.publicUrl}")`,
			);
		}
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
			throw new ConfigError(`[server] public_url must be http:// or https:// (got "${parsed.protocol}//")`);
		}
	}

	if (config.supervision.autoArchiveHours < 0) {
		throw new ConfigError("[supervision] auto_archive_hours must be zero or greater");
	}
	if (config.notify.webhookFormat !== "json" && config.notify.webhookFormat !== "text") {
		throw new ConfigError(`[notify] webhook_format must be "json" or "text" (got "${config.notify.webhookFormat}")`);
	}
	// Checked at boot rather than at the first delivery: a bad `sub` is a 403
	// from Apple hours later, on the one notification you were waiting for.
	if (config.notify.vapidSubject !== undefined && !/^(mailto:.+|https:\/\/.+)$/.test(config.notify.vapidSubject)) {
		throw new ConfigError(`[notify] vapid_subject must be a "mailto:" or "https://" URI, per RFC 8292 (got "${config.notify.vapidSubject}")`);
	}
	if (config.notify.webhookUrl && !/^https?:\/\//.test(config.notify.webhookUrl)) {
		throw new ConfigError(`[notify] webhook_url must be an http(s) URL (got "${config.notify.webhookUrl}")`);
	}
	// A watch with nowhere to report to is a watch that polls a login node for
	// nothing, and its silence is indistinguishable from "no news".
	if (config.watches.enabled && !config.notify.enabled) {
		throw new ConfigError("[watches] enabled = true needs [notify] enabled = true — a watch that fires has nowhere to deliver otherwise");
	}
	// Below the floor, "minimum" would be a word this file uses and does not mean.
	if (config.watches.defaultIntervalSeconds < config.watches.minIntervalSeconds) {
		throw new ConfigError(
			`[watches] default_interval_seconds (${config.watches.defaultIntervalSeconds}) is below min_interval_seconds (${config.watches.minIntervalSeconds})`,
		);
	}

	const { tlsCert, tlsKey } = config.server;
	if (Boolean(tlsCert) !== Boolean(tlsKey)) {
		throw new ConfigError(`[server] tls_cert and tls_key must be set together (got only ${tlsCert ? "tls_cert" : "tls_key"})`);
	}
	for (const [key, path] of [["tls_cert", tlsCert], ["tls_key", tlsKey]] as const) {
		if (path && !existsSync(path)) throw new ConfigError(`[server] ${key} does not exist: ${path}`);
	}

	return config;
}

/**
 * The binary behind a host's default agent.
 *
 * Only ever a FALLBACK: the hub sends explicit argv with every `open`, so
 * `runner.py` uses its own default just for a hand-run runner started outside
 * the hub. Kept accurate anyway, because a wrong value there surfaces as a
 * "cannot spawn" nobody can place.
 */
export function defaultAgentBinary(config: HostConfig): string {
	return config.agentDefs[config.agent]?.command[0] ?? DEFAULT_AGENT;
}

export function isLoopback(bind: string): boolean {
	return bind === "127.0.0.1" || bind === "localhost" || bind === "::1";
}

export { ConfigError };
