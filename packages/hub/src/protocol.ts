/**
 * Wire types. See docs/protocol.md for the normative description.
 *
 * Two independent sequence spaces, both per-session, both monotonic:
 *   - hub seq    — indexes hub→client messages. The client resumes with this.
 *   - runner seq — indexes runner→hub lines. The hub resumes with this.
 * Keeping them separate is what lets the hub restart without the client
 * noticing, and the tunnel re-dial without the transcript gaining a hole.
 */

export type SessionState = "starting" | "queued" | "running" | "reconnecting" | "archived" | "dead";

/** Reasoning controls shared by Pi and the Codex shim. */
export type ReasoningLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | "ultra";

/**
 * Which agent drives a session — the name of an entry in `[agents]`.
 *
 * Per SESSION, not per host: `runner.py` stores argv per child, so one
 * allocation runs children of different agents side by side. Making this a host
 * property instead forced a second host entry, a second `job_name` and
 * therefore a second allocation — for two kinds of child that could share one.
 *
 * A string, not a union. The hub's coupling to its agent is the RPC subset in
 * `docs/protocol.md` §3 and nothing else, so enumerating the agents that happen
 * to ship would only stop a stranger naming a conforming one of their own.
 * `packages/hub/src/agents.ts` holds what a name resolves to.
 */
export type AgentName = string;

/**
 * The agent a host runs when its config names none.
 *
 * One constant rather than a literal per site, because the fallback is consulted
 * in three places that must agree: the config parser deciding a host's `agent`,
 * the model preferences filing a saved pin, and the registry resolving what a
 * new session spawns on. Let them drift and a session starts under one name
 * while the model chosen for it was filed under another — a pin that silently
 * stops applying, which reads as the phone forgetting the choice.
 *
 * Here and not in `agents.ts`, where `builtinAgents()` would be its natural
 * neighbour, only because `agents.ts` imports `model-prefs.ts` at runtime; this
 * module is the leaf all three can reach without a cycle.
 */
export const DEFAULT_AGENT: AgentName = "pi";

import type { SshTarget, SshSetupInput, SshSetupState } from "./ssh-hosts.js";

/**
 * Native saved-history formats the hub has a reader for.
 *
 * The readers are `cluster/codex-threads.py` and `cluster/pi-threads.py`; a
 * declared agent names one of these, never a reader of its own. Persisted into
 * session metadata, so bindings written before Pi was the built-in still say
 * "atom" on disk; `restore()` normalises those on the way in, so nothing below
 * has to know the old spelling.
 */
export type HistoryFormat = "codex" | "pi";

/** Immutable prefix imported from a Codex rollout when a thread is adopted. */
export interface CodexHistoryBinding {
	kind: HistoryFormat;
	agent?: AgentName;
	threadId: string;
	/** Highest rollout ordinal that belongs to the read-only prefix. */
	through: number;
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

export interface NativeCodexRequest {
 id: string | number;
 method: string;
 params?: Record<string, unknown>;
 generation?: string;
 [key: string]: unknown;
}
export interface NativeCodexState {
 inheritedTurnIds?: string[];
 subagent?: {parentThreadId:string;agentPath:string;readOnly:boolean;reason?:string};
 /** Native child thread to Remote Agent view, retained after view removal. */
 children?: Record<string,string>;
 handoffAvailable?: boolean;
 handoff?: {id:string;source:string;target:string;phase:"preparing"|"activating";error?:string};
 threadId?: string;
 node?: string;
 generation?: string;
 requests?: NativeCodexRequest[];
 [key: string]: unknown;
}

export interface SessionSummary {
 publicHost?: string;
 native?: NativeCodexState;
	contextUsage?: ContextUsage;
 piAccounts?: Record<string, string>;
 piAccountSwitch?: PiAccountSwitch;
 piAccountError?: string;
	task?: TaskInfo;
	sessionId: string;
	host: string;
	targetCluster?: string;
	cwd: string;
	state: SessionState;
	detail?: string;
	title?: string;
	createdAt: number;
	/** Most recent transcript event; connection/replay status churn is excluded. */
	lastActivity: number;
	/** Highest hub seq assigned so far — what a fresh client should attach from. */
	seq: number;
	/** True while a prompt is being delivered or the agent is in a turn. */
	busy?: boolean;
	/**
	 * Hub seq of the newest completed turn.
	 *
	 * Kept separate from `seq`: status churn and streamed output also advance the
	 * main cursor, but neither means there is a finished answer for the user to
	 * read. Clients compare this stable cursor with their device-local read mark.
	 */
	completedSeq?: number;
	/** The session that started this one, when an agent did (docs/agent-control-plane.md). */
	parentId?: string;
	/**
	 * Root of this session's tree; a session with no parent is its own root.
	 *
	 * Not redundant with `parentId`: token scoping, artifact attribution and
	 * notification routing all ask "which tree is this?", and walking `parentId`
	 * breaks the moment an intermediate parent is closed.
	 */
	rootId?: string;
	createdBy?: "phone" | "agent";
	/** Which agent drives it. Absent means the host's default. */
	agent?: AgentName;
	/** Codex thread currently owned by this live session, once known. */
	codexThreadId?: string;
	/** Present only for a session adopted from Codex history. */
	history?: CodexHistoryBinding;
	/**
	 * The model this session is pinned to, as `provider/id`.
	 *
	 * Absent means "whatever the host default resolves to" — the phone shows
	 * that separately, because a session with no pin follows the default when it
	 * changes and one with a pin does not.
	 */
	model?: string;
	/**
	 * The model the child last said it was on, as `provider/id`.
	 *
	 * Not a pin and never a spawn argument — an observation, kept so the phone
	 * can name the model of a session that is queued, reconnecting or simply not
	 * up yet. Without it a session that was never pinned, on a host whose config
	 * names no model either, has nothing to show but "default", which is true of
	 * the pin and useless as an answer to "what am I talking to?".
	 */
	observedModel?: string;
}

/**
 * One model an agent offers, flattened from whatever it calls a model.
 *
 * `id` is `provider/id` — the single form the hub stores, hands to `--model`,
 * and splits again for `set_model`. Keeping one string means a pinned model
 * survives a walltime handover as a spawn argument, which is the only form a
 * fresh child can be given it in.
 */
export interface ModelOption {
	description?: string;
	isDefault?: boolean;
	id: string;
	name: string;
	provider: string;
	contextWindow?: number;
	reasoning?: boolean;
	/** Levels this model advertises. Absent means the agent did not say. */
	reasoningLevels?: ReasoningLevel[];
	defaultReasoning?: ReasoningLevel;
	reasoningDescriptions?: Partial<Record<ReasoningLevel, string>>;
	/**
	 * Price per million tokens, when the agent publishes one.
	 *
	 * Zero and absent both mean "not published" — subscription-routed models
	 * report 0 rather than a price, and the catalogue deliberately does not
	 * invent one. A caller choosing between
	 * models therefore cannot rank them by this alone; see `models_list`.
	 */
	cost?: { input: number; output: number };
}

/**
 * One row of `models_list` — a model a child could be started on.
 *
 * Deliberately not `ModelOption`: the phone's picker draws a list the user
 * already understands, while a delegating agent needs to know which one it gets
 * for free, what the efforts are, and how they rank. What it must NOT be given
 * is an invented price — subscription models publish none, and a made-up
 * ranking would be obeyed as if it were real.
 */
export interface DelegationModel {
	id: string;
	name: string;
	/** Efforts this model offers, cheapest first. Absent when the agent never said. */
	efforts?: ReasoningLevel[];
	/**
	 * Position in this host's configured `models` list, 1 = first.
	 *
	 * That list is hand-written and ordered, so it is the one ranking on this
	 * hub that reflects a human's judgement rather than a guess. Models known
	 * only from a live catalogue have no rank, and saying so beats ranking them
	 * by name.
	 */
	rank?: number;
	contextWindow?: number;
	/** Per million tokens, when published. Absent for subscription routes. */
	cost?: { input: number; output: number };
	/** The model a child gets when `model` is omitted. */
	isDefault?: boolean;
}

export interface ModelCatalogStatus {
	source: "live" | "cache" | "registry" | "configured" | "unavailable";
	fetchedAt?: number;
	stale: boolean;
	detail?: string;
}

/**
 * What the phone needs to draw a model picker for one session.
 *
 * `models` is empty when the agent cannot enumerate them (codex has no such
 * command). That is not an error — it means the picker offers a text field
 * instead of a list, and `available: false` is what tells it to say so rather
 * than showing an empty list as if the agent had none.
 */
export interface ModelInfo {
	/** A usable snapshot; fresh agent metadata will follow with the same requestId. */
	refreshing?: boolean;
	sessionId: string;
	models: ModelOption[];
	available: boolean;
	/** What the live child reports it is using right now, if it is up. */
	current?: string;
	/** This session's pin, if it has one. */
	pinned?: string;
	/** The pin for new sessions on this host, if one has been set. */
	hostDefault?: string;
	/** What a child spawned right now would be started with. */
	resolved?: string;
	/** The live agent's current setting, when it can report one. */
	reasoning?: ReasoningLevel;
	/** Levels valid for the current model/agent. */
	reasoningLevels: ReasoningLevel[];
	defaultReasoning?: ReasoningLevel;
	reasoningDescriptions?: Partial<Record<ReasoningLevel, string>>;
	catalog?: ModelCatalogStatus;
	/** Selection is for the next turn while this turn still uses activeCurrent. */
	appliesNextTurn?: boolean;
	activeCurrent?: string;
	activeReasoning?: ReasoningLevel;
	/** Correlates refreshes and mutations; an old list cannot acknowledge a switch. */
	requestId?: string;
	/** Why the list is empty or stale, in the phone's words. */
	detail?: string;
}

// ── client → hub ──────────────────────────────────────────────────────────────

export type ClientMessage =
 | { type: "native_handoff"; sessionId:string; requestId?:string; action:"move"|"retry"|"cancel" }
 | { type: "native_reply"; generation:string; turnId?:string; sessionId: string; requestId: string | number; result: unknown }
 | { type: "native_action"; requestId?:string; sessionId: string; action: "guardian_override" | "continue"; event?: unknown }
	| { type: "watches_list" }
	| { type: "watch_action"; requestId: string; watchId: string; action: "pause" | "resume" | "cancel" }
	| { type: "watch_add"; requestId: string; kind: "session" | "slurm_job"; target: string; host?: string; sink: string; label?: string }
	| { type: "pi_accounts" }
	| { type: "pi_account_select"; requestId: string; sessionId: string; accountId: string; model?: string }
 | { type: "pi_account_cancel"; requestId: string; sessionId: string }
	| { type: "pi_account_action"; requestId: string; action: PiAccountAction }
	| { type: "auth"; token: string }
	| { type: "list"; rosterPatches?: boolean }
	| { type: "create"; piAccountId?: string; host: string; targetCluster?: string; cwd?: string; title?: string; agent?: AgentName }
	| { type: "ssh_hosts" }
	| { type: "ssh_setup"; requestId: string; input: SshSetupInput }
	| { type: "ssh_remove"; requestId: string; alias: string }
	| { type: "ssh_setup_input"; requestId: string; id: string; input: string }
	| { type: "ssh_setup_cancel"; requestId: string; id: string }
	| { type: "codex_history_list"; requestId: string; host: string; agent?: AgentName; limit?: number; cursor?: string }
	| { type: "codex_history_read"; source?:string; requestId: string; host: string; agent?: AgentName; threadId: string; before?: number; through?: number; sessionId?: string }
	| { type: "codex_history_steps_read"; source?:string; requestId: string; host: string; agent?: AgentName; threadId: string; from: number; through: number; sessionId?: string }
	| { type: "adopt_codex"; source?:string; requestId: string; host: string; agent?: AgentName; threadId: string }
	| { type: "attach"; sessionId: string; since?: number; tail?: boolean }
	| { type: "session_history_read"; requestId: string; sessionId: string; before: number }
	| { type: "session_reasoning_read"; requestId: string; sessionId: string; seq: number }
	| { type: "session_steps_read"; requestId: string; sessionId: string; from: number; through: number }
	| { type: "detach"; sessionId: string }
	| { type: "prompt"; requestId?: string; sessionId: string; message: string }
	| { type: "abort"; sessionId: string }
	| { type: "rename"; sessionId: string; title: string }
	| { type: "archive"; sessionId: string }
	| { type: "resume"; sessionId: string }
	| { type: "close"; sessionId: string }
	| { type: "models"; sessionId: string; refresh?: boolean; requestId?: string }
	| { type: "set_model"; sessionId: string; model: string; forNewSessions?: boolean; requestId?: string }
	| { type: "set_reasoning"; sessionId: string; level: ReasoningLevel | "default"; forNewSessions?: boolean; requestId?: string }
	| { type: "ping" };

// ── hub → client ──────────────────────────────────────────────────────────────

/** One persisted session-log entry, used both live and in history pages. */
export type LoggedMessage =
	| { type: "event"; sessionId: string; seq: number; ts?: number; rseq?: number; event: unknown }
	| { type: "status"; sessionId: string; seq: number; ts?: number; rseq?: number; state: SessionState; detail?: string };

/** A counted summary for a consecutive run of completed tools. */
export interface HistoricalStepsMessage {
	type: "history_steps";
	sessionId: string;
	/** Sequence used to position this summary in the chronological stream. */
	seq: number;
	ts?: number;
	endedAt?: number;
	/** Inclusive persisted range fetched if the summary is opened. */
	from: number;
	through: number;
	count: number;
	/** Command executions among these actions; thinking is not an action. */
	commandCount?: number;
	/** Thinking blocks folded into this run, which is all a run of `count` 0 is. */
	thoughts?: number;
}

export type HistoryMessage = LoggedMessage | HistoricalStepsMessage;

/**
 * One host's link, as the phone's "active tunnels" panel reads it.
 *
 * Everything here is already known to the supervisor — this is the same state
 * `allocationInUse` decides on, published rather than recomputed.
 * Connection loss does not prove that the allocation ended. Last-known
 * allocation facts remain available while its current state is unknown.
 */
export interface HostStatus {
	name: string;
	runner: "local" | "login" | "slurm" | "mcodex";
 publicHost?: string;
 native?: boolean;
	/** Whether the hub currently holds a tunnel to this host. */
	connected: boolean;
	/** Slurm runner observations; an outage is unknown, not a release. */
	allocationState?: "active" | "unknown" | "released";
	/** Last successful runner hello/heartbeat, in hub epoch ms. */
	lastSeenAt?: number;
	/** Live sessions on it — neither dead nor archived. */
	sessions: number;
	/** Of those, the ones mid-turn. */
	busy: number;
	/** Newest transcript event across them, 0 when there are none. */
	lastActivity: number;
	/** Last-known runner node and Slurm job, retained through outages. */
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

export type ServerMessage =
	| { type: "watches"; enabled: boolean; watches: WatchSummary[]; requestId?: string }
	| { type: "pi_accounts"; state: PiAccountsState }
	| {
			type: "authed";
			hosts: string[];
			historyHosts: string[];
			/** host → the agent whose own history that host's history tab lists. */
			historyAgents: Record<string, string>;
			historySources?: Array<{ host: string; agent: AgentName }>;
			/** Configured agent choices and the default for each host. */
			hostAgents?: Record<string, string[]>;
			defaultAgents?: Record<string, string>;
			sshTargets?: SshTarget[];
			sshAgentHosts?: Array<{ host: string; agent: string }>;
			hostSetup?: boolean;
			version: string;
	  }
	/**
	 * Link state per host. Pushed with the roster rather than as its own stream:
	 * everything that changes a tunnel — a link going down, an allocation being
	 * released, a walltime handover — already statuses the sessions on it.
	 */
	| { type: "host_status"; hosts: HostStatus[] }
	| { type: "ssh_hosts"; targets: SshTarget[]; operation?: SshSetupState; sshAgentHosts: Array<{ host: string; agent: string }> }
	| { type: "sessions"; sessions: SessionSummary[] }
	| { type: "sessions_patch"; rows: Array<SessionSummary | [start: number, count: number]> }
	| { type: "created"; sessionId: string; host: string; targetCluster?: string; cwd: string; title?: string; agent?: AgentName; history?: CodexHistoryBinding }
	| { type: "codex_history_page"; requestId: string; host: string; agent?: AgentName; threads: CodexThread[]; nextCursor?: string; hasMore: boolean }
	| { type: "codex_history_chunk"; requestId: string; host: string; threadId: string; entries: ProjectedEntry[]; through: number; olderCursor?: number; hasOlder: boolean }
	| { type: "codex_history_steps"; requestId: string; host: string; threadId: string; from: number; through: number; entries: ProjectedEntry[] }
	| { type: "session_history_chunk"; requestId: string; sessionId: string; entries: HistoryMessage[]; before?: number; hasOlder: boolean; trimmed?: boolean }
	| { type: "session_reasoning"; requestId: string; sessionId: string; seq: number; blocks: Array<{ index: number; text: string }> }
	| { type: "session_steps"; requestId: string; sessionId: string; from: number; through: number; entries: LoggedMessage[]; omitted: number }
	/**
	 * `rseq` is the hub's resume cursor for the current runner child. An open
	 * status can establish a new cursor before the first event arrives.
	 * Clients ignore it. The wire message and log entry share one format.
	 */
	| HistoryMessage
	| { type: "attached"; sessionId: string; since: number; seq: number; gap: boolean; busy: boolean; before?: number; hasOlder?: boolean; trimmed?: boolean }
	| { type: "prompt_accepted"; requestId?: string; sessionId: string; seq: number }
	| ({ type: "models" } & ModelInfo)
	| { type: "error"; code?: string; message: string; sessionId?: string; requestId?: string }
	| { type: "pong" };

/**
 * A logged message before the log assigns its seq and ts.
 *
 * Both are the log's to assign, so neither is accepted from callers — a
 * hand-written `ts` would make the log lie about when the hub saw the message.
 *
 * Must distribute over the union: a plain `Omit<LoggedMessage, "seq">` collapses
 * the two variants into one object type whose only shared key is `sessionId`,
 * losing `event` and `state` entirely.
 */
export type LoggedMessageInput = LoggedMessage extends infer T
	? T extends LoggedMessage
		? Omit<T, "seq" | "ts">
		: never
	: never;

// ── hub ↔ agent control plane (docs/agent-control-plane.md) ───────────────────

/**
 * The verbs an agent may ask the hub for, over the loopback control port.
 *
 * This union is the whole contract: the hub implements it in `control.ts` and
 * the cluster-side extension speaks it. Nothing here names an agent, and
 * nothing here lets a caller name itself — the bearer token decides who is
 * asking, and the hub decides what that session may touch.
 */
export type ControlRequest =
	| { op: "sessions_list" }
	| { op: "session_hello"; version: string }
	| { op: "session_set_title"; title: string }
	/**
	 * What `host` can actually be delegated to, and at what effort.
	 *
	 * The hub has always had this — it is what fills the phone's model picker —
	 * and never offered it to the agent, which therefore chose models from
	 * memory and found out it was wrong only when `session_start` refused one.
	 */
	| { op: "models_list"; host?: string; agent?: AgentName }
	| {
			op: "session_start";
			task: string;
			host?: string;
			cwd?: string;
			profile?: string;
			title?: string;
			/** Which agent to run. Defaults to the host's. */
			agent?: AgentName;
			/**
			 * Pin the child to a model, as `provider/id` or `provider/id:level`.
			 *
			 * Defaults to the host's configured model, NOT to the caller's own pin:
			 * inheriting would let one expensive selection propagate silently across
			 * every child a session starts. A parent that wants its model used says
			 * so.
			 */
			model?: string;
			/**
			 * Reasoning effort for the child, as a level on its own.
			 *
			 * Separate from `model` because they are separate decisions and one of
			 * them used to be made by nobody: a `model` with no `:level` suffix left
			 * the effort to whatever the model defaults to, which on this deployment
			 * was the top rung. A level named here is applied to whichever model the
			 * child ends up on, including the host default.
			 */
			effort?: ReasoningLevel;
			/**
			 * Why this child needs more effort than the host's default.
			 *
			 * Required when `effort` exceeds that default, and recorded on the
			 * session whenever it is given. Escalation is the expensive direction,
			 * and the reason is what turns "conservative under uncertainty" into a
			 * decision someone can read back afterwards.
			 */
			effortReason?: string;
			/** An existing agent-side conversation to adopt rather than start fresh. */
			threadId?: string;
			/**
			 * Whether the hub should watch the new session and wake the caller when
			 * it settles. Defaults to true.
			 *
			 * Opt-out rather than opt-in because the failure it prevents is silent:
			 * a parent that forgets ends its turn and the work simply stops until a
			 * human notices. Pass `false` for a child whose result the caller will
			 * never read — fire-and-forget — so the wake-up budget is not spent on it.
			 */
			watch?: boolean;
	  }
	| { op: "codex_threads"; host?: string }
	| { op: "codex_read"; threadId: string; host?: string; since?: number; limit?: number }
	| { op: "session_say"; sessionId: string; message: string; watch?: boolean }
	| { op: "session_result"; status: "completed" | "partial" | "failed"; summary: string; artifacts?: string[]; remainingWork?: string }
	| { op: "session_read"; sessionId: string; since?: number; limit?: number }
	| { op: "session_wait"; sessionId: string; since?: number; timeoutSeconds?: number }
	| { op: "session_stop"; sessionId: string; cancel?: boolean }
	| {
			op: "watch_create";
			kind: WatchKind;
			spec: WatchSpec;
			host?: string;
			/** `"phone"`, `"webhook"` or `"session:<id>"`. Defaults to the caller. */
			sink?: string;
			notifyOn?: "terminal" | "change";
			intervalSeconds?: number;
			oneShot?: boolean;
			label?: string;
	  }
	| { op: "watch_list" }
	| { op: "watch_cancel"; watchId: string };

/**
 * What a watch can be a question about — docs/notifications.md.
 *
 * `session` is answered from the hub's own memory and costs nothing. The other
 * three cost one command on a login node, which is why they carry an interval
 * floor and a backoff and `session` does not.
 */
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

/** A watch as reported back to a caller. The record itself stays hub-side. */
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

/**
 * A codex conversation on a host's filesystem — history, not a hub session.
 *
 * These are not registry entries: listing all of them as sessions would imply
 * they are live, mint a credential for each, and bury the sessions that are
 * actually running. One becomes a session only when adopted.
 */
export interface CodexThread {
	host?: string;
	agent?: AgentName;
	threadId: string;
	/** First real prompt in the thread, trimmed. May be empty. */
	name: string;
	cwd: string;
	bytes: number;
	modified: number;
	/** A matching live/restored hub session, when one already owns this thread. */
	activeSessionId?: string;
}

/** One line of a projected transcript. See `projection.ts` for why. */
export interface ProjectedEntry {
	/** Hub seq of the logged entry this came from. */
	seq: number;
	ts?: number;
	endedAt?: number;
	kind: "user" | "assistant" | "thinking" | "tool" | "status" | "notice" | "steps";
	text: string;
	/** Present only on a body-free Codex history step group. */
	from?: number;
	through?: number;
	count?: number;
	commandCount?: number;
}

export type ControlErrorCode =
	| "bad_request"
	| "unauthorized"
	| "forbidden"
	| "not_found"
	| "quota"
	| "unsupported"
	| "internal";

export type ControlResponse =
	| { ok: true; op: "sessions_list"; sessions: SessionSummary[] }
	| { ok: true; op: "session_hello"; version: string; needsTitle: boolean }
	| { ok: true; op: "session_set_title"; title?: string; updated: boolean }
	| { ok: true; op: "session_start"; sessionId: string; host: string; cwd: string; agent?: AgentName; model?: string; effort?: ReasoningLevel; watchId?: string }
	| {
			ok: true;
			op: "models_list";
			host: string;
			agent?: AgentName;
			/** The full pin a child gets right now, effort included. */
			default?: string;
			/** The effort an unqualified `model` is resolved to on this host. */
			defaultEffort?: ReasoningLevel;
			models: DelegationModel[];
			/** Why the list is short or empty, in words the agent can act on. */
			detail?: string;
	  }
	| { ok: true; op: "codex_threads"; host: string; threads: CodexThread[] }
	| { ok: true; op: "codex_read"; threadId: string; host: string; entries: ProjectedEntry[]; cursor: number; truncated: boolean }
	| { ok: true; op: "session_say"; watchId?: string }
	| { ok: true; op: "session_result"; task: TaskInfo }
	| { ok: true; op: "session_read"; seq: number; entries: ProjectedEntry[]; state: SessionState; streaming: boolean; busy?: boolean; hasNewOutput?: boolean; task?: TaskInfo; truncated: boolean }
	| { ok: true; op: "session_wait"; seq: number; entries: ProjectedEntry[]; done: boolean; state: SessionState; streaming: boolean; busy?: boolean; hasNewOutput?: boolean; task?: TaskInfo; truncated: boolean }
	| { ok: true; op: "session_stop" }
	| { ok: true; op: "watch_create"; watch: WatchSummary }
	| { ok: true; op: "watch_list"; watches: WatchSummary[] }
	| { ok: true; op: "watch_cancel" }
	| { ok: false; error: string; code: ControlErrorCode };

// ── hub ↔ runner (docs/protocol.md §2) ────────────────────────────────────────

export type RunnerCommand =
	| { type: "hello" }
	| { type: "open"; sessionId: string; cwd: string; env?: Record<string, string>; argv?: string[]; attachOnly?: boolean }
	| { type: "attach"; sessionId: string; since: number; replayComplete?: boolean }
	/**
	 * `id` asks the runner to confirm the line reached the child's stdin.
	 *
	 * Optional because a runner older than protocol 2 ignores it and answers
	 * nothing — the hub must not wait on an ack that can never come.
	 */
	| { type: "send"; sessionId: string; line: string; id?: string }
	| { type: "close"; sessionId: string }
	| { type: "list" }
	| { type: "ping" }
	| { type: "shutdown" };

export interface RunnerSessionInfo {
	sessionId: string;
	pid: number;
	cwd: string;
	alive: boolean;
	exitCode: number | null;
	seq: number;
	startedAt: number;
	lastActivity: number;
}

export type RunnerMessage =
	| { type: "hello"; protocol: number; jobId: string; node: string; expiresAt: number | null; pid: number; sessions: RunnerSessionInfo[] }
	| { type: "opened"; sessionId: string; pid: number; resumed: boolean; seq: number; replayOnly?: boolean }
	| { type: "replay_complete"; sessionId: string; alive: boolean; exitCode: number | null }
	| { type: "attached"; sessionId: string; since: number; gap: boolean; count: number; alive: boolean; exitCode: number | null }
	| { type: "line"; sessionId: string; seq: number; line: string }
	| { type: "stderr"; sessionId: string; text: string }
	| { type: "exited"; sessionId: string; code: number; seq: number }
	| { type: "closed"; sessionId: string }
	/**
	 * A `send` that carried an `id` reached the child. `queued` means it is
	 * held until the child answers the readiness probe, which the runner
	 * guarantees to either flush or report as an error.
	 */
	| { type: "sent"; sessionId: string; id: string; queued: boolean }
	| { type: "sessions"; sessions: RunnerSessionInfo[] }
	| { type: "pong"; jobId: string; node: string; expiresAt: number | null; now: number; idleSeconds: number; sessions: RunnerSessionInfo[] }
	| { type: "shutting_down"; reason: string }
	| { type: "goodbye" }
	/**
	 * `transient` marks a race the hub loses harmlessly — re-opening a session
	 * that is already starting. Logged and reflected in status, never shown as
	 * something that went wrong.
	 */
	| { type: "error"; sessionId?: string; message: string; id?: string; transient?: boolean };

/** Where a runner is listening, as published to the cluster's shared filesystem. */
export interface RunnerEndpoint {
 socketPath?: string;
 runtimeId?: string;
 generation?: string;
 ownerPid?: number;
	protocol: number;
	node: string;
	port: number;
	jobId: string;
	pid: number;
	startedAt: number;
	expiresAt: number | null;
	/**
	 * Reverse transport only: the port on the LOGIN node that the job's own
	 * outbound `ssh -R` maps onto `port`. Present when the compute node cannot
	 * be reached inbound at all, so the hub forwards to this instead.
	 */
	relayPort?: number;
}
