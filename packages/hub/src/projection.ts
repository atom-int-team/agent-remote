/**
 * Turning a session log into something another *agent* can read.
 *
 * A live transcript is mostly `message_update` snapshots — each one carries the
 * whole partial message rather than a delta, and on a real session they are
 * ~96% of the log by volume (see `session-log.ts`). The phone wants every one
 * of them, because that is how an answer appears a word at a time. A parent
 * agent reading a child wants none of them: handing it that stream burns its
 * context window in a single tool call and tells it nothing it did not already
 * know from the final message.
 *
 * So `session_read` never returns raw events. It returns this: user prompts,
 * completed assistant messages, tool *names* with one-line results, and status
 * changes. Raw events stay available to the phone and to nothing else.
 *
 * Truncation drops the NEWEST entries, not the oldest, and reports a cursor
 * pointing at the last entry actually consumed. A caller that hits the cap
 * reads again from the cursor and gets the rest, in order, with nothing lost.
 * Dropping the oldest instead would silently swallow the beginning of an
 * answer, and no cursor could ever recover it.
 */

import type { LoggedMessage, ProjectedEntry } from "./protocol.js";
import { collapseReplay } from "./session-log.js";

export interface ProjectionLimits {
	maxEntries: number;
	maxBytes: number;
}

export interface Projection {
	entries: ProjectedEntry[];
	/**
	 * Highest hub seq fully consumed. Pass it back as `since` to continue.
	 * Never the seq of an entry that was only partly projected.
	 */
	cursor: number;
	/** True when a cap stopped us short of the end of the log. */
	truncated: boolean;
}

/** A tool result on one line — enough to know what happened, not to relive it. */
const TOOL_TEXT_MAX = 200;
/** An assistant message is the payload; it gets more room, but not unbounded. */
const MESSAGE_TEXT_MAX = 4000;

export function projectEntries(raw: LoggedMessage[], limits: ProjectionLimits): Projection {
	// Consecutive snapshots that supersede each other are dropped before we look
	// at anything, for the same reason the phone's replay drops them.
	const source = collapseReplay(raw);

	const out: ProjectedEntry[] = [];
	let bytes = 0;
	let cursor = 0;
	let truncated = false;

	/** The assistant message being accumulated from snapshots, if any. */
	let pending: { seq: number; ts?: number; text: string } | undefined;
	/** toolCallId → what we know so far, so an unfinished tool is still visible. */
	const tools = new Map<string, { name: string; seq: number; ts?: number; ended: boolean }>();
	let lastStatus: string | undefined;

	/** Returns false when a cap was hit and nothing more may be emitted. */
	const push = (entry: ProjectedEntry): boolean => {
		if (!entry.text) return true;
		// Count the envelope too: 200 entries of `{"seq":…,"kind":…}` is real
		// context even when every text is short.
		const size = Buffer.byteLength(entry.text, "utf8") + 40;
		if (out.length >= limits.maxEntries || bytes + size > limits.maxBytes) {
			truncated = true;
			return false;
		}
		out.push(entry);
		bytes += size;
		return true;
	};

	const flushPending = (): boolean => {
		if (!pending) return true;
		const entry: ProjectedEntry = { seq: pending.seq, ts: pending.ts, kind: "assistant", text: pending.text };
		pending = undefined;
		return push(entry);
	};

	for (const message of source) {
		if (message.type === "status") {
			// A status change means the assistant is not going to say more on this
			// message; emit what we have so the ordering stays honest.
			if (!flushPending()) break;
			const text = message.detail ? `${message.state} — ${message.detail}` : message.state;
			// starting/reconnecting churn would otherwise fill the window with
			// near-identical lines.
			if (text !== lastStatus) {
				lastStatus = text;
				if (!push({ seq: message.seq, ts: message.ts, kind: "status", text })) break;
			}
			cursor = message.seq;
			continue;
		}

		const event = message.event as AgentEvent | undefined;
		const type = typeof event?.type === "string" ? event.type : "";
		let ok = true;

		switch (type) {
			case "user_message": {
				ok = flushPending();
				if (ok) {
					ok = push({ seq: message.seq, ts: message.ts, kind: "user", text: clamp(String(event?.text ?? ""), MESSAGE_TEXT_MAX) });
				}
				break;
			}

			case "wake_message": {
				// A hub-injected turn, from a watch this session created. Projected
				// as a notice rather than as a user prompt for the same reason the
				// phone draws it differently: a parent reading a child's transcript
				// must not conclude the user asked for this.
				ok = flushPending();
				if (ok) {
					ok = push({
						seq: message.seq,
						ts: message.ts,
						kind: "notice",
						text: clamp(`woken by a watch: ${String(event?.text ?? "")}`, MESSAGE_TEXT_MAX),
					});
				}
				break;
			}

			case "message_start":
				// A new message supersedes whatever we were holding.
				ok = flushPending();
				break;

			case "message_update":
			case "message_end": {
				const msg = event?.message as
					| { role?: string; content?: unknown; stopReason?: unknown; errorMessage?: unknown }
					| undefined;
				if (msg?.role !== "assistant") break;
				const text = clamp(assistantText(msg.content), MESSAGE_TEXT_MAX);
				// A turn that failed ends tidily and EMPTY — `agent_end` fires and
				// nothing was said. Read one layer up, by a delegating agent or by a
				// notification, that is indistinguishable from an agent with nothing
				// to add. The reason is in the event; carry it.
				if (type === "message_end" && msg.stopReason === "error" && !text) {
					const why = typeof msg.errorMessage === "string" ? msg.errorMessage.trim() : "";
					ok = push({
						seq: message.seq,
						ts: message.ts,
						kind: "notice",
						text: why ? `turn failed: ${withNetworkHint(why)}` : "turn failed with no reason given",
					});
					pending = undefined;
					break;
				}
				// Snapshots replace, never append: each one already carries the
				// whole message so far.
				pending = { seq: message.seq, ts: message.ts, text };
				// Tool calls appear inside the message before the runtime reports
				// them, and a message that ends on a tool call is otherwise silent.
				for (const call of toolCalls(msg.content)) {
					if (!tools.has(call.id)) tools.set(call.id, { name: call.name, seq: message.seq, ts: message.ts, ended: false });
				}
				if (type === "message_end") ok = flushPending();
				break;
			}

			case "agent_end":
				// The turn is over; anything still accumulating is final.
				ok = flushPending();
				break;

			case "tool_execution_start": {
				const id = String(event?.toolCallId ?? "");
				const name = String(event?.toolName ?? "tool");
				const known = tools.get(id);
				if (known) known.name = name;
				else tools.set(id, { name, seq: message.seq, ts: message.ts, ended: false });
				break;
			}

			case "tool_execution_end": {
				const id = String(event?.toolCallId ?? "");
				const known = tools.get(id);
				const name = String(event?.toolName ?? known?.name ?? "tool");
				if (known) known.ended = true;
				// A tool result lands between assistant messages; keep the order.
				ok = flushPending();
				if (!ok) break;
				const result = oneLine(contentToText(event?.result), TOOL_TEXT_MAX);
				const prefix = event?.isError === true ? `${name} failed` : name;
				ok = push({
					seq: message.seq,
					ts: message.ts,
					kind: "tool",
					text: result ? `${prefix} → ${result}` : prefix,
				});
				break;
			}

			case "auto_retry_start":
				// The reason, not a guess at it — see render/transcript.ts.
				ok = push({
					seq: message.seq,
					ts: message.ts,
					kind: "notice",
					text: `call failed, retrying: ${withNetworkHint(String(event?.errorMessage ?? "unknown error"))}`,
				});
				break;

			case "auto_retry_end":
				if (event?.success === false) {
					ok = push({
						seq: message.seq,
						ts: message.ts,
						kind: "notice",
						text: `gave up retrying: ${withNetworkHint(String(event?.finalError ?? "unknown error"))}`,
					});
				}
				break;

			case "compaction_start":
				ok = push({ seq: message.seq, ts: message.ts, kind: "notice", text: "compacting context" });
				break;

			case "compaction_end": {
				// Only the outcomes a reader cannot infer: a failed or cancelled
				// compaction otherwise reads as one still running.
				const end = event as { aborted?: unknown; errorMessage?: unknown } | undefined;
				const text = end?.aborted
					? "context compaction cancelled"
					: end?.errorMessage
						? oneLine(String(end.errorMessage), TOOL_TEXT_MAX)
						: undefined;
				if (text) ok = push({ seq: message.seq, ts: message.ts, kind: "notice", text });
				break;
			}

			case "notice":
				// Delivery facts the agent itself cannot report: a prompt the child
				// never received, or one queued behind a turn it cannot steer. A
				// delegating agent needs these for the same reason you do — without
				// them an unanswered message is indistinguishable from a slow one.
				ok = push({
					seq: message.seq,
					ts: message.ts,
					kind: "notice",
					text: oneLine(String(event?.text ?? ""), TOOL_TEXT_MAX),
				});
				break;

			case "extension_error": {
				const error = String(event?.error ?? "");
				const modelAdvisory = /recorded with model .* resuming with/i.test(error);
				ok = push({
					seq: message.seq,
					ts: message.ts,
					kind: "notice",
					text: `${modelAdvisory ? "model changed" : "extension error"}: ${oneLine(error, TOOL_TEXT_MAX)}`,
				});
				break;
			}

			default:
				// Everything else — agent_start, tool_execution_update, the rest of
				// the agent's vocabulary — is noise at this altitude.
				break;
		}

		if (!ok) break;
		cursor = message.seq;
	}

	// A message still accumulating when the log ran out is the child mid-answer.
	// Report it rather than pretending it said nothing — but only if it fits,
	// and never past the cursor, since the next read will see it again.
	if (!truncated && pending) {
		push({ seq: pending.seq, ts: pending.ts, kind: "assistant", text: pending.text });
		// Deliberately not advancing the cursor past a partial message: the next
		// read re-projects it, complete this time.
		cursor = Math.min(cursor, pending.seq - 1);
	}

	return { entries: out, cursor, truncated };
}

interface AgentEvent {
	type?: string;
	text?: unknown;
	message?: unknown;
	toolCallId?: unknown;
	toolName?: unknown;
	result?: unknown;
	isError?: unknown;
	error?: unknown;
	/** notice: the severity, unread here — the projection has one notice kind. */
	level?: unknown;
	/** auto_retry_start / auto_retry_end: why the call failed, and whether it recovered. */
	errorMessage?: unknown;
	finalError?: unknown;
	success?: unknown;
}

interface ContentPart {
	type?: string;
	text?: string;
	id?: string;
	name?: string;
}

function assistantText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	// `thinking` blocks are deliberately dropped: they are the child's private
	// reasoning, they are long, and the caller asked what it *said*.
	return (content as ContentPart[])
		.filter((part) => part?.type === "text" && part.text)
		.map((part) => part.text as string)
		.join("\n")
		.trim();
}

function toolCalls(content: unknown): Array<{ id: string; name: string }> {
	if (!Array.isArray(content)) return [];
	const calls: Array<{ id: string; name: string }> = [];
	for (const part of content as ContentPart[]) {
		if (part?.type === "toolCall" && part.id) calls.push({ id: part.id, name: part.name ?? "tool" });
	}
	return calls;
}

/** Pi tool results are `{content: [{type:"text", text}], details}`. */
function contentToText(result: unknown): string {
	if (!result || typeof result !== "object") return "";
	const content = (result as { content?: unknown }).content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return (content as ContentPart[])
		.map((part) => (part?.type === "text" ? (part.text ?? "") : part?.type === "image" ? "[image]" : ""))
		.filter(Boolean)
		.join("\n");
}

function oneLine(text: string, max: number): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/**
 * Network-class failures reach the phone as the runtime's own words, and undici's
 * word is "fetch failed" — which tells the reader nothing they can act on. The
 * agent is running and the model is fine; something between this host and the API
 * is not. On cluster hosts that is nearly always the egress proxy tunnel, which
 * no longer answers after its far end restarts and which nothing rebuilds on its
 * own, so the session fails this way until it is restarted. Name the layer, so
 * the next thing checked is the tunnel and not the model.
 *
 * Deliberately says no more than the hub can know: with `[llm] proxy = false` the
 * hub carries no egress itself and never sees the tunnel, only the agent's report.
 */
const NETWORK_ERROR = /(fetch failed|ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|socket hang up|proxy|tunnel)/i;

const NETWORK_HINT = " — could not reach the API from this host (network or proxy tunnel, not the model)";

function withNetworkHint(raw: string): string {
	const one = oneLine(raw, TOOL_TEXT_MAX);
	return NETWORK_ERROR.test(one) ? `${one}${NETWORK_HINT}` : one;
}

function clamp(text: string, max: number): string {
	const trimmed = text.trim();
	return trimmed.length > max ? `${trimmed.slice(0, max - 1)}…` : trimmed;
}
