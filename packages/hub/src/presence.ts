/**
 * Who is looking at which session, right now.
 *
 * One rule in docs/notifications.md needs this and nothing else does: **never
 * notify what you are already looking at**. A phone with a live socket, sitting
 * on the session screen, has already seen the answer arrive a word at a time;
 * buzzing its own pocket about it is how a notification system earns being
 * muted, and a muted feature is a deleted feature.
 *
 * It is a separate object rather than a lookup inside `ws-client.ts` because
 * the two consumers must not know about each other. ws-client owns sockets and
 * should not learn what a notification is; the notifier owns policy and should
 * not learn what a WebSocket is. Presence is the one fact they share.
 *
 * Deliberately *not* stored in the session registry: attention is a property of
 * a client, not of a session, and it must vanish the instant a socket closes —
 * including the half-open case where the phone went out of range and never sent
 * FIN. `drop()` on close is what makes that true, and the ws heartbeat is what
 * calls it.
 */

/** Anything a socket can be keyed by. `ws-client.ts` passes the socket itself. */
export type Viewer = object;

export class Presence {
	private byViewer = new Map<Viewer, Set<string>>();

	/** This client is now watching this session's live output. */
	attach(viewer: Viewer, sessionId: string): void {
		const set = this.byViewer.get(viewer) ?? new Set<string>();
		set.add(sessionId);
		this.byViewer.set(viewer, set);
	}

	detach(viewer: Viewer, sessionId: string): void {
		this.byViewer.get(viewer)?.delete(sessionId);
	}

	/** The socket is gone. Everything it was watching, it is no longer watching. */
	drop(viewer: Viewer): void {
		this.byViewer.delete(viewer);
	}

	/** Is anyone attached to this session? The whole reason this file exists. */
	isWatched(sessionId: string): boolean {
		for (const sessions of this.byViewer.values()) {
			if (sessions.has(sessionId)) return true;
		}
		return false;
	}

	/** For the startup line and for tests. */
	get viewers(): number {
		return this.byViewer.size;
	}
}
