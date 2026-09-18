/**
 * Turning the agent's event stream into something renderable.
 *
 * The events are a stream of deltas; the UI wants a stable ordered list. This
 * module owns that translation and nothing else — no DOM here, so replaying a
 * thousand buffered events after a reconnect costs nothing until the view is
 * asked to draw.
 *
 * Rendering leans on `message_update.message`, which carries the whole partial
 * message rather than only the delta. Replacing content wholesale is both
 * simpler and immune to a dropped delta.
 */

import type { AgentEvent, HistoricalStepsMessage, HistoryMessage, LoggedMessage, ProjectedEntry } from "../transport.js";
import { sessionEndStatus } from "./session-status.js";

export interface DeferredThinking {
	seq: number;
	index: number;
	loading?: boolean;
	error?: string;
}

export interface TextBlock {
	type: "text" | "thinking";
	text: string;
	/** The excerpt is inline; the rest of a long historical passage is lazy. */
	deferred?: DeferredThinking;
	/** Open the details once when a deferred body has just arrived. */
	open?: boolean;
}

export interface UserItem {
	kind: "user";
	id: string;
	text: string;
}

export interface AssistantItem {
	kind: "assistant";
	id: string;
	blocks: TextBlock[];
	/** Explicit calls from the same source message, including deferred history. */
	toolReferences?: ToolReference[];
	done: boolean;
	/** When this message began, for the elapsed clock while it streams. */
	startedAt: number;
	/** When the TURN this belongs to began — see `Transcript.turnStartedAt`. */
	turnStartedAt: number;
}

export interface ToolReference {
	id: string;
	name: string;
	preview: string;
	from?: number;
	through?: number;
}

export interface ToolItem {
	kind: "tool";
	id: string;
	name: string;
	args: Record<string, unknown>;
	/** When the call started, for the elapsed clock while it runs. */
	startedAt: number;
	/** When the TURN this belongs to began — see `Transcript.turnStartedAt`. */
	turnStartedAt: number;
	partial?: string;
	result?: string;
	isError: boolean;
	/**
	 * `stopped`: its turn ended without it reporting an end. A call arrives inside
	 * the assistant message, before it runs, so a turn stopped at that moment
	 * leaves a call that never ran and never will.
	 */
	state: "running" | "done" | "stopped";
	/**
	 * The session a `session_start` call produced, when this tool was one.
	 *
	 * The only tool result the UI can act on rather than merely show: what it
	 * started is a real session with its own transcript, and this row is where
	 * the user is standing at the moment it happens.
	 */
	childId?: string;
	/**
	 * Which agent that child actually runs.
	 *
	 * The hub resolves it — a `session_start` that names no agent gets the
	 * host's default — and returns the resolved name, so this is the only place
	 * the card can learn it before the child reaches the roster. Without it a
	 * Codex child started by a delegating agent read as the generic "Agent" for
	 * as long as it was queued, which on a cluster is the whole interesting part
	 * of its life.
	 */
	childAgent?: string;
}

/**
 * A turn the HUB started, because a watch this session created fired.
 *
 * Its own kind rather than a user bubble. The hub synthesises a `user_message`
 * echo for the prompts it sends, which is right for the phone's own prompts and
 * wrong for this one: drawing a hub-injected nudge in the user's bubble tells
 * the user they said something they never said, and leaves them reading a reply
 * to it. See docs/notifications.md.
 */
export interface WakeItem {
	kind: "wake";
	id: string;
	text: string;
}

export interface NoticeItem {
	kind: "notice";
	id: string;
	text: string;
	level: "info" | "warn" | "error";
}

export interface StepsItem {
	kind: "steps";
	id: string;
	source: "session" | "codex";
	from: number;
	through: number;
	count: number;
	commandCount?: number;
	/** Thinking folded into this run; with no tools in it, that is the whole run. */
	thoughts?: number;
	loading: boolean;
	error?: string;
	/** Steps the hub had to leave out of the fetched page, from the front. */
	omitted?: number;
	/** Present only after the user explicitly opens this historical group. */
	items?: Array<AssistantItem | ToolItem>;
}

export type Item = UserItem | AssistantItem | ToolItem | WakeItem | NoticeItem | StepsItem;

interface Content {
	type: string;
	text?: string;
	thinking?: string;
	deferred?: boolean;
	id?: string;
	name?: string;
	arguments?: Record<string, unknown>;
}

export class Transcript {
	items: Item[] = [];
	busy = false;
	private currentAssistant: AssistantItem | undefined;
	/** Ephemeral row shown after agent_start, before Codex emits real content. */
	private workingAssistant: AssistantItem | undefined;
	private tools = new Map<string, ToolItem>();
	/**
	 * When the turn in flight began.
	 *
	 * The "working" card counts from here, and not from its own first step,
	 * because its first step keeps being replaced: the placeholder row gives way
	 * to a message, the message grows text and leaves for the answer flow, the
	 * tool that follows starts a fresh card. Every one of those hand-offs would
	 * reset a per-card clock to zero, and a counter that jumps backwards while
	 * the agent is still working is worse than no counter — it reads as a
	 * restart. One stamp per turn, carried by every item the turn produces,
	 * survives all of it.
	 */
	private turnStartedAt: number | undefined;
	private counter = 0;
	/**
	 * Prompts this client rendered optimistically, awaiting their echo.
	 *
	 * The composer shows a prompt the instant it is typed, but the hub also logs
	 * it so the transcript survives replay. Without this queue the live session
	 * would show every prompt twice — once local, once from the log.
	 */
	private pendingEchoes: string[] = [];
	private historyItems: Item[] = [];
	private connectionLog = new Map<number, string>();
	private historyConnectionDetails: string[] = [];

	/** Connection chatter belongs to session details, outside the conversation. */
	get connectionDetails(): string[] {
		return [...this.historyConnectionDetails, ...[...this.connectionLog].sort(([a], [b]) => a - b).map(([, text]) => text)].slice(-100);
	}

	recordStatus(entry: Extract<LoggedMessage, { type: "status" }>): void {
		this.connectionLog.set(entry.seq, entry.detail ? `${entry.state}: ${entry.detail}` : entry.state);
		if (this.connectionLog.size > 100) this.connectionLog.delete(Math.min(...this.connectionLog.keys()));
	}

	reset(): void {
		this.items = [];
		this.busy = false;
		this.currentAssistant = undefined;
		this.workingAssistant = undefined;
		this.tools.clear();
		this.turnStartedAt = undefined;
		this.counter = 0;
		this.pendingEchoes = [];
		this.historyItems = [];
		this.connectionLog.clear();
		this.historyConnectionDetails = [];
	}

	/** Replace the immutable Codex prefix without disturbing live hub events. */
	setHistory(entries: ProjectedEntry[]): void {
		const previous = new Map(this.historyItems.map((item) => [item.id, item]));
		this.historyConnectionDetails = entries.filter((entry) => entry.kind === "status").map((entry) => entry.text);
		this.historyItems = entries.filter((entry) => entry.kind !== "status").map((entry) => {
			const item = projectedItem(entry);
			const old = previous.get(item.id);
			if (item.kind !== "steps" || old?.kind !== "steps") return item;
			if (item.from !== old.from || item.through !== old.through) return item;
			return { ...item, loading: old.loading, error: old.error, omitted: old.omitted, items: old.items };
		});
		const live = this.items.filter((item) => !item.id.startsWith("h:"));
		this.items = [...this.historyItems, ...live];
	}

	/**
	 * Replay an older bounded page and place it above the session events already
	 * on screen, but below an adopted Codex prefix (`h:*`).
	 */
	prependHistory(entries: HistoryMessage[]): void {
		if (entries.length === 0) return;
		const older = new Transcript();
		for (const entry of entries) {
			if (entry.type === "history_steps") older.applyHistoricalSteps(entry);
			else if (entry.type === "event") older.apply(entry.event, entry.ts, entry.seq);
			else {
				this.recordStatus(entry);
				if (entry.state === "dead") {
					const ended = sessionEndStatus(entry.detail ?? "");
					older.notice(ended.label, ended.tone === "error" ? "error" : "info");
				}
			}
		}

		/**
		 * An answer still open at the page's newer edge is already on screen.
		 *
		 * A streamed message is logged as a run of whole-message snapshots, and
		 * the hub collapses a run of them only as far as ONE page's slice reaches
		 * — so a message long enough to span pages leaves a snapshot of itself in
		 * every page it touches. Each page replays in its own model, so nothing
		 * downstream could tell that those snapshots are one message: the reader
		 * scrolling back through a long Codex answer got the same answer again
		 * and again, each copy a shorter prefix of the one below it.
		 *
		 * Pages only ever arrive newest-first, so whatever continues past this
		 * page's edge has already been drawn from a later page — and drawn more
		 * completely, being a later snapshot of the same message. Read before
		 * `finishActivity`, which closes the row precisely so that it stops
		 * spinning, and would otherwise erase the distinction this depends on.
		 */
		const unfinished = older.currentAssistant?.done === false ? older.currentAssistant : undefined;
		older.finishActivity();

		// Each page replays in an isolated model. Prefix its local ids so notices
		// and assistant rows from two pages can never collide in TranscriptView.
		const page = entries[0]?.seq ?? 0;
		for (const item of older.items) item.id = `p${page}:${item.id}`;
		const existing = new Set(this.items.map((item) => item.id));
		const unique = older.items.filter((item) => item !== unfinished && !existing.has(item.id));
		let afterPrefix = 0;
		while (this.items[afterPrefix]?.id.startsWith("h:")) afterPrefix++;
		this.items.splice(afterPrefix, 0, ...unique);
	}

	/**
	 * Say, above the oldest row, that the conversation began before it.
	 *
	 * The hub keeps a session's log in two files and deletes the older when it
	 * rotates again, so a long session can outlive its own start. Paging then
	 * stops at the oldest row the hub still has — rightly, there is nothing left
	 * to fetch — and a reader took that row for the beginning.
	 */
	markStartTrimmed(): void {
		if (this.items.some((item) => item.id === "trimmed-start")) return;
		let afterPrefix = 0;
		while (this.items[afterPrefix]?.id.startsWith("h:")) afterPrefix++;
		this.items.splice(afterPrefix, 0, { kind: "notice", id: "trimmed-start", level: "info", text: "Earlier messages are no longer kept on the hub." });
	}

	applyHistoricalSteps(message: HistoricalStepsMessage): boolean {
		if (this.findSteps(message.from, message.through)) return false;
		this.items.push({
			kind: "steps",
			id: `s${message.from}-${message.through}`,
			source: "session",
			from: message.from,
			through: message.through,
			count: message.count,
			commandCount: message.commandCount,
			thoughts: message.thoughts,
			loading: false,
		});
		this.currentAssistant = undefined;
		return true;
	}

	setStepsLoading(from: number, through: number, source: "session" | "codex" = "session"): string | undefined {
		const item = this.findSteps(from, through, source);
		if (!item || item.loading || item.items) return undefined;
		item.loading = true;
		item.error = undefined;
		return item.id;
	}

	resolveSteps(from: number, through: number, entries: LoggedMessage[], omitted = 0): string | undefined {
		const item = this.findSteps(from, through, "session");
		if (!item) return undefined;
		item.omitted = omitted > 0 ? omitted : undefined;
		const details = new Transcript();
		for (const entry of entries) {
			if (entry.type === "event") details.apply(entry.event, entry.ts, entry.seq);
		}
		details.finishActivity();
		item.items = details.items
			.filter((candidate): candidate is AssistantItem | ToolItem => isStepItem(candidate))
			.map((candidate) => ({ ...candidate, id: `${item.id}:${candidate.id}` }));
		item.loading = false;
		item.error = undefined;
		return item.id;
	}

	resolveCodexSteps(from: number, through: number, entries: ProjectedEntry[]): string | undefined {
		const item = this.findSteps(from, through, "codex");
		if (!item) return undefined;
		item.items = entries
			.map(projectedItem)
			.filter((candidate): candidate is AssistantItem | ToolItem => isStepItem(candidate))
			.map((candidate) => ({ ...candidate, id: `${item.id}:${candidate.id}` }));
		// The reader has no hub-side `omitted` here, and needs none: the summary
		// and the detail are the same projection filtered the same way, so what
		// is missing is simply what did not arrive.
		const missing = item.count - item.items.length;
		item.omitted = missing > 0 ? missing : undefined;
		item.loading = false;
		item.error = undefined;
		return item.id;
	}

	failSteps(from: number, through: number, message: string, source: "session" | "codex" = "session"): boolean {
		const item = this.findSteps(from, through, source);
		if (!item) return false;
		item.loading = false;
		item.error = message;
		return true;
	}

	setThinkingLoading(seq: number, index: number): boolean {
		const block = this.findDeferredThinking(seq, index);
		if (!block?.deferred) return false;
		block.deferred.loading = true;
		block.deferred.error = undefined;
		return true;
	}

	resolveThinking(seq: number, blocks: Array<{ index: number; text: string }>): boolean {
		let changed = false;
		for (const loaded of blocks) {
			const block = this.findDeferredThinking(seq, loaded.index);
			if (!block?.deferred) continue;
			block.text = loaded.text;
			block.deferred = undefined;
			block.open = true;
			changed = true;
		}
		return changed;
	}

	failThinking(seq: number, index: number, message: string): boolean {
		const block = this.findDeferredThinking(seq, index);
		if (!block?.deferred) return false;
		block.deferred.loading = false;
		block.deferred.error = message;
		return true;
	}

	/** Show a prompt immediately, before the hub has echoed it back. */
	echoLocal(text: string): void {
		this.pendingEchoes.push(text);
		this.items.push({ kind: "user", id: `u${this.counter++}`, text });
		this.currentAssistant = undefined;
	}

	/**
	 * Returns true when anything changed and a redraw is worthwhile.
	 *
	 * `ts` is the hub's stamp on the logged event — see `clockOf`. It is what
	 * makes the elapsed clock survive a reconnect: a replayed turn is as old as
	 * it really is, not as old as this client's view of it.
	 */
	apply(event: AgentEvent, ts?: number, historySeq?: number): boolean {
		const at = clockOf(ts);
		switch (event.type) {
			case "user_message": {
				// Synthesised by the hub so the transcript survives replay: Pi
				// emits no event for the prompt we ourselves sent.
				const text = typeof event.text === "string" ? event.text : "";
				// Already on screen from the optimistic echo — drop the duplicate.
				if (this.pendingEchoes[0] === text) {
					this.pendingEchoes.shift();
					return false;
				}
				this.items.push({ kind: "user", id: `u${this.counter++}`, text });
				this.currentAssistant = undefined;
				return true;
			}

			case "wake_message": {
				// Synthesised by the hub when a watch fired. Never matched against
				// `pendingEchoes`: the user did not type it, so there is no
				// optimistic copy of it on screen to deduplicate against.
				const text = typeof event.text === "string" ? event.text : "";
				this.items.push({ kind: "wake", id: `w${this.counter++}`, text: stripWakeMarker(text) });
				this.currentAssistant = undefined;
				return true;
			}

			case "agent_start":
				this.busy = true;
				this.turnStartedAt = at;
				if (!this.workingAssistant) {
					this.workingAssistant = { kind: "assistant", id: `a${this.counter++}`, blocks: [], done: false, startedAt: at, turnStartedAt: this.turnOpenedAt(at) };
					this.items.push(this.workingAssistant);
				}
				return true;

			case "agent_end":
				this.busy = false;
				this.turnStartedAt = undefined;
				this.clearWorking();
				if (this.currentAssistant) this.currentAssistant.done = true;
				this.currentAssistant = undefined;
				// Stopping a turn while the model is still writing a call ends the
				// message as `aborted`, and no tool_execution_* ever follows. Waiting
				// for the session to go idle is not enough: a prompt sent straight
				// after the stop keeps it busy, and the spinner with it.
				for (const tool of this.tools.values()) if (tool.state === "running") tool.state = "stopped";
				return true;

			case "message_start": {
				const message = event.message as { role?: string } | undefined;
				if (message?.role !== "assistant") return false;
				this.clearWorking();
				this.currentAssistant = { kind: "assistant", id: `a${this.counter++}`, blocks: [], done: false, startedAt: at, turnStartedAt: this.turnOpenedAt(at) };
				this.items.push(this.currentAssistant);
				return true;
			}

			case "message_update":
			case "message_end": {
				const message = event.message as
					| { role?: string; content?: unknown; stopReason?: unknown; errorMessage?: unknown; toolReferences?: unknown }
					| undefined;
				if (message?.role !== "assistant") return false;
				this.clearWorking();
				if (!this.currentAssistant) {
					// A reconnect can drop us mid-message; adopt it rather than losing it.
					this.currentAssistant = { kind: "assistant", id: `a${this.counter++}`, blocks: [], done: false, startedAt: at, turnStartedAt: this.turnOpenedAt(at) };
					this.items.push(this.currentAssistant);
				}
				this.currentAssistant.blocks = extractBlocks(message.content, historySeq);
				const calls = extractToolCalls(message.content);
				this.currentAssistant.toolReferences = calls.length ? calls.map(call => {
					const args = call.arguments;
					const preview = args.command ?? args.cmd ?? args.path ?? args.file_path ?? args.pattern ?? args.query ?? "";
					return { id: call.id, name: call.name, preview: String(preview).slice(0, 500) };
				}) : Array.isArray(message.toolReferences) ? message.toolReferences.filter(isToolReference) : undefined;
				for (const call of calls) {
					this.ensureTool(call.id, call.name, call.arguments, at);
				}
				if (event.type === "message_end") {
					this.currentAssistant.done = true;
					// A turn that failed still ends tidily: `agent_end` fires, the
					// spinner stops, and the assistant message is simply EMPTY. On a
					// phone that is indistinguishable from the agent having nothing to
					// say, and an invalidated auth token read for days as "the agent
					// stopped answering". The reason is right here in the event —
					// say it.
					const failure = errorText(message);
					if (failure && !this.currentAssistant.blocks.length) {
						this.items.push({
							kind: "notice",
							id: `n${this.counter++}`,
							level: "error",
							text: failure,
						});
					}
					this.currentAssistant = undefined;
				}
				return true;
			}

			case "tool_execution_start": {
				this.clearWorking();
				const id = String(event.toolCallId ?? "");
				const tool = this.ensureTool(id, String(event.toolName ?? "tool"), event.args as Record<string, unknown>, at);
				tool.state = "running";
				return true;
			}

			case "tool_execution_update": {
				const tool = this.tools.get(String(event.toolCallId ?? ""));
				if (!tool) return false;
				tool.partial = contentToText(event.partialResult);
				return true;
			}

			case "tool_execution_end": {
				this.clearWorking();
				const id = String(event.toolCallId ?? "");
				const tool = this.ensureTool(id, String(event.toolName ?? "tool"), {}, at);
				tool.result = contentToText(event.result);
				tool.isError = event.isError === true;
				tool.state = "done";
				tool.partial = undefined;
				// The cluster extension already returns the new session's id in
				// `details`, so this needs nothing parsed out of prose — see
				// cluster/agent-sessions-extension.js.
				if (tool.name === "session_start" && !tool.isError) {
					const details = resultDetails(event.result);
					if (typeof details?.sessionId === "string") tool.childId = details.sessionId;
					if (typeof details?.agent === "string") tool.childAgent = details.agent;
				}
				return true;
			}

			case "auto_retry_start": {
				// Say what actually went wrong. Pi raises this for ANY failed
				// call, so "model overloaded" was a guess — and a costly one: a real
				// incident reported `fetch failed` (the agent had no route to its
				// API at all) and read on the phone as the model being busy.
				const why = typeof event.errorMessage === "string" && event.errorMessage ? `: ${event.errorMessage}` : "";
				this.items.push({
					kind: "notice",
					id: `n${this.counter++}`,
					level: "warn",
					text: `Call failed${why} — retrying (attempt ${event.attempt ?? "?"}/${event.maxAttempts ?? "?"})`,
				});
				return true;
			}

			case "auto_retry_end": {
				// Only the giving-up case. A successful retry already showed its
				// attempts, and the answer arriving is the good news.
				if (event.success !== false) return false;
				this.items.push({
					kind: "notice",
					id: `n${this.counter++}`,
					level: "error",
					text: `Gave up after ${event.attempt ?? "?"} attempts: ${String(event.finalError ?? "unknown error")}`,
				});
				return true;
			}

			case "compaction_start":
				this.items.push({ kind: "notice", id: `n${this.counter++}`, level: "info", text: "Compacting context…" });
				return true;

			case "compaction_end":
				// Without the outcome, a compaction that failed or was cancelled looks
				// exactly like one still running.
				if (event.aborted) this.notice("Context compaction cancelled", "info");
				else if (event.errorMessage) this.notice(String(event.errorMessage), "error");
				else if (event.result) this.notice("Context compacted", "info");
				else return false;
				return true;

			case "notice": {
				// Not the agent's voice: the hub and the codex shim raise these to say
				// what happened to a message you sent — queued behind a turn, or never
				// delivered at all. Silence there is the failure this exists to end.
				const level = event.level === "error" || event.level === "warn" ? event.level : "info";
				const text = String(event.text ?? "").trim();
				if (!text) return false;
				if (level === "error") this.clearWorking();
				this.notice(text, level);
				return true;
			}

			case "extension_error": {
				this.clearWorking();
				const error = String(event.error ?? "");
				const modelAdvisory = /recorded with model .* resuming with/i.test(error);
				this.items.push({
					kind: "notice",
					id: `n${this.counter++}`,
					level: modelAdvisory ? "warn" : "error",
					text: modelAdvisory ? `Model changed: ${error}` : `Extension error: ${error}`,
				});
				return true;
			}

			default:
				return false;
		}
	}

	/** A non-event lifecycle state (archive/death) also ends visible activity. */
	finishActivity(): void {
		this.busy = false;
		this.turnStartedAt = undefined;
		this.clearWorking();
		if (this.currentAssistant) this.currentAssistant.done = true;
		this.currentAssistant = undefined;
		// A cut history window can contain a tool start without its completion.
		// Once the hub says the turn is idle, that row is historical too and must
		// not retain a spinner or keep the elapsed clock armed forever.
		// Only what is still running: a call its turn already marked stopped did not run.
		for (const tool of this.tools.values()) if (tool.state === "running") tool.state = "done";
	}

	/** Reconcile replayed lifecycle events with the hub's current turn state. */
	syncActivity(busy: boolean): void {
		if (!busy) {
			this.finishActivity();
			return;
		}
		this.busy = true;
		const hasVisibleWork =
			this.workingAssistant !== undefined ||
			(this.currentAssistant !== undefined && !this.currentAssistant.done) ||
			[...this.tools.values()].some((tool) => tool.state === "running");
		if (hasVisibleWork) return;

		// A very large current turn can begin before the byte-bounded tail. Keep
		// the live state honest even when its agent_start fell outside the window.
		const at = Date.now();
		this.turnStartedAt ??= at;
		this.workingAssistant = {
			kind: "assistant",
			id: `a${this.counter++}`,
			blocks: [],
			done: false,
			startedAt: at,
			turnStartedAt: this.turnOpenedAt(at),
		};
		this.items.push(this.workingAssistant);
	}

	notice(text: string, level: NoticeItem["level"] = "info"): void {
		const last = this.items[this.items.length - 1];
		// Status churn (reconnecting → running → reconnecting) would otherwise
		// fill the transcript with near-identical lines.
		if (last?.kind === "notice" && last.text === text) return;
		this.items.push({ kind: "notice", id: `n${this.counter++}`, text, level });
	}

	private ensureTool(id: string, name: string, args: Record<string, unknown> | undefined, at: number): ToolItem {
		let tool = this.tools.get(id);
		if (!tool) {
			tool = { kind: "tool", id, name, args: args ?? {}, isError: false, state: "running", startedAt: at, turnStartedAt: this.turnOpenedAt(at) };
			this.tools.set(id, tool);
			this.items.push(tool);
		} else {
			if (name && name !== "tool") tool.name = name;
			if (args && Object.keys(args).length) tool.args = args;
		}
		return tool;
	}

	/**
	 * The stamp every item of this turn shares.
	 *
	 * Normally `agent_start` opens the turn, but a reconnect can drop us into
	 * the middle of one — the events before it were replayed to somebody else,
	 * or the agent was already working when we attached. Then the first thing
	 * we see opens the turn, which dates it later than the truth but never
	 * earlier, and never resets it mid-flight.
	 */
	private turnOpenedAt(at: number): number {
		if (this.turnStartedAt === undefined) this.turnStartedAt = at;
		return this.turnStartedAt;
	}

	private clearWorking(): void {
		if (!this.workingAssistant) return;
		const index = this.items.indexOf(this.workingAssistant);
		if (index >= 0) this.items.splice(index, 1);
		this.workingAssistant = undefined;
	}

	private findDeferredThinking(seq: number, index: number): TextBlock | undefined {
		for (const item of this.items) {
			if (item.kind !== "assistant") continue;
			const found = item.blocks.find((block) => block.deferred?.seq === seq && block.deferred.index === index);
			if (found) return found;
		}
		return undefined;
	}

	private findSteps(from: number, through: number, source: "session" | "codex" = "session"): StepsItem | undefined {
		return this.items.find(
			(item): item is StepsItem => item.kind === "steps" && item.source === source && item.from === from && item.through === through,
		);
	}
}

function isStepItem(item: Item): boolean {
	return item.kind === "tool" || (item.kind === "assistant" && item.blocks.length > 0 && item.blocks.every((block) => block.type === "thinking"));
}

/**
 * When something started, on a clock this device can subtract from.
 *
 * The hub stamps every entry it logs, and that stamp — not the moment the
 * phone happened to receive it — is when the work began: a reconnect replays
 * a turn that has been running for three minutes, and starting its clock at
 * zero would say the opposite of the truth.
 *
 * Two clocks are involved, though, and a phone whose own is off by an hour
 * would turn the stamp into nonsense — a negative age, or a turn that just
 * started reading as ancient. A stamp that cannot have come from the same
 * clock as ours is therefore discarded in favour of now, which is wrong by at
 * most the age of the replay.
 */
function clockOf(ts: number | undefined): number {
	const now = Date.now();
	if (typeof ts !== "number" || !Number.isFinite(ts)) return now;
	if (ts > now + 5_000 || now - ts > 24 * 60 * 60 * 1000) return now;
	return ts;
}

function projectedItem(entry: ProjectedEntry): Item {
	const id = `h:${entry.seq}`;
	switch (entry.kind) {
		case "user":
			return { kind: "user", id, text: entry.text };
	case "assistant":
			return { kind: "assistant", id, blocks: [{ type: "text", text: entry.text }], done: true, startedAt: entry.ts ?? 0, turnStartedAt: entry.ts ?? 0 };
		case "thinking":
			return { kind: "assistant", id, blocks: [{ type: "thinking", text: entry.text }], done: true, startedAt: entry.ts ?? 0, turnStartedAt: entry.ts ?? 0 };
		case "tool": {
			const arrow = entry.text.indexOf(" → ");
			const head = arrow >= 0 ? entry.text.slice(0, arrow) : entry.text;
			const name = head.trim().split(/\s+/, 1)[0] || "tool";
			return {
				kind: "tool",
				id,
				name,
				args: {},
				startedAt: entry.ts ?? 0,
				turnStartedAt: entry.ts ?? 0,
				result: entry.text,
				isError: /\bfailed\b/i.test(head),
				state: "done",
			};
		}
		case "status":
		case "notice":
			return { kind: "notice", id, text: entry.text, level: "info" };
		case "steps": {
			const from = entry.from ?? entry.seq;
			const through = entry.through ?? entry.seq;
			return {
				kind: "steps",
				id: `h:s${from}-${through}`,
				source: "codex",
				from,
				through,
				count: entry.count ?? 0,
				commandCount: entry.commandCount,
				loading: false,
			};
		}
	}
}

function extractBlocks(content: unknown, historySeq?: number): TextBlock[] {
	if (typeof content === "string") return content ? [{ type: "text", text: content }] : [];
	if (!Array.isArray(content)) return [];
	const blocks: TextBlock[] = [];
	for (const [index, raw] of (content as Content[]).entries()) {
		if (raw?.type === "text" && raw.text) blocks.push({ type: "text", text: raw.text });
		else if (raw?.type === "thinking" && raw.deferred === true && historySeq !== undefined) {
			blocks.push({ type: "thinking", text: raw.thinking ?? raw.text ?? "", deferred: { seq: historySeq, index } });
		} else if (raw?.type === "thinking" && (raw.thinking || raw.text)) blocks.push({ type: "thinking", text: raw.thinking || raw.text || "" });
	}
	return blocks;
}

function extractToolCalls(content: unknown): Array<{ id: string; name: string; arguments: Record<string, unknown> }> {
	if (!Array.isArray(content)) return [];
	const calls: Array<{ id: string; name: string; arguments: Record<string, unknown> }> = [];
	for (const raw of content as Content[]) {
		if (raw?.type === "toolCall" && raw.id) {
			calls.push({ id: raw.id, name: raw.name ?? "tool", arguments: raw.arguments ?? {} });
		}
	}
	return calls;
}

function isToolReference(value: unknown): value is ToolReference {
	if (!value || typeof value !== "object") return false;
	const reference = value as ToolReference;
	return typeof reference.id === "string" && typeof reference.name === "string" && typeof reference.preview === "string" &&
		(reference.from === undefined || (Number.isSafeInteger(reference.from) && reference.from > 0)) &&
		(reference.through === undefined || (Number.isSafeInteger(reference.through) && reference.through >= (reference.from ?? 1)));
}

/**
 * The `details` half of a tool result.
 *
 * `content` is what the model reads; `details` is the structured companion a
 * tool returns beside it, and it is where a delegation's session id lives.
 */
function resultDetails(result: unknown): Record<string, unknown> | undefined {
	if (!result || typeof result !== "object") return undefined;
	const details = (result as { details?: unknown }).details;
	if (!details || typeof details !== "object" || Array.isArray(details)) return undefined;
	return details as Record<string, unknown>;
}

/**
 * The reason a turn ended badly, when it did.
 *
 * `stopReason: "error"` is the agent saying the turn produced nothing and why.
 * Guarded on the string being non-empty so a failure with no explanation does
 * not render as a blank red row, which says less than the silence it replaces.
 */
function errorText(message: { stopReason?: unknown; errorMessage?: unknown } | undefined): string | undefined {
	if (message?.stopReason !== "error") return undefined;
	const why = typeof message.errorMessage === "string" ? message.errorMessage.trim() : "";
	return why ? why : "The agent ended the turn with an error but gave no reason.";
}

/** Pi tool results are `{content: [{type:"text", text}], details}`. */
function contentToText(result: unknown): string {
	if (!result || typeof result !== "object") return "";
	const content = (result as { content?: unknown }).content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((part) => {
			const p = part as { type?: string; text?: string };
			if (p?.type === "text") return p.text ?? "";
			if (p?.type === "image") return "[image]";
			return "";
		})
		.filter(Boolean)
		.join("\n");
}

/**
 * Drop the marker the hub puts in front of a wake-up.
 *
 * The text is written for the *agent*, which has no way to be told a prompt's
 * origin any other way — `docs/protocol.md` §3.5 records that as a gap in the
 * vocabulary, and building a second agent confirmed it, since `codex exec
 * resume` takes a prompt and nothing else. The phone has a better way to say
 * it: the row looks different. So the marker is the agent's, and the styling is
 * the user's, and neither has to read the other's.
 */
function stripWakeMarker(text: string): string {
	return text.replace(/^\[[^\]]*\]\s*/, "").trim();
}
