import type { CodexThread, ProjectedEntry } from "./transport.js";

export interface HistoryPageState {
	threads: CodexThread[];
	nextCursor?: string;
	hasMore: boolean;
	loading: boolean;
	loaded?: boolean;
	error?: string;
	requestId?: string;
}

export interface HistoryPreviewState {
	source?: string;
	resolution?: CodexThread["resolution"];
	host: string;
	agent?: string;
	threadId: string;
	entries: ProjectedEntry[];
	through?: number;
	olderCursor?: number;
	hasOlder: boolean;
	loading: boolean;
	error?: string;
	requestId?: string;
	/** That request went out on a live socket, and is lost if the socket is. */
	sent?: boolean;
}

export function emptyHistoryPage(): HistoryPageState {
	return { threads: [], hasMore: false, loading: false };
}

export function mergeHistoryThreads(current: CodexThread[], incoming: CodexThread[]): CodexThread[] {
	const key = (thread: CodexThread) => `${thread.host}\0${thread.agent ?? "codex"}\0${thread.threadId}`;
	const rows = new Map(current.map((thread) => [key(thread), thread]));
	for (const thread of incoming) rows.set(key(thread), thread);
	return [...rows.values()];
}

export function prependHistoryEntries(current: ProjectedEntry[], incoming: ProjectedEntry[]): ProjectedEntry[] {
	const rows = new Map<number, ProjectedEntry>();
	for (const entry of [...incoming, ...current]) rows.set(entry.seq, entry);
	return [...rows.values()].sort((a, b) => a.seq - b.seq);
}

export function isCurrentRequest(expected: string | undefined, received: string): boolean {
	return expected === received;
}

/** Divergent copies always need a visible choice, even if the server has a default. */
export function initialHistorySource(thread: CodexThread): string | undefined {
 return thread.resolution === "conflict" ? undefined : thread.ownerSource ?? thread.sourceId;
}
/**
 * The source sent when continuing: only one the user had to choose, or the
 * owner the hub already named. The newest copy is fine to read but may be a
 * login-side one; the hub picks among the compute copies itself.
 */
export function continuationSource(thread: Pick<CodexThread, "resolution" | "ownerSource">, chosen?: string): string | undefined {
 return thread.resolution === "conflict" ? chosen : thread.ownerSource ?? undefined;
}
export function historyCanContinue(thread: Pick<CodexThread, "resolution">, source?: string): boolean {
 return thread.resolution !== "browse-only" && (thread.resolution !== "conflict" || !!source);
}
