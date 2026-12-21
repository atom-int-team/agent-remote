/**
 * Prompts that have left the composer but are not yet known to have landed.
 *
 * The failure this exists for is silence, not rejection. A phone that was
 * suspended keeps a WebSocket in `readyState === OPEN` long after the peer
 * stopped listening, so `send()` succeeds, nothing is queued, no error comes
 * back, and the message is simply gone — the user is left looking at their own
 * question in the transcript with no answer and no way to tell whether the
 * agent is thinking or the prompt was never asked.
 *
 * So a prompt is settled only by the hub saying so (`prompt_accepted`) or
 * explicitly refusing it (`error` carrying the same `requestId`). Until then it
 * stays here and is re-sent on every reconnect. The hub deduplicates on the
 * `requestId` and the text together (ws-client.ts), which is what makes
 * re-sending safe: a prompt that did arrive and whose ack was lost answers with
 * the original `seq` instead of running twice. A re-send replays the stored
 * text verbatim, which is what keeps it recognisable as the same prompt.
 *
 * Persisted, because the case that motivates all of this — a phone put away
 * mid-conversation — is also the case where the browser is free to discard the
 * tab. An outbox that only lived in memory would lose exactly the prompts it
 * was built to protect.
 */

const STORAGE_KEY = "agent-remote.outbox";

/**
 * How long a prompt may go unacknowledged before it is abandoned.
 *
 * Long enough to cover a cold Slurm allocation, which the hub will not ack
 * until the child has the prompt and can take minutes. Short enough that a
 * prompt from yesterday's session does not resurface into today's.
 */
const MAX_AGE_MS = 15 * 60_000;

/** A cap so a permanently offline phone cannot grow this without bound. */
const MAX_ENTRIES = 50;

export interface OutboxEntry {
	requestId: string;
	sessionId: string;
	message: string;
	/** Device clock. Only ever compared against itself. */
	queuedAt: number;
	/** How many times this has been put on a socket, including the first. */
	attempts: number;
	/** Delivery may have happened; retry requires an explicit new request ID. */
	deliveryUnconfirmed?: boolean;
	rejectionReason?: string;
}

export class Outbox {
	private entries = new Map<string, OutboxEntry>();

	constructor(private onChange?: () => void) {
		this.load();
	}

	/** Record a prompt as it goes out for the first time. */
	add(requestId: string, sessionId: string, message: string): OutboxEntry {
		const entry: OutboxEntry = { requestId, sessionId, message, queuedAt: Date.now(), attempts: 1 };
		this.entries.set(requestId, entry);
		// Oldest first: if anything has to go, it should be the prompt least
		// likely to still be wanted.
		while (this.entries.size > MAX_ENTRIES) {
			const oldest = this.entries.keys().next();
			if (oldest.done) break;
			this.entries.delete(oldest.value);
		}
		this.save();
		return entry;
	}

	/** The hub answered — accepted or refused. Either way it is no longer ours. */
	settle(requestId: string): OutboxEntry | undefined {
		const entry = this.entries.get(requestId);
		if (!entry) return undefined;
		this.entries.delete(requestId);
		this.save();
		return entry;
	}

	markRejected(requestId: string, reason: string): OutboxEntry | undefined {
		const entry = this.entries.get(requestId);
		if (entry) { entry.rejectionReason = reason; this.save(); }
		return entry;
	}

	markUnconfirmed(requestId: string): OutboxEntry | undefined {
		const entry = this.entries.get(requestId);
		if (entry) { entry.deliveryUnconfirmed = true; this.save(); }
		return entry;
	}

	get(requestId: string): OutboxEntry | undefined {
		return this.entries.get(requestId);
	}

	get size(): number {
		return this.entries.size;
	}

	/** Unsettled prompts for a session, oldest first. */
	forSession(sessionId: string): OutboxEntry[] {
		return [...this.entries.values()].filter((e) => e.sessionId === sessionId);
	}

	/**
	 * Everything still owed an answer, oldest first, with anything too old
	 * removed and handed back separately.
	 *
	 * Returned as one call rather than a resend hook plus an expiry sweep so
	 * that a caller cannot re-send a prompt it is about to declare abandoned.
	 */
	takeForResend(): { resend: OutboxEntry[]; expired: OutboxEntry[] } {
		const now = Date.now();
		const resend: OutboxEntry[] = [];
		const expired: OutboxEntry[] = [];
		for (const entry of [...this.entries.values()]) {
			if (entry.deliveryUnconfirmed || entry.rejectionReason) continue;
			// A device clock that jumped backwards must not immortalise an entry.
			if (now - entry.queuedAt > MAX_AGE_MS || entry.queuedAt > now + MAX_AGE_MS) {
				this.entries.delete(entry.requestId);
				expired.push(entry);
				continue;
			}
			entry.attempts++;
			resend.push(entry);
		}
		if (expired.length || resend.length) this.save();
		return { resend, expired };
	}

	private load(): void {
		try {
			const raw = localStorage.getItem(STORAGE_KEY);
			if (!raw) return;
			const parsed = JSON.parse(raw) as unknown;
			if (!Array.isArray(parsed)) return;
			for (const item of parsed) {
				const entry = item as Partial<OutboxEntry>;
				// Anything malformed is dropped rather than trusted: this is
				// replayed onto a live socket, and a half-written entry from a
				// previous version should not become a prompt.
				if (typeof entry.requestId !== "string" || typeof entry.sessionId !== "string") continue;
				if (typeof entry.message !== "string" || !entry.message) continue;
				this.entries.set(entry.requestId, {
					requestId: entry.requestId,
					sessionId: entry.sessionId,
					message: entry.message,
					queuedAt: typeof entry.queuedAt === "number" ? entry.queuedAt : Date.now(),
					deliveryUnconfirmed: entry.deliveryUnconfirmed === true,
					rejectionReason: typeof entry.rejectionReason === "string" ? entry.rejectionReason : undefined,
					attempts: typeof entry.attempts === "number" ? entry.attempts : 1,
				});
			}
		} catch {
			// Private mode, a quota error, corrupt JSON — an outbox that cannot be
			// read is not a reason to refuse to start.
		}
	}

	private save(): void {
		try {
			localStorage.setItem(STORAGE_KEY, JSON.stringify([...this.entries.values()]));
		} catch {
			// Out of quota. The in-memory copy still covers this session, which is
			// the common case; only a tab kill loses anything.
		}
		this.onChange?.();
	}
}
