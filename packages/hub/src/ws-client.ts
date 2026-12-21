/**
 * Browser ↔ hub WebSocket.
 *
 * Every connection is unauthenticated until it sends a valid `auth` message;
 * nothing else is answered before that. The token travels in the message body
 * (or an Authorization header), never in the query string — query strings land
 * in nginx access logs and browser history.
 *
 * Reconnect lives here: `attach` with `since` replays exactly what the client
 * missed from the session log, then live messages continue. Getting this right
 * is the whole point of the project — a phone in a subway is disconnected far
 * more often than it is connected.
 */

import { createHash } from "node:crypto";
import type { Server } from "node:http";
import { WebSocket, WebSocketServer } from "ws";
import { bearerFromHeader, tokenMatches } from "./auth.js";
import type { Presence } from "./presence.js";
import type { ClientMessage, LoggedMessage, ServerMessage, SessionSummary } from "./protocol.js";
import { collapseReplay } from "./session-log.js";
import type { SessionRegistry } from "./session-registry.js";
import type { WatchRegistry } from "./watches.js";
import type { PiAccounts } from "./pi-accounts.js";

const MAX_MESSAGE_BYTES = 1024 * 1024;
const AUTH_TIMEOUT_MS = 10_000;
/** One phone history page: enough context to orient, small enough to feel instant. */
const HISTORY_WINDOW_ENTRIES = 200;
const HISTORY_WINDOW_BYTES = 192 * 1024;
/**
 * One tapped step group. Deliberately the same budget the Codex reader gets
 * on its own `--limit`/`--bytes`, so opening a group costs the same whichever
 * agent recorded it.
 */
const STEP_WINDOW_ENTRIES = 1000;
const STEP_WINDOW_BYTES = 256 * 1024;

/**
 * How long an accepted prompt is remembered, so that a re-send is answered
 * rather than run again.
 *
 * Must exceed the phone's own outbox lifetime (outbox.ts, 15 minutes) — the
 * phone stops re-sending before the hub stops recognising, so there is no
 * window in which a duplicate is forgotten here but still in flight there.
 */
const PROMPT_MEMORY_MS = 20 * 60_000;

/** A cap, so a client inventing request ids cannot grow this without bound. */
const PROMPT_MEMORY_MAX = 500;

interface ClientState {
	authed: boolean;
	/** Wire contents and position of each row last sent to an opted-in socket. */
	roster?: Map<string, number>;
	/** Sessions this socket wants live updates for. */
	attached: Set<string>;
	/** An attach in progress owns delivery until its replay catches up. */
	attaching: Map<string, symbol>;
	alive: boolean;
}

export interface WsOptions {
	watches?: WatchRegistry;
	piAccounts?: PiAccounts;
	server: Server;
	registry: SessionRegistry;
	/**
	 * Who is looking at what.
	 *
	 * Maintained here and read by the notifier, which must never buzz a phone
	 * about a session that is open on its screen. This file owns sockets and
	 * knows nothing about notifications; `presence.ts` is the one fact the two
	 * share.
	 */
	presence: Presence;
	token: string;
	version: string;
	log: (msg: string) => void;
}

export function attachWebSocket(opts: WsOptions): WebSocketServer {
	const wss = new WebSocketServer({ server: opts.server, path: "/ws", maxPayload: MAX_MESSAGE_BYTES });
	const clients = new Map<WebSocket, ClientState>();
	const sendWatches = (ws: WebSocket, requestId?: string): void => sendTo(ws, { type: "watches", enabled: !!opts.watches, watches: opts.watches?.snapshot() ?? [], requestId });
	let watchesPending = false;
	const unsubscribeWatches = opts.watches?.subscribe(() => {
		if (watchesPending) return;
		watchesPending = true;
		setTimeout(() => { watchesPending = false; for (const [ws, state] of clients) if (state.authed) sendWatches(ws); }, 50).unref();
	});
	wss.on("close", () => unsubscribeWatches?.());
	const sendPiAccounts = (ws: WebSocket): void => {
		sendTo(ws, { type: "pi_accounts", state: opts.piAccounts?.snapshot() ?? { available: false, providers: [] } });
	};
	const unsubscribePi = opts.piAccounts?.subscribe(() => {
		for (const [ws, state] of clients) if (state.authed) sendPiAccounts(ws);
	});
	wss.on("close", () => unsubscribePi?.());
	const sshHosts = opts.registry.sshHosts;
	const sendSshHosts = (ws: WebSocket): void => {
		if (sshHosts) sendTo(ws, { type: "ssh_hosts", targets: sshHosts.list(), operation: sshHosts.current(), sshAgentHosts: opts.registry.sshAgentHosts() });
	};
	let sshPushPending = false;
	const unsubscribeSsh = sshHosts?.subscribe(() => {
		if (sshPushPending) return;
		sshPushPending = true;
		setTimeout(() => {
			sshPushPending = false;
			for (const [ws, state] of clients) if (state.authed) sendSshHosts(ws);
		}, 25).unref?.();
	});
	wss.on("close", () => unsubscribeSsh?.());

	/**
	 * Prompts by session, `requestId` AND text, so a re-send is idempotent.
	 *
	 * Keyed across connections on purpose: the phone re-sends precisely because
	 * its old socket died, so the duplicate always arrives on a new one. Per
	 * connection this would never match anything.
	 *
	 * The text is in the key because a `requestId` is only as unique as the
	 * client that minted it, and a repeat id carrying DIFFERENT words is not a
	 * re-send — it is a new question wearing an old name. Answering that with
	 * the original's `seq` is the worst failure available here: the phone is
	 * told "accepted", and the agent is never asked. A re-send always carries
	 * the text verbatim from the outbox, so matching on it costs the real case
	 * nothing. Hashed rather than held, so a megabyte of prompt does not stay
	 * resident for twenty minutes.
	 *
	 * The value is the in-flight promise, not the finished result, because the
	 * gap this has to close is minutes wide, not milliseconds: `registry.prompt`
	 * does not resolve until the child has the text, and bringing up a cold
	 * Slurm allocation first is exactly when a phone gives up and re-sends.
	 * Remembering only completed prompts would deduplicate the easy case and
	 * miss the one that motivated this.
	 */
	const prompts = new Map<string, { at: number; result: Promise<LoggedMessage> }>();

	function promptKey(sessionId: string, requestId: string, message: string): string {
		const text = createHash("sha256").update(message).digest("base64");
		return `${sessionId}\u0000${requestId}\u0000${text}`;
	}

	function rememberPrompt(key: string, result: Promise<LoggedMessage>): Promise<LoggedMessage> {
		// A refused prompt is forgotten: the phone is told, takes it out of its
		// outbox, and a later prompt reusing the id would be a real one.
		const tracked = result.catch((err: unknown) => {
			prompts.delete(key);
			throw err;
		});
		prompts.set(key, { at: Date.now(), result: tracked });
		const cutoff = Date.now() - PROMPT_MEMORY_MS;
		for (const [id, entry] of prompts) {
			if (entry.at < cutoff) prompts.delete(id);
		}
		while (prompts.size > PROMPT_MEMORY_MAX) {
			const oldest = prompts.keys().next();
			if (oldest.done) break;
			prompts.delete(oldest.value);
		}
		return tracked;
	}

	// Fan out logged messages to whoever is attached.
	const unsubscribeLog = opts.registry.subscribe((sessionId, message) => {
		for (const [ws, state] of clients) {
			if (!state.authed || !state.attached.has(sessionId) || state.attaching.has(sessionId)) continue;
			sendTo(ws, message);
		}
	});
	wss.on("close", () => unsubscribeLog?.());

	/**
	 * Push the roster to every authed client when it changes.
	 *
	 * The attached-only fan-out above cannot carry this: a session appears with
	 * nobody attached to it, which is exactly the case for one an agent started.
	 * Without this the phone learned of a new session only by reconnecting and
	 * asking again, so a child could run to completion entirely unseen.
	 *
	 * Coalesced to the end of the tick. Bringing a session up walks through
	 * several states in quick succession, and each one would otherwise send the
	 * whole list to every device.
	 */
	let hostsTimer: NodeJS.Timeout | undefined;
	const scheduleHosts = () => {
		if (hostsTimer) return;
		hostsTimer = setTimeout(() => {
			hostsTimer = undefined;
			const hosts = opts.registry.hostStatuses();
			for (const [ws, state] of clients) {
				if (state.authed) sendTo(ws, { type: "host_status", hosts });
			}
		}, 0);
		hostsTimer.unref?.();
	};
	const unsubscribeHosts = opts.registry.subscribeHosts?.(scheduleHosts);
	function sendFullRoster(ws: WebSocket, state: ClientState, patches = state.roster !== undefined): void {
		const sessions = opts.registry.list();
		state.roster = patches ? rosterIndex(sessions) : undefined;
		sendTo(ws, { type: "sessions", sessions });
	}

	let rosterPending = false;
	const unsubscribeRoster = opts.registry.subscribeRoster(() => {
		scheduleHosts();
		if (rosterPending) return;
		rosterPending = true;
		setTimeout(() => {
			rosterPending = false;
			const recipients = [...clients].filter(([, state]) => state.authed);
			if (!recipients.length) return;
			const sessions = opts.registry.list();
			let next: Map<string, number> | undefined;
			for (const [ws, state] of recipients) {
				if (state.roster) {
					next ??= rosterIndex(sessions);
					const rows = rosterPatch(state.roster, next, sessions);
					if (rows) sendTo(ws, { type: "sessions_patch", rows });
					state.roster = next;
				} else {
					sendTo(ws, { type: "sessions", sessions });
				}
			}
		}, 0).unref?.();
	});
	wss.on("close", () => {
		unsubscribeHosts?.();
		unsubscribeRoster();
		clearTimeout(hostsTimer);
	});

	wss.on("connection", (ws, req) => {
		const state: ClientState = { authed: false, attached: new Set(), attaching: new Map(), alive: true };
		clients.set(ws, state);

		// A header-supplied token lets a native client skip the round trip.
		const headerToken = bearerFromHeader(req.headers.authorization);
		if (headerToken && tokenMatches(opts.token, headerToken)) {
			state.authed = true;
			sendTo(ws, { type: "authed", ...opts.registry.hostRoster(), version: opts.version });
			sendTo(ws, { type: "host_status", hosts: opts.registry.hostStatuses() });
			sendSshHosts(ws);
		}

		// Drop sockets that connect and then say nothing.
		const authTimer = setTimeout(() => {
			if (!state.authed) {
				sendTo(ws, { type: "error", message: "authentication timed out" });
				ws.close(4401, "unauthenticated");
			}
		}, AUTH_TIMEOUT_MS);
		authTimer.unref?.();

		ws.on("pong", () => {
			state.alive = true;
		});

		ws.on("message", (raw) => {
			let msg: ClientMessage;
			try {
				msg = JSON.parse(String(raw)) as ClientMessage;
			} catch {
				sendTo(ws, { type: "error", message: "malformed message" });
				return;
			}
			void handle(ws, state, msg).catch((err) => {
				sendTo(ws, { type: "error", message: (err as Error).message, code:(err as Error & {code?:string}).code });
				// The browser already shows the proposed title or archived state.
				if (state.authed && (msg.type === "rename" || msg.type === "archive")) sendFullRoster(ws, state);
			});
		});

		ws.on("close", () => {
			clearTimeout(authTimer);
			clients.delete(ws);
			opts.presence.drop(ws);
		});
		ws.on("error", (err) => opts.log(`[ws] ${err.message}`));
	});

	// Detect half-open sockets — a phone that went out of range never sends FIN.
	const heartbeat = setInterval(() => {
		for (const [ws, state] of clients) {
			if (!state.alive) {
				drop(ws);
				continue;
			}
			state.alive = false;
			try {
				ws.ping();
			} catch {
				drop(ws);
			}
		}
	}, 30_000);
	heartbeat.unref?.();
	wss.on("close", () => clearInterval(heartbeat));

	/**
	 * A socket that went out of range without sending FIN.
	 *
	 * Its attention has to go with it, or the notifier stays silent about a
	 * session nobody has been looking at since the phone left the building —
	 * which is the exact moment a notification is worth the most.
	 */
	function drop(ws: WebSocket): void {
		ws.terminate();
		clients.delete(ws);
		opts.presence.drop(ws);
	}

	async function handle(ws: WebSocket, state: ClientState, msg: ClientMessage): Promise<void> {
		if (msg.type === "auth") {
			if (!tokenMatches(opts.token, msg.token)) {
				opts.log("[ws] rejected a bad token");
				sendTo(ws, { type: "error", message: "invalid token" });
				// Close rather than allow retries down the same socket.
				ws.close(4401, "unauthenticated");
				return;
			}
			state.authed = true;
				sendTo(ws, { type: "authed", ...opts.registry.hostRoster(), version: opts.version });
				sendTo(ws, { type: "host_status", hosts: opts.registry.hostStatuses() });
				sendSshHosts(ws);
				// New chat needs to know whether Pi can answer before anyone opens Settings.
				sendPiAccounts(ws);
			return;
		}

		if (!state.authed) {
			sendTo(ws, { type: "error", message: "not authenticated" });
			ws.close(4401, "unauthenticated");
			return;
		}

		switch (msg.type) {
			case "watches_list": sendWatches(ws); return;
			case "watch_action":
			case "watch_add":
				try {
					if (!opts.watches) throw new Error("Watches are disabled on this hub");
					if (msg.type === "watch_action") {
						if (msg.action === "cancel") { if (!opts.watches.cancel(msg.watchId)) throw new Error("This watch is no longer active"); }
						else if (msg.action === "pause" || msg.action === "resume") opts.watches.pause(msg.watchId, msg.action === "pause");
						else throw new Error("Unknown watch action");
					} else {
						if (!["session", "slurm_job"].includes(msg.kind)) throw new Error("Choose a session or Slurm job");
						opts.watches.create({ kind: msg.kind, spec: msg.kind === "session" ? { sessionId: msg.target } : { jobId: msg.target }, host: msg.host, sink: msg.sink, label: String(msg.label ?? "").slice(0, 200), createdBy: "phone" });
					}
					sendWatches(ws, msg.requestId);
				} catch (error) { sendTo(ws, { type: "error", requestId: msg.requestId, message: (error as Error).message }); }
				return;
			case "pi_account_select":
                await opts.registry.selectPiAccount(msg.sessionId, msg.accountId, msg.model);
                sendPiAccounts(ws); return;
            case "pi_account_cancel": opts.registry.cancelPiAccountSwitch(msg.sessionId); return;
            case "pi_accounts":
				opts.piAccounts?.refresh();
				sendPiAccounts(ws);
				return;
			case "pi_account_action":
				try {
					if (!opts.piAccounts) throw new Error("Pi is not installed on this hub.");
					opts.piAccounts.act(msg.action);
				} catch (error) {
					sendTo(ws, { type: "error", requestId: msg.requestId, message: (error as Error).message });
				}
				return;
			case "ssh_hosts":
				sendSshHosts(ws);
				return;
			case "ssh_setup":
			case "ssh_remove":
			case "ssh_setup_input":
			case "ssh_setup_cancel": {
				try {
					if (!sshHosts) throw new Error("Host setup is unavailable on this hub.");
					if (msg.type === "ssh_setup") sshHosts.start(msg.input);
					else if (msg.type === "ssh_remove") sshHosts.remove(msg.alias);
					else if (msg.type === "ssh_setup_input") sshHosts.input(msg.id, msg.input);
					else sshHosts.cancel(msg.id);
					sendSshHosts(ws);
				} catch (error) {
					sendTo(ws, { type: "error", requestId: msg.requestId, message: (error as Error).message });
				}
				return;
			}
			case "ping":
				sendTo(ws, { type: "pong" });
				return;

			case "list":
				sendFullRoster(ws, state, msg.rosterPatches === true);
				return;

			case "create": {
				const session = await opts.registry.create({ piAccountId: msg.piAccountId, host: msg.host, targetCluster: msg.targetCluster, cwd: msg.cwd, title: msg.title, agent: msg.agent, createdBy: "phone" });
				state.attached.add(session.meta.sessionId);
				opts.presence.attach(ws, session.meta.sessionId);
				sendTo(ws, {
					type: "created",
					sessionId: session.meta.sessionId,
					host: session.meta.host,
					targetCluster: session.meta.targetCluster,
					cwd: session.meta.cwd,
					title: session.meta.title,
					agent: session.meta.agent,
					history: session.meta.history,
				});
				sendFullRoster(ws, state);
				return;
			}

			case "codex_history_list": {
				try {
					const page = await opts.registry.codexHistoryPage(msg.host, msg.limit, msg.cursor, msg.agent);
					sendTo(ws, { type: "codex_history_page", requestId: msg.requestId, host: msg.host, agent: msg.agent, ...page });
				} catch (err) {
					opts.log(`[ws] codex_history_list ${msg.host}: ${(err as Error).stack ?? String(err)}`);
					sendTo(ws, { type: "error", requestId: msg.requestId, message: (err as Error).message, code:(err as Error & {code?:string}).code });
				}
				return;
			}

			case "codex_history_read": {
				try {
					let through = msg.through;
					let agent = msg.agent;
					if (msg.sessionId) {
						const session = opts.registry.get(msg.sessionId);
						const history = session?.meta.history;
						if (!session || !history || (session.meta.host !== msg.host && session.meta.publicHost !== msg.host) || history.threadId !== msg.threadId) {
							throw new Error("this session is not bound to that Codex history");
						}
						if (msg.agent && msg.agent !== session.meta.agent) throw new Error("history agent does not match this session");
						agent = history.agent ?? session.meta.agent;
						through = history.through;
					}
					const chunk = await opts.registry.codexHistoryRead(msg.host, msg.threadId, msg.before, through, agent, msg.source);
					sendTo(ws, {
						type: "codex_history_chunk",
						requestId: msg.requestId,
						host: msg.host,
						threadId: msg.threadId,
						...chunk,
					});
				} catch (err) {
					opts.log(`[ws] codex_history_read ${msg.host}: ${(err as Error).stack ?? String(err)}`);
					sendTo(ws, { type: "error", requestId: msg.requestId, message: (err as Error).message, code:(err as Error & {code?:string}).code });
				}
				return;
			}

			case "codex_history_steps_read": {
				try {
					let agent = msg.agent;
					if (
						!Number.isSafeInteger(msg.from) ||
						!Number.isSafeInteger(msg.through) ||
						msg.from < 0 ||
						msg.through < msg.from
					) throw new Error("invalid Codex step range");
					if (msg.sessionId) {
						const session = opts.registry.get(msg.sessionId);
						const history = session?.meta.history;
						if (!session || !history || (session.meta.host !== msg.host && session.meta.publicHost !== msg.host) || history.threadId !== msg.threadId) {
							throw new Error("this session is not bound to that Codex history");
						}
						if (msg.agent && msg.agent !== session.meta.agent) throw new Error("history agent does not match this session");
						agent = history.agent ?? session.meta.agent;
						if (msg.through > history.through) throw new Error("Codex step range exceeds the adopted history boundary");
					}
					const entries = await opts.registry.codexHistorySteps(msg.host, msg.threadId, msg.from, msg.through, agent, msg.source);
					sendTo(ws, {
						type: "codex_history_steps",
						requestId: msg.requestId,
						host: msg.host,
						threadId: msg.threadId,
						from: msg.from,
						through: msg.through,
						entries,
					});
				} catch (err) {
					opts.log(`[ws] codex_history_steps_read ${msg.host}: ${(err as Error).stack ?? String(err)}`);
					sendTo(ws, { type: "error", requestId: msg.requestId, message: (err as Error).message, code:(err as Error & {code?:string}).code });
				}
				return;
			}

			case "adopt_codex": {
				try {
					const { session } = await opts.registry.adoptCodex(msg.host, msg.threadId, msg.agent, msg.source);
					state.attached.add(session.meta.sessionId);
					sendTo(ws, {
						type: "created",
						sessionId: session.meta.sessionId,
						host: session.meta.host,
						cwd: session.meta.cwd,
						title: session.meta.title,
						agent: session.meta.agent,
						history: session.meta.history,
					});
					sendFullRoster(ws, state);
				} catch (err) {
					opts.log(`[ws] adopt_codex ${msg.host}: ${(err as Error).stack ?? String(err)}`);
					sendTo(ws, { type: "error", requestId: msg.requestId, message: (err as Error).message, code:(err as Error & {code?:string}).code });
				}
				return;
			}

			case "session_history_read": {
				const session = opts.registry.get(msg.sessionId);
				if (!session) {
					sendTo(ws, { type: "error", requestId: msg.requestId, sessionId: msg.sessionId, message: "unknown session" });
					return;
				}
				if (!Number.isSafeInteger(msg.before) || msg.before < 1) {
					sendTo(ws, { type: "error", requestId: msg.requestId, sessionId: msg.sessionId, message: "invalid history cursor" });
					return;
				}
				const page = session.historyBefore(msg.before, {
					maxEntries: HISTORY_WINDOW_ENTRIES,
					maxBytes: HISTORY_WINDOW_BYTES,
				});
				sendTo(ws, {
					type: "session_history_chunk",
					requestId: msg.requestId,
					sessionId: msg.sessionId,
					...page,
				});
				return;
			}

			case "session_reasoning_read": {
				const session = opts.registry.get(msg.sessionId);
				if (!session) {
					sendTo(ws, { type: "error", requestId: msg.requestId, sessionId: msg.sessionId, message: "unknown session" });
					return;
				}
				if (!Number.isSafeInteger(msg.seq) || msg.seq < 1) {
					sendTo(ws, { type: "error", requestId: msg.requestId, sessionId: msg.sessionId, message: "invalid reasoning cursor" });
					return;
				}
				const seq = msg.seq;
				const blocks = await session.reasoningAt(seq);
				if (blocks.length === 0) {
					sendTo(ws, { type: "error", requestId: msg.requestId, sessionId: msg.sessionId, message: "reasoning is unavailable" });
					return;
				}
				sendTo(ws, { type: "session_reasoning", requestId: msg.requestId, sessionId: msg.sessionId, seq, blocks });
				return;
			}

			case "session_steps_read": {
				const session = opts.registry.get(msg.sessionId);
				if (!session) {
					sendTo(ws, { type: "error", requestId: msg.requestId, sessionId: msg.sessionId, message: "unknown session" });
					return;
				}
				if (
					!Number.isSafeInteger(msg.from) ||
					!Number.isSafeInteger(msg.through) ||
					msg.from < 1 ||
					msg.through < msg.from ||
					msg.through > session.seq
				) {
					sendTo(ws, { type: "error", requestId: msg.requestId, sessionId: msg.sessionId, message: "invalid step range" });
					return;
				}
				const steps = await session.stepsBetween(msg.from, msg.through, {
					maxEntries: STEP_WINDOW_ENTRIES,
					maxBytes: STEP_WINDOW_BYTES,
				});
				sendTo(ws, {
					type: "session_steps",
					requestId: msg.requestId,
					sessionId: msg.sessionId,
					from: msg.from,
					through: msg.through,
					entries: steps.entries,
					omitted: steps.omitted,
				});
				return;
			}

			case "attach": {
				const session = opts.registry.get(msg.sessionId);
				if (!session) {
					sendTo(ws, { type: "error", sessionId: msg.sessionId, message: "unknown session" });
					return;
				}
				let since = Math.max(0, msg.since ?? 0);
				state.attached.add(msg.sessionId);
				opts.presence.attach(ws, msg.sessionId);
				const token = Symbol();
				state.attaching.set(msg.sessionId, token);
				const current = () => state.attaching.get(msg.sessionId) === token && ws.readyState === WebSocket.OPEN;
				try {
					let through = session.seq;
					const busy = opts.registry.isBusy(msg.sessionId);
					const tail = msg.tail === true && since === 0
						? session.historyBefore(undefined, {
								maxEntries: HISTORY_WINDOW_ENTRIES,
								maxBytes: HISTORY_WINDOW_BYTES,
							})
						: undefined;
					// Kept uncollapsed as well: `collapseReplay` drops entries, and what
					// it drops must never be read as output that went missing.
					const replayed = tail ? [] : await session.replay(since);
					if (!current()) return;
					const missed = tail?.entries ?? collapseReplay(replayed);
					if (tail?.before !== undefined) since = Math.max(0, tail.before - 1);
					sendTo(ws, {
						type: "attached",
						sessionId: msg.sessionId,
						since,
						seq: through,
						// Process state and turn state are deliberately separate: a healthy
						// RUNNING child is usually idle. The client uses this authoritative
						// bit after replay so old agent_start rows cannot keep animating.
						busy,
						// The client asked for something already evicted from the log.
						// Read from the uncollapsed replay: a collapse also skips seqs,
						// and must not be mistaken for output that was actually lost.
						// A phone that closed mid-answer reconnects with its cursor on a
						// superseded snapshot, and every entry collapse drops sits at the
						// front of exactly that replay — read here, it reported a hole in
						// a transcript the hub had just handed over whole.
						gap: tail ? false : since > 0 && replayed.length > 0 && (replayed[0]?.seq ?? 0) > since + 1,
						before: tail?.before,
						hasOlder: tail?.hasOlder,
						trimmed: tail?.trimmed,
					});
					for (const entry of missed) sendTo(ws, entry);
					// A live event sent during the disk read would advance the phone's
					// cursor past the entire replay. Read those arrivals from the log
					// before enabling fan-out, without a separate per-socket backlog.
					while (session.seq > through) {
						const after = through;
						through = session.seq;
						const arrivals = await session.replay(after);
						if (!current()) return;
						for (const entry of collapseReplay(arrivals)) sendTo(ws, entry);
					}
				} finally {
					if (state.attaching.get(msg.sessionId) === token) state.attaching.delete(msg.sessionId);
				}
				// Recovery clients must be able to subscribe to maintenance
				// progress and retry/cancel without reopening the fenced adapter.
				if (session.meta.native?.handoff) return;
				// Bring the host back up in the background if it drifted away.
				void opts.registry.ensureAttached(msg.sessionId, {probeOnly:true}).catch((err) => {
					sendTo(ws, { type: "error", sessionId: msg.sessionId, message: (err as Error).message, code:(err as Error & {code?:string}).code });
				});
				return;
			}

			case "detach":
				state.attaching.delete(msg.sessionId);
				state.attached.delete(msg.sessionId);
				opts.presence.detach(ws, msg.sessionId);
				return;

			case "prompt": {
				// A prompt is an implicit declaration that this socket is looking at
				// the session.  This matters most immediately after adopting Codex
				// history: even if an attach raced a reconnect, the answer must not be
				// persisted only on the hub while the phone keeps showing the preview.
				state.attached.add(msg.sessionId);
				// A prompt with no requestId is from a client too old to re-send,
				// so there is nothing to deduplicate and nothing to remember.
				const key = msg.requestId === undefined
					? undefined
					: promptKey(msg.sessionId, msg.requestId, msg.message);
				const known = key === undefined ? undefined : prompts.get(key);
				if (known) opts.log(`[ws] duplicate prompt ${msg.requestId} — answering the original`);
				try {
					const accepted = await (known?.result ??
						(key === undefined
							? opts.registry.prompt(msg.sessionId, msg.message)
							: rememberPrompt(key, opts.registry.prompt(msg.sessionId, msg.message, { requestId: msg.requestId }))));
					sendTo(ws, { type: "prompt_accepted", requestId: msg.requestId, sessionId: msg.sessionId, seq: accepted.seq });
				} catch (err) {
					sendTo(ws, { type: "error", requestId: msg.requestId, sessionId: msg.sessionId, message: (err as Error).message, code:(err as Error & {code?:string}).code });
				}
				return;
			}

            case "native_handoff":
                try { await opts.registry.nativeHandoff(msg.sessionId,msg.action); }
                catch(err) {sendTo(ws,{type:"error",requestId:msg.requestId,sessionId:msg.sessionId,message:(err as Error).message});}
                return;
			case "native_reply":
                try {await opts.registry.nativeReply(msg.sessionId,msg.requestId,msg.result,msg.generation,msg.turnId);}
                catch(err) {sendTo(ws,{type:"error",requestId:String(msg.requestId),sessionId:msg.sessionId,message:(err as Error).message,code:(err as Error & {code?:string}).code});}
                return;
            case "native_action":
                try {await opts.registry.nativeAction(msg.sessionId,msg.action,msg.event,msg.requestId);}
                catch(err) {sendTo(ws,{type:"error",requestId:msg.requestId,sessionId:msg.sessionId,message:(err as Error).message,code:(err as Error & {code?:string}).code});}
                return;
            case "abort":
                try { await opts.registry.abort(msg.sessionId); }
                catch(err) {sendTo(ws,{type:"error",sessionId:msg.sessionId,message:(err as Error).message,code:(err as Error & {code?:string}).code});}
				return;

			case "rename":
				opts.registry.rename(msg.sessionId, msg.title);
				sendFullRoster(ws, state);
				return;

			case "archive":
				await opts.registry.archive(msg.sessionId);
				sendFullRoster(ws, state);
				return;

			case "resume":
				try {
					await opts.registry.resume(msg.sessionId);
					sendFullRoster(ws, state);
				} catch (err) {
					sendTo(ws, { type: "error", sessionId: msg.sessionId, message: (err as Error).message, code:(err as Error & {code?:string}).code });
				}
				return;

			case "close":
				await opts.registry.close(msg.sessionId);
				sendFullRoster(ws, state);
				return;

			// The model list belongs to the agent, so both of these are round
			// trips to the cluster and both can fail for ordinary reasons — the
			// allocation is still queued, the child is mid-turn, the model was
			// refused. They answer with a session-tagged error rather than the
			// bare one the outer catch sends, because the picker is open over a
			// session and an untagged error would land in the wrong place.
			case "models": {
				try {
					sendTo(ws, { type: "models", ...(await opts.registry.models(msg.sessionId, msg.refresh, (snapshot) => {
						sendTo(ws, { type: "models", ...snapshot, requestId: msg.requestId });
					})), requestId: msg.requestId });
				} catch (err) {
					sendTo(ws, { type: "error", sessionId: msg.sessionId, requestId: msg.requestId, message: (err as Error).message, code:(err as Error & {code?:string}).code });
				}
				return;
			}

			case "set_model": {
				try {
					sendTo(ws, { type: "models", ...(await opts.registry.setModel(msg.sessionId, msg.model, msg.forNewSessions)), requestId: msg.requestId });
				} catch (err) {
					sendTo(ws, { type: "error", sessionId: msg.sessionId, requestId: msg.requestId, message: (err as Error).message, code:(err as Error & {code?:string}).code });
				}
				return;
			}

			case "set_reasoning": {
				try {
					sendTo(ws, { type: "models", ...(await opts.registry.setReasoning(msg.sessionId, msg.level, msg.forNewSessions)), requestId: msg.requestId });
				} catch (err) {
					sendTo(ws, { type: "error", sessionId: msg.sessionId, requestId: msg.requestId, message: (err as Error).message, code:(err as Error & {code?:string}).code });
				}
				return;
			}

			default:
				sendTo(ws, { type: "error", message: `unknown message type` });
		}
	}

	return wss;
}

// Include the complete wire value: native metadata can change in place without
// changing the session sequence. Each row includes its unique session ID.
function rosterIndex(sessions: SessionSummary[]): Map<string, number> {
	return new Map(sessions.map((session, index) => [JSON.stringify(session), index]));
}

function rosterPatch(previous: Map<string, number>, next: Map<string, number>, sessions: SessionSummary[]) {
	const rows: Array<SessionSummary | [start: number, count: number]> = [];
	let changed = previous.size !== next.size;
	for (const [value, index] of next) {
		const oldIndex = previous.get(value);
		if (oldIndex !== index) changed = true;
		if (oldIndex === undefined) {
			rows.push(sessions[index]!);
			continue;
		}
		const last = rows.at(-1);
		if (Array.isArray(last) && last[0] + last[1] === oldIndex) last[1]++;
		else rows.push([oldIndex, 1]);
	}
	return changed ? rows : undefined;
}

function sendTo(ws: WebSocket, message: ServerMessage | LoggedMessage): void {
	if (ws.readyState !== WebSocket.OPEN) return;
	try {
		ws.send(JSON.stringify(message));
	} catch {
		// A socket that died mid-send is handled by the close handler.
	}
}
