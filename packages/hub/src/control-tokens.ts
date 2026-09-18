/**
 * Per-session control-plane credentials.
 *
 * One token per session, minted when the session is created and injected into
 * that session's agent child and nowhere else. It is the only thing the control
 * plane authenticates, and it is what makes "who is asking?" answerable at all:
 * every verb is scoped by the session the token belongs to, never by anything
 * the caller says about itself. A child that lies about its own id gets
 * nowhere, because its id is never read off the wire.
 *
 * The token is persisted in the session's meta file, so a hub restart does not
 * strand a live child holding a credential nobody recognises any more.
 */

import { createHash, randomBytes } from "node:crypto";

const TOKEN_BYTES = 32;

export interface ControlToken {
	/** The session this token speaks for. */
	sessionId: string;
	/** 0 for a phone-created session, parent + 1 for an agent-created one. */
	depth: number;
	token: string;
}

/**
 * Tokens are indexed by digest rather than by the secret itself, so the map
 * this process keeps in memory is not a list of live credentials in plaintext.
 * The plaintext still exists — the hub must hand it to the child as an
 * environment variable — but it lives in exactly one place, the record.
 */
function digest(token: string): string {
	return createHash("sha256").update(token).digest("hex");
}

export class ControlTokens {
	private byDigest = new Map<string, ControlToken>();
	private bySession = new Map<string, ControlToken>();

	mint(sessionId: string, depth: number): ControlToken {
		return this.adopt(sessionId, randomBytes(TOKEN_BYTES).toString("base64url"), depth);
	}

	/** Re-register a token read back from a meta file after a hub restart. */
	adopt(sessionId: string, token: string, depth: number): ControlToken {
		const previous = this.bySession.get(sessionId);
		if (previous) this.byDigest.delete(digest(previous.token));
		const record: ControlToken = { sessionId, depth, token };
		this.bySession.set(sessionId, record);
		this.byDigest.set(digest(token), record);
		return record;
	}

	lookup(provided: unknown): ControlToken | undefined {
		if (typeof provided !== "string" || provided.length === 0) return undefined;
		return this.byDigest.get(digest(provided));
	}

	forSession(sessionId: string): ControlToken | undefined {
		return this.bySession.get(sessionId);
	}

	/** Called when a session closes. A dead session's token opens nothing. */
	revoke(sessionId: string): void {
		const record = this.bySession.get(sessionId);
		if (!record) return;
		this.bySession.delete(sessionId);
		this.byDigest.delete(digest(record.token));
	}
}
