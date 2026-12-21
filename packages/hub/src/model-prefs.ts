/**
 * Which model a session runs on, and where that choice is kept.
 *
 * Three places can name a model, and they are resolved in this order:
 *
 *   1. the session's own pin      — set from the phone, persisted in its meta
 *   2. the host default           — set from the phone, persisted HERE
 *   3. `[hosts.x] model`, then `[llm] model` — the config file
 *
 * The middle one exists because "change the model I use" is not a per-session
 * wish: a pin that died with the session would have to be re-set on every new
 * one. It lives in the state dir rather than the config file because the hub
 * never writes the config file — that is the user's, comments and all, and a
 * process that rewrites it turns a hand-edited file into generated output.
 *
 * One string, `provider/id[:thinking]`, everywhere. That is the form Pi's
 * `--model` accepts, so a pin can be handed to a fresh child as a spawn
 * argument — which is the only form a child spawned by a walltime handover can
 * be given it in. `split()` takes it apart again for the live `set_model`.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_AGENT, type AgentName, type ModelOption, type ReasoningLevel } from "./protocol.js";

export const REASONING_LEVELS: ReasoningLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"];

export function friendlyModelName(value: string): string {
	return value.replace(/^gpt-(\d+(?:\.\d+)?)(?:-|\s+)?/i, (_, version: string) => `GPT-${version} `)
		.replace(/\b(astra|sol|terra|luna)\b/gi, (word) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase()).trim();
}

export function isReasoningLevel(value: unknown): value is ReasoningLevel {
	return typeof value === "string" && REASONING_LEVELS.includes(value as ReasoningLevel);
}

export interface ModelRef {
	provider: string;
	modelId: string;
	/** Pi's `:<thinking>` suffix, when the pin carries one. */
	thinking?: ReasoningLevel;
}

/**
 * `anthropic/claude-haiku-4-5:high` → its parts.
 *
 * Returns undefined for a bare id with no provider. The caller decides what to
 * do about that — `setModel` tries to resolve it against what the agent
 * actually offers, and only refuses when it cannot.
 */
export function splitModel(model: string): ModelRef | undefined {
	const trimmed = model.trim();
	const slash = trimmed.indexOf("/");
	if (slash <= 0 || slash === trimmed.length - 1) return undefined;
	const provider = trimmed.slice(0, slash);
	let modelId = trimmed.slice(slash + 1);
	let thinking: ReasoningLevel | undefined;
	// Only the LAST colon, and only when what follows has no slash in it: model
	// ids themselves contain colons on some providers.
	const colon = modelId.lastIndexOf(":");
	if (colon > 0) {
		const suffix = modelId.slice(colon + 1);
		if (isReasoningLevel(suffix)) {
			thinking = suffix;
			modelId = modelId.slice(0, colon);
		}
	}
	return { provider, modelId, thinking };
}

/** `provider/id` for one of the agent's models, dropping any thinking suffix. */
export function joinModel(ref: { provider: string; modelId: string }): string {
	return `${ref.provider}/${ref.modelId}`;
}

/** Where a level sits on the cheap→expensive ladder. `-1` for anything else. */
export function levelRank(level: ReasoningLevel | undefined): number {
	return level === undefined ? -1 : REASONING_LEVELS.indexOf(level);
}

/** The pin `model` with `level` as its suffix, replacing one it already has. */
export function withLevel(model: string, level: ReasoningLevel | undefined): string {
	const ref = splitModel(model);
	if (!ref) return level ? `${model.trim()}:${level}` : model.trim();
	return joinModel(ref) + (level ? `:${level}` : "");
}

/**
 * The level to actually ask for, given what the model offers.
 *
 * Rounds DOWN when the wanted level is missing, because this resolves a default
 * rather than a request: a policy of "medium" landing on a model that only
 * offers high and xhigh must not silently buy xhigh. Rounding up happens only
 * when nothing cheaper exists at all, and then it is forced, not chosen.
 *
 * `supported` empty means the agent never said, and the caller decides — see
 * `defaultEffort` in session-registry.ts.
 */
export function nearestLevel(wanted: ReasoningLevel, supported: ReasoningLevel[] | undefined): ReasoningLevel | undefined {
	if (!supported?.length) return undefined;
	if (supported.includes(wanted)) return wanted;
	// "off" is not the cheap end of the ladder — it is reasoning turned off,
	// which changes what the model can do rather than what it costs. Rounding a
	// default down into it would answer "a bit cheaper, please" with "think less
	// than the model was built to".
	const ranked = supported.filter((level) => level !== "off").sort((a, b) => levelRank(a) - levelRank(b));
	if (!ranked.length) return supported.includes("off") && wanted === "off" ? "off" : undefined;
	const below = ranked.filter((level) => levelRank(level) < levelRank(wanted)).pop();
	return below ?? ranked[0];
}

/**
 * Models still present in some generated agent catalogues even though
 * Codex no longer accepts them when authenticated through ChatGPT.
 *
 * This is deliberately provider-specific. `openai-codex` is Pi's
 * ChatGPT/OAuth provider; an `openai/...` entry uses API-key authentication and
 * must not inherit the retirement policy for ChatGPT accounts.
 */
export function isUnsupportedChatGptCodexModel(model: string): boolean {
	const ref = splitModel(model);
	if (!ref || ref.provider.toLowerCase() !== "openai-codex") return false;
	const id = ref.modelId.toLowerCase();
	return (
		id === "gpt-5.1" || id.startsWith("gpt-5.1-") ||
		id === "gpt-5.2" || id.startsWith("gpt-5.2-") ||
		id === "gpt-5.3-codex" || id === "gpt-5.3-codex-spark" ||
		id === "gpt-5.4" || id.startsWith("gpt-5.4-")
	);
}

/**
 * Flatten whatever the agent calls a model into what the phone draws.
 *
 * Pi's rpc hands back its full `Model` object (`docs/rpc.md`); a
 * replacement agent may hand back less. Everything but an id is optional here
 * on purpose — a list that renders is worth more than a list that is refused
 * for missing a cost table.
 */
export function toModelOption(raw: unknown): ModelOption | undefined {
	if (typeof raw !== "object" || raw === null) return undefined;
	const m = raw as Record<string, unknown>;
	const id = typeof m.id === "string" ? m.id : undefined;
	if (!id) return undefined;
	const provider = typeof m.provider === "string" ? m.provider : "";
	const reasoning = typeof m.reasoning === "boolean" ? m.reasoning : undefined;
	let reasoningLevels: ReasoningLevel[] | undefined;
	if (Array.isArray(m.reasoningLevels)) {
		reasoningLevels = m.reasoningLevels.filter(isReasoningLevel);
	} else if (reasoning === false) {
		reasoningLevels = ["off"];
	} else if (reasoning === true) {
		const map = typeof m.thinkingLevelMap === "object" && m.thinkingLevelMap !== null
			? (m.thinkingLevelMap as Record<string, unknown>)
			: undefined;
		reasoningLevels = REASONING_LEVELS.filter((level) => {
			if (map?.[level] === null) return false;
			// Pi exposes xhigh only when the model maps it explicitly.
			if (["xhigh", "max", "ultra"].includes(level) && map?.[level] === undefined) return false;
			return true;
		});
	}
	return {
		id: provider ? `${provider}/${id}` : id,
		description: typeof m.description === "string" ? m.description : undefined,
		isDefault: m.isDefault === true || undefined,
		name: friendlyModelName(typeof m.name === "string" && m.name ? m.name : id),
		provider,
		contextWindow: typeof m.contextWindow === "number" ? m.contextWindow : undefined,
		reasoning,
		reasoningLevels,
		defaultReasoning: isReasoningLevel(m.defaultReasoning) && (!reasoningLevels || reasoningLevels.includes(m.defaultReasoning)) ? m.defaultReasoning : undefined,
		reasoningDescriptions: typeof m.reasoningDescriptions === "object" && m.reasoningDescriptions !== null
			? Object.fromEntries(Object.entries(m.reasoningDescriptions).filter(([key, value]) => isReasoningLevel(key) && typeof value === "string")) : undefined,
		cost: modelCost(m.cost),
	};
}

/**
 * The published price, or nothing.
 *
 * A zero price is not a free model, it is an unpublished one: the Codex
 * catalogue fills subscription models with zeros rather than invent a number.
 * Carrying that zero forward would let a caller read "$0" as a reason to pick
 * the biggest model available.
 */
function modelCost(raw: unknown): { input: number; output: number } | undefined {
	if (typeof raw !== "object" || raw === null) return undefined;
	const { input, output } = raw as Record<string, unknown>;
	if (typeof input !== "number" || typeof output !== "number") return undefined;
	if (!(input > 0) && !(output > 0)) return undefined;
	return { input, output };
}

/**
 * Match what the user asked for against what the agent has.
 *
 * The phone sends back an id from the list, so the exact match is the normal
 * path. The rest is for a model typed by hand: an id with the provider left
 * off, or a display name. Ambiguity is refused rather than guessed — two
 * providers serving the same id is exactly the case where picking one silently
 * is worst.
 */
export function matchModel(wanted: string, models: ModelOption[]): ModelOption | undefined | "ambiguous" {
	const want = wanted.trim();
	const bare = splitModel(want);
	const withoutThinking = bare ? joinModel(bare) : want;
	const exact = models.find((m) => m.id === withoutThinking);
	if (exact) return exact;
	const lower = withoutThinking.toLowerCase();
	const candidates = models.filter(
		(m) => m.id.slice(m.provider.length + 1).toLowerCase() === lower || m.name.toLowerCase() === lower,
	);
	if (candidates.length > 1) return "ambiguous";
	return candidates[0];
}

/**
 * Host-and-agent defaults for new sessions, on disk.
 *
 * Deliberately tiny and deliberately not in `config.ts`: this is state the hub
 * owns and rewrites, and mixing it into the file the user hand-edits would mean
 * losing their comments the first time anyone tapped a model on their phone.
 */
export class ModelPrefs {
	private path: string;
	private hosts: Record<string, Record<AgentName, string>> = {};

	constructor(stateDir: string, private defaultAgents: Record<string, AgentName> = {}) {
		this.path = join(stateDir, "model-prefs.json");
		if (!existsSync(this.path)) return;
		try {
			const parsed = JSON.parse(readFileSync(this.path, "utf8")) as { hosts?: Record<string, unknown> };
			for (const [host, value] of Object.entries(parsed.hosts ?? {})) {
				// v1 stored one string per host. It belonged to whichever agent that
				// host was configured to run, never to both agents.
				if (typeof value === "string" && value.trim()) {
					this.hosts[host] = { [this.defaultAgents[host] ?? DEFAULT_AGENT]: value.trim() };
					continue;
				}
				if (typeof value !== "object" || value === null) continue;
				const row = value as Record<string, unknown>;
				const prefs: Record<AgentName, string> = {};
				// Every key is kept, not a known-agents allowlist: a preference for
				// an agent that has since been renamed out of the config is inert,
				// whereas dropping it here would silently lose the choice the
				// moment someone edited an unrelated part of their config.
				for (const [agent, model] of Object.entries(row)) {
					if (typeof model === "string" && model.trim()) prefs[agent] = model.trim();
				}
				if (Object.keys(prefs).length) this.hosts[host] = prefs;
			}
		} catch {
			// A corrupt prefs file must not stop the hub from starting: the worst
			// case is that new sessions fall back to the config's model, which is
			// exactly where they were before anyone chose one.
		}
	}

	/**
	 * An unnamed agent means this host's own, the same way the v1 migration above
	 * reads it. Naming one agent for every host would file `lab`'s pin under an
	 * agent `lab` does not run, and the pin would then never be found again.
	 */
	forHost(host: string, agent: AgentName = this.defaultAgents[host] ?? DEFAULT_AGENT): string | undefined {
		return this.hosts[host]?.[agent];
	}

	/** Set the default, or clear it by passing undefined. */
	setHost(host: string, model: string | undefined, agent: AgentName = this.defaultAgents[host] ?? DEFAULT_AGENT): void {
		const row = this.hosts[host] ?? {};
		if (model?.trim()) row[agent] = model.trim();
		else delete row[agent];
		if (Object.keys(row).length) this.hosts[host] = row;
		else delete this.hosts[host];
		mkdirSync(join(this.path, ".."), { recursive: true, mode: 0o700 });
		writeFileSync(this.path, `${JSON.stringify({ version: 2, hosts: this.hosts }, null, 2)}\n`, { mode: 0o600 });
	}
}
