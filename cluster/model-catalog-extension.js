/**
 * Refresh Pi's registry through its supported extension API. Discovery
 * runs as a slash command (before prompt preflight), never as an LLM turn.
 * The hub first verifies get_commands advertises this extension, and supplies
 * a correlated RPC id. Ordinary interactive Pi use remains unchanged.
 */
import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { Writable } from "node:stream";

const execute = promisify(execFile);
// Levels every Pi-family build accepts. Pi 0.85 also knows `max`, which older
// builds reject, so a discovered `max` is not offered through this path.
const PI_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh"];

// RPC mode redirects process.stdout.write to stderr for ordinary extension
// logging. These are protocol responses, sent before the command's native ack.
function respond(response) {
	return new Promise((resolve, reject) => {
		Writable.prototype.write.call(process.stdout, JSON.stringify(response) + "\n", (error) => error ? reject(error) : resolve());
	});
}

export default function (pi) {
	if (!process.env.AGENT_REMOTE_HOST) return;
	let metadata = new Map();
	let catalog = { source: "unavailable", stale: true };
	let pending = Promise.resolve();

	async function refresh(ctx, force) {
        if (process.env.AGENT_REMOTE_PI_ACCOUNTS === "1") {
            await ctx.modelRegistry.refresh({ allowNetwork: !!force, force: !!force, signal: AbortSignal.timeout(12000) });
            const anthropic = ctx.modelRegistry.getProvider?.("anthropic");
            if (anthropic?.agentRemoteCatalog) await ctx.modelRegistry.refresh({ providers: ["anthropic"], allowNetwork: true, force: !!force, signal: AbortSignal.timeout(12000) });
            catalog = { source: "registry", stale: false, fetchedAt: Date.now(), ...(anthropic?.agentRemoteCatalog?.stale ? { stale: true, detail: anthropic.agentRemoteCatalog.detail } : {}) };
            return;
        }
		const helper = process.env.AGENT_REMOTE_MODEL_CATALOG ?? join(homedir(), ".agent-remote/bin/model-catalog.py");
		try {
			const { stdout } = await execute("python3", [helper, ...(force ? ["--refresh"] : [])], { timeout: 16000, maxBuffer: 2 * 1024 * 1024 });
			const result = JSON.parse(stdout);
			catalog = result.catalog;
			// Reload disk additions too; registered endpoint overrides survive refresh.
			await ctx.modelRegistry.refresh();
			const existing = ctx.modelRegistry.getAll().filter((m) => m.provider === "openai-codex");
			const template = existing.find((m) => m.id === "gpt-5.5") ?? existing[0];
			if (!template) return;
			const models = new Map(existing.map((m) => [m.id, m]));
			metadata = new Map();
			for (const discovered of result.models ?? []) {
				const levels = PI_LEVELS.filter((level) => discovered.reasoningLevels?.includes(level));
				if (!levels.length) continue;
				const known = models.get(discovered.id);
				const model = {
					...(known ?? template), id: discovered.id, name: discovered.name,
					reasoning: true, input: discovered.input,
					contextWindow: discovered.contextWindow ?? known?.contextWindow ?? 128000,
					// No invented pricing for newly discovered subscription models.
					cost: known?.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					thinkingLevelMap: Object.fromEntries(PI_LEVELS.map((level) => [level, levels.includes(level) ? level : null])),
				};
				models.set(model.id, model);
				metadata.set(model.id, {
					description: discovered.description,
					reasoningLevels: levels,
					defaultReasoning: levels.includes(discovered.defaultReasoning) ? discovered.defaultReasoning : levels.includes("medium") ? "medium" : levels[0],
					reasoningDescriptions: Object.fromEntries(levels.map((level) => [level, discovered.reasoningDescriptions?.[level] ?? ""])),
				});
			}
			// Preserve every existing model and provider endpoint/auth configuration.
			// Older Pi-family builds replace a provider outright, so its OAuth has to
			// be handed back; Pi 0.85 composes an override over the built-in provider,
			// which keeps its own sign-in, and has no authStorage to ask.
			const storage = ctx.modelRegistry.authStorage;
			if (storage?.getOAuthProviders) {
				const oauth = storage.getOAuthProviders().find((provider) => provider.id === "openai-codex");
				if (!oauth) throw new Error("The installed agent has no Codex OAuth provider");
				pi.registerProvider("openai-codex", { api: template.api, baseUrl: template.baseUrl, oauth, models: [...models.values()] });
			} else {
				if (!ctx.modelRegistry.getProvider?.("openai-codex")) throw new Error("The installed agent has no Codex provider");
				pi.registerProvider("openai-codex", { api: template.api, baseUrl: template.baseUrl, models: [...models.values()] });
			}
			// Registration updates future selections. An idle session may still hold
			// the old model object, which Pi uses for both its meter and compaction.
			const active = ctx.model;
			const corrected = active?.provider === "openai-codex" && models.get(active.id);
			if (corrected && corrected.contextWindow !== active.contextWindow && ctx.isIdle()) {
				const level = pi.getThinkingLevel();
				if (await pi.setModel(corrected)) {
					if (pi.getThinkingLevel() !== level) pi.setThinkingLevel(level);
				}
			}
		} catch {
			catalog = { ...catalog, stale: true, detail: "Model discovery failed; showing the existing registry" };
		}
	}

	function options(ctx) {
		return ctx.modelRegistry.getAvailable().filter(m => !m.agentRemoteLegacy).map((model) => ({ ...model, ...(model.provider === "openai-codex" ? metadata.get(model.id) : {}) }));
	}

	pi.registerCommand("agent-remote-models", {
		description: "Refresh model choices for agent-remote",
		handler: async (args, ctx) => {
			let request;
			try { request = JSON.parse(args); } catch { return; }
			if (typeof request.id !== "string" || !request.id.startsWith("agent-remote:")) return;
			const run = async () => {
				try {
					let contextWindowUpdated = false;
					if (request.action === "select") {
						const model = ctx.modelRegistry.getAvailable().find((m) => m.provider === request.provider && m.id === request.modelId);
						if (!model) throw new Error("Model is not available in this account's registry");
						const previous = ctx.model;
						const previousLevel = pi.getThinkingLevel();
						try {
							if (!await pi.setModel(model)) throw new Error("The agent refused the model");
							if (request.reasoning !== undefined) {
								pi.setThinkingLevel(request.reasoning);
								if (pi.getThinkingLevel() !== request.reasoning) throw new Error("The agent refused the reasoning effort");
							}
						} catch (error) {
							if (previous) await pi.setModel(previous);
							pi.setThinkingLevel(previousLevel);
							throw error;
						}
					} else {
						const before = ctx.model;
						const previousWindow = before?.contextWindow;
						await refresh(ctx, !!request.refresh);
						const current = ctx.model;
						contextWindowUpdated = !!before && current?.provider === before.provider
							&& current.id === before.id && current.contextWindow !== previousWindow;
					}
					await respond({ type: "response", id: request.id, success: true, data: {
						models: options(ctx), catalog, atomicModelSelection: true,
						model: ctx.model, thinkingLevel: pi.getThinkingLevel(), contextWindowUpdated,
					} });
				} catch (error) {
					await respond({ type: "response", id: request.id, success: false, error: error.message });
				}
			};
			pending = pending.then(run, run);
			await pending;
		},
	});
}
