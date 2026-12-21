import type { ContextUsage, TokenUsage } from "./protocol.js";

function tokenCount(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function tokenUsage(raw: unknown, pi = false): TokenUsage | undefined {
	if (!raw || typeof raw !== "object") return;
	const counts = raw as Record<string, unknown>;
	const cachedInputTokens = pi ? counts.cacheRead : counts.cachedInputTokens;
	const outputTokens = pi ? counts.output : counts.outputTokens;
	let inputTokens = counts.inputTokens;
	if (pi) {
		// Pi reports disjoint buckets. A cache write also processes fresh input.
		if (!tokenCount(counts.input) || !tokenCount(counts.cacheWrite) || !tokenCount(cachedInputTokens)) return;
		inputTokens = counts.input + counts.cacheWrite + cachedInputTokens;
	}
	if (!tokenCount(inputTokens) || !tokenCount(cachedInputTokens) || cachedInputTokens > inputTokens || !tokenCount(outputTokens)) return;
	return { inputTokens, cachedInputTokens, outputTokens };
}

interface Reading {
	snapshot: ContextUsage;
	model?: string;
	approximate: boolean;
	connected: boolean;
	disabled: boolean;
	generation: number;
	waitForModel: boolean;
	compacting: boolean;
	selecting: boolean;
	inFlight: boolean;
	dirty: boolean;
	timer?: ReturnType<typeof setTimeout>;
}

/** Context is a runtime observation, never transcript activity or tokens spent. */
export class ContextUsageTracker {
	private readings = new Map<string, Reading>();
	constructor(
		private rpc: (id: string) => Promise<Record<string, unknown>>,
		private changed: () => void,
		private delay = 250,
	) {}

	get(id: string): ContextUsage | undefined { return this.readings.get(id)?.snapshot; }

	connect(id: string, approximate: boolean, model?: string): void {
		this.disconnect(id);
		this.readings.set(id, {
			snapshot: { state: "waiting" }, model, approximate, connected: true,
			disabled: false, generation: 0, waitForModel: false, compacting: false, selecting: false,
			inFlight: false, dirty: false,
		});
		this.refresh(id);
	}

	disconnect(id: string): void {
		const reading = this.readings.get(id);
		if (!reading) return;
		clearTimeout(reading.timer);
		reading.timer = undefined;
		reading.connected = false;
		reading.generation++;
		this.publish(reading, { ...reading.snapshot, state: reading.snapshot.tokens != null ? "stale" : "waiting" });
	}

	model(id: string, model: string): void {
		const reading = this.readings.get(id);
		if (!reading || reading.model === model) return;
		reading.generation++;
		reading.waitForModel = !!reading.model;
		reading.model = model;
		this.publish(reading, { state: "waiting", model, sessionUsage: reading.snapshot.sessionUsage });
		this.refresh(id);
	}

	selection(id: string, active: boolean): void {
		const reading = this.readings.get(id);
		if (!reading) return;
		reading.selecting = active;
		reading.generation++;
		if (!active) this.refresh(id);
	}

	/** Pi's stats can pair old assistant usage with a newly selected model. */
	assistant(id: string, message: unknown): void {
		const reading = this.readings.get(id);
		if (!reading?.connected || !message || typeof message !== "object") return;
		const msg = message as Record<string, unknown>;
		if (msg.role !== "assistant" || msg.stopReason === "error" || msg.stopReason === "aborted") return;
		const model = typeof msg.model === "string" && typeof msg.provider === "string" ? `${msg.provider}/${msg.model}` : undefined;
		if (!model || (reading.model && model !== reading.model) || reading.compacting) return;
		reading.waitForModel = false;
		if (reading.approximate) {
			reading.model ??= model;
			this.publish(reading, { ...reading.snapshot, model, lastRequest: tokenUsage(msg.usage, true) });
		}
	}

	compaction(id: string, active: boolean): void {
		const reading = this.readings.get(id);
		if (!reading || reading.compacting === active) return;
		reading.compacting = active;
		reading.generation++;
		this.publish(reading, { state: "compacting", model: reading.model, sessionUsage: reading.snapshot.sessionUsage });
		if (!active) this.refresh(id);
	}

	refresh(id: string): void {
		const reading = this.readings.get(id);
		if (!reading?.connected || reading.disabled || reading.compacting || reading.selecting) return;
		reading.dirty = true;
		if (reading.inFlight) return;
		clearTimeout(reading.timer);
		reading.timer = setTimeout(() => { reading.timer = undefined; void this.read(id, reading); }, this.delay);
		reading.timer.unref?.();
	}

	private async read(id: string, reading: Reading): Promise<void> {
		if (!reading.connected || reading.disabled || reading.compacting || reading.selecting) return;
		const generation = reading.generation;
		const current = () => this.readings.get(id) === reading && reading.connected && reading.generation === generation;
		reading.inFlight = true;
		reading.dirty = false;
		try {
			const reply = await this.rpc(id);
			if (!current()) return;
			if (reply.success === false) {
				if (/unknown|unsupported|not supported|unrecognized|not implemented/i.test(String(reply.error))) {
					reading.disabled = true;
					this.publish(reading, { ...reading.snapshot, state: "unavailable" });
					return;
				}
				throw new Error("Context refresh failed");
			}
			const data = reply.data as { tokens?: unknown; contextUsage?: Partial<Record<keyof ContextUsage, unknown>> } | undefined;
			const usage = data?.contextUsage;
			const sessionUsage = reading.approximate ? tokenUsage(data?.tokens, true) : tokenUsage(usage?.sessionUsage);
			if (!usage) {
				// Native adapters explicitly return tokens:null while waiting.
				// Some agents supply session counters without context capacity.
				reading.disabled = !sessionUsage;
				this.publish(reading, { ...reading.snapshot, state: "unavailable", model: reading.model, sessionUsage });
				return;
			}
			const model = typeof usage.model === "string" ? usage.model : reading.model;
			// A native snapshot carries its own model. Pi is gated on a new assistant.
			if ((reading.model && model !== reading.model) || (reading.waitForModel && !(usage.model && model === reading.model))) return;
			const lastRequest = reading.approximate ? reading.snapshot.lastRequest : tokenUsage(usage.lastRequest);
			const tokens = usage.tokens;
			const limit = usage.contextWindow;
			if (tokens === null) {
				const compacting = usage.state === "compacting" || (reading.snapshot.state === "compacting" && !lastRequest);
				this.publish(reading, { state: compacting ? "compacting" : "waiting", model, lastRequest, sessionUsage: sessionUsage ?? reading.snapshot.sessionUsage });
				return;
			}
			if (typeof tokens !== "number" || !Number.isFinite(tokens) || tokens < 0 || typeof limit !== "number" || !Number.isFinite(limit) || limit <= 0) throw new Error("Invalid context usage");
			reading.waitForModel = false;
			this.publish(reading, {
				state: "ready", tokens, contextWindow: limit, model, approximate: reading.approximate, lastRequest, sessionUsage,
				updatedAt: typeof usage.updatedAt === "number" && Number.isFinite(usage.updatedAt) ? usage.updatedAt : Date.now(),
			});
		} catch (error) {
			if (!current()) return;
			// Older shims silently ignore optional RPCs. Probe once per attachment.
			const timeout = /did not answer|timed? out|timeout/i.test(String(error));
			if (timeout) reading.disabled = true;
			this.publish(reading, { ...reading.snapshot, state: reading.snapshot.tokens != null ? "stale" : timeout ? "unavailable" : "waiting" });
		} finally {
			reading.inFlight = false;
			if (this.readings.get(id) === reading && reading.dirty) this.refresh(id);
		}
	}

	private publish(reading: Reading, snapshot: ContextUsage): void {
		if (JSON.stringify(reading.snapshot) === JSON.stringify(snapshot)) return;
		reading.snapshot = snapshot;
		this.changed();
	}

	forget(id: string): void { this.disconnect(id); this.readings.delete(id); }
	dispose(): void { for (const id of this.readings.keys()) this.disconnect(id); this.readings.clear(); }
}
