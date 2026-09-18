/**
 * Turning a flat session list into the shape the phone draws.
 *
 * Lives apart from the app shell because it is the one piece of list behaviour
 * with real logic in it — orphan promotion, tree-aware ordering — and the shell
 * around it is DOM.
 */

import type { SessionSummary } from "../transport.js";

export interface ForestRow {
	session: SessionSummary;
	/** 0 for a root; one more for each generation below it. */
	depth: number;
}

export interface VisibleForestRow extends ForestRow {
	/** Direct children represented by the disclosure control on this row. */
	childCount: number;
	/**
	 * Every descendant this row's collapsed disclosure is currently hiding.
	 *
	 * A hidden session still has state worth knowing about — a delegated child
	 * mid-turn, or one that finished with an answer nobody has read. Attributing
	 * it to the visible ancestor that hides it lets that row carry the signal, so
	 * collapsing a tree hides rows without hiding news.
	 */
	hidden: SessionSummary[];
}

/**
 * The session list as a forest: each root followed by its descendants.
 *
 * Sorting is the part that is easy to get wrong. A parent that delegated and
 * went quiet has an old `lastActivity` of its own, so ordering roots by that
 * alone sinks the whole tree — including the child that is actually working —
 * below every idle session above it. Roots are therefore ranked by the newest
 * activity anywhere beneath them, and only siblings are ranked among themselves.
 *
 * A child whose parent is gone (closing a parent leaves its children running,
 * deliberately) has no root to sit under, so it becomes one. That is the whole
 * reason the list is the map and the parent screen is not: an orphan must stay
 * reachable.
 */
export function asForest(sessions: SessionSummary[]): { session: SessionSummary; depth: number }[] {
	const present = new Set(sessions.map((s) => s.sessionId));
	const childrenOf = new Map<string, SessionSummary[]>();
	const roots: SessionSummary[] = [];
	for (const s of sessions) {
		const parent = s.parentId && present.has(s.parentId) ? s.parentId : undefined;
		if (!parent) {
			roots.push(s);
			continue;
		}
		const siblings = childrenOf.get(parent) ?? [];
		siblings.push(s);
		childrenOf.set(parent, siblings);
	}

	const freshness = new Map<string, number>();
	const rank = (s: SessionSummary): number => {
		const cached = freshness.get(s.sessionId);
		if (cached !== undefined) return cached;
		// Guard against a cycle in the lineage: a wrong parentId must not hang
		// the list, and the session is on screen either way.
		freshness.set(s.sessionId, s.lastActivity);
		const best = (childrenOf.get(s.sessionId) ?? []).reduce((acc, c) => Math.max(acc, rank(c)), s.lastActivity);
		freshness.set(s.sessionId, best);
		return best;
	};

	const out: ForestRow[] = [];
	const emitted = new Set<string>();
	const walk = (s: SessionSummary, depth: number): void => {
		if (emitted.has(s.sessionId)) return;
		emitted.add(s.sessionId);
		out.push({ session: s, depth });
		for (const child of (childrenOf.get(s.sessionId) ?? []).sort((a, b) => b.lastActivity - a.lastActivity)) {
			walk(child, depth + 1);
		}
	};
	for (const root of roots.sort((a, b) => rank(b) - rank(a))) walk(root, 0);

	// Anything a cycle in the lineage left unreachable — every member of a cycle
	// has a parent, so none of them is a root and the walk above never starts.
	// Dropping them is the one outcome this function must never have: the list
	// is the way back to every other screen, and a session missing from it is a
	// session with no way in at all.
	for (const s of sessions.sort((a, b) => b.lastActivity - a.lastActivity)) {
		if (!emitted.has(s.sessionId)) walk(s, 0);
	}
	return out;
}

/**
 * The visible portion of a forest whose parents are collapsed by default.
 *
 * Expansion is keyed by session id rather than row number so a whole tree can
 * move when a child becomes fresh without losing its open/closed state. A
 * descendant is emitted only when every ancestor on its path is expanded, and
 * one that is not is handed to the SHALLOWEST collapsed ancestor — the row the
 * user would have to open to reach it, and therefore the row that has to say it
 * is there.
 */
export function visibleForest(sessions: SessionSummary[], expanded: ReadonlySet<string>): VisibleForestRow[] {
	const forest = asForest(sessions);
	// Count children as the WALK nests them, not as `parentId` claims. The two
	// disagree exactly where `asForest` had to break a lineage cycle: a session
	// in one still names a parent, but was emitted as a root of its own, so
	// counting the claim gives its "parent" a disclosure that reveals nothing.
	const childCounts = new Map<string, number>();
	{
		const stack: string[] = [];
		for (const row of forest) {
			stack.length = row.depth;
			const parent = row.depth > 0 ? stack[row.depth - 1] : undefined;
			if (parent !== undefined) childCounts.set(parent, (childCounts.get(parent) ?? 0) + 1);
			stack[row.depth] = row.session.sessionId;
		}
	}

	const ancestors: string[] = [];
	const out: VisibleForestRow[] = [];
	const emitted = new Map<string, VisibleForestRow>();
	for (const row of forest) {
		ancestors.length = row.depth;
		let collapsedAt: string | undefined;
		for (let i = 0; i < row.depth; i++) {
			const ancestor = ancestors[i];
			// `asForest` descends one generation at a time, so there are no holes
			// here — but a missing entry must not read as "collapsed" either way.
			if (ancestor === undefined || expanded.has(ancestor)) continue;
			collapsedAt = ancestor;
			break;
		}
		if (collapsedAt === undefined) {
			const visible: VisibleForestRow = {
				...row,
				childCount: childCounts.get(row.session.sessionId) ?? 0,
				hidden: [],
			};
			out.push(visible);
			emitted.set(row.session.sessionId, visible);
		} else {
			emitted.get(collapsedAt)?.hidden.push(row.session);
		}
		ancestors[row.depth] = row.session.sessionId;
	}
	return out;
}
