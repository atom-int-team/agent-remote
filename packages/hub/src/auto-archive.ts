import type { Notifier } from "./notify.js";
import type { SessionRegistry } from "./session-registry.js";
import type { WatchRegistry } from "./watches.js";

interface ArchiveOptions {
	registry: SessionRegistry;
	watches?: WatchRegistry;
	notifier: Pick<Notifier, "pendingWakeSessionIds">;
	hours: number;
	log: (message: string) => void;
}

/** An entire conversation stays live while any member has work or recent activity. */
export function idleArchiveCandidates(opts: ArchiveOptions, now = Date.now()): string[] {
	if (!Number.isFinite(opts.hours) || opts.hours <= 0) return [];
	const cutoff = now - opts.hours * 3600_000;
	const sessions = opts.registry.list();
	const protectedIds = opts.notifier.pendingWakeSessionIds();
	for (const watch of opts.watches?.list() ?? []) {
		if (watch.expiresAt <= now) continue;
		if (watch.sessionId) protectedIds.add(watch.sessionId);
		if (watch.kind === "session" && watch.spec.sessionId) protectedIds.add(watch.spec.sessionId);
		if (watch.sink.startsWith("session:")) protectedIds.add(watch.sink.slice("session:".length));
	}
	const neighbours = new Map<string, Set<string>>(sessions.map(s => [s.sessionId, new Set()]));
	for (const summary of sessions) {
		const id = summary.sessionId;
		if (summary.parentId && neighbours.has(summary.parentId)) {
			neighbours.get(id)!.add(summary.parentId);
			neighbours.get(summary.parentId)!.add(id);
		}
		const session = opts.registry.get(id);
		if (!session) continue;
		const live = session.state !== "archived" && session.state !== "dead";
		if (!Number.isFinite(session.lastEvent) || session.lastEvent > cutoff ||
			opts.registry.isBusy(id) || session.meta.pendingPrompt ||
			(session.meta.task && ["running", "queued", "waiting"].includes(session.meta.task.status)) ||
			(live && (session.state === "starting" || session.state === "queued" || session.hasUnfinishedTurn()))
		) protectedIds.add(id);
	}
	// Spread protection both ways: an old child belongs to its active parent,
	// and an old parent must not be retired beneath its working descendants.
	const queue = [...protectedIds];
	for (let i = 0; i < queue.length; i++) {
		for (const id of neighbours.get(queue[i]!) ?? []) {
			if (protectedIds.has(id)) continue;
			protectedIds.add(id);
			queue.push(id);
		}
	}
	return sessions.filter(s => s.state !== "archived" && s.state !== "dead" && !protectedIds.has(s.sessionId)).map(s => s.sessionId);
}

export async function archiveIdleSessions(opts: ArchiveOptions): Promise<string[]> {
	const archived: string[] = [];
	for (const id of idleArchiveCandidates(opts)) {
		// An awaited close must not let newly arrived work inherit a stale decision.
		if (!idleArchiveCandidates(opts).includes(id)) continue;
		await opts.registry.archive(id);
		opts.log(`[registry] ${id.slice(0, 8)} auto-archived after ${opts.hours} hours without activity`);
		archived.push(id);
	}
	return archived;
}

/** Start after watches and queued wake-ups have been restored. */
export function startAutoArchive(opts: ArchiveOptions): () => void {
	let running = false;
	const timer = setInterval(() => {
		if (running) return;
		running = true;
		void archiveIdleSessions(opts).catch(error => opts.log(`[registry] auto-archive failed: ${error.message}`))
			.finally(() => { running = false; });
	}, 60_000);
	timer.unref();
	return () => clearInterval(timer);
}
