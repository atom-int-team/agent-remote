/**
 * Append-only per-session event log with sequence numbers.
 *
 * This is the reconnect story, and it is the reason the agent is not coupled to
 * a live socket. Every hub→client message worth replaying gets a monotonic
 * `seq`; a client that reconnects says "I have up to N" and gets exactly what it
 * missed — no gaps, no duplicates.
 *
 * The log is also written to disk, so a hub restart does not erase a transcript
 * whose agent is still happily running on a compute node.
 */

import { appendFileSync, closeSync, createReadStream, existsSync, mkdirSync, openSync, readSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { createInterface } from "node:readline";
import { StringDecoder } from "node:string_decoder";
import type { AgentName, CodexHistoryBinding, HistoricalStepsMessage, HistoryMessage, LoggedMessage, LoggedMessageInput, SessionState, SessionSummary } from "./protocol.js";

/**
 * Drop replayed message snapshots that the next entry immediately supersedes.
 *
 * `message_update` carries the whole partial message rather than a delta, so a
 * streamed answer logs one ever-growing snapshot per chunk. On a real session
 * that is ~96% of the log by volume — 14 MB of a 14.6 MB transcript — and every
 * one of those snapshots is overwritten by the next before a reader can see it.
 * A live client needs each one to watch the answer appear; a client replaying
 * history does not, and pushing them all is what made a reload arrive in
 * pieces.
 *
 * Only *consecutive* updates are collapsed. Anything else in the stream — a
 * tool result, a status change, the end of the message — breaks the run and is
 * kept, so a replay still reaches every state that anything downstream of a
 * snapshot could have observed.
 *
 * A snapshot the log kept only as a stub goes too, wherever it stands: it has
 * no message to show. See `SessionLog.persistInOrder`.
 */
export function collapseReplay(entries: LoggedMessage[]): LoggedMessage[] {
 const latest = new Map<string, number>();
 const key = (entry: LoggedMessage | undefined): string | undefined => {
  if (entry?.type !== "event") return undefined;
  const value = (entry.event as {nativeKey?: unknown})?.nativeKey;
  return typeof value === "string" ? value : undefined;
 };
 entries.forEach((entry,index) => { const value=key(entry); if(value) latest.set(value,index); });
 return entries.filter((entry,index) => {
  const value=key(entry);
  if (value) return latest.get(value) === index && !isSnapshotStub(entry);
  return !(isMessageUpdate(entry) && ((!key(entries[index+1]) && isMessageUpdate(entries[index+1])) || isSnapshotStub(entry)));
 });
}

export interface HistoryWindow {
	/** Chronological entries from the newest bounded window. */
	entries: HistoryMessage[];
	/** Exclusive cursor for the next, older window. */
	before?: number;
	hasOlder: boolean;
	/**
	 * Nothing older is left, and the conversation began before it anyway: log
	 * rotation deleted its start. See `SessionLog.startWasTrimmed`.
	 */
	trimmed?: boolean;
}

/** One tapped step group, bounded exactly like a history page. */
export interface StepWindow {
	/** Chronological step detail from the newest end of the group. */
	entries: LoggedMessage[];
	/** Steps dropped from the front of the group to stay inside the budget. */
	omitted: number;
}

interface HistoryOffset {
	/** Byte position at or before the line carrying this seq. */
	at: number;
	/** Whether `at` is the exact first byte of that line. */
	exact: boolean;
}

export interface HistoryWindowLimits {
	maxEntries: number;
	maxBytes: number;
}

/**
 * Keep a small thinking excerpt at its original position. Long bodies can
 * still be fetched by message sequence and block index on demand.
 * Live events never pass through here: only bounded history windows do.
 *
 * Drops the streaming delta logged beside each message, too: see `withoutDelta`.
 */
export function deferHistoricalThinking(entry: LoggedMessage): LoggedMessage {
	if (entry.type !== "event") return entry;
	const event = entry.event as { type?: unknown; message?: unknown; assistantMessageEvent?: unknown } | undefined;
	if (event?.type !== "message_start" && event?.type !== "message_update" && event?.type !== "message_end") return entry;
	const trimmed = event.assistantMessageEvent === undefined ? entry : { ...entry, event: withoutDelta(event) };
	const message = event.message as { content?: unknown } | undefined;
	if (!Array.isArray(message?.content)) return trimmed;

	let changed = false;
	const content = message.content.map((raw) => {
		if (!raw || typeof raw !== "object") return raw;
		const part = raw as { type?: unknown; thinking?: unknown; text?: unknown };
		if (part.type !== "thinking") return raw;
		if (typeof part.thinking !== "string" && typeof part.text !== "string") return raw;
		const text = typeof part.thinking === "string" ? part.thinking : String(part.text);
		if (text.length <= 280) return raw;
		changed = true;
		return { ...part, thinking: `${text.slice(0, 280).trimEnd()}…`, text: "", deferred: true };
	});
	if (!changed) return trimmed;
	return {
		...entry,
		event: { ...withoutDelta(event), message: { ...message, content } },
	};
}

/**
 * A message event without the streaming delta Pi logs beside the message.
 *
 * The delta's `partial` is the whole message so far — the one the event
 * already carries — so every history row kept from it reached the phone twice
 * over, and for a tool call being written that was the whole script. Nothing
 * in the client reads it.
 */
function withoutDelta(event: object): Record<string, unknown> {
	const copy: Record<string, unknown> = { ...event };
	delete copy.assistantMessageEvent;
	return copy;
}

function messageFingerprint(message: unknown): string | undefined {
	if (!message || typeof message !== "object") return undefined;
	return createHash("sha256").update(JSON.stringify(message)).digest("hex");
}

/**
 * Keep messages in order, replacing consecutive tool runs with lazy summaries.
 *
 * `liveEdge`: the entries end at the newest thing the session has logged, so a
 * turn still open at the end may be the one running now.
 */
export function deferHistoricalSteps(entries: LoggedMessage[], liveEdge = true): HistoryMessage[] {
	const out: HistoryMessage[] = [];
	let turn: LoggedMessage[] = [];

	const finishTurn = (): void => {
		if (turn.length) out.push(...deferredTurn(turn));
		turn = [];
	};

	for (const entry of entries) {
		const type = eventType(entry);
		// A new prompt proves any unterminated preceding turn is historical. This
		// also repairs old logs written by an agent that omitted agent_end.
		if ((type === "user_message" || type === "wake_message") && turn.length) finishTurn();
		if (type === "agent_start") {
			if (turn.length) finishTurn();
			turn = [entry];
			continue;
		}
		// A suffix read can begin in the middle of a completed turn. Waiting for
		// its agent_start would force historyBefore() to expand all the way back to
		// that boundary — 241 MB for a real spawned-agent session. Adopt the first
		// recognisable work event instead. The eventual agent_end proves it is
		// historical; if it has not arrived, the fragment stays in its live shape.
		if (!turn.length && isTurnWorkEntry(entry)) {
			turn = [entry];
			continue;
		}
		if (turn.length) {
			turn.push(entry);
			if (type === "agent_end") finishTurn();
			continue;
		}
		out.push(deferHistoricalThinking(entry));
	}

	// No agent_end means this may still be the live edge. Keep its full event
	// shape so subsequent streaming snapshots can continue it normally.
	//
	// Only if these entries reach the newest one, though. Anywhere else a turn
	// open at the end carries on, already folded, in the entries after it — and
	// kept raw it sent the phone every streamed snapshot of the commands that
	// turn ran, a capped page at a time, when they were one tap away.
	if (!liveEdge) finishTurn();
	for (const entry of turn) out.push(deferHistoricalThinking(entry));
	return out;
}

function deferredTurn(entries: LoggedMessage[]): HistoryMessage[] {
	const out: HistoryMessage[] = [];
	let work: LoggedMessage[] = [];
	const references = new Map<string, HistoricalToolReference[]>();
	const ranges = new Map<string, { from: number; through: number }>();

	/** One summary for one segment of a run, or nothing when it holds no steps. */
	const summarise = (segment: LoggedMessage[]): void => {
		const first = segment[0];
		const last = segment[segment.length - 1];
		if (!first || !last) return;
		const tally = newStepTally();
		for (const entry of segment) tallyStep(entry, tally);
		tally.tools.delete("");
		const names = [...tally.tools.values()];
		for (const id of tally.tools.keys()) {
			ranges.set(id, { from: first.seq, through: last.seq });
			for (const reference of references.get(id) ?? []) {
				reference.from = first.seq;
				reference.through = last.seq;
			}
		}
		// A SINGLE thought that ran nothing stays where it is, exactly as it does
		// on a live turn: the row that would replace it is one line too, and its
		// own first line says more than "1 thought". Folding it here and not there
		// is what would make a transcript re-flow under the reader on reload.
		if (!names.length && tally.thinking < 2) {
			for (const entry of segment) out.push(deferHistoricalThinking(entry));
			return;
		}
		// A segment with no tool in it is still a segment: since thinking rides
		// inside the fold, dropping one for having run nothing would delete the
		// model's own words from the page rather than merely folding them.
		if (names.length || tally.thinking) out.push({
			type: "history_steps", sessionId: first.sessionId, seq: first.seq,
			ts: first.ts, endedAt: last.ts, from: first.seq, through: last.seq, count: names.length,
			commandCount: names.filter((name) => /^(bash|shell|exec|exec_command|shell_command)$/.test(name.split(".").pop() ?? name)).length,
			...(tally.thinking ? { thoughts: tally.thinking } : {}),
		});
	};

	/**
	 * One run of work, one summary — carrying both what it ran and how much
	 * thinking went into it. Mirrors `group()` in the client, which has to reach
	 * the same answer or a reopened session re-flows under the reader.
	 */
	const flush = (): void => {
		const run = work;
		work = [];
		summarise(run);
	};

	for (const entry of entries) {
		if (entry.type === "status") {
			flush();
			out.push(entry);
			continue;
		}
		const type = eventType(entry);
		if (type === "agent_end") {
			flush();
			// Retain the end cursor/lifecycle event even though it draws no row, but
			// not the agent's result snapshot: spawned turns can carry hundreds of KB
			// here after their actual steps have already been deferred.
			out.push(lifecycleOnly(entry));
			continue;
		}
		if (type === "message_start" || type === "message_update" || type === "message_end") {
			const answer = answerOnly(entry);
			// Thinking is a step of the work, not the answer. Hoisted out here it
			// reached the phone between the deferred groups and broke a turn into a
			// row per thought — which is what the reader scrolling back through a
			// long session was actually scrolling past. Prose breaks the run;
			// thinking rides inside it, exactly as it does on a live turn.
			if (answer && !thinkingOnly(answer)) {
				flush();
				const rendered = deferHistoricalThinking(answer);
				const message = (rendered as { event: { message: { toolReferences?: HistoricalToolReference[] } } }).event.message;
				for (const reference of message.toolReferences ?? []) {
					Object.assign(reference, ranges.get(reference.id));
					const sources = references.get(reference.id) ?? [];
					sources.push(reference);
					references.set(reference.id, sources);
				}
				out.push(rendered);
			} else work.push(entry);
			continue;
		}
		if (type?.startsWith("tool_execution_")) {
			work.push(entry);
			continue;
		}
		if (
			type === "agent_start" ||
			type === "turn_start" ||
			type === "turn_end"
		) continue;
		flush();
		out.push(entry);
	}
	flush();
	return out;
}


function lifecycleOnly(entry: LoggedMessage): LoggedMessage {
	if (entry.type !== "event") return entry;
	return { ...entry, event: { type: "agent_end" } };
}

function isTurnWorkEntry(entry: LoggedMessage): boolean {
	if (entry.type !== "event") return false;
	const event = entry.event as { type?: string; message?: { role?: unknown } } | undefined;
	if (event?.type?.startsWith("tool_execution_")) return true;
	if (event?.type === "turn_start" || event?.type === "turn_end") return true;
	return (
		(event?.type === "message_start" || event?.type === "message_update" || event?.type === "message_end") &&
		(event.message?.role === "assistant" || event.message?.role === "toolResult")
	);
}

interface StepTally {
	tools: Map<string, string>;
	thinking: number;
}

function newStepTally(): StepTally {
	return { tools: new Map<string, string>(), thinking: 0 };
}

function tallyStep(entry: LoggedMessage, tally: StepTally): void {
	if (entry.type !== "event") return;
	const event = entry.event as { type?: string; toolCallId?: unknown; toolName?: unknown; message?: { content?: unknown } } | undefined;
	if (event?.type?.startsWith("tool_execution_")) {
		const id = String(event.toolCallId ?? "");
		tally.tools.set(id, String(event.toolName ?? tally.tools.get(id) ?? "tool"));
	}
	if (event?.type !== "message_end" || !Array.isArray(event.message?.content)) return;
	// Blocks, not messages: one message can carry several and each draws its own
	// line, so the count the phone labels a folded run with has to match.
	for (const part of event.message.content) if (stepPart(part, "thinking")) tally.thinking++;
	for (const part of event.message.content) {
		if (!stepPart(part, "toolCall")) continue;
		const tool = part as { id?: unknown; name?: unknown };
		const id = String(tool.id ?? "");
		tally.tools.set(id, String(tool.name ?? tally.tools.get(id) ?? "tool"));
	}
}


function tallyTotal(tally: StepTally): number {
	tally.tools.delete("");
	return tally.thinking + tally.tools.size;
}

function historicalStepCount(entries: LoggedMessage[]): number {
	const tally = newStepTally();
	for (const entry of entries) tallyStep(entry, tally);
	return tallyTotal(tally);
}

/** Keep the model's words, including thinking, while tool bodies stay deferred. */
function answerOnly(entry: LoggedMessage): LoggedMessage | undefined {
	if (entry.type !== "event") return undefined;
	const event = entry.event as { type?: string; message?: { role?: unknown; content?: unknown; stopReason?: unknown } } | undefined;
	const message = event?.message;
	// Tool-result messages are part of the deferred work, never prose. Returning
	// them unchanged defeats the byte cap even when tool_execution_* was removed.
	if (message?.role !== "assistant") return undefined;
	if (typeof message.content === "string") return message.content ? entry : undefined;
	const content = Array.isArray(message.content)
		? message.content.map((part) => stepPart(part, "thinking") ? part : stepPart(part, "text") && Boolean((part as { text?: unknown }).text) ? part : { type: "omitted" })
		: [];
	// Preserve block indexes for the lazy thinking request, even when a tool
	// declaration sits before it in the original message.
	if (!content.some((part) => stepPart(part, "text") || stepPart(part, "thinking")) && !(event?.type === "message_end" && message.stopReason === "error")) return undefined;
	// A mixed message can put commentary between its notes and its tool call.
	// Keep the explicit call IDs and a small preview when removing large inputs,
	// so the notes can link to the deferred action without guessing from titles.
	const toolReferences: HistoricalToolReference[] = [];
	if (Array.isArray(message.content)) for (const value of message.content) {
		if (!stepPart(value, "toolCall")) continue;
		const call = value as { id?: unknown; name?: unknown; arguments?: Record<string, unknown> };
		if (typeof call.id !== "string") continue;
		const args = call.arguments ?? {};
		const preview = args.command ?? args.cmd ?? args.path ?? args.file_path ?? args.pattern ?? args.query ?? "";
		toolReferences.push({ id: call.id, name: String(call.name ?? "tool"), preview: String(preview).slice(0, 500) });
	}
	return { ...entry, event: { ...event, message: { ...message, content, ...(toolReferences.length ? { toolReferences } : {}) } } };
}

interface HistoricalToolReference {
	id: string;
	name: string;
	preview: string;
	from?: number;
	through?: number;
}

/**
 * A message that says nothing but thinking.
 *
 * Deliberately the same test the phone applies to a rendered message, so the
 * two agree about where a turn's work ends and its answer begins: an empty
 * message, or one whose only words are a tool declaration, is not thinking and
 * belongs wherever `answerOnly` decided to put it.
 */
function thinkingOnly(entry: LoggedMessage): boolean {
	if (entry.type !== "event") return false;
	const message = (entry.event as { message?: { content?: unknown } } | undefined)?.message;
	if (!Array.isArray(message?.content)) return false;
	const words = message.content.filter(
		(part) => stepPart(part, "thinking") || (stepPart(part, "text") && Boolean((part as { text?: unknown }).text)),
	);
	return words.length > 0 && words.every((part) => stepPart(part, "thinking"));
}

function eventType(entry: LoggedMessage): string | undefined {
	return entry.type === "event" ? (entry.event as { type?: string } | undefined)?.type : undefined;
}

function stepPart(value: unknown, type: string): boolean {
	return !!value && typeof value === "object" && (value as { type?: unknown }).type === type;
}

function isMessageUpdate(entry: LoggedMessage | undefined): boolean {
	return entry?.type === "event" && (entry.event as { type?: string } | undefined)?.type === "message_update";
}

/** Native events that settle an item; anything else for that key is its progress. */
const NATIVE_FINAL_EVENTS = new Set(["user_message", "message_end", "tool_execution_end"]);
interface NativeSeen {
	finals: Set<string>;
	/** Revisions logged while the item was still in progress; dropped once it ends. */
	progress: Set<string>;
	ended: boolean;
}

/** A streamed snapshot the log kept without its message: see `SessionLog.persistInOrder`. */
function isSnapshotStub(entry: LoggedMessage | undefined): boolean {
	return isMessageUpdate(entry) && (entry as { event?: { message?: unknown } }).event?.message === undefined;
}

/** Events whose payload a history page folds away or supersedes. */
const PAYLOAD_EVENTS = new Set(["tool_execution_update", "tool_execution_end", "message_update", "message_start", "message_end", "turn_end", "agent_end"]);
/**
 * The front of a line as `persist` writes it: whose, the runner's cursor when
 * the event came through one, what, and which tool or role.
 */
const LINE_HEAD = /^\{"type":"event","sessionId":"([^"\\]*)",(?:"rseq":\d+,)?"event":\{"type":"([a-z_]+)"(?:,"toolCallId":"([^"\\]*)","toolName":"([^"\\]*)"|,"message":\{"role":"([A-Za-z]+)")?/;
/** And its end, where `append` puts the cursor and the clock. */
const LINE_TAIL = /,"seq":(\d+),"ts":(\d+)\}$/;

/**
 * An event read from the two ends of its line, when a history page needs no more.
 *
 * Most of a working session's log is payload no page shows: every streamed
 * snapshot of a command's output, then that output again as a tool-result
 * message, again in turn_end, again in agent_end. Pages parsed all of it — up
 * to 24 MB of JSON a page on a busy session — only to fold it into a one-line
 * summary. What a page reads from these events is their type, the tool's id and
 * name, the message's role and the seq, and those sit at the ends of the line.
 *
 * The payload is still parsed if the entry reaches the page: see
 * `historyBefore`. A line laid out any other way is parsed in full, so a
 * different writer costs time, never a row.
 */
function lightEntry(line: Buffer): LoggedMessage | undefined {
	const head = LINE_HEAD.exec(line.toString("utf8", 0, Math.min(line.length, 512)));
	if (!head) return undefined;
	const [, sessionId, type, toolCallId, toolName, role] = head;
	if (!type || !PAYLOAD_EVENTS.has(type)) return undefined;
	// The assistant's own words are what a page is for. A streamed snapshot
	// needs nothing but its type, however it is laid out (Pi's lead with the
	// delta, not the message): all but the last of a run are superseded, and
	// the last is parsed in full.
	if ((type === "message_start" || type === "message_end") && role !== "toolResult") return undefined;
	if (type.startsWith("tool_execution_") && toolCallId === undefined) return undefined;
	const tail = LINE_TAIL.exec(line.toString("latin1", Math.max(0, line.length - 64)));
	if (!tail) return undefined;
	const event: { type: string; [key: string]: unknown } = { type };
	if (toolCallId !== undefined) Object.assign(event, { toolCallId, toolName });
	if (role) event.message = { role };
	// A stub is written without a message; a snapshot read light keeps an empty
	// one, so that nothing takes it for a stub before it is read in full.
	else if (type === "message_update" && head.input[head[0].length] !== "}") event.message = {};
	return { type: "event", sessionId, event, seq: Number(tail[1]), ts: Number(tail[2]) } as LoggedMessage;
}

/** Kept in memory for instant replay. Older entries stay on disk only. */
const MEMORY_ENTRIES = 5000;
/** Per session, measured in encoded payload bytes. Streaming snapshots grow
 * throughout an answer, so a count limit alone can retain hundreds of MiB. */
const MEMORY_BYTES = 2 * 1024 * 1024;
/** Roll the file past this size so a runaway session cannot fill the disk. */
const MAX_LOG_BYTES = 256 * 1024 * 1024;
/**
 * How many page cursors one log remembers where in the file they start.
 *
 * Purely a cache: forgetting one costs a re-scan, never a row. Bounded because
 * a client is free to page as far back as it likes, and an unbounded map on a
 * long-lived hub is a slow leak on a box with a memory cap.
 */
const HISTORY_OFFSET_MEMORY = 512;
/** A first history open reads only this much of a large log from its end. */
const HISTORY_SCAN_START_BYTES = 256 * 1024;
/** Hard cap: an old-page request must never monopolise or exhaust the hub. */
const HISTORY_SCAN_MAX_BYTES = 8 * 1024 * 1024;
/**
 * How long the newest streamed snapshot may stay on disk as only a stub before
 * it is written whole. A stream in full flow replaces it long before this; a
 * crash loses at most this much of one message's growth, which the next
 * snapshot would have repeated anyway.
 */
const HELD_SNAPSHOT_MS = 1000;

interface LogSegment {
	path: string;
	start: number;
	size: number;
}

/** Treat the retained rotation and active log as one byte-addressed transcript. */
function logSegments(path: string): LogSegment[] {
	const segments: LogSegment[] = [];
	let start = 0;
	for (const file of [`${path}.1`, path]) {
		try {
			const size = statSync(file).size;
			segments.push({ path: file, start, size });
			start += size;
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
		}
	}
	return segments;
}

/** A bounded suffix may straddle a rotation, including the middle of a turn. */
function readLogSlice(segments: LogSegment[], start: number, length: number): Buffer {
	const buf = Buffer.alloc(length);
	let filled = 0;
	for (const segment of segments) {
		const from = Math.max(start, segment.start);
		const through = Math.min(start + length, segment.start + segment.size);
		if (through <= from) continue;
		const fd = openSync(segment.path, "r");
		try {
			let position = from;
			while (position < through) {
				const read = readSync(fd, buf, position - start, through - position, position - segment.start);
				if (!read) throw new Error("session log changed during history read");
				position += read;
				filled += read;
			}
		} finally {
			closeSync(fd);
		}
	}
	return buf.subarray(0, filled);
}

/** Internal replies are not conversation activity, including those from old runners. */
function isActivityEvent(entry: { type?: unknown; event?: unknown }): boolean {
	if (entry.type !== "event") return false;
	const event = entry.event as { type?: unknown; id?: unknown } | undefined;
	return !(event?.type === "response" && typeof event.id === "string" &&
		(event.id === "__agent_remote_ready__" || event.id.startsWith("agent-remote:")));
}

/**
 * Recover activity hidden behind a tail of bookkeeping, possibly in a rotation.
 * Read backwards in blocks so normal startup never scans an entire transcript.
 * Keep partial lines as bytes until complete, including UTF-8 and large messages.
 */
function* entriesBackwardsOnDisk(path: string, mustContain?: string, tailComplete?: () => boolean): Generator<LoggedMessage> {
	let bytesRead = 0;
	for (const segment of logSegments(path).reverse()) {
		const fd = openSync(segment.path, "r");
		try {
			let end = segment.size;
			// A normal restore needs only the last few records. A multi-block
			// line keeps slices until its start, then joins them once.
			let pieces: Buffer[] = [];
			while (end > 0) {
				// Cursor restoration samples the last MiB for legacy out-of-order
				// lines. Once that sample suffices, an older partial line (which
				// could itself be hundreds of MiB) never needs to be assembled.
				if (bytesRead >= 1024 * 1024 && tailComplete?.()) return;
				const blockSize = !tailComplete && end === segment.size ? 64 * 1024 : 1024 * 1024;
				const start = Math.max(0, end - blockSize);
				const block = Buffer.alloc(end - start);
				readSync(fd, block, 0, block.length, start);
				bytesRead += block.length;
				let right = block.length;
				while (right > 0) {
					const newline = block.lastIndexOf(0x0a, right - 1);
					const piece = block.subarray(newline + 1, right);
					if (piece.length) pieces.push(piece);
					if ((newline >= 0 || start === 0) && pieces.length) {
						const line = pieces.length === 1 ? pieces[0]! : Buffer.concat(pieces.reverse());
						pieces = [];
						if (!mustContain || line.includes(mustContain)) {
							try {
								const entry = JSON.parse(line.toString("utf8")) as LoggedMessage;
								if (entry && typeof entry === "object") yield entry;
							} catch { /* Skip torn records. */ }
						}
					}
					right = newline;
				}
				end = start;
			}
		} finally {
			closeSync(fd);
		}
	}
}

/** Restore from the newest complete rows across both retained segments. */
function cursorsOnDisk(path: string): { seq: number; rseq?: number; lastEventAt?: number } {
	let seq = 0;
	let rseq: number | undefined;
	let lastEventAt: number | undefined;
	let beforeChildStart = false;
	const complete = () => seq > 0 && lastEventAt !== undefined && (rseq !== undefined || beforeChildStart);
	for (const entry of entriesBackwardsOnDisk(path, undefined, complete)) {
		if (typeof entry.seq === "number") seq = Math.max(seq, entry.seq);
		// Older hubs recorded each line's number, so out-of-order backlog
		// within the tail can carry a smaller cursor than an earlier line.
		// Never take that maximum across two different runner children.
		if (!beforeChildStart && typeof entry.rseq === "number") rseq = Math.max(rseq ?? 0, entry.rseq);
		if (entry.type === "status" && entry.state === "running" && entry.detail === "agent started") beforeChildStart = true;
		if (isActivityEvent(entry) && typeof entry.ts === "number" && Number.isFinite(entry.ts) && entry.ts > 0) {
			lastEventAt = Math.max(lastEventAt ?? 0, entry.ts);
		}
		if (beforeChildStart && complete()) break;
	}
	return { seq, rseq, lastEventAt };
}

/**
 * The first thing the user ever said in this log, if anything.
 *
 * Reads the HEAD rather than the whole file, mirroring `highestSeqOnDisk`'s
 * reasoning from the other end: this runs for every restored session at startup
 * and these files reach hundreds of MB. The first prompt sits within the first
 * few entries — a handful of status lines precede it — so a small window finds
 * it or it is not worth finding.
 */
function firstUserPromptOnDisk(path: string): string | undefined {
	const HEAD_BYTES = 256 * 1024;
	let text: string;
	try {
		const size = statSync(path).size;
		if (size === 0) return undefined;
		const fd = openSync(path, "r");
		try {
			const buf = Buffer.alloc(Math.min(HEAD_BYTES, size));
			readSync(fd, buf, 0, buf.length, 0);
			text = buf.toString("utf8");
		} finally {
			closeSync(fd);
		}
	} catch {
		return undefined;
	}

	for (const line of text.split("\n")) {
		if (!line) continue;
		try {
			const event = (JSON.parse(line) as { event?: { type?: string; text?: unknown } }).event;
			if (event?.type === "user_message" && typeof event.text === "string") return event.text;
		} catch {
			// A truncated last line of the window, or a torn write. Either way the
			// next line is the one that matters.
		}
	}
	return undefined;
}

/**
 * Lowest sequence that can put conversation content on screen.
 *
 * History pagination needs this exact floor: bytes before the selected suffix
 * may be only status/lifecycle bookkeeping, which is not an "earlier message".
 * Read lazily and cache it per SessionLog so paging a large transcript pays for
 * the forward scan at most once.
 */
/** The seq of a log file's first entry, read from its first line alone. */
function firstSeqOnDisk(path: string): number | undefined {
	const chunks: Buffer[] = [];
	let fd: number | undefined;
	try {
		fd = openSync(path, "r");
		const buf = Buffer.alloc(256 * 1024);
		// A first line longer than a whole scan is not worth reading for one seq.
		for (let offset = 0; offset < HISTORY_SCAN_MAX_BYTES;) {
			const read = readSync(fd, buf, 0, buf.length, offset);
			if (read === 0) return undefined;
			const newline = buf.subarray(0, read).indexOf(0x0a);
			chunks.push(Buffer.from(buf.subarray(0, newline < 0 ? read : newline)));
			if (newline >= 0) {
				const line = Buffer.concat(chunks);
				const tail = LINE_TAIL.exec(line.toString("latin1", Math.max(0, line.length - 64)));
				const seq = tail ? Number(tail[1]) : (JSON.parse(line.toString("utf8")) as { seq?: unknown }).seq;
				return typeof seq === "number" ? seq : undefined;
			}
			offset += read;
		}
		return undefined;
	} catch {
		return undefined;
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

function firstConversationSeqOnDisk(path: string): number | undefined {
	const CHUNK_BYTES = 256 * 1024;
	let fd: number | undefined;
	try {
		fd = openSync(path, "r");
		const buf = Buffer.alloc(CHUNK_BYTES);
		const decoder = new StringDecoder("utf8");
		let offset = 0;
		let carry = "";
		for (;;) {
			const read = readSync(fd, buf, 0, buf.length, offset);
			if (read === 0) {
				carry += decoder.end();
				if (carry) {
					try {
						const entry = JSON.parse(carry) as LoggedMessage;
						if (isConversationEntry(entry)) return entry.seq;
					} catch {
						// A torn final write has no usable conversation boundary.
					}
				}
				return undefined;
			}
			offset += read;
			const lines = `${carry}${decoder.write(buf.subarray(0, read))}`.split("\n");
			carry = lines.pop() ?? "";
			for (const line of lines) {
				if (!line) continue;
				try {
					const entry = JSON.parse(line) as LoggedMessage;
					if (isConversationEntry(entry)) return entry.seq;
				} catch {
					// Corrupt bookkeeping cannot be an earlier visible message.
				}
			}
		}
	} catch {
		return undefined;
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

export interface SessionLogMeta {
 publicHost?: string;
 native?: import("./protocol.js").NativeCodexState;
 piAccounts?: Record<string, string>;
 piAccountSwitch?: import("./protocol.js").PiAccountSwitch;
 piAccountError?: string;
	workflowVersion?: string;
	task?: import("./protocol.js").TaskInfo;
	pendingPrompt?: string;
	pendingOrigin?: "user" | "wake";
	/** Retry state belongs to the queued wake and survives hub restarts. */
	wakeRetry?: { failures: number; at: number; alarmed?: boolean };
	sessionId: string;
	host: string;
	targetCluster?: string;
	cwd: string;
	title?: string;
	/** Missing on legacy titles, which are protected just like explicit names. */
	titleSource?: "fallback" | "generated" | "user" | "parent";
	createdAt: number;
	/** The session that started this one, when an agent did. */
	parentId?: string;
	/** Root of the tree; a session with no parent is its own root. */
	rootId?: string;
	createdBy?: "phone" | "agent";
	/** 0 for phone-created, parent + 1 for agent-created. */
	depth?: number;
	/** Which agent drives this session. Absent means the host's default. */
	agent?: AgentName;
	/** Read-only Codex prefix shown before this session's own hub log. */
	history?: CodexHistoryBinding;
	/**
	 * The model this session is pinned to, as `provider/id`.
	 *
	 * Set from the phone, and persisted because a pin that only lived in the
	 * running child would be lost at the next walltime handover — the new child
	 * would come up on the host default and nothing would say so.
	 */
	model?: string;
	/**
	 * Why a delegating agent asked for more reasoning effort than the host's
	 * default, in its own words. Absent for everything started at or below it.
	 */
	effortReason?: string;
}

export class SessionLog {
	readonly meta: SessionLogMeta;
	private entries = new Map<number, { entry: LoggedMessage; bytes: number }>();
	private cachedBytes = 0;
	private seqCounter = 0;
	/** Lowest seq still held in memory; below this, replay must read the file. */
	private memoryFloor = 1;
	private readonly path: string;
	private bytesWritten = 0;
	/** Insert a record boundary on the first write after an unterminated log. */
	private needsNewline = false;
	/** Bounded fingerprints of full message_end payloads successfully written
	 * in this log segment. Never infer duplicates across restart or rotation. */
	private persistedMessages = new Set<string>();
	/** undefined = not scanned yet, null = scanned/new and no conversation. */
	private firstConversationSeq: number | null | undefined;
	/**
	 * Hub seq → safe byte position at or before that seq.
	 *
	 * Learned while serving pages. It turns the next `before` request into a
	 * bounded read immediately preceding the current page instead of another
	 * suffix read from EOF. Hints need not be exact — when a single JSON line
	 * is larger than the scan cap, the same seq advances one bounded slice at a
	 * time until the line's beginning is crossed — but the ones that are exact
	 * say so, because a reader can start parsing at an exact line start and
	 * cannot start anywhere else.
	 *
	 * Only cursors actually handed out are kept. Recording every line scanned
	 * grew this by tens of thousands of entries per page on a large log, for a
	 * lookup that is only ever made with a `before` the client was given.
	 */
	private historyOffsets = new Map<number, HistoryOffset>();
	/**
	 * The newest streamed snapshot, whole, while the file has only its stub.
	 * See `persistInOrder`.
	 */
	private heldSnapshot: LoggedMessage | undefined;
	private heldTimer: ReturnType<typeof setTimeout> | undefined;
	/** undefined = not read yet. See `startWasTrimmed`. */
	private startTrimmed: boolean | undefined;

	state: SessionState = "starting";
	detail: string | undefined;
	/**
	 * When the user or the agent last actually said something.
	 *
	 * ONE clock, deliberately. Status entries are excluded: the hub writes those
	 * itself, so counting them made the idle decision self-fulfilling — releasing
	 * an allocation statuses every session on the host, which then read as
	 * activity a moment later. There used to be a second, broader `lastActivity`
	 * for the roster to sort by; it now carries the same value from the same
	 * three places, so the pair could only ever diverge by accident. `summary()`
	 * still publishes it under the protocol's `lastActivity` name.
	 *
	 * Recovering this from disk is a POLICY change, not only a display one, and
	 * the intended one. It used to be `Date.now()` at construction, so a hub
	 * restart made every restored session look like it had just spoken, and
	 * `allocationInUse` would hold — or rebuild — a node for sessions nobody had
	 * touched in days. Reading the real time back means a restart no longer
	 * launders idleness into activity, and the next message pays a queue wait
	 * instead. See `SessionRegistry.hostActivity`.
	 */
	lastEvent: number;
	/** Highest runner seq consumed — what we reattach to the runner with. */
	runnerSeq = 0;
	/**
	 * Whether `runnerSeq` means anything yet.
	 *
	 * False only for a log written before the cursor was recorded: there are
	 * agent events on disk but no `rseq` beside them, so how much of the child's
	 * output we already hold is unknowable. Asking the runner to replay from
	 * zero would duplicate the entire conversation, which is the failure this
	 * whole mechanism exists to prevent — so the registry adopts the child's
	 * current position instead. See its `opened` handler.
	 */
	runnerSeqKnown = true;

	constructor(dir: string, meta: SessionLogMeta) {
		this.meta = meta;
		const createdAt = Number.isFinite(meta.createdAt) ? meta.createdAt : Date.now();
		this.lastEvent = createdAt;
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		this.path = join(dir, `${meta.sessionId}.jsonl`);
		if (!existsSync(this.path)) writeFileSync(this.path, "", { mode: 0o600 });
		this.bytesWritten = statSync(this.path).size;
		if (this.bytesWritten || existsSync(`${this.path}.1`)) {
			// Resume the counter from what is already on disk. Starting from zero
			// here silently corrupts the resume contract: the hub reuses sequence
			// numbers the client has already seen, so a reconnect either replays
			// entries as if they were new (duplicates on screen) or discards fresh
			// ones as already-seen (gaps). Both look like UI bugs and are not.
			const tail = logSegments(this.path).findLast(segment => segment.size > 0);
			if (tail) {
				const fd = openSync(tail.path, "r");
				try {
					const byte = Buffer.alloc(1);
					readSync(fd, byte, 0, 1, tail.size - 1);
					this.needsNewline = byte[0] !== 0x0a;
				} finally {
					closeSync(fd);
				}
			}
			const cursors = cursorsOnDisk(this.path);
			this.seqCounter = cursors.seq;
			// A deploy constructs a new SessionLog for every persisted transcript.
			// Recover the event clock from that transcript instead of making every
			// restored row look active at process startup.
			this.lastEvent = cursors.lastEventAt ?? createdAt;
			// The SAME reasoning, one layer down. The runner replays by its own
			// sequence number, and a hub that restarts having forgotten where it
			// was asks for everything from zero — so the runner dutifully replays
			// the whole live child's output, and every answer in the conversation
			// arrives again as if it were new. That is not a rendering bug in the
			// client: the duplicates are really in the log, with fresh hub seqs,
			// and no cursor on the client side can tell them from new answers.
			this.runnerSeq = cursors.rseq ?? 0;
			this.runnerSeqKnown = cursors.rseq !== undefined || cursors.seq === 0;
			// Memory holds nothing from before this process, so anything older
			// than the next entry must be served from the file.
			this.memoryFloor = this.seqCounter + 1;
		} else {
			this.firstConversationSeq = null;
		}
	}

	get seq(): number {
		return this.seqCounter;
	}

	private unfinishedTurnCheck?: { seq: number; value: boolean };

	/** A cold hub must not mistake a silent, unfinished turn for an idle chat. */
	hasUnfinishedTurn(): boolean {
		if (this.unfinishedTurnCheck?.seq === this.seq) return this.unfinishedTurnCheck.value;
		const value = this.unfinishedTurnOnDisk();
		this.unfinishedTurnCheck = { seq: this.seq, value };
		return value;
	}

	private unfinishedTurnOnDisk(): boolean {
		let compactionFinished = false;
		for (const entry of entriesBackwardsOnDisk(this.path)) {
			if (entry.type !== "event") continue;
			const event = entry.event as { type?: string; command?: string; success?: boolean; data?: { isStreaming?: boolean; isCompacting?: boolean } } | undefined;
			if (!event) continue;
			if (event.type === "compaction_end") { compactionFinished = true; continue; }
			if (event.type === "compaction_start") {
				if (!compactionFinished) return true;
				continue;
			}
			if (event.type === "agent_end" || event.type === "agent_settled") return false;
			if (event.type === "response" && event.command === "get_state" && event.success !== false) {
				if (event.data?.isStreaming === true || event.data?.isCompacting === true) return true;
				if (event.data?.isStreaming === false && event.data?.isCompacting === false) return false;
			}
			if (event.type && (
				["user_message", "wake_message", "agent_start", "turn_start"].includes(event.type) ||
				event.type.startsWith("message_") || event.type.startsWith("tool_execution_")
			)) return true;
		}
		return false;
	}

	/**
	 * The first prompt in this session's transcript, for naming a session that
	 * was created before titles existed. Reads the file, so call it once.
	 */
	firstUserPrompt(): string | undefined {
		for (const segment of logSegments(this.path)) {
			const prompt = firstUserPromptOnDisk(segment.path);
			if (prompt !== undefined) return prompt;
		}
		return undefined;
	}

	/**
	 * Assign the next seq, stamp it, persist, and return the message ready to
	 * broadcast.
	 *
	 * Callers must send exactly what comes back — the seq inside is the client's
	 * resume cursor, and inventing one elsewhere would desynchronise replay.
	 *
	 * `ts` is hub wall-clock milliseconds at the moment the message was logged,
	 * not the compute node's: the two clocks differ (~277 ms when last measured)
	 * and only one of them is the same clock the hub's own logs use. It is
	 * written for diagnosis — latency lives between consecutive `ts` values, and
	 * without it a slow session leaves no evidence behind at all.
	 */
 private nativeRevisions?: Map<string, NativeSeen>;
 /**
  * Deduplicate native replay against the durable log, including hub restart.
  *
  * Any revision already logged for a key is a replay, never only the newest:
  * a runner replaying from behind must not take the transcript back to an
  * older snapshot. Checking does not record; `append` does, so an event that
  * never reached the log is never taken for one that did.
  */
 isDuplicateNative(event: unknown): boolean {
  const value=event as {type?:unknown;nativeKey?:unknown;nativeRevision?:unknown};
  if(typeof value?.nativeKey!=="string" || typeof value.nativeRevision!=="string") return false;
  const seen=this.loadNativeRevisions().get(value.nativeKey);
  if(!seen) return false;
  // Progress for an item that has already ended can only come from before its end.
  return seen.finals.has(value.nativeRevision) || seen.progress.has(value.nativeRevision) || (seen.ended && !NATIVE_FINAL_EVENTS.has(String(value.type)));
 }
 private rememberNative(type: unknown, key: string, revision: string): void {
  const revisions=this.nativeRevisions!;
  const seen=revisions.get(key) ?? {finals:new Set<string>(),progress:new Set<string>(),ended:false};
  if(NATIVE_FINAL_EVENTS.has(String(type))) {
   // A streamed message leaves one revision per delta behind. After its end
   // the rule above covers all of them, so they need not stay in memory.
   seen.finals.add(revision);seen.ended=true;seen.progress.clear();
  } else if(!seen.ended) seen.progress.add(revision);
  revisions.set(key,seen);
 }
 private loadNativeRevisions(): Map<string, NativeSeen> {
  if(this.nativeRevisions) return this.nativeRevisions;
  this.nativeRevisions=new Map();
  // Read newest first but remember oldest first, the order append would have.
  const found:Array<[unknown,string,string]>=[];
  for(const entry of entriesBackwardsOnDisk(this.path,'"nativeRevision"')) {
   if(entry.type!=="event") continue;
   const old=entry.event as {type?:unknown;nativeKey?:unknown;nativeRevision?:unknown};
   if(typeof old?.nativeKey==="string" && typeof old.nativeRevision==="string") found.push([old.type,old.nativeKey,old.nativeRevision]);
  }
  for(let i=found.length-1;i>=0;i--) this.rememberNative(...found[i]!);
  return this.nativeRevisions;
 }

	append(message: LoggedMessageInput, encodedEvent?: string): LoggedMessage {
		// One clock read for the stamp and, for a real event, the activity mark,
		// so an entry cannot disagree with the idle timer that may retire it.
		const now = Date.now();
		const entry = { ...message, seq: ++this.seqCounter, ts: now } as LoggedMessage;
		this.cache(entry, encodedEvent);
		if (message.type === "status") {
			this.state = message.state;
			this.detail = message.detail;
		} else if (isActivityEvent(message)) {
			this.lastEvent = now;
		}
		if (this.firstConversationSeq === null && isConversationEntry(entry)) {
			this.firstConversationSeq = entry.seq;
		}
		this.persistInOrder(entry);
		const native = message.type === "event" ? message.event as { type?: unknown; nativeKey?: unknown; nativeRevision?: unknown } : undefined;
		if (typeof native?.nativeKey === "string" && typeof native.nativeRevision === "string") {
			// Loaded before remembering: a first load reads this entry back from disk too.
			this.loadNativeRevisions();
			this.rememberNative(native.type, native.nativeKey, native.nativeRevision);
		}
		return entry;
	}

	private cache(entry: LoggedMessage, encodedEvent?: string): void {
		// The runner already supplied the JSON. Charge its bytes and an
		// allowance for the hub envelope without serializing every delta again.
		let bytes = MEMORY_BYTES + 1;
		try {
			bytes = encodedEvent === undefined
				? Buffer.byteLength(JSON.stringify(entry))
				: Buffer.byteLength(encodedEvent) + Buffer.byteLength(entry.sessionId) + 128;
		} catch { /* A non-JSON local entry cannot be sized for the cache. */ }
		if (bytes > MEMORY_BYTES) {
			this.entries.clear();
			this.cachedBytes = 0;
			this.memoryFloor = entry.seq + 1;
			return;
		}
		this.entries.set(entry.seq, { entry, bytes });
		this.cachedBytes += bytes;
		while (this.cachedBytes > MEMORY_BYTES || this.entries.size > MEMORY_ENTRIES) {
			this.cachedBytes -= this.entries.get(this.memoryFloor)!.bytes;
			this.entries.delete(this.memoryFloor);
			this.memoryFloor++;
		}
	}

	/**
	 * Write an entry, keeping a streamed snapshot's payload only while it is the newest.
	 *
	 * `message_update` carries the whole message so far, once per delta — for a
	 * tool call being written, the whole script every time. A real Pi-family session
	 * wrote 241 MB of these into a 268 MB file, and that is what rotated the
	 * start of its conversation off disk. Everything that reads the log drops a
	 * snapshot the next one supersedes, so on disk each is written as a stub: its
	 * seq, runner cursor and clock, no message. The last of a run is written
	 * whole as well, once something other than a snapshot follows it, or once the
	 * stream has been quiet long enough that it may be the last word.
	 *
	 * The stub goes to disk at once, so a crash can never hand its seq out twice;
	 * the whole snapshot follows it under the same seq, and `collapseReplay` keeps
	 * that one. Clients see none of this: every snapshot reaches them live, and
	 * memory keeps them whole for a reconnect.
	 */
	private persistInOrder(entry: LoggedMessage): void {

		const held = this.heldSnapshot;
		if (held) {
			clearTimeout(this.heldTimer);
			this.heldSnapshot = undefined;
			// Superseded: its stub is all the file needs.
			const oldKey=held.type==="event" ? (held.event as {nativeKey?:unknown})?.nativeKey : undefined;
            const newKey=entry.type==="event" ? (entry.event as {nativeKey?:unknown})?.nativeKey : undefined;
            if (!isMessageUpdate(entry) || oldKey!==newKey) this.persist(held);
		}
		if (!isMessageUpdate(entry)) {
			this.persist(entry);
			return;
		}
		const native=entry.type==="event" ? entry.event as {nativeKey?:unknown;nativeRevision?:unknown} : undefined;
        this.persist({ ...entry, event: { type: "message_update", ...(typeof native?.nativeKey==="string" ? {nativeKey:native.nativeKey,nativeRevision:native.nativeRevision}: {}) } } as LoggedMessage);
		this.heldSnapshot = entry;
		this.heldTimer = setTimeout(() => this.flush(), HELD_SNAPSHOT_MS);
		this.heldTimer.unref();
	}

	/**
	 * Write out a streamed snapshot still held back: the stream went quiet, or the
	 * hub is stopping, and either way it may be the last thing written.
	 */
	flush(): void {
		clearTimeout(this.heldTimer);
		const held = this.heldSnapshot;
		this.heldSnapshot = undefined;
		if (held) this.persist(held);
	}

	/** Remove only payloads already represented by a full message in this segment.
	 * Live events and the in-memory replay remain untouched. Unknown/changed
	 * messages (including adapters that omit message_end) must stay on disk. */
	private diskEntry(entry: LoggedMessage): LoggedMessage {
		if (entry.type !== "event" || !entry.event || typeof entry.event !== "object") return entry;
		const event = entry.event as Record<string, unknown>;
		if (["message_start", "message_update", "message_end"].includes(String(event.type)) && event.message) {
			return { ...entry, event: withoutDelta(event) };
		}
		if (event.type !== "turn_end" && event.type !== "agent_end") return entry;
		const copy = { ...event };
		const known = (message: unknown): boolean => {
			const fingerprint = messageFingerprint(message);
			return fingerprint !== undefined && this.persistedMessages.has(fingerprint);
		};
		if (event.type === "turn_end") {
			if (known(copy.message)) delete copy.message;
			if (Array.isArray(copy.toolResults) && copy.toolResults.every(known)) delete copy.toolResults;
		} else if (Array.isArray(copy.messages) && copy.messages.every(known)) delete copy.messages;
		return { ...entry, event: copy };
	}

	private persist(entry: LoggedMessage): void {
		try {
			if (this.bytesWritten > MAX_LOG_BYTES) {
				this.persistedMessages.clear();
				renameSync(this.path, `${this.path}.1`);
				writeFileSync(this.path, "", { mode: 0o600 });
				this.bytesWritten = 0;
				this.historyOffsets.clear();
				this.firstConversationSeq = undefined;
				this.startTrimmed = undefined;
			}
			const line = `${this.needsNewline ? "\n" : ""}${JSON.stringify(this.diskEntry(entry))}\n`;
			appendFileSync(this.path, line);
			this.needsNewline = false;
			this.bytesWritten += Buffer.byteLength(line);
			const event = entry.type === "event" ? entry.event as { type?: unknown; message?: unknown } : undefined;
			if (event?.type === "message_end") {
				const fingerprint = messageFingerprint(event.message);
				if (fingerprint) {
					this.persistedMessages.add(fingerprint);
					if (this.persistedMessages.size > 256) this.persistedMessages.delete(this.persistedMessages.values().next().value!);
				}
			}
		} catch (err) {
			// Losing durability is bad; taking the live session down with it is worse.
			process.stderr.write(`[session-log] cannot write ${this.path}: ${(err as Error).message}\n`);
		}
	}

	/**
	 * Everything after `since`, and whether any of it had to come off disk.
	 *
	 * The common case (phone reconnecting after a tunnel blip) is served
	 * entirely from memory.
	 */
	async replay(since: number): Promise<LoggedMessage[]> {
		if (since >= this.seqCounter) return [];
		const entries: LoggedMessage[] = [];
		await this.visitRange(Math.floor(since) + 1, this.seqCounter, entry => {
			if (!this.isInheritedNativeEntry(entry)) entries.push(entry);
		});
		return entries;
	}

 /** Hide forked parent context in the view, retaining the complete durable log. */
 private isInheritedNativeEntry(entry: LoggedMessage): boolean {
  const native = this.meta.native;
  if (!native?.subagent || !native.inheritedTurnIds?.length || entry.type !== "event") return false;
  const event = entry.event as {nativeKey?: string; threadId?: string; turnId?: string};
  const parts = typeof event.nativeKey === "string" ? event.nativeKey.split("/") : [];
  return (parts[0] ?? event.threadId) === native.threadId && native.inheritedTurnIds.includes(parts[1] ?? event.turnId ?? "");
 }

	/**
	 * A byte-bounded history page ending immediately before `before`.
	 *
	 * Unlike `replay(0)`, this reads from the END of the file. Opening a
	 * 200 MB archived conversation therefore pays for one small suffix and can
	 * show the latest answer immediately. Earlier pages are fetched only as the
	 * reader approaches them.
	 */
	historyBefore(before: number | undefined, limits: HistoryWindowLimits): HistoryWindow {
		const ceiling = Math.max(1, Math.min(this.seqCounter + 1, Math.floor(before ?? this.seqCounter + 1)));
		if (ceiling <= 1) return { entries: [], hasOlder: false };

		let segments: LogSegment[];
		let fileBytes: number;
		try {
			segments = logSegments(this.path);
			fileBytes = segments.reduce((total, segment) => total + segment.size, 0);
		} catch (err) {
			process.stderr.write(`[session-log] cannot stat ${this.path}: ${(err as Error).message}\n`);
			return { entries: [], hasOlder: false };
		}
		if (fileBytes === 0) return { entries: [], hasOlder: false };

		const maxEntries = Math.max(1, Math.floor(limits.maxEntries));
		const maxBytes = Math.max(1024, Math.floor(limits.maxBytes));
		// A cursor learned from the preceding page is also a byte cursor. Reading
		// before it is what makes repeated upward paging progress beyond the first
		// 8 MB suffix while keeping every individual request hard-bounded.
		const end = Math.min(fileBytes, this.historyOffsets.get(ceiling)?.at ?? fileBytes);
		if (end <= 0) return { entries: [], hasOlder: false };
		let scanBytes = Math.min(end, Math.max(HISTORY_SCAN_START_BYTES, maxBytes * 2));

		for (;;) {
			const start = end - scanBytes;
			let buf: Buffer;
			try {
				buf = readLogSlice(segments, start, scanBytes);
			} catch (err) {
				process.stderr.write(`[session-log] cannot read history from ${this.path}: ${(err as Error).message}\n`);
				return { entries: [], hasOlder: false };
			}

			const parsed: LoggedMessage[] = [];
			// Work in bytes until a complete line is isolated. Besides avoiding
			// character/byte offset drift for UTF-8, this records exact line starts
			// for the next older page. Kept for the length of this scan only: at
			// most one of them becomes a cursor worth remembering.
			const seen = new Map<number, number>();
			let lineStart = 0;
			if (start > 0) {
				const newline = buf.indexOf(0x0a);
				lineStart = newline < 0 ? buf.length : newline + 1;
			}
			// Entries read from the ends of their line, and the line, in case the
			// page needs the rest after all. Views into `buf`: they last one scan.
			const light = new Map<HistoryMessage, Buffer>();
			const accept = (line: Buffer, offset: number): void => {
				if (line.length === 0) return;
				let entry = lightEntry(line);
				if (entry) light.set(entry, line);
				else {
					try {
						entry = JSON.parse(line.toString("utf8")) as LoggedMessage;
					} catch {
						// A torn final write or the discarded edge of the suffix.
						return;
					}
				}
				// A snapshot's stub and its whole self share a seq, and a cursor
				// must start at the first of them.
				if (Number.isSafeInteger(entry.seq) && !seen.has(entry.seq)) seen.set(entry.seq, offset);
				if ((entry.type === "event" || entry.type === "status") && entry.seq < ceiling) parsed.push(entry);
			};
			const inFull = <T extends HistoryMessage>(entry: T): T => {
				const line = light.get(entry);
				if (!line) return entry;
				try {
					return JSON.parse(line.toString("utf8")) as T;
				} catch {
					return entry;
				}
			};
			for (;;) {
				const newline = buf.indexOf(0x0a, lineStart);
				if (newline < 0) break;
				accept(buf.subarray(lineStart, newline), start + lineStart);
				lineStart = newline + 1;
			}
			// A clean file normally ends in LF. Keep the old torn-line tolerance at
			// EOF; a byte-indexed interior page deliberately ends on a known boundary.
			if (end === fileBytes && lineStart < buf.length) accept(buf.subarray(lineStart), start + lineStart);
			// The newest snapshot is only a stub on disk until the stream moves on.
			if (ceiling > this.seqCounter && this.heldSnapshot) parsed.push(this.heldSnapshot);

			// The last snapshot of each streamed run is the one a page shows. And
			// only the newest page can end inside the turn that is running now.
			const collapsed = collapseReplay(parsed).map((entry) => isMessageUpdate(entry) ? inFull(entry) : entry);
			// Hydrate only for child filtering: lightEntry intentionally omits native IDs.
			const visible = this.meta.native?.subagent && this.meta.native.inheritedTurnIds?.length
				? collapsed.filter(entry => !this.isInheritedNativeEntry(inFull(entry))) : collapsed;
			const source = deferHistoricalSteps(visible, ceiling > this.seqCounter);
			const chosen: HistoryMessage[] = [];
			let chosenBytes = 0;
			for (let index = source.length - 1; index >= 0; index--) {
				const entry = source[index];
				if (!entry) continue;
				const bytes = light.get(entry)?.length ?? Buffer.byteLength(JSON.stringify(entry), "utf8");
				if (chosen.length > 0 && (chosen.length >= maxEntries || chosenBytes + bytes > maxBytes)) break;
				chosen.unshift(entry);
				chosenBytes += bytes;
			}
			// The caps cut into this slice, so a longer one could only add rows they
			// would cut again. This used to compare the bytes kept with the cap,
			// which the loop above stops short of by design: no page was ever full,
			// and every one doubled its scan out to the cap or the start of the file
			// whatever it had already found.
			const filled = chosen.length < source.length;

			const oldestChosen = chosen[0]?.seq ?? ceiling;
			const conversationFloor = this.conversationFloor();
			const hasOlder = conversationFloor !== undefined && conversationFloor < oldestChosen;
			// If a cap cut into a turn, start at the next real prompt. This makes
			// each prepended page independently replayable instead of inventing half
			// an assistant message whose beginning lives in another page.
			if (hasOlder) {
				const boundary = chosen.findIndex(isUserEntry);
				if (boundary > 0) chosen.splice(0, boundary);
			}

			// The scan cap is a hard memory/liveness boundary. A single spawned turn
			// can be almost as large as the whole 256 MB log; expanding until its
			// agent_start was found made Node run out of memory and dropped every
			// phone WebSocket. Partial completed turns are compacted above, so the
			// common cut still returns the final answer and one stable step summary.
			if (start === 0 || filled || scanBytes >= HISTORY_SCAN_MAX_BYTES) {
				// A page CONSUMES more than it shows, and the cursor has to say so.
				//
				// `collapseReplay` drops a snapshot whose successor is another
				// snapshot, and `deferHistoricalSteps` folds a tool run into one
				// expandable summary. So every entry between the slice floor and
				// `chosen[0]` is already accounted for here — superseded by
				// something in this page, or reachable from a steps row in it.
				// Handing back `chosen[0].seq` claims they are still owed, and the
				// next request re-reads them.
				//
				// On a long streamed answer that is not a small inefficiency. Its
				// thousands of whole-message snapshots collapse to ONE entry, whose
				// seq is `ceiling - 1` — so the cursor advanced by a single seq per
				// page, each page paying a scan that doubled out to the 8 MB cap to
				// rediscover the same thing. A 7,681-seq session took ~7,200 upward
				// gestures to read back, and every one of them drew the same
				// assistant message again, which the client then deduplicated. From
				// the phone that is a step counter ticking up and a transcript that
				// never moves.
				//
				// Only a cap that actually cut into `source` — including the partial
				// -turn splice above — leaves real content undelivered, and that is
				// the one case where the cursor must stay at `chosen[0]`.
				const capped = chosen.length > 0 && chosen[0] !== source[0];
				const consumed = capped ? undefined : parsed[0]?.seq;
				const beforeCursor = consumed ?? chosen[0]?.seq ?? parsed[0]?.seq ?? (hasOlder ? ceiling : undefined);
				// Remember where the cursor we are handing out actually begins, so
				// the request for it reads the slice before it rather than another
				// suffix from EOF. With no complete line in this slice — it cut
				// through one record larger than the cap — the same seq goes back
				// with the slice start instead, which is earlier and therefore still
				// safe: the next scroll advances without losing any lower sequence.
				if (beforeCursor !== undefined) {
					const exact = chosen.length > 0 ? seen.get(beforeCursor) : undefined;
					this.rememberOffset(beforeCursor, exact ?? start, exact !== undefined);
				}
				// Against the cursor actually handed out, not against the oldest row
				// drawn: the two now differ whenever a page consumed more than it
				// showed, and reporting the older one would keep offering pages
				// below the start of the conversation.
				const older = conversationFloor !== undefined && beforeCursor !== undefined && conversationFloor < beforeCursor;
				return {
					entries: chosen.map(inFull),
					before: beforeCursor,
					hasOlder: older,
					// The oldest row the hub still has, and not where the conversation began.
					...(older || !this.startWasTrimmed() ? {} : { trimmed: true }),
				};
			}
			scanBytes = Math.min(end, scanBytes * 2);
		}
	}

	/** The deferred reasoning blocks from one historical message snapshot. */
	async reasoningAt(seq: number): Promise<Array<{ index: number; text: string }>> {
		let blocks: Array<{ index: number; text: string }> = [];
		await this.visitRange(seq, seq, entry => { blocks = reasoningBlocks(entry); });
		return blocks;
	}

	/**
	 * Full step details for one deferred historical turn, fetched on a tap.
	 *
	 * Bounded like every other history read. One turn can hold hundreds of
	 * steps, and returning all of them turned a tap into a multi-megabyte frame
	 * that the phone then had to lay out in a single `innerHTML` — with the
	 * whole raw range materialised in the hub on the way there. The newest
	 * steps are the ones kept: a `tool_execution_end` whose start fell outside
	 * the window still renders a finished card, whereas cutting the tail would
	 * leave tools spinning in history forever.
	 */
	async stepsBetween(from: number, through: number, limits: HistoryWindowLimits): Promise<StepWindow> {
		const start = Math.max(1, Math.floor(from));
		const end = Math.min(this.seqCounter, Math.floor(through));
		if (end < start) return { entries: [], omitted: 0 };
		const steps = new StepWindowBuilder(limits);
		await this.visitRange(start, end, entry => { if (!this.isInheritedNativeEntry(entry)) steps.add(entry); });
		return steps.result();
	}

	private rememberOffset(seq: number, at: number, exact: boolean): void {
		if (this.historyOffsets.size >= HISTORY_OFFSET_MEMORY && !this.historyOffsets.has(seq)) {
			// Insertion order is reading order, so the oldest entry is the one the
			// reader has travelled furthest from.
			for (const stale of [...this.historyOffsets.keys()].slice(0, HISTORY_OFFSET_MEMORY / 2)) {
				this.historyOffsets.delete(stale);
			}
		}
		this.historyOffsets.set(seq, { at, exact });
	}

	/** The nearest line start known to precede `seq`, for a bounded range read. */
	private offsetBefore(seq: number): number {
		let best = 0;
		let bestSeq = 0;
		for (const [at, offset] of this.historyOffsets) {
			if (at >= seq || !offset.exact || at < bestSeq) continue;
			best = offset.at;
			bestSeq = at;
		}
		return best;
	}

	/**
	 * Whether rotation has deleted the start of this session's log.
	 *
	 * The log keeps two files and a second rotation deletes the older, so a long
	 * enough session outlives its own beginning; the oldest file left then starts
	 * past seq 1. Paging stops at the oldest row either way — there is nothing
	 * older to fetch — and this is how the reader learns that was not the start.
	 */
	private startWasTrimmed(): boolean {
		if (this.startTrimmed === undefined) {
			let first: number | undefined;
			try {
				const oldest = logSegments(this.path).find((segment) => segment.size > 0);
				first = oldest ? firstSeqOnDisk(oldest.path) : undefined;
			} catch {
				first = undefined;
			}
			this.startTrimmed = first !== undefined && first > 1;
		}
		return this.startTrimmed;
	}

	private conversationFloor(): number | undefined {
		if (this.firstConversationSeq === undefined) {
			this.firstConversationSeq = null;
			for (const segment of logSegments(this.path)) {
				const first = firstConversationSeqOnDisk(segment.path);
				if (first !== undefined) {
					this.firstConversationSeq = first;
					break;
				}
			}
		}
		return this.firstConversationSeq ?? undefined;
	}

	/** Capture the memory suffix before awaiting disk. An oversized snapshot
	 * stays readable while persistInOrder still holds its only complete copy. */
	private async visitRange(from: number, through: number, visit: (entry: LoggedMessage) => void): Promise<void> {
		const held = this.heldSnapshot;
		const floor = Math.min(this.memoryFloor, held?.seq ?? this.memoryFloor);
		const diskEnd = Math.min(through, floor - 1);
		const recent: LoggedMessage[] = [];
		const end = Math.min(through, this.seqCounter);
		for (let seq = Math.max(floor, from); seq <= end; seq++) {
			const entry = held?.seq === seq ? held : this.entries.get(seq)?.entry;
			if (entry) recent.push(entry);
		}
		if (from <= diskEnd) {
			try {
				await this.scanRange(from, diskEnd, visit);
			} catch (err) {
				process.stderr.write(`[session-log] cannot read ${this.path}: ${(err as Error).message}\n`);
			}
		}
		for (const entry of recent) visit(entry);
	}

	/**
	 * Hand every logged entry of a seq range to `visit`, one at a time.
	 *
	 * Deliberately not a `LoggedMessage[]`: the caller keeps a bounded window,
	 * and collecting the range first would put the very bytes that window
	 * exists to cap back into the hub's heap.
	 *
	 * Starts at the nearest page cursor known to precede the range rather than
	 * at byte zero. Opening a step group near the end of a 256 MB log otherwise
	 * meant parsing the whole log to reach it.
	 */
	private async scanRange(from: number, through: number, visit: (entry: LoggedMessage) => void): Promise<void> {
		const offset = this.offsetBefore(from);
		for (const segment of logSegments(this.path)) {
			if (segment.start + segment.size <= offset || segment.size === 0) continue;
			const stream = createReadStream(segment.path, { start: Math.max(0, offset - segment.start) });
			const rl = createInterface({ input: stream, crlfDelay: Number.POSITIVE_INFINITY });
			try {
				for await (const line of rl) {
					if (!line) continue;
					try {
						const entry = JSON.parse(line) as LoggedMessage;
						if (entry.seq < from) continue;
						if (entry.seq > through) return;
						visit(entry);
					} catch {
						// A corrupt/torn line is not a usable step event.
					}
				}
			} catch (err) {
				process.stderr.write(`[session-log] cannot read ${segment.path}: ${(err as Error).message}\n`);
			} finally {
				// Leaving the range early is the normal case, and the iterator only
				// closes the interface — the file handle underneath it stays open.
				rl.close();
				stream.destroy();
			}
		}
	}

	summary(): SessionSummary {
		return {
			task: this.meta.task,
            piAccounts: this.meta.piAccounts, piAccountSwitch: this.meta.piAccountSwitch, piAccountError: this.meta.piAccountError,
			sessionId: this.meta.sessionId,
			host: this.meta.host,
            publicHost: this.meta.publicHost, native: this.meta.native,
			...(this.meta.targetCluster ? { targetCluster: this.meta.targetCluster } : {}),
			cwd: this.meta.cwd,
			state: this.state,
			detail: this.detail,
			title: this.meta.title,
			createdAt: this.meta.createdAt,
			lastActivity: this.lastEvent,
			seq: this.seqCounter,
			parentId: this.meta.parentId,
			rootId: this.meta.rootId,
			createdBy: this.meta.createdBy,
			agent: this.meta.agent,
			history: this.meta.history,
			model: this.meta.model,
		};
	}
}

function isUserEntry(entry: HistoryMessage): boolean {
	if (entry.type !== "event") return false;
	return (entry.event as { type?: unknown } | undefined)?.type === "user_message";
}

function isConversationEntry(entry: HistoryMessage): boolean {
	if (entry.type !== "event") return false;
	const type = (entry.event as { type?: unknown } | undefined)?.type;
	return type === "user_message" || type === "wake_message" || type === "message_end" || type === "tool_execution_end" || type === "notice";
}

/**
 * The newest step detail of one turn, accumulated within a fixed budget.
 *
 * Entries stream in oldest-first and fall off the front once the budget is
 * full, so the hub holds a page of a turn rather than the turn. The running
 * tally spans everything offered, not just what survived, which is what lets
 * the group say honestly how much of itself is not on screen.
 */
class StepWindowBuilder {
	private readonly kept: LoggedMessage[] = [];
	private readonly sizes: number[] = [];
	private readonly tally = newStepTally();
	private bytes = 0;
	private readonly maxEntries: number;
	private readonly maxBytes: number;

	constructor(limits: HistoryWindowLimits) {
		this.maxEntries = Math.max(1, Math.floor(limits.maxEntries));
		this.maxBytes = Math.max(1024, Math.floor(limits.maxBytes));
	}

	add(raw: LoggedMessage): void {
		const entry = stepDetailEntry(raw);
		if (!entry) return;
		tallyStep(entry, this.tally);
		// The streaming half of `collapseReplay`: a snapshot the next one
		// supersedes must never take up room in the budget.
		if (isMessageUpdate(this.kept[this.kept.length - 1]) && isMessageUpdate(entry)) this.drop(this.kept.length - 1);
		const size = Buffer.byteLength(JSON.stringify(entry), "utf8");
		this.kept.push(entry);
		this.sizes.push(size);
		this.bytes += size;
		// Always leave one entry standing, even if it alone busts the budget:
		// `stepDetailEntry` has already clamped how large that one can be.
		while (this.kept.length > 1 && (this.kept.length > this.maxEntries || this.bytes > this.maxBytes)) this.drop(0);
	}

	result(): StepWindow {
		return { entries: this.kept, omitted: Math.max(0, tallyTotal(this.tally) - historicalStepCount(this.kept)) };
	}

	private drop(index: number): void {
		this.kept.splice(index, 1);
		this.bytes -= this.sizes.splice(index, 1)[0] ?? 0;
	}
}

/** The subset of a turn needed to reconstruct its thinking/tool cards. */
function stepDetailEntry(entry: LoggedMessage): LoggedMessage | undefined {
	if (entry.type !== "event") return undefined;
	const event = entry.event as {
		type?: string;
		message?: { role?: unknown; content?: unknown };
		result?: unknown;
	} | undefined;
	const type = event?.type;
	if (type === "agent_start" || type === "agent_end" || type === "tool_execution_start") return entry;
	if (type === "tool_execution_end") {
		return { ...entry, event: { ...event, result: compactToolResult(event?.result) } };
	}
	// Updates carry ever-growing output snapshots. The final result is both
	// smaller and authoritative, so history never needs the intermediates.
	if (type === "tool_execution_update") return undefined;
	if (type !== "message_start" && type !== "message_update" && type !== "message_end") return undefined;
	const message = event?.message;
	if (message?.role !== "assistant" || !Array.isArray(message.content)) return undefined;
	const content = message.content.flatMap((part) => compactStepPart(part));
	if (content.length === 0) return undefined;
	return { ...entry, event: { ...withoutDelta(event ?? {}), message: { ...message, content } } };
}

function compactStepPart(value: unknown): unknown[] {
	if (!value || typeof value !== "object") return [];
	const part = value as { type?: unknown; thinking?: unknown; text?: unknown };
	if (part.type === "toolCall") return [value];
	if (part.type !== "thinking") return [];
	return [{
		...part,
		thinking: typeof part.thinking === "string" ? clampHistoryDetail(part.thinking, 128 * 1024) : part.thinking,
		text: typeof part.text === "string" ? clampHistoryDetail(part.text, 128 * 1024) : part.text,
	}];
}

function compactToolResult(value: unknown): unknown {
	if (!value || typeof value !== "object" || Array.isArray(value)) return value;
	const result = value as { content?: unknown } & Record<string, unknown>;
	if (typeof result.content === "string") {
		return { ...result, content: clampHistoryDetail(result.content, 20_000) };
	}
	if (!Array.isArray(result.content)) return value;
	return {
		...result,
		content: result.content.map((raw) => {
			if (!raw || typeof raw !== "object") return raw;
			const part = raw as { type?: unknown; text?: unknown } & Record<string, unknown>;
			return part.type === "text" && typeof part.text === "string"
				? { ...part, text: clampHistoryDetail(part.text, 20_000) }
				: part;
		}),
	};
}

function clampHistoryDetail(text: string, max: number): string {
	return text.length <= max ? text : `${text.slice(0, max)}\n…`;
}

function reasoningBlocks(entry: LoggedMessage): Array<{ index: number; text: string }> {
	if (entry.type !== "event") return [];
	const event = entry.event as { message?: { content?: unknown } } | undefined;
	if (!Array.isArray(event?.message?.content)) return [];
	const blocks: Array<{ index: number; text: string }> = [];
	for (const [index, raw] of event.message.content.entries()) {
		if (!raw || typeof raw !== "object") continue;
		const part = raw as { type?: unknown; thinking?: unknown; text?: unknown };
		if (part.type !== "thinking") continue;
		const text = typeof part.thinking === "string" ? part.thinking : typeof part.text === "string" ? part.text : "";
		if (text) blocks.push({ index, text });
	}
	return blocks;
}
