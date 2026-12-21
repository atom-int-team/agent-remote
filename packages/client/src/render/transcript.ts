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
	/** Original event time, independent of the device clock used by the live spinner. */
	recordedAt?: number;
	/** Keep a native reasoning disclosure stable when its stream finishes. */
	nativeActivity?: boolean;
	kind: "assistant";
	id: string;
	blocks: TextBlock[];
	/** Explicit calls from the same source message, including deferred history. */
	toolReferences?: ToolReference[];
	done: boolean;
	/** Recorded time of the reply, or its last content update if the stream was interrupted. */
	replyAt?: number;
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
	recordedAt?: number;
	endedAt?: number;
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
	source?: "recovery";
}

export interface NoticeItem {
	kind: "notice";
	id: string;
	text: string;
	level: "info" | "warn" | "error";
}

export interface StepsItem {
	recordedAt?: number;
	endedAt?: number;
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
	private deltaBlocks = new Map<number, TextBlock>();
	/** Ephemeral row shown after agent_start, before Codex emits real content. */
	private workingAssistant: AssistantItem | undefined;
	private tools = new Map<string, ToolItem>();
 private nativeChildLinks = new Map<string, string>();
 private inheritedNativeTurns = new Set<string>();
	private nativeTurnKeys = new Map<string, Set<string>>();
	private nativeSnapshots = new Map<string, {revision: string; item: Item; activity: boolean}>();
	private nativePreserveActivity = new Set<string>();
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
	private pendingEchoes: Array<{ requestId?: string; item: UserItem; acceptedTurnId?: string; precedingNativeKeys: Set<string> }> = [];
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
		this.deltaBlocks.clear();
		this.workingAssistant = undefined;
		this.tools.clear();
  this.nativeChildLinks.clear();
  this.inheritedNativeTurns.clear();
		this.nativeSnapshots.clear();
		this.nativeTurnKeys.clear();
		this.nativePreserveActivity.clear();
		this.turnStartedAt = undefined;
		this.counter = 0;
		this.pendingEchoes = [];
		this.historyItems = [];
		this.connectionLog.clear();
		this.historyConnectionDetails = [];
	}

 /** Parent context is retained by Codex but omitted from the child transcript. */
 hideInheritedNativeTurns(threadId?: string, turns?: string[]): boolean {
  if (!threadId || !turns) return false;
  for (const turn of turns) this.inheritedNativeTurns.add(`${threadId}/${turn}/`);
  const removed = new Set<Item>();
  for (const [key, snapshot] of this.nativeSnapshots) {
   if (!this.inheritedNativeTurns.has(key.slice(0, key.lastIndexOf("/") + 1))) continue;
   removed.add(snapshot.item);
   this.nativeSnapshots.delete(key);
   this.tools.delete(snapshot.item.id);
  }
  this.items = this.items.filter(item => !removed.has(item));
  return removed.size > 0;
 }
	/** Reuse a local display slot only after native acceptance or an exact client ID. */
	private nativeEchoIndex(key: string, text: string, requestId?: unknown): number {
		const turnId = key.split("/").at(-2);
		return this.pendingEchoes.findIndex(echo =>
			typeof requestId === "string" && echo.requestId === requestId ||
			!!echo.acceptedTurnId && echo.acceptedTurnId === turnId && !echo.precedingNativeKeys.has(key) && echo.item.text === text);
	}

	private applyNativeSnapshot(event: AgentEvent, ts?: number, historySeq?: number): boolean {
		const at = clockOf(ts);
		const key = String(event.nativeKey);
		const revision = String(event.nativeRevision);
		const prefix = key.slice(0, key.lastIndexOf("/") + 1);
  if (this.inheritedNativeTurns.has(prefix)) return false;
		const authoritative = this.nativeTurnKeys.get(prefix);
		if (authoritative && !authoritative.has(key) && event.nativeActivity !== true) return false;
		// Journal compaction can leave a payload-free message_update header.
		// It must not consume the revision before its full snapshot arrives.
		if ((event.type === "message_update" || event.type === "message_end") && !event.message) return false;
		const previous = this.nativeSnapshots.get(key);
		if (previous?.revision === revision) return false;
		let item = previous?.item;
		if (event.type === "user_message") {
			const text = typeof event.text === "string" ? event.text : "";
			if (!item) {
				const pending = this.nativeEchoIndex(key, text, event.requestId);
				if (pending >= 0) item = this.pendingEchoes.splice(pending, 1)[0]!.item;
			}
			if (item?.kind === "user") item.text = text;
			else item = {kind:"user",id:`native:${key}`,text};
		} else if (event.type === "message_update" || event.type === "message_end") {
			const message = event.message as {content?: unknown} | undefined;
			this.clearWorking();
			if (item?.kind !== "assistant") item = {kind:"assistant",id:`native:${key}`,blocks:[],done:false,recordedAt:ts,startedAt:at,turnStartedAt:this.turnOpenedAt(at)};
			item.blocks = extractBlocks(message?.content, historySeq);
			item.nativeActivity = event.nativeActivity === true;
			if (!item.done || item.replyAt === undefined) item.replyAt = ts ?? item.replyAt;
			item.done = event.type === "message_end";
		} else if (event.type === "tool_execution_start" || event.type === "tool_execution_update" || event.type === "tool_execution_end") {
			this.clearWorking();
			if (item?.kind !== "tool") item = {kind:"tool",id:String(event.toolCallId ?? key),name:String(event.toolName ?? "tool"),args:{},recordedAt:ts,startedAt:at,turnStartedAt:this.turnOpenedAt(at),isError:false,state:"running"};
			if (typeof event.nativeChildSessionId === "string") item.childId = event.nativeChildSessionId;
			if (!item.childId) item.childId = this.nativeChildLinks.get(item.id);
			if (event.args) item.args = event.args as Record<string,unknown>;
			item.partial = event.type === "tool_execution_update" ? contentToText(event.partialResult) : undefined;
			item.result = event.type === "tool_execution_end" ? contentToText(event.result) : undefined;
			item.isError = event.isError === true;
			if (event.type === "tool_execution_end" || event.nativeStopped === true) item.endedAt ??= ts;
			item.state = event.nativeStopped === true ? "stopped" : event.type === "tool_execution_end" ? "done" : "running";
			this.tools.set(item.id,item);
		} else return false;
		if (!this.items.includes(item)) {
			// A canonical prompt can arrive after its live activity. Insert it at
			// the start of this turn, never below the answer it caused.
			const siblings = [...this.nativeSnapshots].filter(([other]) => other.startsWith(prefix));
			const nextKeys = authoritative?.has(key) ? [...authoritative].slice([...authoritative].indexOf(key) + 1) : [];
			const next = nextKeys.map(other => this.nativeSnapshots.get(other)?.item).find(Boolean);
			const before = item.kind === "user" && siblings.length && (!authoritative || [...authoritative][0] === key)
				? Math.min(...siblings.map(([, snapshot]) => this.items.indexOf(snapshot.item)).filter(index => index >= 0))
				: next ? this.items.indexOf(next) : item.kind === "user" && this.workingAssistant ? this.items.indexOf(this.workingAssistant) : -1;
			if (before >= 0 && Number.isFinite(before)) this.items.splice(before, 0, item);
			else this.items.push(item);
		}
		this.nativeSnapshots.set(key,{revision,item,activity:event.nativeActivity === true || previous?.activity === true});
		return true;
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
  older.inheritedNativeTurns = new Set(this.inheritedNativeTurns);
  for (const [id, child] of this.nativeChildLinks) older.nativeChildLinks.set(id, child);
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
  for (const [id, child] of older.nativeChildLinks) {
   this.nativeChildLinks.set(id, child);
   const tool = this.tools.get(id);
   if (tool) tool.childId = child;
  }

		// Each page replays in an isolated model. Prefix its local ids so notices
		// and assistant rows from two pages can never collide in TranscriptView.
		const page = entries[0]?.seq ?? 0;
		const omittedNative = new Set<Item>();
		for (const [key, snapshot] of older.nativeSnapshots) {
			const prefix = key.slice(0, key.lastIndexOf("/") + 1);
			const authoritative = this.nativeTurnKeys.get(prefix);
			if (this.nativeSnapshots.has(key) || (authoritative && !authoritative.has(key) && !(snapshot.activity && this.nativePreserveActivity.has(prefix)))) omittedNative.add(snapshot.item);
			else this.nativeSnapshots.set(key, snapshot);
		}
		for (const [prefix, keys] of older.nativeTurnKeys) if (!this.nativeTurnKeys.has(prefix)) {
			this.nativeTurnKeys.set(prefix, keys);
			if (older.nativePreserveActivity.has(prefix)) this.nativePreserveActivity.add(prefix);
		}
		for (const item of older.items) if (!item.id.startsWith("native:")) item.id = `p${page}:${item.id}`;
		const existing = new Set(this.items.map((item) => item.id));
		const unique = older.items.filter((item) => item !== unfinished && !omittedNative.has(item) && !existing.has(item.id));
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
			recordedAt: message.ts, endedAt: message.endedAt,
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
	echoLocal(text: string, requestId?: string): void {
		const item: UserItem = { kind: "user", id: `u${this.counter++}`, text };
		this.pendingEchoes.push({ requestId, item, precedingNativeKeys: new Set(this.nativeSnapshots.keys()) });
		this.items.push(item);
		this.currentAssistant = undefined;
	}

	/** A refused or expired send must not block later echoes or look delivered. */
	rejectLocal(requestId: string): void {
		const index = this.pendingEchoes.findIndex((echo) => echo.requestId === requestId);
		if (index < 0) return; // Already confirmed, or this view was rebuilt from history.
		const [echo] = this.pendingEchoes.splice(index, 1);
		this.items = this.items.filter((item) => item !== echo!.item);
	}

	/**
	 * Returns true when anything changed and a redraw is worthwhile.
	 *
	 * `ts` is the hub's stamp on the logged event — see `clockOf`. It is what
	 * makes the elapsed clock survive a reconnect: a replayed turn is as old as
	 * it really is, not as old as this client's view of it.
	 */
	apply(event: AgentEvent, ts?: number, historySeq?: number): boolean {
  if (event.type === "native_subagent_link" && typeof event.toolCallId === "string" && typeof event.nativeChildSessionId === "string") {
   this.nativeChildLinks.set(event.toolCallId, event.nativeChildSessionId);
   const tool = this.tools.get(event.toolCallId) ?? this.items.find((item): item is ToolItem => item.kind === "tool" && item.id === event.toolCallId);
   if (tool) tool.childId = event.nativeChildSessionId;
   return !!tool;
  }
		if (event.type === "native_receipt" && typeof event.requestId === "string" && typeof event.turnId === "string") {
			const echo = this.pendingEchoes.find(candidate => candidate.requestId === event.requestId);
			if (!echo) return false;
			// Only the explicit native receipt proves acceptance. Text + turn is
			// a presentation match for older daemons that omit client IDs; it
			// never settles delivery, retries a submission, or merges native IDs.
			echo.acceptedTurnId = event.turnId;
			for (const [key, snapshot] of this.nativeSnapshots) {
				if (snapshot.item.kind !== "user" || this.nativeEchoIndex(key, snapshot.item.text) !== this.pendingEchoes.indexOf(echo)) continue;
				this.items = this.items.filter(item => item !== snapshot.item);
				echo.item.text = snapshot.item.text;
				snapshot.item = echo.item;
				this.pendingEchoes.splice(this.pendingEchoes.indexOf(echo), 1);
				return true;
			}
			return false;
		}
		if (event.type === "native_turn_snapshot" && typeof event.threadId === "string" && typeof event.turnId === "string" && Array.isArray(event.keys)) {
			const prefix = `${event.threadId}/${event.turnId}/`;
			const keys = new Set(event.keys.filter((key): key is string => typeof key === "string" && key.startsWith(prefix)));
			// Legacy thread/read changes message IDs at completion. Carry their
			// presentation slots across that namespace change, so tools remain
			// between the same messages. This never acknowledges a submission or
			// matches text; only equal-length, ordered role lists are eligible.
			let roles = event.messageRoles as Record<string, unknown> | undefined;
			const previousKeys = [...(this.nativeTurnKeys.get(prefix) ?? [])];
			// Older adapter logs omitted roles but still recorded ordered message
			// membership. Equal-sized lists preserve those presentation slots too.
			if (!roles && previousKeys.length === keys.size) {
				roles = {};
				[...keys].forEach((key, index) => {
					const item = this.nativeSnapshots.get(previousKeys[index]!)?.item;
					if (item?.kind === "assistant") roles![key] = "agentMessage";
					else if (item?.kind === "user") roles![key] = "userMessage";
				});
			}
			if (roles && event.preserveActivity === true) {
				for (const [role, kind] of [["agentMessage", "assistant"], ["userMessage", "user"]] as const) {
					const old = [...this.nativeSnapshots].filter(([key, snapshot]) => key.startsWith(prefix) && !keys.has(key) && !snapshot.activity && snapshot.item.kind === kind)
						.sort((a, b) => this.items.indexOf(a[1].item) - this.items.indexOf(b[1].item));
					const incoming = [...keys].filter(key => roles[key] === role && !this.nativeSnapshots.has(key));
					if (!old.length || old.length !== incoming.length) continue;
					old.forEach(([previousKey, snapshot], index) => {
						const nextKey = incoming[index]!;
						this.nativeSnapshots.delete(previousKey);
						for (const echo of this.pendingEchoes) if (echo.precedingNativeKeys.has(previousKey)) echo.precedingNativeKeys.add(nextKey);
						// Native identity is the map key; keep the display identity
						// stable when legacy history renames a live item.
						this.nativeSnapshots.set(nextKey, { ...snapshot, revision: "" });
					});
				}
			}
			this.nativeTurnKeys.set(prefix, keys);
			if (event.preserveActivity === true) this.nativePreserveActivity.add(prefix);
			else this.nativePreserveActivity.delete(prefix);
			const removed = new Set<Item>();
			for (const [key, snapshot] of this.nativeSnapshots) {
				if (key.startsWith(prefix) && !keys.has(key) && !(event.preserveActivity === true && snapshot.activity)) {
					removed.add(snapshot.item);
					this.nativeSnapshots.delete(key);
					this.tools.delete(snapshot.item.id);
				}
			}
			this.items = this.items.filter(item => !removed.has(item));
			return removed.size > 0;
		}
		if (typeof event.nativeKey === "string" && typeof event.nativeRevision === "string") return this.applyNativeSnapshot(event, ts, historySeq);
		const at = clockOf(ts);
		switch (event.type) {
			case "user_message": {
				// Synthesised by the hub so the transcript survives replay: Pi
				// emits no event for the prompt we ourselves sent.
				const text = typeof event.text === "string" ? event.text : "";
				// Already on screen from the optimistic echo — drop the duplicate.
				const pending = this.pendingEchoes.findIndex((echo) =>
					typeof event.requestId === "string"
						? echo.requestId === event.requestId
						: echo.item.text === text); // Compatibility with older hubs and logs.
				if (pending >= 0) {
					this.pendingEchoes.splice(pending, 1);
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
				this.items.push({ kind: "wake", id: `w${this.counter++}`, text: stripWakeMarker(text),
					...(event.source === "recovery" ? { source: "recovery" as const } : {}) });
				this.currentAssistant = undefined;
				return true;
			}

			case "agent_start":
				this.busy = true;
				this.turnStartedAt = at;
				if (!this.workingAssistant) {
					this.workingAssistant = { kind: "assistant", id: `a${this.counter++}`, blocks: [], done: false, recordedAt: ts, startedAt: at, turnStartedAt: this.turnOpenedAt(at) };
					this.items.push(this.workingAssistant);
				}
				return true;

			case "agent_end":
				for (const {item} of this.nativeSnapshots.values()) if (item.kind === "assistant") item.done = true;
				this.busy = false;
				this.turnStartedAt = undefined;
				this.clearWorking();
				if (this.currentAssistant) this.currentAssistant.done = true;
				this.currentAssistant = undefined;
				// Stopping a turn while the model is still writing a call ends the
				// message as `aborted`, and no tool_execution_* ever follows. Waiting
				// for the session to go idle is not enough: a prompt sent straight
				// after the stop keeps it busy, and the spinner with it.
				this.stopRunningTools(ts);
				return true;

			case "message_start": {
				this.deltaBlocks.clear();
				const message = event.message as { role?: string } | undefined;
				if (message?.role !== "assistant") return false;
				this.clearWorking();
				this.currentAssistant = { kind: "assistant", id: `a${this.counter++}`, blocks: [], done: false, recordedAt: ts, startedAt: at, turnStartedAt: this.turnOpenedAt(at) };
				this.items.push(this.currentAssistant);
				return true;
			}

			case "message_update":
			case "message_end": {
				const delta = event.assistantMessageEvent as { type?: string; contentIndex?: number; delta?: string; content?: string; partial?: unknown } | undefined;
				const source = event.message ?? delta?.partial;
				// Some Pi-family agents send deltas without the whole partial message.
				// Snapshot payloads remain authoritative whenever both are supplied.
				if (!source && event.type === "message_update" && delta && /^(text|thinking)_(start|delta|end)$/.test(delta.type ?? "")) {
					this.clearWorking();
					if (!this.currentAssistant) {
						this.deltaBlocks.clear();
						this.currentAssistant = { kind: "assistant", id: `a${this.counter++}`, blocks: [], done: false, recordedAt: ts, startedAt: at, turnStartedAt: this.turnOpenedAt(at) };
						this.items.push(this.currentAssistant);
					}
					const index = delta.contentIndex ?? 0;
					let block = this.deltaBlocks.get(index);
					if (!block) {
						block = { type: delta.type!.startsWith("thinking") ? "thinking" : "text", text: "" };
						this.deltaBlocks.set(index, block);
					}
					if (delta.type!.endsWith("_delta") && typeof delta.delta === "string") block.text += delta.delta;
					if (delta.type!.endsWith("_end") && typeof delta.content === "string") block.text = delta.content;
					this.currentAssistant.blocks = [...this.deltaBlocks].sort(([a], [b]) => a - b).map(([, block]) => block).filter(block => block.text.length > 0);
					this.currentAssistant.replyAt = ts ?? this.currentAssistant.replyAt;
					return true;
				}
				const message = source as
					| { role?: string; content?: unknown; stopReason?: unknown; errorMessage?: unknown; toolReferences?: unknown }
					| undefined;
				if (message?.role !== "assistant") return false;
				this.clearWorking();
				if (!this.currentAssistant) {
					// A reconnect can drop us mid-message; adopt it rather than losing it.
					this.currentAssistant = { kind: "assistant", id: `a${this.counter++}`, blocks: [], done: false, recordedAt: ts, startedAt: at, turnStartedAt: this.turnOpenedAt(at) };
					this.items.push(this.currentAssistant);
				}
				this.currentAssistant.blocks = extractBlocks(message.content, historySeq);
				this.currentAssistant.replyAt = ts ?? this.currentAssistant.replyAt;
				this.deltaBlocks.clear();
				if (Array.isArray(message.content)) message.content.forEach((block, index) => {
					const extracted = extractBlocks([block], historySeq)[0];
					if (extracted) this.deltaBlocks.set(index, extracted);
				});
				const calls = extractToolCalls(message.content);
				this.currentAssistant.toolReferences = calls.length ? calls.map(call => {
					const args = call.arguments;
					const preview = args.command ?? args.cmd ?? args.path ?? args.file_path ?? args.pattern ?? args.query ?? "";
					return { id: call.id, name: call.name, preview: String(preview).slice(0, 500) };
				}) : Array.isArray(message.toolReferences) ? message.toolReferences.filter(isToolReference) : undefined;
				for (const call of calls) {
					this.ensureTool(call.id, call.name, call.arguments, at, ts);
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
				const tool = this.ensureTool(id, String(event.toolName ?? "tool"), event.args as Record<string, unknown>, at, ts);
				tool.state = "running";
				if (typeof event.nativeChildSessionId === "string") tool.childId = event.nativeChildSessionId;
				return true;
			}

			case "tool_execution_update": {
				const tool = this.tools.get(String(event.toolCallId ?? ""));
				if (!tool) return false;
				tool.partial = contentToText(event.partialResult);
				if (typeof event.nativeChildSessionId === "string") tool.childId = event.nativeChildSessionId;
				return true;
			}

			case "tool_execution_end": {
				this.clearWorking();
				const id = String(event.toolCallId ?? "");
				const tool = this.ensureTool(id, String(event.toolName ?? "tool"), {}, at, ts);
				tool.result = contentToText(event.result);
				tool.isError = event.isError === true;
				tool.state = "done";
				tool.endedAt = ts;
				tool.partial = undefined;
				if (typeof event.nativeChildSessionId === "string") tool.childId = event.nativeChildSessionId;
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
				const error = typeof event.errorMessage === "string" ? event.errorMessage.trim() : "";
				const text = `Call failed${error ? `: ${error}` : ""} — retrying (attempt ${event.attempt ?? "?"}/${event.maxAttempts ?? "?"})`;
				const failed = error ? this.failureNotice(error) : undefined;
				if (failed) {
					failed.level = "warn";
					failed.text = text;
				} else {
					this.items.push({ kind: "notice", id: `n${this.counter++}`, level: "warn", text });
				}
				return true;
			}

			case "auto_retry_end": {
				// Only the giving-up case. A successful retry already showed its
				// attempts, and the answer arriving is the good news.
				if (event.success !== false) return false;
				const error = String(event.finalError ?? "unknown error").trim();
				// Pi counts retries, not calls: 1 here means the second call failed too.
				const retries = typeof event.attempt === "number" ? event.attempt : undefined;
				const after = retries === undefined ? "" : ` after ${retries} ${retries === 1 ? "retry" : "retries"}`;
				const text = `Gave up${after}: ${error}`;
				const failed = this.failureNotice(error);
				if (failed) failed.text = text;
				else this.items.push({ kind: "notice", id: `n${this.counter++}`, level: "error", text });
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
				if (event.interrupted === true) {
					this.clearWorking();
					if (this.currentAssistant) this.currentAssistant.done = true;
					this.currentAssistant = undefined;
					this.turnStartedAt = undefined;
					this.stopRunningTools(ts);
				}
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
		for (const {item} of this.nativeSnapshots.values()) if (item.kind === "assistant") item.done = true;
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
			[...this.nativeSnapshots.values()].some(({item}) => item.kind === "assistant" && !item.done) ||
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

	/**
	 * The error row a failed call just drew, when it said exactly `text`.
	 *
	 * Pi reports one failure twice: the failed message's own `errorMessage`,
	 * then `auto_retry_start` or `auto_retry_end` carrying the same words. A
	 * long provider error printed twice filled the phone screen, so the retry
	 * event rewrites that row instead of adding one. Only the failed call's
	 * empty assistant message can sit between the two.
	 */
	private failureNotice(text: string): NoticeItem | undefined {
		for (let i = this.items.length - 1; i >= 0; i--) {
			const item = this.items[i];
			if (!item || (item.kind === "assistant" && !item.blocks.length)) continue;
			return item.kind === "notice" && item.level === "error" && item.text === text ? item : undefined;
		}
		return undefined;
	}

	private stopRunningTools(ts?: number): void {
		for (const tool of this.tools.values()) {
			if (tool.state !== "running") continue;
			tool.state = "stopped";
			tool.endedAt = ts;
		}
	}

	private ensureTool(id: string, name: string, args: Record<string, unknown> | undefined, at: number, recordedAt?: number): ToolItem {
		let tool = this.tools.get(id);
		if (!tool) {
			tool = { kind: "tool", id, name, args: args ?? {}, isError: false, state: "running", recordedAt, startedAt: at, turnStartedAt: this.turnOpenedAt(at) };
			this.tools.set(id, tool);
			this.items.push(tool);
		} else {
			if (name && name !== "tool") tool.name = name;
			if (args && Object.keys(args).length) tool.args = args;
		}
		if (!tool.childId) tool.childId = this.nativeChildLinks.get(id);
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
			return { kind: "assistant", id, blocks: [{ type: "text", text: entry.text }], done: true, replyAt: entry.ts, startedAt: entry.ts ?? 0, turnStartedAt: entry.ts ?? 0 };
		case "thinking":
			return { kind: "assistant", id, blocks: [{ type: "thinking", text: entry.text }], done: true, recordedAt: entry.ts, replyAt: entry.ts, startedAt: entry.ts ?? 0, turnStartedAt: entry.ts ?? 0 };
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
				recordedAt: entry.ts,
				endedAt: entry.endedAt,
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
				recordedAt: entry.ts, endedAt: entry.endedAt,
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
