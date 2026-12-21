import type { NativeState } from "./native.js";
/**
 * WebSocket transport with resume-by-sequence.
 *
 * The phone's connection is not a resource you hold, it is weather. This class
 * assumes the socket is always about to die: it reconnects with backoff, and on
 * every reconnect it re-attaches to the open session with the highest seq it
 * has actually seen. The hub replays exactly the gap. No polling, no
 * duplicates, no "scroll up to see if you missed anything".
 */

export type LoggedMessage =
	| { type: "event"; sessionId: string; seq: number; ts?: number; event: AgentEvent }
	| { type: "status"; sessionId: string; seq: number; ts?: number; state: SessionState; detail?: string };

export interface HistoricalStepsMessage {
	type: "history_steps";
	sessionId: string;
	seq: number;
	ts?: number;
	endedAt?: number;
	from: number;
	through: number;
	count: number;
	commandCount?: number;
	/** Thinking blocks folded into this run, which is all a run of `count` 0 is. */
	thoughts?: number;
}

export type HistoryMessage = LoggedMessage | HistoricalStepsMessage;

export interface SshTarget {
	alias: string;
	status: "reachable" | "pending" | "error";
	hostname: string;
	user: string;
	port: string;
	detail: string;
	updated?: string;
}
export interface SshSetupState {
	id: string;
	alias: string;
	kind?: "remove";
	removalResult?: "removed" | "cancelled";
	running: boolean;
	output: string;
	prompt?: "confirm" | "access" | "ssh";
	exitCode?: number;
}

/** One host's link, as the active-tunnels panel reads it. Mirrors the hub. */
export interface HostStatus {
	publicHost?: string;
	hidden?: boolean;
	native?: boolean;
	name: string;
	runner: "local" | "login" | "slurm" | "mcodex";
	/** Whether the hub currently holds a tunnel to this host. */
	connected: boolean;
	allocationState?: "active" | "unknown" | "released";
	lastSeenAt?: number;
	/** Live sessions on it — neither dead nor archived. */
	sessions: number;
	/** Of those, the ones mid-turn. */
	busy: number;
	lastActivity: number;
	node?: string;
	jobId?: string;
	/** Walltime end in epoch ms, when the runner reports one. */
	expiresAt?: number;
}

export interface PiLoginPrompt {
	id: string;
	type: "text" | "secret" | "select" | "manual_code";
	message: string;
	placeholder?: string;
	options?: Array<{ id: string; label: string; description?: string }>;
}
export type PiAuthNotice =
	| { type: "auth_url"; url: string; instructions?: string }
	| { type: "device_code"; userCode: string; verificationUri: string }
	| { type: "info"; message: string; links?: Array<{ url: string; label?: string }> }
	| { type: "progress"; message: string };
export interface PiSavedAccount {
 id: string; provider: string; label: string; method: "oauth" | "api_key";
 identity?: string; status: "connected" | "api_key" | "needs_signin" | "connection_error";
 inUse?: Array<{ sessionId: string; title: string }>;
}
export interface PiAccountSwitch {
 accountId: string; provider: string; phase: "pending" | "switching";
 previous: Record<string, string>; previousModel?: string; model?: string; defaultModel?: boolean;
}
export interface PiAccountsState {
 capabilities?: { savedAccounts: true };
 accounts?: PiSavedAccount[];
 externalProviders?: string[];
 defaults?: Record<string, string>;
 legacy?: Record<string, string>;
	available: boolean;
	unavailableReason?: string;
	version?: string;
	providers: Array<{ id: string; name: string; credential?: "oauth" | "api_key"; methods: Array<{ id: "oauth" | "api_key"; label: string }> }>;
	operation?: { id: string; provider: string; accountId?: string; running: boolean; message: string; notices: PiAuthNotice[]; prompt?: PiLoginPrompt };
	error?: string;
	/** Host/agent pairs running this Pi with the user's own credentials. */
	hosts?: Array<{ host: string; agent: string; model?: string }>;
	/** Whether Pi has at least one model it can use. Absent while unknown. */
	ready?: boolean;
}
export type PiAccountAction =
 | { action: "add"; provider: string; method: "oauth" | "api_key"; label?: string }
 | { action: "reconnect"; accountId: string }
 | { action: "rename"; accountId: string; label: string }
 | { action: "default" | "remove"; accountId: string }
	| { action: "login"; provider: string; method: "oauth" | "api_key" }
	| { action: "logout"; provider: string }
	| { action: "input"; id: string; promptId: string; value: string }
	| { action: "cancel"; id: string };

type RosterPatch = { type: "sessions_patch"; rows: Array<SessionSummary | [start: number, count: number]> };

export type ServerMessage =
	| { type: "watches"; enabled: boolean; watches: WatchSummary[]; requestId?: string }
	| { type: "pi_accounts"; state: PiAccountsState }
	| { type: "authed"; hosts: string[]; historyHosts: string[]; historyAgents?: Record<string, string>; historySources?: Array<{ host: string; agent: AgentName }>; hostAgents?: Record<string, string[]>; defaultAgents?: Record<string, string>; sshTargets?: SshTarget[]; sshAgentHosts?: Array<{ host: string; agent: string }>; hostSetup?: boolean; version: string }
	| { type: "ssh_hosts"; targets: SshTarget[]; operation?: SshSetupState; sshAgentHosts: Array<{ host: string; agent: string }> }
	| { type: "host_status"; hosts: HostStatus[] }
	| { type: "sessions"; sessions: SessionSummary[] }
	| { type: "created"; sessionId: string; host: string; targetCluster?: string; cwd: string; title?: string; agent?: AgentName; history?: CodexHistoryBinding }
	| { type: "codex_history_page"; requestId: string; host: string; agent?: AgentName; threads: CodexThread[]; nextCursor?: string; hasMore: boolean }
	| { type: "codex_history_chunk"; requestId: string; host: string; threadId: string; entries: ProjectedEntry[]; through: number; olderCursor?: number; hasOlder: boolean }
	| { type: "codex_history_steps"; requestId: string; host: string; threadId: string; from: number; through: number; entries: ProjectedEntry[] }
	| { type: "session_history_chunk"; requestId: string; sessionId: string; entries: HistoryMessage[]; before?: number; hasOlder: boolean; trimmed?: boolean }
	| { type: "session_reasoning"; requestId: string; sessionId: string; seq: number; blocks: Array<{ index: number; text: string }> }
	| { type: "session_steps"; requestId: string; sessionId: string; from: number; through: number; entries: LoggedMessage[]; omitted: number }
	| HistoryMessage
	| { type: "attached"; sessionId: string; since: number; seq: number; gap: boolean; busy: boolean; before?: number; hasOlder?: boolean; trimmed?: boolean }
	| { type: "prompt_accepted"; requestId?: string; sessionId: string; seq: number }
	| ({ type: "models" } & ModelInfo)
	| { type: "error"; message: string; sessionId?: string; requestId?: string; code?: string }
	| { type: "pong" };

/** One model the agent offers. `id` is `provider/id`. See hub model-prefs.ts. */
export interface ModelOption {
	description?: string;
	isDefault?: boolean;
	id: string;
	name: string;
	provider: string;
	contextWindow?: number;
	reasoning?: boolean;
	reasoningLevels?: ReasoningLevel[];
	defaultReasoning?: ReasoningLevel;
	reasoningDescriptions?: Partial<Record<ReasoningLevel, string>>;
}

export type ReasoningLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | "ultra";

/** Everything the picker draws. `available: false` means "type one instead". */
export interface ModelInfo {
	/** A usable snapshot; fresh agent metadata will follow with the same requestId. */
	refreshing?: boolean;
	sessionId: string;
	models: ModelOption[];
	available: boolean;
	/** What the live child says it is on right now. */
	current?: string;
	/** This session's pin, if it has one. */
	pinned?: string;
	/** The pin for new sessions on this host, if one has been set. */
	hostDefault?: string;
	/** What a child spawned right now would be started with. */
	resolved?: string;
	reasoning?: ReasoningLevel;
	reasoningLevels: ReasoningLevel[];
	defaultReasoning?: ReasoningLevel;
	reasoningDescriptions?: Partial<Record<ReasoningLevel, string>>;
	catalog?: { source: "live" | "cache" | "registry" | "configured" | "unavailable"; fetchedAt?: number; stale: boolean; detail?: string };
	appliesNextTurn?: boolean;
	activeCurrent?: string;
	activeReasoning?: ReasoningLevel;
	requestId?: string;
	detail?: string;
}

export type SessionState = "starting" | "queued" | "running" | "reconnecting" | "archived" | "dead";
/**
 * Which agent drives a session — a name from the hub's `[agents]` table.
 *
 * A string, not a union: the hub's coupling to an agent is the RPC subset in
 * docs/protocol.md §3, so the client has no business enumerating which ones a
 * deployment declared.
 */
export type AgentName = string;

export interface CodexHistoryBinding {
	source?: string;
	kind: "codex" | "pi";
	agent?: AgentName;
	threadId: string;
	through: number;
}

export interface CodexThread {
	resolution?: "unowned" | "owned" | "conflict" | "browse-only";
	sourceId?: string;
	ownerSource?: string | null;
	sources?: Array<{sourceId: string; codexHome?: string; activityAt?: string; aliases?: Array<{sourceId: string; codexHome?: string}>}>;
	agent?: AgentName;
	host: string;
	threadId: string;
	name: string;
	cwd: string;
	bytes: number;
	modified: number;
	activeSessionId?: string;
}

export interface ProjectedEntry {
	seq: number;
	ts?: number;
	endedAt?: number;
	kind: "user" | "assistant" | "thinking" | "tool" | "status" | "notice" | "steps";
	text: string;
	from?: number;
	through?: number;
	count?: number;
	commandCount?: number;
}

/** Input includes all cached and freshly processed input. */
export interface TokenUsage {
	inputTokens: number;
	cachedInputTokens: number;
	outputTokens: number;
}

export interface ContextUsage {
	lastRequest?: TokenUsage;
	sessionUsage?: TokenUsage;
	state: "ready" | "waiting" | "compacting" | "unavailable" | "stale";
	tokens?: number;
	contextWindow?: number;
	model?: string;
	updatedAt?: number;
	approximate?: boolean;
}

export interface SessionSummary {
	native?: NativeState;
	publicHost?: string;
	contextUsage?: ContextUsage;
 piAccounts?: Record<string, string>;
 piAccountSwitch?: PiAccountSwitch;
 piAccountError?: string;
	task?: TaskInfo;
	targetCluster?: string;
	sessionId: string;
	host: string;
	cwd: string;
	state: SessionState;
	detail?: string;
	title?: string;
	createdAt: number;
	/** Most recent transcript event; connection/replay status churn is excluded. */
	lastActivity: number;
	seq: number;
	/** A prompt is being delivered or the agent is currently in a turn. */
	busy?: boolean;
	/** Hub seq of the newest completed turn, used for device-local unread state. */
	completedSeq?: number;
	/** The session that started this one — see docs/agent-control-plane.md. */
	parentId?: string;
	/** Root of this session's tree; a session with no parent is its own root. */
	rootId?: string;
	createdBy?: "phone" | "agent";
	agent?: AgentName;
	codexThreadId?: string;
	history?: CodexHistoryBinding;
	/** The model this session is pinned to, as `provider/id`. */
	model?: string;
	/** The model its child last reported — an observation, not a pin. */
	observedModel?: string;
}

export type AgentEvent = { type: string; [key: string]: unknown };

export type ConnectionState = "connecting" | "authenticating" | "online" | "offline" | "unauthorized";

export interface TransportHandlers {
	onMessage: (msg: ServerMessage) => void;
	onConnectionState: (state: ConnectionState, detail?: string) => void;
	/**
	 * The socket is authenticated and the session has been re-attached.
	 *
	 * Fired after `attach`/`list` rather than with `online`, so anything resent
	 * from here queues behind the subscription it depends on.
	 */
	onResume?: () => void;
}

const BACKOFF_MS = [500, 1000, 2000, 4000, 8000, 15_000];

/**
 * How long the hub has to answer a liveness probe before its socket is replaced.
 *
 * Deliberately short. A false positive costs one reconnect, and a reconnect is
 * cheap and lossless — the cursor replays the gap and the outbox re-sends
 * anything unacknowledged. A false NEGATIVE costs the user a prompt that
 * vanishes and up to a minute before the hub's own 30s heartbeat notices. The
 * asymmetry is the whole argument for erring early.
 */
const PROBE_TIMEOUT_MS = 3000;

export class Transport {
	private ws: WebSocket | undefined;
	private authenticated = false;
	private attempt = 0;
	private closedByUs = false;
	private reconnectTimer: number | undefined;
	/** Highest seq received per session — the resume cursor. */
	private cursors = new Map<string, number>();
	private attachedSession: string | undefined;
	/**
	 * A session whose opening tail was asked for and has not arrived.
	 *
	 * Only an attach that asks for the tail tells the view whether there is
	 * anything older, and the view will not page until it knows. The re-attach
	 * on reconnect is otherwise a cursor resume, so a socket lost before the
	 * tail came back left the view waiting on an answer nothing would send.
	 */
	private tailPending: string | undefined;
	private queue: unknown[] = [];
	/** Set while a liveness probe is outstanding. See `reconnectNow`. */
	private probeTimer: number | undefined;

	constructor(
		private token: string,
		private handlers: TransportHandlers,
	) {}

	connect(): void {
		this.closedByUs = false;
		this.open();
	}

	private open(): void {
		if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) return;
		this.handlers.onConnectionState("connecting");
		this.authenticated = false;

		const proto = location.protocol === "https:" ? "wss:" : "ws:";
		// The token goes in the first message, never in the URL — query strings
		// land in access logs and browser history.
		const ws = new WebSocket(`${proto}//${location.host}/ws`);
		this.ws = ws;
		let roster: SessionSummary[] | undefined;

		ws.onopen = () => {
			this.handlers.onConnectionState("authenticating");
			ws.send(JSON.stringify({ type: "auth", token: this.token }));
		};

		ws.onmessage = (ev) => {
			// Any frame at all proves the peer is there, which is a stronger and
			// earlier signal than the `pong` specifically: a socket busily
			// streaming a turn is obviously alive.
			this.clearProbe();

			let msg: ServerMessage | RosterPatch;
			try {
				msg = JSON.parse(ev.data as string) as ServerMessage | RosterPatch;
			} catch {
				return;
			}

			if (msg.type === "authed") {
				this.authenticated = true;
				this.attempt = 0;
				this.handlers.onConnectionState("online");
				// Re-attach where we left off before anything else goes out — and
				// ask for the opening tail again if it never arrived.
				if (this.attachedSession) {
					this.sendNow({
						type: "attach",
						sessionId: this.attachedSession,
						since: this.cursors.get(this.attachedSession) ?? 0,
						tail: this.tailPending === this.attachedSession,
					});
				}
				this.sendNow({ type: "list", rosterPatches: true });
				for (const queued of this.queue.splice(0)) this.sendNow(queued);
				this.handlers.onResume?.();
			}

			this.seen.set(msg.type, (this.seen.get(msg.type) ?? 0) + 1);

			if (msg.type === "sessions_patch") {
				const previous = roster;
				if (!previous) return; // A new connection starts with a full list.
				const sessions = msg.rows.flatMap(row => Array.isArray(row)
					? previous.slice(row[0], row[0] + row[1]) : [row]);
				msg = { type: "sessions", sessions };
			}
			if (msg.type === "sessions") {
				roster = msg.sessions;
				// The view edits titles, status and busy flags optimistically. Keep the
				// hub's last snapshot as the authoritative base for the next update.
				msg = { type: "sessions", sessions: roster.map(session => ({ ...session })) };
			}

			// Track the cursor for anything replayable.
			if ((msg.type === "event" || msg.type === "status") && typeof msg.seq === "number") {
				const current = this.cursors.get(msg.sessionId) ?? 0;
				if (msg.seq <= current) {
					this.dropped++;
					return; // already seen; replay overlap
				}
				this.cursors.set(msg.sessionId, msg.seq);
			}
			// The tail is in: from here a reconnect is an ordinary cursor resume.
			if (msg.type === "attached" && msg.sessionId === this.tailPending && msg.hasOlder !== undefined) this.tailPending = undefined;

			this.handlers.onMessage(msg);
		};

		ws.onclose = (ev) => {
			this.ws = undefined;
			if (ev.code === 4401) {
				this.handlers.onConnectionState("unauthorized", "invalid or missing token");
				return;
			}
			if (this.closedByUs) return;
			this.handlers.onConnectionState("offline");
			this.scheduleReconnect();
		};

		ws.onerror = () => {
			// onclose always follows; reconnect is handled there.
		};
	}

	private scheduleReconnect(): void {
		if (this.reconnectTimer !== undefined) return;
		const delay = BACKOFF_MS[Math.min(this.attempt, BACKOFF_MS.length - 1)] ?? 15_000;
		this.attempt++;
		this.reconnectTimer = window.setTimeout(() => {
			this.reconnectTimer = undefined;
			this.open();
		}, delay);
	}

	/**
	 * Called when the app is foregrounded or the network returns.
	 *
	 * A socket that is merely `OPEN` proves nothing here. A phone suspended in a
	 * pocket comes back holding a WebSocket the OS never closed and the hub has
	 * already given up on: `readyState` says OPEN, `send()` reports success, and
	 * the bytes go nowhere. Returning early on OPEN — which is what this used to
	 * do — meant foregrounding the app did precisely nothing in exactly the case
	 * it was written for, and the connection only recovered when the hub's 30s
	 * heartbeat eventually terminated it, up to a minute later.
	 *
	 * So prove it instead of assuming it: ask, and replace the socket if nothing
	 * comes back.
	 */
	reconnectNow(): void {
		if (this.ws?.readyState === WebSocket.OPEN) {
			this.probe();
			return;
		}
		if (this.reconnectTimer !== undefined) {
			clearTimeout(this.reconnectTimer);
			this.reconnectTimer = undefined;
		}
		this.attempt = 0;
		this.open();
	}

	/** Ask the hub to say something, and give it a deadline to do it in. */
	private probe(): void {
		if (this.probeTimer !== undefined) return; // one at a time
		if (!this.sendNow({ type: "ping" })) {
			this.replaceSocket("the socket would not accept a probe");
			return;
		}
		this.probeTimer = window.setTimeout(() => {
			this.probeTimer = undefined;
			this.replaceSocket("the hub did not answer a liveness probe");
		}, PROBE_TIMEOUT_MS);
	}

	private clearProbe(): void {
		if (this.probeTimer === undefined) return;
		clearTimeout(this.probeTimer);
		this.probeTimer = undefined;
	}

	/**
	 * Throw away a socket that looks open but is not, and dial again.
	 *
	 * The old socket's handlers are detached first. A half-open WebSocket still
	 * fires `onclose` whenever the OS finally notices, and that handler would
	 * otherwise run against a transport that has since moved on — clearing
	 * `this.ws` out from under the *replacement* and scheduling a backoff for a
	 * connection that is already healthy.
	 */
	private replaceSocket(reason: string): void {
		const dead = this.ws;
		this.ws = undefined;
		if (dead) {
			dead.onopen = null;
			dead.onmessage = null;
			dead.onclose = null;
			dead.onerror = null;
			try {
				dead.close();
			} catch {
				// Already gone; the point was only to release it.
			}
		}
		this.clearProbe();
		this.handlers.onConnectionState("offline", reason);
		if (this.reconnectTimer !== undefined) {
			clearTimeout(this.reconnectTimer);
			this.reconnectTimer = undefined;
		}
		this.attempt = 0;
		this.open();
	}

	get online(): boolean {
		return this.ws?.readyState === WebSocket.OPEN;
	}

	/** Send now, or queue until the socket is back. True if it went out now. */
	send(msg: unknown): boolean {
		if (this.sendNow(msg)) return true;
		this.queue.push(msg);
		return false;
	}

	/** Setup responses may contain passwords: never put them in the reconnect queue. */
	sendEphemeral(msg: unknown): boolean {
		return this.authenticated && this.sendNow(msg);
	}

	private sendNow(msg: unknown): boolean {
		if (this.ws?.readyState !== WebSocket.OPEN) return false;
		this.ws.send(JSON.stringify(msg));
		return true;
	}

	attach(sessionId: string, since?: number, tail = false): void {
		this.attachedSession = sessionId;
		if (since !== undefined) this.cursors.set(sessionId, since);
		if (tail) this.tailPending = sessionId;
		// Never queued: authenticating re-attaches the current session before
		// anything else goes out, so a queued copy could only arrive second —
		// and, for a tail, have the hub send the same page twice.
		if (this.authenticated) this.sendNow({ type: "attach", sessionId, since: this.cursors.get(sessionId) ?? 0, tail });
	}

	detach(): void {
		if (this.attachedSession) this.send({ type: "detach", sessionId: this.attachedSession });
		this.attachedSession = undefined;
		this.tailPending = undefined;
	}

	/** Diagnostics: what the resume cursor actually holds for a session. */
	cursorFor(sessionId: string): number {
		return this.cursors.get(sessionId) ?? -1;
	}

	/** Diagnostics: which session this transport re-attaches to on reconnect. */
	get attachedTo(): string | undefined {
		return this.attachedSession;
	}

	/** Diagnostics: raw frames in, by type, before any of them are filtered. */
	readonly seen = new Map<string, number>();

	/** Diagnostics: frames dropped by the cursor as already-seen replay overlap. */
	dropped = 0;

	/** Forget a session's cursor so the next attach replays from the start. */
	resetCursor(sessionId: string): void {
		this.cursors.delete(sessionId);
	}

	close(): void {
		this.closedByUs = true;
		this.clearProbe();
		this.ws?.close();
		this.ws = undefined;
	}
}

export type WatchKind = "session" | "slurm_job" | "command" | "codex_thread";
export interface WatchSpec {
	/** kind = "session" */
	sessionId?: string;
	/** kind = "slurm_job" — one or the other. */
	jobId?: string;
	jobName?: string;
	/** kind = "command" */
	command?: string;
	/** kind = "command": a regex over stdout. Without it the exit code is the signal. */
	match?: string;
	/** kind = "codex_thread" */
	threadId?: string;
}
export interface WatchSummary {
	sessionId?: string;
	status?: "active" | "paused" | "fired" | "cancelled" | "expired";
	lastCheckedAt?: number;
	lastResult?: string;
	lastError?: string;
	firedAt?: number;
	watchId: string;
	kind: WatchKind;
	host?: string;
	spec: WatchSpec;
	sink: string;
	label?: string;
	intervalSeconds: number;
	oneShot: boolean;
	createdAt: number;
	expiresAt: number;
	/** Last thing the poller saw. Absent until the first poll lands. */
	lastState?: string;
	/** `slurm_job`, while pending: Slurm's estimate of when it starts, in epoch ms. */
	startsAt?: number;
	/**
	 * True when this watch has been failing long enough to have said so.
	 *
	 * Reported rather than inferred from silence: a broken watch and a watch
	 * with nothing to report look identical from outside.
	 */
	failing: boolean;
}

export interface TaskInfo {
	turnEnded?: boolean;
	id: string;
	status: "queued" | "running" | "waiting" | "completed" | "partial" | "failed" | "cancelled";
	summary?: string;
	artifacts?: string[];
	remainingWork?: string;
	updatedAt: number;
}
