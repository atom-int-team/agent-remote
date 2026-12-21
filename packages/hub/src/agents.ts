/**
 * Agent definitions — what "run an agent" means, as data rather than a branch.
 *
 * `docs/protocol.md` §3 declares the hub's coupling to its agent as a subset of
 * one RPC vocabulary, so that anything speaking that subset is a drop-in. That
 * claim was only half true while the two agents we happened to ship were a
 * closed union in four files: an outsider with a conforming CLI could not name
 * it, and the hub would refuse to start.
 *
 * So a deployment declares its agents:
 *
 * ```toml
 * [agents.pi]
 * command     = ["~/.local/bin/pi", "--mode", "rpc"]
 * model_args  = ["--model", "{model}"]
 * resume_args = ["--session", "{resume}"]
 * ```
 *
 * `pi` and `codex` are built in, and are exactly the two definitions this
 * module would have written by hand — there is no privileged path they take
 * that a declared agent cannot. Any other Pi-family build is declared the same
 * way as the `pi` built-in, under its own name.
 *
 * ## Argument groups
 *
 * `model_args`, `resume_args` and `system_prompt_args` are appended to
 * `command` with placeholders substituted, and **a group whose placeholders do
 * not all resolve is dropped whole**. That rule is what expresses "codex takes
 * `--reasoning` only when a reasoning level was chosen" without a conditional:
 *
 * ```toml
 * model_args = [["--model", "{model_id}"], ["--reasoning", "{reasoning}"]]
 * ```
 *
 * A flat list is sugar for a single group, which is the shape almost every
 * agent wants.
 */

import type { AgentName, HistoryFormat, ReasoningLevel } from "./protocol.js";
import { isReasoningLevel, joinModel, splitModel } from "./model-prefs.js";

/** One `command`-plus-placeholders recipe for spawning an agent child. */
export interface AgentDefinition {
	name: AgentName;
	/**
	 * Base argv. `~` is expanded by `runner.py` on the far side, not here, so a
	 * path written relative to the agent's home works on every host.
	 */
	command: string[];
	/** Appended when a model resolves for the session. */
	modelArgs: string[][];
	/** Appended when the session is rejoining a conversation the agent persisted. */
	resumeArgs: string[][];
	/** Appended when the control plane is on and the delegation prompt applies. */
	systemPromptArgs: string[][];
	/** May run on the hub with a per-session SSH target. Pi defaults to true. */
	sshTargets?: boolean;
	/** Model a fresh session starts on, absent a pin or a saved host preference. */
	model?: string;
	/**
	 * Picker choices for an agent that cannot enumerate its own models.
	 *
	 * Administrator configuration, not a guessed discovery result: an agent that
	 * answers `get_available_models` has these merged in behind what it reports.
	 */
	models: string[];
	/** Optional advertised extension command for registry refresh and atomic selection. */
	modelCatalogCommand?: string;
	/**
	 * Reasoning levels to offer when the agent does not advertise its own.
	 *
	 * Also the allowlist `set_reasoning` validates against, which is how a level
	 * the agent would reject is refused before the round trip.
	 */
	reasoningLevels?: ReasoningLevel[];
	/**
	 * Format of this agent's own on-disk conversation history, when the hub can
	 * read it. Reader scripts project native files into the shared history view.
	 */
	history?: HistoryFormat;
	/** Reader script for that history, on the far side. */
	historyPath?: string;
	/**
	 * Session directories the `pi` reader scans instead of Pi's own. A Pi-family
	 * build keeps its sessions under its own config directory, and the reader
	 * runs over a bare SSH command with none of the agent's environment to find
	 * them by.
	 */
	historyDirs?: string[];
}

export const DEFAULT_CODEX_MODEL = "openai/gpt-5.6-terra:medium";
export const DEFAULT_CODEX_MODELS = [
	"openai/gpt-6.2-sol",
	"openai/gpt-6.2-astra",
	"openai/gpt-5.6-sol",
	"openai/gpt-5.6-terra",
	"openai/gpt-5.6-luna",
];
const CODEX_REASONING_LEVELS: ReasoningLevel[] = ["low", "medium", "high", "xhigh", "max", "ultra"];

/**
 * The two agents that ship.
 *
 * Written as ordinary definitions on purpose: if a built-in ever needs a field
 * the parser below cannot express, that is the signal the schema is short one
 * knob, not that built-ins deserve an escape hatch.
 */
export function builtinAgents(): Record<string, AgentDefinition> {
	return {
		pi: {
			name: "pi",
			command: ["pi", "--mode", "rpc"],
			modelArgs: [["--model", "{model}"]],
			resumeArgs: [["--session", "{resume}"]],
			systemPromptArgs: [["--append-system-prompt", "{system_prompt}"]],
			models: [],
			// Advertised by cluster/model-catalog-extension.js where deploy-cluster.sh
			// installed it. The hub checks `get_commands` before relying on it, so a
			// Pi without the extension simply keeps its own list.
			modelCatalogCommand: "agent-remote-models",
			history: "pi",
			historyPath: "~/.agent-remote/bin/pi-threads.py",
		},
		codex: {
			name: "codex",
			// python3, not the shim directly: it arrives by scp and cannot be
			// relied on to have kept its executable bit.
			command: ["python3", "~/.agent-remote/bin/codex-rpc-shim.py", "--codex", "~/.local/bin/codex", "--sandbox", "workspace-write"],
			// Two groups, not one: `--reasoning` must vanish when the pin carries
			// no level, while `--model` stays.
			modelArgs: [["--model", "{model_id}"], ["--reasoning", "{reasoning}"]],
			resumeArgs: [["--thread", "{resume}"]],
			// codex has no such flag, and the session_* tools the delegation prompt
			// describes are a Pi extension. The shim uses the control-plane
			// environment separately for optional session naming.
			systemPromptArgs: [],
			model: DEFAULT_CODEX_MODEL,
			models: DEFAULT_CODEX_MODELS,
			reasoningLevels: CODEX_REASONING_LEVELS,
			history: "codex",
			historyPath: "~/.agent-remote/bin/codex-threads.py",
		},
	};
}

export interface AgentArgvValues {
	/** The resolved pin, `provider/id[:level]`. */
	model?: string;
	/** The agent's own handle on the conversation to rejoin. */
	resume?: string;
	/** The delegation prompt, when the control plane is on. */
	systemPrompt?: string;
}

/**
 * The command line for one agent child.
 *
 * Note the ORDER: `command` first, then model, resume and prompt groups. For
 * codex that matters and is not stylistic — `-s` and `-m` belong to `exec` and
 * must precede the `resume` subcommand, or codex rejects them as unexpected.
 * The shim's own interface preserves that; this function only has to keep the
 * base command ahead of everything else.
 */
export function buildArgv(def: AgentDefinition, values: AgentArgvValues): string[] {
	const ref = values.model ? splitModel(values.model) : undefined;
	const subs: Record<string, string | undefined> = {
		model: values.model,
		// `splitModel` returns nothing for a bare id with no provider, which the
		// phone and the config both permit — an agent resolves it against its own
		// list. So these fall back to the whole string rather than going missing:
		// dropping the group would spawn the child on its default model instead,
		// silently, which is the one outcome nobody asked for.
		model_id: ref?.modelId ?? values.model,
		model_pin: ref ? joinModel(ref) : values.model,
		// No such fallback for these two: a provider or a reasoning level that was
		// never named cannot be invented, and the group that wants one is meant to
		// disappear.
		provider: ref?.provider,
		reasoning: ref?.thinking,
		resume: values.resume,
		system_prompt: values.systemPrompt,
	};

	const argv = [...def.command];
	const groups = [
		...(values.model ? def.modelArgs : []),
		...(values.resume ? def.resumeArgs : []),
		...(values.systemPrompt ? def.systemPromptArgs : []),
	];
	for (const group of groups) {
		const rendered = group.map((arg) => substitute(arg, subs));
		// All-or-nothing: one unresolved placeholder drops the whole group, so a
		// flag never arrives without the value it introduces.
		if (rendered.every((arg) => arg !== undefined)) argv.push(...(rendered as string[]));
	}
	return argv;
}

/** `undefined` when any placeholder in the string has no value. */
function substitute(arg: string, subs: Record<string, string | undefined>): string | undefined {
	let missing = false;
	const out = arg.replace(/\{(\w+)\}/g, (whole, key: string) => {
		if (!(key in subs)) return whole;
		const value = subs[key];
		if (value === undefined || value === "") {
			missing = true;
			return "";
		}
		return value;
	});
	return missing ? undefined : out;
}

/** Levels this agent will accept, or undefined when it decides for itself. */
export function agentReasoningLevels(def: AgentDefinition | undefined): ReasoningLevel[] | undefined {
	return def?.reasoningLevels;
}

// ── parsing ───────────────────────────────────────────────────────────────────

/**
 * One `[agents.<name>]` table, or a `[hosts.<h>.agents.<name>]` override.
 *
 * Every field is optional so that an override can name one key — the usual case
 * being a binary that lives somewhere else on this particular host — without
 * restating the whole definition.
 */
export type AgentOverride = Partial<Omit<AgentDefinition, "name">>;

export function parseAgentTable(
	table: Record<string, unknown>,
	where: string,
	fail: (message: string) => never,
): AgentOverride {
	const out: AgentOverride = {};
	if (table.ssh_targets !== undefined) {
		if (typeof table.ssh_targets !== "boolean") fail(`[${where}] ssh_targets must be a boolean`);
		out.sshTargets = table.ssh_targets as boolean;
	}
	if (table.command !== undefined) {
		const command = argvList(table.command, `${where}.command`, fail);
		if (command.length === 0 || command.flat().length === 0) fail(`[${where}] command must not be empty`);
		if (command.length > 1) fail(`[${where}] command is one argument list, not a list of groups`);
		out.command = command[0];
	}
	if (table.model_args !== undefined) out.modelArgs = argvList(table.model_args, `${where}.model_args`, fail);
	if (table.resume_args !== undefined) out.resumeArgs = argvList(table.resume_args, `${where}.resume_args`, fail);
	if (table.system_prompt_args !== undefined) {
		out.systemPromptArgs = argvList(table.system_prompt_args, `${where}.system_prompt_args`, fail);
	}
	if (table.model !== undefined) {
		if (typeof table.model !== "string") fail(`[${where}] model must be a string`);
		out.model = table.model.trim() || undefined;
	}
	if (table.models !== undefined) {
		if (!Array.isArray(table.models) || table.models.some((m) => typeof m !== "string")) {
			fail(`[${where}] models must be an array of strings`);
		}
		out.models = table.models as string[];
	}
	if (table.model_catalog_command !== undefined) {
		if (typeof table.model_catalog_command !== "string" || !/^[a-z0-9_-]+$/.test(table.model_catalog_command)) fail(`[${where}] model_catalog_command must be a command name`);
		out.modelCatalogCommand = table.model_catalog_command as string;
	}
	if (table.reasoning_levels !== undefined) {
		if (!Array.isArray(table.reasoning_levels)) fail(`[${where}] reasoning_levels must be an array`);
		const levels: ReasoningLevel[] = [];
		for (const level of table.reasoning_levels) {
			if (!isReasoningLevel(level)) fail(`[${where}] "${String(level)}" is not a reasoning level`);
			levels.push(level);
		}
		out.reasoningLevels = levels;
	}
	if (table.history !== undefined) {
		// "atom" is the pi format's name from before Pi was the built-in, and
		// existing configs still say it.
		if (table.history !== "codex" && table.history !== "pi" && table.history !== "atom") fail(`[${where}] history must be "codex" or "pi"`);
		out.history = table.history === "codex" ? "codex" : "pi";
	}
	if (table.history_dirs !== undefined) {
		if (!Array.isArray(table.history_dirs) || table.history_dirs.some((dir) => typeof dir !== "string" || !dir)) {
			fail(`[${where}] history_dirs must be an array of directory paths`);
		}
		out.historyDirs = table.history_dirs as string[];
	}
	if (table.history_path !== undefined) {
		if (typeof table.history_path !== "string") fail(`[${where}] history_path must be a string`);
		out.historyPath = table.history_path;
	}
	return out;
}

/** Accepts a flat argument list, or a list of groups. */
function argvList(value: unknown, where: string, fail: (message: string) => never): string[][] {
	if (!Array.isArray(value)) fail(`[${where}] must be an array of strings, or an array of such arrays`);
	if (value.length === 0) return [];
	if (value.every((item) => typeof item === "string")) return [value as string[]];
	if (value.every((item) => Array.isArray(item) && item.every((s) => typeof s === "string"))) {
		return (value as string[][]).filter((group) => group.length > 0);
	}
	fail(`[${where}] must be an array of strings, or an array of such arrays — not a mix`);
}

/** Later overrides win, key by key. */
export function mergeAgent(base: AgentDefinition, ...overrides: (AgentOverride | undefined)[]): AgentDefinition {
	const out: AgentDefinition = { ...base };
	for (const override of overrides) {
		if (!override) continue;
		for (const [key, value] of Object.entries(override)) {
			if (value !== undefined) (out as unknown as Record<string, unknown>)[key] = value;
		}
	}
	return out;
}
