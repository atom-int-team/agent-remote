/**
 * agent-remote — where a turn's latency actually goes.
 *
 * Every claim about this system being slow has so far been an argument from
 * reading the code. This module is the other kind of evidence: one line per
 * turn, saying which hop took the time.
 *
 * **One clock.** The hub's. `session-log.ts` records that the hub and the
 * compute node disagree by ~277 ms, which is the same order as several of the
 * stages below — so a decomposition built from both clocks would report
 * differences that are pure offset. Everything here is measured by subtracting
 * two `Date.now()` reads taken in this process, which makes each stage a real
 * duration even though it spans machines. The price is that the stages are
 * round trips, not one-way legs, and `send` in particular is hub → runner →
 * child → ack, not hub → runner.
 *
 * What this deliberately does NOT measure is the phone → hub leg, for the same
 * reason: the phone's clock is not this one. That belongs on the phone, timed
 * against its own `prompt_accepted`.
 *
 *   begin()                    the hub takes the prompt
 *     │  open    ── the allocation and the child, when they weren't up already
 *     │  workflow ─ checking and reloading an out-of-date workflow extension
 *     │  model   ── verifying and applying the selected model
 *     │  hold    ── waiting for an agent that is settling or compacting
 *     │  send    ── the write reaching the child, confirmed by the runner ack
 *     │  start   ── the child accepting it, up to `agent_start`
 *     │  first   ── the model, up to the first thing a user can read
 *     │  tail    ── the rest of the answer, up to `agent_end`
 *   finish()
 *
 * `first` is the number the phone experiences as "nothing is happening". If it
 * dominates, no amount of transport work will help; if `open` or `send` does,
 * the model was never the problem.
 */

/**
 * Agent events that put something on the screen, and so end the stretch where
 * the phone shows a spinner and nothing else.
 *
 * `message_start` is in here even though it carries empty content: the shim
 * emits it immediately before `message_end` (codex-rpc-shim.py), so for codex
 * today it is the only honest first-token marker there is. When streaming prose
 * arrives, `message_update` starts winning and the number drops — which is
 * exactly the improvement worth being able to see.
 */
export const VISIBLE_EVENTS = new Set(["message_start", "message_update", "message_end", "tool_execution_start"]);

/** Stage boundaries, in the order a healthy turn passes through them. */
export const TURN_STAGES = ["open", "workflow", "model", "hold", "send", "start", "first", "tail"] as const;
export type TurnStage = (typeof TURN_STAGES)[number];

export type TurnOutcome = "done" | "failed" | "aborted" | "steered";

export interface TurnRecord {
	sessionId: string;
	host: string;
	agent?: string;
	/** Hub wall clock at `begin`, so a record can be lined up with the log. */
	startedAt: number;
	/**
	 * Milliseconds spent in each stage that was reached. A stage missing from
	 * here was never reached — a turn that failed during `send` has no `start`,
	 * and reporting one as 0 would read as "instant" rather than "never".
	 */
	stages: Partial<Record<TurnStage, number>>;
	/** Total from `begin` to `finish`, including any stage not broken out. */
	totalMs: number;
	outcome: TurnOutcome;
	detail?: string;
}

/** How many finished turns to keep for inspection. */
const RING = 200;

interface InFlight {
	sessionId: string;
	host: string;
	agent?: string;
	startedAt: number;
	/** Monotonic-ish cursor: the end of the last stage that closed. */
	last: number;
	stages: Partial<Record<TurnStage, number>>;
}

export class TurnTimings {
	private inFlight = new Map<string, InFlight>();
	private ring: TurnRecord[] = [];

	constructor(private log: (msg: string) => void) {}

	/**
	 * Start timing a turn.
	 *
	 * A prompt arriving while one is already in flight is steering, not a
	 * mistake (`session-registry.ts` sends it with `streamingBehavior: "steer"`).
	 * The turn already being measured is closed as `steered` rather than
	 * silently overwritten, because the steer's own latency — how long until the
	 * agent reacts to the interruption — is the interesting one, and it can only
	 * be measured from here.
	 */
	begin(sessionId: string, host: string, agent?: string): void {
		const existing = this.inFlight.get(sessionId);
		if (existing) this.close(existing, "steered", "superseded by a second prompt");
		const now = Date.now();
		this.inFlight.set(sessionId, { sessionId, host, agent, startedAt: now, last: now, stages: {} });
	}

	/**
	 * Close a stage and open the next.
	 *
	 * Marking a stage twice keeps the first: `first` is driven by whichever
	 * content event happens to arrive first, and every one after it is still the
	 * same "the user can now read something" moment.
	 */
	mark(sessionId: string, stage: TurnStage): void {
		const turn = this.inFlight.get(sessionId);
		if (!turn || turn.stages[stage] !== undefined) return;
		const now = Date.now();
		turn.stages[stage] = now - turn.last;
		turn.last = now;
	}

	/** True while a turn is being timed — used to avoid logging phantom ends. */
	has(sessionId: string): boolean {
		return this.inFlight.has(sessionId);
	}

	finish(sessionId: string, outcome: TurnOutcome, detail?: string): void {
		const turn = this.inFlight.get(sessionId);
		if (!turn) return;
		this.close(turn, outcome, detail);
	}

	private close(turn: InFlight, outcome: TurnOutcome, detail?: string): void {
		this.inFlight.delete(turn.sessionId);
		const record: TurnRecord = {
			sessionId: turn.sessionId,
			host: turn.host,
			agent: turn.agent,
			startedAt: turn.startedAt,
			stages: turn.stages,
			totalMs: Date.now() - turn.startedAt,
			outcome,
			detail,
		};
		this.ring.push(record);
		if (this.ring.length > RING) this.ring.splice(0, this.ring.length - RING);
		this.log(formatTurn(record));
	}

	/** Most recent first. For diagnostics. */
	recent(limit = 20): TurnRecord[] {
		return this.ring.slice(-limit).reverse();
	}

	/** Drop anything being timed for a session that is going away. */
	forget(sessionId: string): void {
		this.inFlight.delete(sessionId);
	}
}

/** `1.4s`, `840ms` — short enough that a whole turn fits on one line. */
export function humanMs(ms: number): string {
	if (ms < 1000) return `${Math.round(ms)}ms`;
	if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
	const min = Math.floor(ms / 60_000);
	return `${min}m${Math.round((ms % 60_000) / 1000)}s`;
}

export function formatTurn(r: TurnRecord): string {
	const parts = TURN_STAGES.filter((s) => r.stages[s] !== undefined).map((s) => `${s} ${humanMs(r.stages[s] as number)}`);
	const tag = r.outcome === "done" ? "" : ` ${r.outcome}${r.detail ? `: ${r.detail}` : ""}`;
	const who = `${r.host}${r.agent ? `/${r.agent}` : ""}`;
	return `[timing] ${r.sessionId.slice(0, 8)} ${who} ${humanMs(r.totalMs)}  ${parts.join(" · ") || "no stages reached"}${tag}`;
}
