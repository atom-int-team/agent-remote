/**
 * Opt-in, loopback-only, read-only operations API (`/ops/v1/*`).
 *
 * Designed for a local operations consumer (such as a standalone MCP server)
 * running alongside the hub on the same machine.
 *
 * Security invariants:
 *  - Inert unless `<stateDir>/ops-token` exists with 0600-compatible permissions
 *    (no group/world bits), length >= 16, and differs from the phone pairing token.
 *  - Accepts direct loopback connections only (rejects non-loopback sockets,
 *    reverse-proxy forwarding headers, and non-loopback Host headers).
 *  - Strictly read-only (GET/HEAD only) with constant-time bearer auth and
 *    `Cache-Control: no-store`.
 *  - Token file is re-checked per request so revocation or rotation takes
 *    effect immediately without restarting the hub.
 */

import { readFileSync, statSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { bearerFromHeader, tokenMatches } from "./auth.js";
import type { Route } from "./http.js";
import { projectEntries } from "./projection.js";
import type {
	HistoricalStepsMessage,
	HistoryMessage,
	LoggedMessage,
	ProjectedEntry,
	SessionSummary,
	WatchSummary,
} from "./protocol.js";
import type { SessionLog } from "./session-log.js";
import type { SessionRegistry } from "./session-registry.js";
import type { WatchRegistry } from "./watches.js";

const OPS_PREFIX = "/ops/v1";
const OPS_TOKEN_FILE = "ops-token";
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;
const DEFAULT_TRANSCRIPT_LIMIT = 25;
const DEFAULT_TRANSCRIPT_BYTES = 24 * 1024;
const MAX_TRANSCRIPT_BYTES = 64 * 1024;
const MIN_TRANSCRIPT_BYTES = 1024;
const MAX_TAIL_PAGES = 4;

const LOOPBACK_ADDRS = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
const LOOPBACK_HOST_RE = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/i;
const PROXY_HEADERS = [
	"x-forwarded-for",
	"x-forwarded-host",
	"x-forwarded-proto",
	"x-real-ip",
	"forwarded",
];

export interface OpsRouteOptions {
	stateDir: string;
	phoneToken: string;
	registry: SessionRegistry;
	watches?: WatchRegistry;
	log: (msg: string) => void;
}

export interface OpsSessionSummary {
	sessionId: string;
	host: string;
	publicHost?: string;
	targetCluster?: string;
	agent?: string;
	title?: string;
	state: SessionSummary["state"];
	detail?: string;
	busy: boolean;
	createdAt: number;
	lastActivity: number;
	seq: number;
	completedSeq?: number;
	parentId?: string;
	rootId?: string;
	createdBy?: SessionSummary["createdBy"];
	model?: string;
	observedModel?: string;
	cwd: string;
	codexThreadId?: string;
	nativeNode?: string;
	nativeThreadId?: string;
	history?: {
		kind: string;
		agent?: string;
		threadId: string;
	};
	task?: SessionSummary["task"];
	contextUsage?: {
		state: string;
		tokens?: number;
		contextWindow?: number;
		model?: string;
		updatedAt?: number;
		approximate?: boolean;
	};
}

export function createOpsRoute(opts: OpsRouteOptions): Route {
	const { stateDir, phoneToken, registry, watches, log } = opts;
	const tokenPath = join(stateDir, OPS_TOKEN_FILE);

	return (req: IncomingMessage, res: ServerResponse, url: URL): boolean => {
		if (url.pathname !== OPS_PREFIX && !url.pathname.startsWith(`${OPS_PREFIX}/`)) {
			return false;
		}

		// Direct loopback only: block reverse-proxied external traffic even when
		// the proxy itself connects from 127.0.0.1.
		if (!isDirectLoopback(req)) {
			sendJson(res, 404, { ok: false, error: "not found" });
			return true;
		}

		const expectedToken = loadOpsToken(tokenPath, phoneToken, log);
		if (!expectedToken) {
			sendJson(res, 404, { ok: false, error: "ops API is not enabled" });
			return true;
		}

		if (req.method !== "GET" && req.method !== "HEAD") {
			sendJson(res, 405, { ok: false, error: "method not allowed" }, { allow: "GET, HEAD" });
			return true;
		}

		const provided = bearerFromHeader(req.headers.authorization);
		if (!tokenMatches(expectedToken, provided)) {
			sendJson(res, 401, { ok: false, error: "unauthorized" }, { "www-authenticate": "Bearer" });
			return true;
		}

		const headOnly = req.method === "HEAD";
		void handleRequest(url, res, headOnly).catch((err) => {
			log(`[ops] ${url.pathname} failed: ${(err as Error).message}`);
			if (!res.headersSent) {
				sendJson(res, 500, { ok: false, error: "internal error" });
			}
		});
		return true;
	};

	async function handleRequest(url: URL, res: ServerResponse, headOnly: boolean): Promise<void> {
		const path = url.pathname;

		if (path === `${OPS_PREFIX}/overview`) {
			const allSessions = registry.list().map(sanitizeSession);
			const active = allSessions.filter(isActiveSession);
			const busy = allSessions.filter((s) => s.busy);
			const recentFailed = allSessions
				.filter((s) => s.state === "dead" || s.task?.status === "failed")
				.slice(0, 5);

			const byHost: Record<string, number> = {};
			const byState: Record<string, number> = {};
			const byTaskStatus: Record<string, number> = {};
			for (const s of allSessions) {
				byHost[s.host] = (byHost[s.host] ?? 0) + 1;
				byState[s.state] = (byState[s.state] ?? 0) + 1;
				if (s.task?.status) {
					byTaskStatus[s.task.status] = (byTaskStatus[s.task.status] ?? 0) + 1;
				}
			}

			const watchSnap = watches ? watches.snapshot() : [];
			const liveWatches = watchSnap.filter((w) => w.status === "active" || w.status === "paused");
			const failingWatches = watchSnap.filter((w) => w.failing || Boolean(w.lastError));

			sendJson(
				res,
				200,
				{
					ok: true,
					generatedAt: Date.now(),
					hosts: registry.hostStatuses(),
					sessionCounts: {
						total: allSessions.length,
						active: active.length,
						busy: busy.length,
						archived: byState.archived ?? 0,
						dead: byState.dead ?? 0,
						byHost,
						byState,
						byTaskStatus,
					},
					activeSessions: active.slice(0, 25),
					recentFailed,
					watches: {
						enabled: Boolean(watches),
						total: watchSnap.length,
						live: liveWatches.length,
						failing: failingWatches.length,
						items: liveWatches.slice(0, 25),
					},
				},
				{},
				headOnly,
			);
			return;
		}

		if (path === `${OPS_PREFIX}/sessions`) {
			const hostFilter = cleanQuery(url.searchParams.get("host"));
			const stateFilter = cleanQuery(url.searchParams.get("state"));
			const taskStatusFilter = cleanQuery(url.searchParams.get("taskStatus"));
			const activeOnly = parseBool(url.searchParams.get("activeOnly"));
			const query = cleanQuery(url.searchParams.get("q"))?.toLowerCase();
			const limit = clampInt(url.searchParams.get("limit"), DEFAULT_LIMIT, 1, MAX_LIMIT);
			const offset = clampInt(url.searchParams.get("offset"), 0, 0, 10_000);

			let sessions = registry.list().map(sanitizeSession);
			if (hostFilter) {
				sessions = sessions.filter((s) => s.host === hostFilter || s.publicHost === hostFilter);
			}
			if (stateFilter) {
				sessions = sessions.filter((s) => s.state === stateFilter);
			}
			if (taskStatusFilter) {
				sessions = sessions.filter((s) => s.task?.status === taskStatusFilter);
			}
			if (activeOnly) {
				sessions = sessions.filter(isActiveSession);
			}
			if (query) {
				sessions = sessions.filter((s) => matchesSessionQuery(s, query));
			}

			const total = sessions.length;
			const page = sessions.slice(offset, offset + limit);
			sendJson(
				res,
				200,
				{
					ok: true,
					total,
					returned: page.length,
					offset,
					hasMore: offset + page.length < total,
					sessions: page,
				},
				{},
				headOnly,
			);
			return;
		}

		const transcriptMatch = /^\/ops\/v1\/sessions\/([^/]+)\/transcript$/.exec(path);
		if (transcriptMatch) {
			let sessionId: string;
			try {
				sessionId = decodeURIComponent(transcriptMatch[1]!);
			} catch {
				sendJson(res, 400, { ok: false, error: "invalid session id" });
				return;
			}
			const session = registry.get(sessionId);
			if (!session) {
				sendJson(res, 404, { ok: false, error: `no session "${sessionId}"` });
				return;
			}

			const limit = clampInt(url.searchParams.get("limit"), DEFAULT_TRANSCRIPT_LIMIT, 1, MAX_LIMIT);
			const maxBytes = clampInt(
				url.searchParams.get("maxBytes"),
				DEFAULT_TRANSCRIPT_BYTES,
				MIN_TRANSCRIPT_BYTES,
				MAX_TRANSCRIPT_BYTES,
			);
			const summary = registry.list().find((s) => s.sessionId === sessionId);
			const sessionInfo = summary ? sanitizeSession(summary) : fallbackSummary(session, registry);

			const sinceParam = url.searchParams.get("since");
			const tailParam = url.searchParams.get("tail");
			const useTail = sinceParam === null ? tailParam !== "0" && tailParam !== "false" : false;

			if (!useTail) {
				const since = clampInt(sinceParam, 0, 0, Number.MAX_SAFE_INTEGER);
				const raw = await session.replay(since);
				const projection = projectEntries(raw, { maxEntries: limit, maxBytes });
				sendJson(
					res,
					200,
					{
						ok: true,
						mode: "forward",
						session: sessionInfo,
						seq: Math.max(since, projection.cursor),
						headSeq: session.seq,
						entries: projection.entries,
						truncated: projection.truncated,
						hasMore: projection.truncated,
					},
					{},
					headOnly,
				);
				return;
			}

			const beforeParam = url.searchParams.get("before");
			const before = beforeParam !== null ? clampInt(beforeParam, session.seq + 1, 1, Number.MAX_SAFE_INTEGER) : undefined;
			const tail = readTailProjected(session, before, limit, maxBytes);
			sendJson(
				res,
				200,
				{
					ok: true,
					mode: "tail",
					session: sessionInfo,
					headSeq: session.seq,
					entries: tail.entries,
					olderCursor: tail.olderCursor,
					hasOlder: tail.hasOlder,
					trimmed: tail.trimmed,
				},
				{},
				headOnly,
			);
			return;
		}

		if (path === `${OPS_PREFIX}/watches`) {
			const statusFilter = cleanQuery(url.searchParams.get("status")) ?? "live";
			const hostFilter = cleanQuery(url.searchParams.get("host"));
			const sessionFilter = cleanQuery(url.searchParams.get("sessionId"));
			const limit = clampInt(url.searchParams.get("limit"), 25, 1, MAX_LIMIT);

			let items: WatchSummary[] = watches ? watches.snapshot() : [];
			if (statusFilter === "live") {
				items = items.filter((w) => w.status === "active" || w.status === "paused");
			} else if (statusFilter !== "all") {
				items = items.filter((w) => w.status === statusFilter);
			}
			if (hostFilter) {
				items = items.filter((w) => w.host === hostFilter);
			}
			if (sessionFilter) {
				items = items.filter((w) => w.sessionId === sessionFilter);
			}
			const total = items.length;
			const page = items.slice(0, limit);
			sendJson(
				res,
				200,
				{
					ok: true,
					enabled: Boolean(watches),
					total,
					returned: page.length,
					watches: page,
				},
				{},
				headOnly,
			);
			return;
		}

		sendJson(res, 404, { ok: false, error: "not found" });
	}
}

function readTailProjected(
	session: SessionLog,
	before: number | undefined,
	limit: number,
	maxBytes: number,
): { entries: ProjectedEntry[]; olderCursor?: number; hasOlder: boolean; trimmed: boolean } {
	let cursor = before;
	let hasOlder = false;
	let trimmed = false;
	let oldestConsumed: number | undefined;
	const accumulated: ProjectedEntry[] = [];

	for (let page = 0; page < MAX_TAIL_PAGES; page++) {
		const window = session.historyBefore(cursor, {
			maxEntries: Math.max(limit * 4, 160),
			maxBytes: Math.max(maxBytes * 16, 512 * 1024),
		});
		const projected = projectHistoryMessages(window.entries);
		if (projected.length > 0) {
			accumulated.unshift(...projected);
		}
		hasOlder = window.hasOlder;
		trimmed = Boolean(window.trimmed);
		oldestConsumed = window.before;
		if (accumulated.length >= limit || !window.hasOlder || window.before === undefined) {
			break;
		}
		cursor = window.before;
	}

	// Keep the newest entries up to both entry and byte caps.
	const kept: ProjectedEntry[] = [];
	let bytes = 0;
	let cutFront = false;
	for (let i = accumulated.length - 1; i >= 0; i--) {
		const entry = accumulated[i]!;
		const size = Buffer.byteLength(entry.text, "utf8") + 64;
		if (kept.length > 0 && (kept.length >= limit || bytes + size > maxBytes)) {
			cutFront = true;
			break;
		}
		kept.unshift(entry);
		bytes += size;
	}

	const finalHasOlder = hasOlder || cutFront;
	const olderCursor = cutFront ? kept[0]?.seq : finalHasOlder ? (oldestConsumed ?? kept[0]?.seq) : undefined;
	return { entries: kept, olderCursor, hasOlder: finalHasOlder, trimmed };
}

function projectHistoryMessages(messages: HistoryMessage[]): ProjectedEntry[] {
	const out: ProjectedEntry[] = [];
	let batch: LoggedMessage[] = [];

	const flush = () => {
		if (!batch.length) return;
		const projected = projectEntries(batch, { maxEntries: 1000, maxBytes: 512 * 1024 });
		out.push(...projected.entries);
		batch = [];
	};

	for (const msg of messages) {
		if (msg.type === "history_steps") {
			flush();
			out.push(projectStepGroup(msg));
		} else {
			batch.push(msg);
		}
	}
	flush();
	return out;
}

function projectStepGroup(step: HistoricalStepsMessage): ProjectedEntry {
	const parts: string[] = [];
	if (step.count > 0) parts.push(`${step.count} tool step${step.count === 1 ? "" : "s"}`);
	if (step.commandCount) parts.push(`${step.commandCount} command${step.commandCount === 1 ? "" : "s"}`);
	if (step.thoughts) parts.push(`${step.thoughts} thought${step.thoughts === 1 ? "" : "s"}`);
	const summary = parts.length ? parts.join(", ") : "tool steps";
	return {
		seq: step.seq,
		ts: step.ts,
		kind: "tool",
		text: `[collapsed: ${summary}, seq ${step.from}..${step.through}]`,
	};
}

function sanitizeSession(s: SessionSummary): OpsSessionSummary {
	return {
		sessionId: s.sessionId,
		host: s.host,
		...(s.publicHost ? { publicHost: s.publicHost } : {}),
		...(s.targetCluster ? { targetCluster: s.targetCluster } : {}),
		...(s.agent ? { agent: s.agent } : {}),
		...(s.title ? { title: s.title } : {}),
		state: s.state,
		...(s.detail ? { detail: s.detail } : {}),
		busy: Boolean(s.busy),
		createdAt: s.createdAt,
		lastActivity: s.lastActivity,
		seq: s.seq,
		...(s.completedSeq !== undefined ? { completedSeq: s.completedSeq } : {}),
		...(s.parentId ? { parentId: s.parentId } : {}),
		...(s.rootId ? { rootId: s.rootId } : {}),
		...(s.createdBy ? { createdBy: s.createdBy } : {}),
		...(s.model ? { model: s.model } : {}),
		...(s.observedModel ? { observedModel: s.observedModel } : {}),
		cwd: s.cwd,
		...(s.codexThreadId ? { codexThreadId: s.codexThreadId } : {}),
		...(s.native?.node ? { nativeNode: s.native.node } : {}),
		...(s.native?.threadId ? { nativeThreadId: s.native.threadId } : {}),
		...(s.history ? { history: { kind: s.history.kind, agent: s.history.agent, threadId: s.history.threadId } } : {}),
		...(s.task ? { task: s.task } : {}),
		...(s.contextUsage
			? {
					contextUsage: {
						state: s.contextUsage.state,
						tokens: s.contextUsage.tokens,
						contextWindow: s.contextUsage.contextWindow,
						model: s.contextUsage.model,
						updatedAt: s.contextUsage.updatedAt,
						approximate: s.contextUsage.approximate,
					},
				}
			: {}),
	};
}

function fallbackSummary(session: SessionLog, registry: SessionRegistry): OpsSessionSummary {
	const raw = session.summary();
	return sanitizeSession({ ...raw, busy: registry.isBusy(session.meta.sessionId) });
}

function isActiveSession(s: OpsSessionSummary): boolean {
	return (
		s.busy ||
		(s.state !== "archived" && s.state !== "dead") ||
		s.task?.status === "running" ||
		s.task?.status === "queued" ||
		s.task?.status === "waiting"
	);
}

function matchesSessionQuery(s: OpsSessionSummary, q: string): boolean {
	const fields = [
		s.sessionId,
		s.host,
		s.publicHost,
		s.targetCluster,
		s.agent,
		s.title,
		s.cwd,
		s.codexThreadId,
		s.nativeThreadId,
		s.task?.summary,
		s.task?.remainingWork,
	];
	return fields.some((value) => typeof value === "string" && value.toLowerCase().includes(q));
}

function isDirectLoopback(req: IncomingMessage): boolean {
	const remote = req.socket.remoteAddress ?? "";
	if (!LOOPBACK_ADDRS.has(remote)) return false;
	for (const header of PROXY_HEADERS) {
		if (req.headers[header] !== undefined) return false;
	}
	const host = req.headers.host;
	if (typeof host === "string" && host.length > 0 && !LOOPBACK_HOST_RE.test(host.trim())) {
		return false;
	}
	return true;
}

function loadOpsToken(tokenPath: string, phoneToken: string, log: (msg: string) => void): string | undefined {
	let stat;
	try {
		stat = statSync(tokenPath);
	} catch {
		return undefined;
	}
	if (!stat.isFile()) return undefined;
	if ((stat.mode & 0o077) !== 0) {
		log(`[ops] refusing ${tokenPath}: permissions must not grant group/world access (chmod 600)`);
		return undefined;
	}
	let token: string;
	try {
		token = readFileSync(tokenPath, "utf8").trim();
	} catch {
		return undefined;
	}
	if (token.length < 16) return undefined;
	if (tokenMatches(phoneToken, token)) {
		log(`[ops] refusing ${tokenPath}: ops token must differ from the phone pairing token`);
		return undefined;
	}
	return token;
}

function cleanQuery(value: string | null): string | undefined {
	const trimmed = value?.trim();
	return trimmed ? trimmed : undefined;
}

function parseBool(value: string | null): boolean {
	return value === "1" || value === "true" || value === "yes";
}

function clampInt(value: string | null, fallback: number, min: number, max: number): number {
	if (value === null || value.trim() === "") return fallback;
	const n = Number(value);
	if (!Number.isFinite(n)) return fallback;
	return Math.min(Math.max(Math.floor(n), min), max);
}

function sendJson(
	res: ServerResponse,
	status: number,
	body: Record<string, unknown>,
	extra: Record<string, string> = {},
	headOnly = false,
): void {
	const payload = JSON.stringify(body);
	res.writeHead(status, {
		"content-type": "application/json; charset=utf-8",
		"content-length": String(Buffer.byteLength(payload)),
		"cache-control": "no-store",
		"x-content-type-options": "nosniff",
		...extra,
	});
	res.end(headOnly ? undefined : payload);
}
