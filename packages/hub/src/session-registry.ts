/**
 * Session lifecycle.
 *
 * A session is a conversation with one agent process (`docs/protocol.md` §3) on
 * one host. It is deliberately NOT tied to a WebSocket, a tunnel, or even this
 * process: the agent runs on the cluster, the transcript is on disk here, and
 * both sides resume by sequence number. Clients come and go.
 */

import { randomUUID } from "node:crypto";
import { accessSync, constants, existsSync, statSync, mkdirSync, readFileSync, readdirSync, rmSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, isAbsolute, join } from "node:path";
import { type AgentDefinition, buildArgv } from "./agents.js";
import type { Config, HostConfig } from "./config.js";
import { ControlTokens } from "./control-tokens.js";
import { CLUSTER_GUIDE_PROMPT, usesClusterGuide } from "./cluster-guide.js";
import { hostResourcesPrompt } from "./host-resources.js";
import type { ChildSession, HostRunner, StatusReporter } from "./hosts/host.js";
import { LocalRunner } from "./hosts/local-runner.js";
import type { SshHosts } from "./ssh-hosts.js";
import { LoginRunner } from "./hosts/login-runner.js";
import { SlurmRunner } from "./hosts/slurm-runner.js";
import { ModelPrefs, friendlyModelName, isReasoningLevel, isUnsupportedChatGptCodexModel, joinModel, levelRank, matchModel, nearestLevel, splitModel, toModelOption, withLevel } from "./model-prefs.js";
import type { AgentName, CodexHistoryBinding, CodexThread, DelegationModel, HostStatus, LoggedMessage, ModelInfo, ModelOption, ProjectedEntry, ReasoningLevel, RunnerMessage, SessionState, SessionSummary } from "./protocol.js";
import { DEFAULT_AGENT } from "./protocol.js";
import { RunnerLink } from "./runner-link.js";
import { shellQuote, sshExec } from "./ssh.js";
import { SessionLog, type SessionLogMeta } from "./session-log.js";
import { TurnTimings, VISIBLE_EVENTS } from "./turn-timings.js";
import { remoteExpand } from "./hosts/host.js";

const INTERPRETERS = new Set(["bash", "node", "python", "python3", "sh"]);

/**
 * What is missing for an agent to start on the hub's own machine, or undefined
 * when nothing is.
 *
 * A local host inherits every built-in agent whether it is installed or not,
 * and offering one that is not there fails only at spawn, as a chat that never
 * answers. The local runner starts children with the hub's PATH and home, so
 * both are resolved the same way here: the program, and — when the program is
 * an interpreter — the script it is handed. A relative path is the session's
 * to resolve, so it is not second-guessed.
 */
export function missingLocalProgram(def: AgentDefinition): string | undefined {
	const expand = (path: string): string => (path.startsWith("~/") ? join(homedir(), path.slice(2)) : path);
	const runnable = (path: string): boolean => {
		try {
			accessSync(path, constants.X_OK);
			return statSync(path).isFile();
		} catch {
			return false;
		}
	};
	const [program, script] = def.command;
	if (!program) return "its command";
	const path = expand(program);
	if (isAbsolute(path)) {
		if (!runnable(path)) return program;
	} else if (!path.includes("/") && !(process.env.PATH ?? "").split(delimiter).some(dir => dir !== "" && runnable(join(dir, path)))) {
		return program;
	}
	if (INTERPRETERS.has(basename(program)) && script && (script.startsWith("~/") || isAbsolute(script)) && !existsSync(expand(script))) return script;
	return undefined;
}

/** The agents a host can start: all of them, unless it runs here and a program is missing. */
function startableAgents(config: HostConfig): AgentDefinition[] {
	const defs = Object.values(config.agentDefs ?? {});
	return config.runner === "local" ? defs.filter(def => missingLocalProgram(def) === undefined) : defs;
}

export type LogListener = (sessionId: string, message: LoggedMessage) => void;

/**
 * "The set of sessions, or something shown about them, has changed."
 *
 * Deliberately separate from `LogListener`, which carries one session's logged
 * messages to whoever is *attached* to that session. A session nobody is
 * attached to — which every agent-created session is at the moment it appears —
 * produces nothing on that channel, so the phone had no way to learn a child
 * existed until it reconnected and asked for the list again.
 */
export type RosterListener = () => void;

/**
 * How much of a first prompt becomes the session's name.
 *
 * Long enough to tell two runs of the same kind of work apart, short enough for
 * one line on a phone.
 */
const TITLE_MAX = 60;

/**
 * A session's name, derived from what it was first asked to do.
 *
 * Shared with `control.ts` so an agent-started session and a phone-started one
 * are named the same way — the alternative was a list where half the rows say
 * what they are and half say `~/`.
 */
export function titleFromPrompt(text: string, max: number = TITLE_MAX): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/**
 * Prefix on every command the HUB originates, as opposed to the user's turns.
 *
 * The correlation rule in `docs/protocol.md` §3.2 is what makes this work: a
 * response carries the id of the command that asked for it, and events never
 * carry one at all. So a response whose id starts with this belongs to the hub's
 * own bookkeeping and is swallowed rather than shown — otherwise the model
 * picker's round trips would appear in the transcript as unexplained rows.
 */
const HUB_RPC_PREFIX = "agent-remote:";

/** Correlation id for the hub's own `get_state` probe. Never shown to the user. */
const STATE_PROBE_ID = `${HUB_RPC_PREFIX}get_state`;

/**
 * How long the hub waits for an answer to one of its own commands.
 *
 * These are all local to the child — no LLM call — so a slow one means the
 * child is busy in a turn, not that the model is thinking. Long enough to
 * outlast a tool call it is mid-way through, short enough that a phone tap does
 * not appear to hang.
 */
const HUB_RPC_TIMEOUT_MS = 20_000;
/**
 * How long a prompt waits for the agent to finish compacting before it is
 * refused. A 267k-token compaction has taken 11½ minutes.
 */
const COMPACTION_HOLD_MS = 12 * 60_000;

/**
 * How long the hub waits for the RUNNER to confirm a line reached the child.
 *
 * A different question from HUB_RPC_TIMEOUT_MS: not "has the agent answered"
 * but "did the bytes arrive", which on a healthy link is one round trip over
 * the tunnel. Generous enough to survive a stalled forward, short enough that
 * the honest failure beats the old behaviour of waiting forever for a turn that
 * was never going to start. A dropped link fails these immediately anyway — the
 * timeout only covers a tunnel too sick to notice it is sick.
 */
const RUNNER_ACK_TIMEOUT_MS = 15_000;

/**
 * Cooldown after a failed renewal, doubling per consecutive failure.
 *
 * Renewal starts `renew_before_minutes` (15 by default) ahead of walltime, so
 * this trades attempts for restraint: roughly three tries inside that window
 * instead of fifteen. Each failed attempt now also releases the allocation it
 * submitted, so the queue no longer accumulates either way — this is what stops
 * the churn.
 */
const RENEW_BACKOFF_BASE_MS = 5 * 60_000;
const RENEW_BACKOFF_MAX_MS = 30 * 60_000;

/** How long to wait before the Nth consecutive renewal retry. */
export function renewBackoffMs(consecutiveFailures: number): number {
	const n = Math.max(1, Math.floor(consecutiveFailures));
	return Math.min(RENEW_BACKOFF_BASE_MS * 2 ** (n - 1), RENEW_BACKOFF_MAX_MS);
}

/** What the hub knows about one host's sessions, for the hold decision. */
export interface HostActivity {
	/** Live sessions on the host — neither dead nor archived. */
	liveSessions: number;
	/** Of those, the ones mid-turn: a prompt is in flight or the agent is streaming. */
	busySessions: number;
	/** The most recent activity across them, in epoch ms. 0 when there are none. */
	lastActivity: number;
}

/**
 * Is this host's allocation worth holding onto?
 *
 * Asked at two moments, and it must answer both the same way: when walltime is
 * running out and we could submit a replacement, and when the link has gone
 * down and we could rebuild.
 *
 * "A live session exists" is not enough. A session survives the phone being put
 * away — that is the point of it — so a host whose owner stopped typing on
 * Friday would renew every walltime through the weekend, and a compute node
 * held for nobody is exactly the cost this project is supposed to avoid. So an
 * allocation is held while it is being USED: an agent mid-turn is never
 * interrupted, and someone who has touched the host inside the grace window is
 * treated as still here. Everything else is allowed to lapse, and the next
 * message pays a queue wait to bring one back.
 */
export function allocationInUse(activity: HostActivity, graceMs: number, now = Date.now()): boolean {
	// Mid-turn beats every clock: a walltime handover during a long tool call is
	// the one case where letting go loses work rather than saving a node.
	if (activity.busySessions > 0) return true;
	if (activity.liveSessions === 0 || !activity.lastActivity) return false;
	return now - activity.lastActivity <= graceMs;
}

/** SIGTERM as a child's exit code reports it: signalled directly, or through a shell. */
const TERMINATED = new Set([143, -15]);
/** The runner starts its walltime clock a little after Slurm starts the real one. */
const WALLTIME_MARGIN_MS = 5 * 60_000;

/**
 * Why a child exited because its allocation ended rather than because the
 * agent failed, if it did.
 *
 * From here the two look alike: every child of a runner that is going away
 * exits at once. Reading an allocation the hub chose to let lapse as that many
 * crashes turned one ordinary walltime into nine "died" notifications and nine
 * sessions moved to History, when the next message should simply bring an
 * allocation back. An idle release is announced first (`shutting_down`);
 * walltime and scancel reach the runner as a SIGTERM it passes to every child
 * and announces to nobody, so there the exit code and the clock have to say
 * it. A turn cut off mid-way is lost work whatever the cause, so a busy child
 * is never explained away.
 */
export function allocationEnded(
	exit: { code: number; busy: boolean },
	host: { releasing?: string; expiresAt: number | null },
	now = Date.now(),
): string | undefined {
	if (exit.busy) return undefined;
	if (host.releasing) return host.releasing;
	if (TERMINATED.has(exit.code) && host.expiresAt !== null && now >= host.expiresAt - WALLTIME_MARGIN_MS) {
		return "the allocation reached its time limit";
	}
	return undefined;
}

/**
 * The one thing a child must be told that its tools cannot tell it.
 *
 * The `session_*` tools describe their own mechanics (see
 * `cluster/agent-sessions-extension.js`); this is policy, and it exists because
 * the wrong instinct is the obvious one. An agent asked to "run this on more
 * cores" reaches for `salloc`, and an allocation made that way is invisible to
 * the hub: `SlurmRunner.findJob` matches on job *name*, so a job the agent
 * submitted itself is never renewed before walltime, never released by the idle
 * timeout, never tunnelled, and leaves no transcript anyone can attach to. It
 * simply leaks. Appended only when the control plane is on, because otherwise
 * it would name tools that were never registered.
 */
const DELEGATION_PROMPT = [
	"You are running as a agent-remote session: your transcript is streamed to the user's phone,",
	"and you may start and drive further sessions with the session_start, sessions_list,",
	"session_read, session_wait, session_say, session_result and session_stop tools.",
	"That transcript is read on a phone, which has no filesystem and no terminal: a path is not a deliverable.",
	"Put the numbers, the table and the conclusion in the message itself, and name paths only as a courtesy",
	"on top of an answer that is already complete without them.",
	"Report delegated task outcomes with session_result before ending: completed requires a verified deliverable,",
	"partial or failed must explain remaining work. Submitting a job alone does not complete an evaluation.",
	"If session_result is not registered by your agent, POST a JSON body with op=session_result, status, summary,",
	"and optional artifacts and remainingWork to $AGENT_REMOTE_CONTROL_URL/control using the bearer token",
	"from AGENT_REMOTE_CONTROL_TOKEN in your environment. Never print or persist that credential.",
	"To run work as another agent — on a bigger host, or in parallel with what you are doing —",
	"use session_start. Never submit an allocation of your own with salloc, sbatch or srun and",
	"run an agent inside it: the hub does not know about such a job, so it is never renewed or",
	"released and produces no transcript the user can open. Plain srun/sbatch for ordinary",
	"compute inside your own allocation is fine; it is spawning agents that must go through the tools.",
	"Delegate at the host default model and effort unless something specific argues otherwise: preparation,",
	"execution and reporting are routine work, and most of a long task is routine. Reserve a stronger model or",
	"a higher effort for the step where a silent mistake would invalidate everything after it, give that step",
	"its own child rather than raising the effort of the whole task, and name the risk in effortReason.",
	"models_list shows what a host runs and what it defaults to; a model named from memory may not exist there.",
].join(" ");

/**
 * Appended on top of the above when the hub can hold watches.
 *
 * The instinct it corrects is as strong as the `salloc` one and costs more: an
 * agent told to wait will loop on a poll, which pins its turn for hours, spends
 * a full LLM call per look, and dies with the allocation anyway. Ending the turn
 * feels like abandoning the task unless something says plainly that it is not.
 */
const WATCH_PROMPT = [
	"To wait for anything slower than a minute — a Slurm job, a long child session — do not poll in a",
	"loop and do not sleep. session_start and session_say normally return an automatic watchId; reuse it. For other dependencies, create a watch with watch_create and END YOUR TURN: the hub polls from an",
	"always-on machine, outlives this allocation, and starts a new turn on you when it fires. A turn",
	"that begins by saying it came from a watch is the hub, not the user; continue the work it names",
	"rather than greeting them.",
].join(" ");

export interface AgentArgvOptions {
	targetCluster?: string;
	/** Which agent to spawn. Defaults to the host's configured default. */
	agent?: AgentName;
	model?: string;
	/**
	 * The agent-side conversation to rejoin: Pi's session file, or codex's
	 * thread id. Populated from a `get_state` response (§3.2), or preset at
	 * create time when adopting an existing conversation.
	 */
	resume?: string;
	/** Whether the control plane is on, and the delegation prompt applies. */
	delegation: boolean;
	/** Whether watches are on, and an agent may be told to wait by ending its turn. */
	watches?: boolean;
	/** The hub machine's RAM. Injected by tests; defaults to this machine's own. */
	totalMemBytes?: number;
}

/**
 * The command line for one agent child.
 *
 * The whole of it now comes from the host's resolved agent definition, which is
 * what makes an agent nobody here has heard of runnable: `config.ts` turns
 * `[agents.<name>]` into the same shape the built-ins have, and this asks it
 * the same two questions — which binary, and how to rejoin the conversation
 * this session already had.
 *
 * Model, resume and system-prompt arguments are dropped when their values are
 * absent (`agents.ts`), so an agent that takes none of them needs no special
 * case here.
 */
export function buildAgentArgv(config: HostConfig, opts: AgentArgvOptions): string[] {
	const name = opts.agent ?? config.agent;
	const def = config.agentDefs[name];
	if (!def) throw new Error(`host "${config.name}" cannot run agent "${name}"`);
	return buildArgv(def, {
		model: opts.model,
		resume: opts.resume,
		systemPrompt: [
			opts.delegation ? (opts.watches ? `${DELEGATION_PROMPT} ${WATCH_PROMPT}` : DELEGATION_PROMPT) : "",
			usesClusterGuide(config, name) ? CLUSTER_GUIDE_PROMPT : "",
			hostResourcesPrompt(config, opts.totalMemBytes),
			opts.targetCluster ? `This session runs on the hub and works with SSH cluster ${opts.targetCluster}. The selected cluster is fixed for this conversation. Use ssh ${opts.targetCluster} to run commands and read or edit files on that cluster; explicitly set the remote working directory for each command. Your local cwd is a workspace on the hub, not the cluster filesystem. Local ~, Python, modules and paths belong to the hub. Do not install agents unless the user asks. Never interpret local files or local command output as cluster data.` : "",
		].filter(Boolean).join("\n\n") || undefined,
	});
}

/** The definition behind a session's agent, or the host default's. */
function agentDef(entry: HostEntry | undefined, name: AgentName | undefined): AgentDefinition | undefined {
	if (!entry) return undefined;
	return entry.config.agentDefs?.[name ?? entry.config.agent];
}

/** Resolve a requested history source. Legacy requests keep using Codex. */
function historyAgent(entry: HostEntry | undefined, name?: AgentName): AgentDefinition | undefined {
	if (!entry) return undefined;
	if (name !== undefined) {
		const def = entry.config.agentDefs?.[name];
		return def?.history ? def : undefined;
	}
	const preferred = entry.config.agentDefs?.[entry.config.agent];
	if (preferred?.history === "codex") return preferred;
	return Object.values(entry.config.agentDefs ?? {}).find((def) => def.history === "codex");
}

/**
 * The remote command line that runs a history reader.
 *
 * Double quotes around the script, not shellQuote: remoteExpand turns "~/" into
 * "$HOME/", and single-quoting it would send the string $HOME to the far side
 * literally. Everything after it gets shellQuote — thread ids and numbers come
 * from a caller — session directories included, since the reader expands those
 * itself.
 */
export function historyReaderCommand(script: string, dirs: string[] | undefined, args: string[]): string {
	const flags = (dirs ?? []).flatMap((dir) => ["--sessions-dir", dir]);
	return ["python3", `"${remoteExpand(script)}"`, ...[...flags, ...args].map((arg) => shellQuote(arg))].join(" ");
}

interface HostEntry {
	config: HostConfig;
	runner: HostRunner;
	link: RunnerLink;
}

/** One hub-originated command awaiting its `response`. */
interface PendingRpc {
	sessionId: string;
	resolve: (response: Record<string, unknown>) => void;
	reject: (err: Error) => void;
	timer: NodeJS.Timeout;
}

interface PersistedMeta extends SessionLogMeta {
	closed?: boolean;
	/** History-only sessions stay in the roster but never reconnect implicitly. */
	archived?: boolean;
	/** Hub seq of the newest `agent_end`, for durable unread markers. */
	completedSeq?: number;
	/**
	 * This session's control-plane credential — see `control-tokens.ts`.
	 *
	 * On disk so a hub restart does not strand a live child holding a token the
	 * new process has never heard of. Minted only when `agent_control.enabled`.
	 */
	controlToken?: string;
	/**
	 * The agent's own session file on the cluster.
	 *
	 * Captured from `get_state` once the agent is up. When a later allocation
	 * spawns a replacement child we pass this back with `--session`, so the
	 * conversation is rehydrated from the cluster's shared filesystem instead of
	 * silently starting blank — which is what makes a walltime handover
	 * invisible rather than amnesiac.
	 */
	agentSessionFile?: string;
	/**
	 * The model the child last reported, as `provider/id`.
	 *
	 * Learned from any `get_state` answer and kept only so the phone can name
	 * the model of a session whose child is not up to be asked. Never fed back
	 * into a spawn: an observation is not a choice, and treating it as one would
	 * quietly pin every session to whatever it happened to start on.
	 */
	observedModel?: string;
}

/** Everything `prompt()` needs beyond the text itself. */
export interface PromptOptions {
	/**
	 * Who is talking.
	 *
	 * "user" — the person, via the phone or via a parent agent's `session_say`.
	 * "wake" — the hub itself, because a watch this session created has fired.
	 *
	 * The distinction exists because a child that believes the user just spoke
	 * will answer *the user*, and a watch firing at 03:00 is not the user
	 * speaking. See docs/notifications.md.
	 */
	origin?: "user" | "wake";
}

/** Everything `create()` needs. An options object because it keeps growing. */
export interface CreateOptions {
	deferStart?: boolean;
	task?: import("./protocol.js").TaskInfo;
	pendingPrompt?: string;
	host: string;
	targetCluster?: string;
	cwd?: string;
	title?: string;
	/** Set when one session starts another through the control plane. */
	parentId?: string;
	createdBy?: "phone" | "agent";
	/**
	 * An existing agent-side conversation to adopt: Pi's session file, or
	 * a codex thread id.
	 *
	 * Normally this is discovered — the hub probes `get_state` after the child
	 * opens and stores whatever comes back. Setting it here is the same binding
	 * made up front, which is all "adopt the codex session I was running on my
	 * laptop" amounts to.
	 */
	threadId?: string;
	/**
	 * Which agent drives it. Defaults to the host's `agent`.
	 *
	 * Per session because `runner.py` stores argv per child: one allocation can
	 * carry a Pi session and a codex one at the same time, so adopting a
	 * codex thread needs no separate host and no second queue wait.
	 */
	agent?: AgentName;
	/**
	 * Pin the new session to this model, as `provider/id` or `provider/id:level`.
	 *
	 * Validated here rather than trusted: an unrunnable pin costs a queued
	 * allocation and a child that dies on startup. Absent means the host default,
	 * and absent is NOT inheritance — a child of a session pinned to one model
	 * follows its host's configured default like any other new session, so
	 * delegating cannot quietly multiply the cost of an expensive pin.
	 */
	model?: string;
	/**
	 * Why this session was started above the host's default effort.
	 *
	 * Kept with the session rather than only in the log, because the question it
	 * answers — "who decided to spend this?" — is asked days later, about a
	 * session someone is looking at.
	 */
	effortReason?: string;
	/** Immutable read-only prefix for a thread adopted from Codex history. */
	history?: CodexHistoryBinding;
}

/**
 * Where the hub's runner cursor should stand once a child says it is open, and
 * whether to ask that child for a backlog.
 *
 * The whole duplication bug lives or dies here, so it is a pure function with a
 * test rather than three branches buried in a message handler:
 *
 *   - a FRESH child numbers its output from 1, so any cursor we were holding
 *     belongs to a process that no longer exists. Keep it and the next reattach
 *     asks for output beyond this child's life and silently gets nothing.
 *   - a RESUMED child continues its numbering, so the gap between our cursor
 *     and its position is exactly what we missed, and exactly what to ask for.
 *   - a resumed child whose cursor we never recorded (a log from before `rseq`)
 *     is the dangerous one: asking from zero makes the runner replay the whole
 *     conversation, which the hub then logs AGAIN under fresh seqs. Every
 *     client redraws answers it has already seen and no client-side cursor can
 *     tell them apart. Adopting the child's position risks a gap in the
 *     backlog; replaying guarantees a corrupted transcript. Take the gap.
 */
export function runnerCursorOnOpen(
	current: { runnerSeq: number; known: boolean },
	child: { resumed: boolean; childSeq: number },
): { runnerSeq: number; attachSince?: number; adopted: boolean } {
	if (!child.resumed) return { runnerSeq: 0, adopted: false };
	if (!current.known) return { runnerSeq: child.childSeq, adopted: true };
	if (child.childSeq > current.runnerSeq) {
		return { runnerSeq: current.runnerSeq, attachSince: current.runnerSeq, adopted: false };
	}
	return { runnerSeq: current.runnerSeq, adopted: false };
}

export class SessionRegistry {
	private hosts = new Map<string, HostEntry>();
	private sessions = new Map<string, SessionLog>();
	/** Everything persisted per session, including fields the log never sees. */
	private metas = new Map<string, PersistedMeta>();
	private listeners = new Set<LogListener>();
	private rosterListeners = new Set<RosterListener>();
	private hostListeners = new Set<RosterListener>();
	private sessionDir: string;
	/** Sessions whose child we believe exists on the runner. */
	private opened = new Set<string>();
	private workflowReload = new Set<string>();
	// A runner emits both closed and exited, from different threads. Drain both
	// before minting credentials or accepting output from a replacement process.
	private closing = new Map<string, { promise: Promise<void>; finish: () => void; closed: boolean; exited: boolean }>();
	private noteClosed(sessionId: string, event: "closed" | "exited"): boolean {
		const closing = this.closing.get(sessionId);
		if (!closing) return false;
		closing[event] = true;
		if (closing.closed && closing.exited) { closing.finish(); this.closing.delete(sessionId); }
		return true;
	}
	private supervisor: NodeJS.Timeout | undefined;
	/** Hosts mid-handover, so the once-a-minute supervisor cannot re-enter. */
	private renewing = new Set<string>();
	/** Consecutive failed renewals per host, and the earliest next attempt. */
	private renewFailures = new Map<string, number>();
	private renewNotBefore = new Map<string, number>();
	/** Host → the allocation we have already announced we are not renewing. */
	private lettingGo = new Map<string, string>();
	/** Host → why its runner is going away on purpose, until a new one says hello. See `allocationEnded`. */
	private releasing = new Map<string, string>();
	/** sessionId → the agent's session file on the cluster, for rehydration. */
	private agentSessionFiles = new Map<string, string>();
	/** sessionId → the model its child last reported. See `observedModel`. */
	private observedModels = new Map<string, string>();
	/** Host defaults for new sessions, chosen from the phone. See model-prefs.ts. */
	private modelPrefs: ModelPrefs;
	/** Commands the hub is waiting on an answer to, keyed by correlation id. */
	private pendingRpc = new Map<string, PendingRpc>();
	private modelCatalogs = new Map<string, Pick<ModelInfo, "models" | "catalog">>();
	private modelExtensions = new Map<string, string>();
	private atomicModelSelection = new Set<string>();
	private modelChanges = new Map<string, Promise<unknown>>();
	private rpcCounter = 0;
	/**
	 * Asked before a session is created: a reason to refuse it, or undefined.
	 * The hub sets it to Pi's sign-in check, so a chat that could never answer
	 * is refused up front rather than failing on its first prompt.
	 */
	startCheck?: (host: string, agent: string) => Promise<string | undefined>;
	/** Control-plane credentials. Empty unless `agent_control.enabled`. */
	readonly controlTokens = new ControlTokens();
	/**
	 * Per-turn stage latencies. Assigned in the constructor rather than here
	 * because it needs `this.log`, which is a parameter property.
	 */
	readonly timings: TurnTimings;

	constructor(
		private config: Config,
		private log: (msg: string) => void,
		readonly sshHosts?: SshHosts,
	) {
		this.timings = new TurnTimings(log);
		this.sessionDir = join(config.stateDir, "sessions");
		mkdirSync(this.sessionDir, { recursive: true, mode: 0o700 });
		this.modelPrefs = new ModelPrefs(
			config.stateDir,
			Object.fromEntries(Object.entries(config.hosts).map(([name, host]) => [name, host.agent])),
		);

		for (const [name, hostConfig] of Object.entries(config.hosts)) {
			const deps = {
				llmProxyPort: config.llm.proxyPort,
				idleTimeoutMinutes: config.supervision.idleTimeoutMinutes,
				llmProxyEnabled: config.llm.proxy,
				stateDir: config.stateDir,
				controlPort: config.agentControl.port,
				controlEnabled: config.agentControl.enabled,
				watchesEnabled: config.watches.enabled,
				log: this.log,
			};
			const runner: HostRunner =
				hostConfig.runner === "local"
					? new LocalRunner(hostConfig, deps, config.stateDir)
					: hostConfig.runner === "login"
						? new LoginRunner(hostConfig, deps)
						: new SlurmRunner(hostConfig, deps);

			const link = new RunnerLink(runner, {
				heartbeatSeconds: config.supervision.heartbeatSeconds,
				log: this.log,
				onMessage: (msg) => this.onRunnerMessage(name, msg),
				onReconnect: () => this.reattachAll(name),
				onLinkState: (up, detail) => this.onLinkState(name, up, detail),
				onStatusChange: () => this.emitHosts(),
				shouldRebuild: () => this.allocationWanted(name),
			});
			this.hosts.set(name, { config: hostConfig, runner, link });
		}

		this.restore();
		this.startSupervisor();
	}

	// ── persistence ───────────────────────────────────────────────────────────

	private metaPath(sessionId: string): string {
		return join(this.sessionDir, `${sessionId}.meta.json`);
	}

	private persistMeta(meta: PersistedMeta): void {
		this.metas.set(meta.sessionId, meta);
		writeFileSync(this.metaPath(meta.sessionId) + ".tmp", `${JSON.stringify(meta, null, 2)}\n`, { mode: 0o600 });
		renameSync(this.metaPath(meta.sessionId) + ".tmp", this.metaPath(meta.sessionId));
	}

	/**
	 * Merge into what is already persisted.
	 *
	 * Never rebuild a meta from `session.meta`: the log only carries the fields
	 * it needs, so spreading it would silently drop the control token and the
	 * cluster-side session file the next restart depends on.
	 */
	private updateMeta(sessionId: string, patch: Partial<PersistedMeta>): void {
		const current = this.metas.get(sessionId);
		if (!current) return;
		this.persistMeta({ ...current, ...patch });
	}

	/**
	 * Reload transcripts left by a previous hub process.
	 *
	 * The agent may still be running on the cluster right now; we do not touch
	 * it. Active sessions come back as `reconnecting` and are re-attached lazily
	 * when opened. Archived sessions remain transcript-only across restarts.
	 */
	private restore(): void {
		let restored = 0;
		for (const file of readdirSync(this.sessionDir)) {
			if (!file.endsWith(".meta.json")) continue;
			try {
				const meta = JSON.parse(readFileSync(join(this.sessionDir, file), "utf8")) as PersistedMeta;
				const hostConfig = this.config.hosts[meta.host];
				if (meta.closed || !hostConfig) continue;
				const log = new SessionLog(this.sessionDir, {
					sessionId: meta.sessionId,
					host: meta.host,
					targetCluster: meta.targetCluster,
					cwd: meta.cwd,
					title: meta.title,
					createdAt: meta.createdAt,
					parentId: meta.parentId,
					rootId: meta.rootId,
					createdBy: meta.createdBy,
					depth: meta.depth,
					agent: meta.agent,
					// Bindings adopted before the rename recorded the pi format as "atom".
					history: meta.history && (meta.history.kind as string) === "atom" ? { ...meta.history, kind: "pi" } : meta.history,
					model: meta.model,
					workflowVersion: meta.workflowVersion,
					task: meta.task,
					pendingPrompt: meta.pendingPrompt,
					pendingOrigin: meta.pendingOrigin,
				});
				log.state = meta.pendingPrompt ? "queued" : meta.archived ? "archived" : "reconnecting";
				log.detail = meta.archived ? "history only" : "hub restarted";
				// Sessions created before names existed are the ones most in need
				// of them — a list of `lab ~/` rows identifies nothing. The prompt
				// is already in the transcript, so recover it rather than leaving
				// old sessions permanently anonymous.
				if (!log.meta.title) {
					const first = log.firstUserPrompt();
					if (first) {
						log.meta.title = titleFromPrompt(first);
						meta.title = log.meta.title;
						this.persistMeta(meta);
					}
				}
				this.sessions.set(meta.sessionId, log);
				this.metas.set(meta.sessionId, meta);
				// Which agents carry the workflow extension is a capability, not a
				// name: `pi`, and every Pi-family build declared under its own name,
				// take the delegation prompt, and codex takes none. Keyed on the
				// name instead, a rename of the built-in would quietly stop
				// reloading a stale extension for every session on it.
				const runsWorkflow = (meta.agent ? hostConfig.agentDefs[meta.agent]?.systemPromptArgs.length : 0) ?? 0;
				if (meta.agentSessionFile && runsWorkflow > 0 && meta.workflowVersion !== "2026-09-17.1" && !meta.archived) this.workflowReload.add(meta.sessionId);
				// The child on the cluster is still holding this token. Honour it,
				// or the first tool call after a hub restart is a 401 the agent
				// cannot explain.
				if (meta.controlToken && !meta.archived) this.controlTokens.adopt(meta.sessionId, meta.controlToken, meta.depth ?? 0);
				if (meta.agentSessionFile) this.agentSessionFiles.set(meta.sessionId, meta.agentSessionFile);
				if (meta.observedModel) this.observedModels.set(meta.sessionId, meta.observedModel);
				restored++;
			} catch (err) {
				this.log(`[registry] could not restore ${file}: ${(err as Error).message}`);
			}
		}
		if (restored) this.log(`[registry] restored ${restored} session(s) from disk`);
	}

	// ── listeners ─────────────────────────────────────────────────────────────

	subscribe(listener: LogListener): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	/** Told when a session appears, disappears, changes state or is renamed. */
	subscribeRoster(listener: RosterListener): () => void {
		this.rosterListeners.add(listener);
		return () => this.rosterListeners.delete(listener);
	}

	subscribeHosts(listener: RosterListener): () => void {
		this.hostListeners.add(listener);
		return () => this.hostListeners.delete(listener);
	}

	private emitHosts(): void {
		for (const listener of this.hostListeners) {
			try { listener(); } catch (err) {
				this.log(`[registry] host listener threw: ${(err as Error).message}`);
			}
		}
	}

	private emitRoster(): void {
		this.emitHosts();
		for (const l of this.rosterListeners) {
			try {
				l();
			} catch (err) {
				this.log(`[registry] roster listener threw: ${(err as Error).message}`);
			}
		}
	}

	private emit(sessionId: string, message: LoggedMessage): void {
		for (const l of this.listeners) {
			try {
				l(sessionId, message);
			} catch (err) {
				this.log(`[registry] listener threw: ${(err as Error).message}`);
			}
		}
	}

	private status(session: SessionLog, state: SessionState, detail?: string): void {
		if (session.state === state && session.detail === detail) return;
		const entry = session.append({ type: "status", sessionId: session.meta.sessionId, state, detail });
		this.emit(session.meta.sessionId, entry);
		// The list shows state, and this is guarded on an actual change, so the
		// roster push here is bounded by real transitions rather than by traffic.
		this.emitRoster();
	}

	/** A child that cannot run becomes durable History, never restart churn. */
	private dead(session: SessionLog, detail: string): void {
		this.interruptedTurns.delete(session.meta.sessionId);
		this.streaming.delete(session.meta.sessionId);
		this.awaitingTurn.delete(session.meta.sessionId);
		this.forgetAgentWork(session.meta.sessionId);
		if (session.meta.task && ["running", "waiting", "queued"].includes(session.meta.task.status)) this.setTask(session.meta.sessionId, { status: "failed", summary: detail, turnEnded: true });
		this.status(session, "dead", detail);
		this.updateMeta(session.meta.sessionId, { archived: true });
		this.controlTokens.revoke(session.meta.sessionId);
	}

	/**
	 * Name a session after the first thing it was asked to do, once.
	 *
	 * Only when it has no name yet: an agent-created session is named by its
	 * parent at `session_start`, and a user who renames one later must not have
	 * it silently reverted by their next message.
	 */
	private nameFromFirstPrompt(session: SessionLog, prompt: string): void {
		if (session.meta.title) return;
		const title = titleFromPrompt(prompt);
		if (!title) return;
		session.meta.title = title;
		this.updateMeta(session.meta.sessionId, { title });
	}

	private reporterFor(session: SessionLog): StatusReporter {
		return (state, detail) => this.status(session, state, detail);
	}

	// ── public API ────────────────────────────────────────────────────────────

	hostNames(): string[] {
		return [...this.hosts.keys()];
	}

	/**
	 * Hosts whose agent history the hub can list.
	 *
	 * Two conditions, both real: the host must run an agent that declares a
	 * readable history, and it must be reachable over ssh — the reader script
	 * runs on the far side, so `runner = "local"` has no far side to run it on.
	 */
	/**
	 * What the phone is told at auth: the hosts, and which of them offer history.
	 *
	 * One method rather than three calls, so the three answers cannot disagree —
	 * a host listed in `historyHosts` with no entry in `historyAgents` would give
	 * the tab a "new session" button that names no agent.
	 */
	/**
	 * What the phone's "active tunnels" panel draws.
	 *
	 * Deliberately built from `hostActivity` — the same numbers the hold decision
	 * uses — so the panel cannot drift from the policy it is describing. A host
	 * with no allocation still appears: "not connected" is a real, chosen state
	 * here, not an error, and hiding it would make an idle cluster look absent.
	 */
	hostStatuses(): HostStatus[] {
		return [...this.hosts.entries()].map(([name, entry]) => {
			const activity = this.hostActivity(name);
			const connected = entry.link.connected;
			return {
				name,
				runner: entry.config.runner,
				connected,
				sessions: activity.liveSessions,
				busy: activity.busySessions,
				lastActivity: activity.lastActivity,
				allocationState: entry.config.runner === "slurm" ? entry.link.allocationState : undefined,
				lastSeenAt: entry.link.lastSeenAt || undefined,
				...(entry.link.node ? { node: entry.link.node } : {}),
				...(entry.link.jobId ? { jobId: entry.link.jobId } : {}),
				...(entry.link.expiresAt ? { expiresAt: entry.link.expiresAt } : {}),
			};
		});
	}

	sshAgentHosts(): Array<{ host: string; agent: string }> {
		return [...this.hosts.entries()].flatMap(([host, entry]) => entry.config.runner === "local"
			? startableAgents(entry.config).filter(def => (def.sshTargets ?? def.name === "pi") && def.systemPromptArgs.length > 0).map(def => ({ host, agent: def.name }))
			: []);
	}

	hostRoster() {
		const historyHosts = this.historyHostNames();
		const historyAgents: Record<string, string> = {};
		const historySources: Array<{ host: string; agent: AgentName }> = [];
		const hostAgents: Record<string, string[]> = {};
		const defaultAgents: Record<string, string> = {};
		for (const [host, entry] of this.hosts) {
			const startable = startableAgents(entry.config);
			// An agent that can drive SSH targets is normally the hub's own Pi, and a
			// global declaration of it is inherited by every host, where nothing is
			// installed at that path. A remote host offers it only as its own default
			// — which is also how the built-in Pi reaches a cluster that runs it.
			const offered = startable.filter(def => entry.config.runner === "local" || def.name === entry.config.agent || !(def.sshTargets ?? def.name === "pi"));
			hostAgents[host] = offered.map(def => def.name).sort();
			// A default that is not installed would be preselected, then refused.
			defaultAgents[host] = startable.some(def => def.name === entry.config.agent) ? entry.config.agent : hostAgents[host][0] ?? entry.config.agent;
			if (entry.config.runner !== "local") {
				for (const def of offered) {
					if (def.history && def.historyPath) historySources.push({ host, agent: def.name });
				}
			}
		}
		for (const host of historyHosts) {
			const name = this.historyAgentName(host);
			if (name) historyAgents[host] = name;
		}
		return { hosts: this.hostNames(), historyHosts, historyAgents, historySources, hostAgents, defaultAgents,
			...(this.sshHosts ? { sshTargets: this.sshHosts.list(), sshAgentHosts: this.sshAgentHosts(), hostSetup: true } : {}) };
	}

	/** The agent whose own history the phone's history tab reads, on this host. */
	historyAgentName(host: string): AgentName | undefined {
		return historyAgent(this.hosts.get(host))?.name;
	}

	historyHostNames(): string[] {
		return [...this.hosts.entries()]
			.filter(([, entry]) => entry.config.runner !== "local" && historyAgent(entry) !== undefined)
			.map(([name]) => name);
	}

	list(): SessionSummary[] {
		return [...this.sessions.values()]
			.map((session) => {
				const rawSummary = session.summary();
				// Old pins remain on disk so this policy change is reversible, but
				// must not flash in the client before its model-details request lands.
				const summary = rawSummary.model && isUnsupportedChatGptCodexModel(rawSummary.model)
					? { ...rawSummary, model: undefined }
					: rawSummary;
				const sessionId = session.meta.sessionId;
				const runtimeSummary = {
					...summary,
					busy: this.isBusy(sessionId),
					completedSeq: this.metas.get(sessionId)?.completedSeq,
				};
				const threadId = this.agentSessionFiles.get(sessionId);
				const def = agentDef(this.hosts.get(session.meta.host), session.meta.agent);
				const observedModel = this.observedModels.get(sessionId);
				const withModel = observedModel ? { ...runtimeSummary, observedModel } : runtimeSummary;
				return def?.history === "codex" && threadId ? { ...withModel, codexThreadId: threadId } : withModel;
			})
			.sort((a, b) => b.lastActivity - a.lastActivity);
	}

	get(sessionId: string): SessionLog | undefined {
		return this.sessions.get(sessionId);
	}

	/**
	 * A session and every live session started beneath it, itself included.
	 *
	 * This is the unit of authority for the control plane: a token may read its
	 * own subtree and nothing else. Walking `parentId` downwards rather than
	 * trusting `rootId` keeps the answer right for a tree whose root was created
	 * before lineage was recorded at all.
	 */
	subtree(sessionId: string): SessionLog[] {
		const root = this.sessions.get(sessionId);
		if (!root) return [];
		const out = [root];
		const seen = new Set([sessionId]);
		for (let i = 0; i < out.length; i++) {
			const parentId = out[i]?.meta.sessionId;
			for (const candidate of this.sessions.values()) {
				const id = candidate.meta.sessionId;
				if (candidate.meta.parentId !== parentId || seen.has(id)) continue;
				seen.add(id);
				out.push(candidate);
			}
		}
		return out;
	}

	/** Live sessions this one started directly. The quota counts these. */
	children(sessionId: string): SessionLog[] {
		return [...this.sessions.values()].filter(
			(s) => s.meta.parentId === sessionId && s.state !== "archived" && s.state !== "dead",
		);
	}

	/** Live sessions an agent started, anywhere. The hub-wide quota counts these. */
	agentCreated(): SessionLog[] {
		return [...this.sessions.values()].filter(
			(s) => s.meta.createdBy === "agent" && s.state !== "archived" && s.state !== "dead",
		);
	}

	/** Mid-turn, per agent_start/agent_end. What the phone renders as busy. */
	isStreaming(sessionId: string): boolean {
		return this.streaming.has(sessionId);
	}

	/**
	 * True while a turn is in flight, INCLUDING one whose prompt has been sent
	 * but whose first event has not come back yet.
	 *
	 * `streaming` alone would say "idle" in that window, and a caller polling
	 * right after `session_start` would conclude the child had already answered.
	 *
	 * Also true after `agent_end` while the agent keeps working outside a turn —
	 * compacting its context, or retrying and draining queues until it settles.
	 * A wake-up sent in that window is not a new turn: it lands in the middle of
	 * the compaction and waits there, silently, for as long as it takes.
	 */
	isBusy(sessionId: string): boolean {
		return (
			this.streaming.has(sessionId) ||
			this.awaitingTurn.has(sessionId) ||
			this.interruptedTurns.has(sessionId) ||
			this.compacting.has(sessionId) ||
			this.settling.has(sessionId)
		);
	}

	/**
	 * Ask a child that just ended a turn whether it is really idle.
	 *
	 * `get_state` handling records a compaction still in progress on its own. Only
	 * an answer that says a run is still open (Pi between `agent_end` and
	 * `agent_settled`) keeps the session busy; an agent that does not report
	 * `isStreaming`, or cannot answer at all, is never held.
	 */
	private async confirmSettled(sessionId: string): Promise<void> {
		try {
			const state = await this.rpc(sessionId, { type: "get_state" });
			if ((state.data as { isStreaming?: boolean } | undefined)?.isStreaming === true) return;
		} catch {
			// Unanswered: settle below.
		}
		if (this.settling.delete(sessionId)) {
			this.emitRoster();
			this.wakePromptWaiters(sessionId);
		}
	}

	/** The agent is gone: nothing it was doing between turns is still happening. */
	private forgetAgentWork(sessionId: string): void {
		this.compacting.delete(sessionId);
		this.settling.delete(sessionId);
		this.wakePromptWaiters(sessionId);
	}

	private wakePromptWaiters(sessionId: string): void {
		const waiters = this.promptWaiters.get(sessionId);
		if (!waiters) return;
		this.promptWaiters.delete(sessionId);
		for (const wake of waiters) wake();
	}

	/**
	 * Hold a prompt while the agent is busy outside a turn.
	 *
	 * Inside a turn a prompt steers. Outside one — compacting after `agent_end`,
	 * or compacting before the previous prompt's turn has begun — the agent takes
	 * it as a new turn, checks for compaction again before the running one has
	 * saved, and starts a second compaction over the same history: both run to
	 * the end and the loser crashes. Held, the prompt goes as soon as the
	 * compaction ends, or steers the turn that follows it.
	 */
	private async untilPromptable(sessionId: string): Promise<void> {
		const deadline = Date.now() + COMPACTION_HOLD_MS;
		let told = false;
		while (!this.streaming.has(sessionId) && (this.compacting.has(sessionId) || this.settling.has(sessionId))) {
			if (!this.opened.has(sessionId)) throw new Error("the agent stopped before it could take the message");
			const remaining = deadline - Date.now();
			if (remaining <= 0) throw new Error("the agent is still compacting its context; send the message again when it finishes");
			if (!told && this.compacting.has(sessionId)) {
				told = true;
				this.noticeEvent(sessionId, "The agent is compacting its context; this message will be sent when it finishes.", "info");
			}
			await new Promise<void>((resolve) => {
				let waiters = this.promptWaiters.get(sessionId);
				if (!waiters) this.promptWaiters.set(sessionId, (waiters = new Set()));
				const timer = setTimeout(() => {
					this.promptWaiters.get(sessionId)?.delete(wake);
					resolve();
				}, Math.min(remaining, 5_000));
				timer.unref?.();
				const wake = () => {
					clearTimeout(timer);
					resolve();
				};
				waiters.add(wake);
			});
		}
	}

	// ── models ────────────────────────────────────────────────────────────────

	/**
	 * What a child spawned for this session right now would run on.
	 *
	 * Resolved at SPAWN rather than at create, unlike `agent`. The two differ
	 * because the consequences differ: a session respawned as a different agent
	 * loses its thread, whereas one respawned on a different model keeps its
	 * whole conversation and simply continues on the new model. So an unpinned
	 * session is allowed to follow the host default when that changes, which is
	 * what makes "use this for new sessions" mean anything.
	 */
	private resolveModel(session: SessionLog): string | undefined {
		const pinned = session.meta.model;
		if (typeof pinned === "string" && pinned.length > 0 && !isUnsupportedChatGptCodexModel(pinned)) return pinned;
		// A delegated child still follows the host default rather than being
		// pinned to it — but the delegation effort policy applies to it, because
		// the commonest delegation of all names no model at all. Without this,
		// `[agent_control] delegation_effort` would govern every call except the
		// one an agent makes most often.
		return session.meta.createdBy === "agent"
			? this.delegationPin(session.meta.host, session.meta.agent)
			: this.hostModel(session.meta.host, session.meta.agent);
	}

	/**
	 * The host default as a delegated child should run it.
	 *
	 * `delegation_effort` wins over the effort written into the host default,
	 * which is what makes it a way to bound what delegation costs without
	 * touching the sessions the user drives themselves. With the knob unset this
	 * is the host default unchanged, because `defaultEffort` falls back to its
	 * level; with no evidence of any reasoning levels it is left alone entirely.
	 */
	private delegationPin(host: string, agentName: AgentName | undefined): string | undefined {
		const base = this.hostModel(host, agentName);
		const ref = base ? splitModel(base) : undefined;
		if (!base || !ref) return base;
		const levels = this.knownModels(host, agentName).find((option) => option.id === joinModel(ref))?.reasoningLevels;
		return withLevel(base, this.defaultEffort(host, agentName, levels) ?? ref.thinking);
	}

	/**
	 * What a NEW session on this host would run on, before it exists.
	 *
	 * The same chain as `resolveModel` minus the session's own pin, so the two
	 * cannot drift. Split out because two callers need it without a session to
	 * hand: `session_start` applying an `effort` to the host default, and
	 * `models_list` telling an agent what it gets for free.
	 */
	hostModel(host: string, agentName?: AgentName): string | undefined {
		const entry = this.hosts.get(host);
		const agent = agentName ?? entry?.config.agent ?? DEFAULT_AGENT;
		const def = agentDef(entry, agent);
		const candidates = [
			this.modelPrefs.forHost(host, agent),
			def?.model,
			agent === entry?.config.agent ? entry.config.model : undefined,
			// [llm] model is the deployment-wide fallback. It applies only to an
			// agent with no default of its own, so naming a model there cannot
			// quietly retarget an agent that came with one.
			def?.model === undefined ? this.config.llm.model : undefined,
		];
		return candidates.find((model): model is string =>
			typeof model === "string" && model.length > 0 && !isUnsupportedChatGptCodexModel(model));
	}

	/**
	 * The effort a model gets here when nobody names one.
	 *
	 * Not the model's own default, which is the whole point. Astra's default is
	 * xhigh, so `session_start({ model: "openai-codex/gpt-6-astra" })` used to
	 * buy the most expensive setting on the hub without one line anywhere saying
	 * it had been chosen — and the parent that did it could not even see it
	 * afterwards, because the pin it got back was the bare string it sent.
	 *
	 * The ladder, in order: `[agent_control] delegation_effort`, the effort on
	 * the host's own configured model, then `medium`. Whatever comes out is
	 * rounded to something this model actually offers, downwards.
	 */
	defaultEffort(host: string, agentName: AgentName | undefined, levels?: ReasoningLevel[]): ReasoningLevel | undefined {
		const entry = this.hosts.get(host);
		// Only ever filled against levels something has actually claimed: the
		// model's own list, or the agent definition's. An agent that has never
		// said it has reasoning levels must not be handed one — a pin carrying a
		// level it cannot confirm fails model verification at spawn, and the
		// child dies holding an allocation. Silence here leaves the pin bare,
		// which is what it did before any of this existed.
		const supported = levels?.length ? levels : agentDef(entry, agentName ?? entry?.config.agent)?.reasoningLevels;
		if (!supported?.length) return undefined;
		const configured = this.config.agentControl.delegationEffort
			?? splitModel(this.hostModel(host, agentName) ?? "")?.thinking
			?? "medium";
		return nearestLevel(configured, supported);
	}

	/**
	 * Configured choices, for an agent that cannot enumerate its own.
	 *
	 * Configured `models` fill gaps when discovery is unavailable; any
	 * declared agent in the same position lists its own the same way. Merged
	 * BEHIND whatever the agent reports, never over it.
	 */
	/**
	 * Every model this hub has reason to believe `host`+`agent` can run.
	 *
	 * The configured list alone is not enough. An agent release generates its
	 * catalogue at build time: one that stopped at gpt-5.5 was missing the 5.6
	 * family the backend already served, and `set_model` refused pairs it could
	 * not look up. Anything a live session has since reported is therefore folded in.
	 *
	 * Cached catalogues are keyed by cwd as well as host and agent, but a model
	 * list is a property of the binary, not the directory it was started in — so
	 * every entry for this host and agent counts. Without that, delegating into a
	 * new working directory would be a cache miss and a spurious refusal.
	 */
	private knownModels(host: string, agentName: AgentName | undefined): ModelOption[] {
		const out = new Map<string, ModelOption>();
		for (const option of this.configuredModelOptions(host, agentName)) out.set(option.id, option);
		for (const [key, cached] of this.modelCatalogs) {
			let cachedHost: string;
			let cachedAgent: string;
			try {
				[cachedHost, cachedAgent] = JSON.parse(key) as [string, string, string];
			} catch {
				continue;
			}
			if (cachedHost !== host || cachedAgent !== agentName) continue;
			for (const option of cached.models) out.set(option.id, option);
		}
		return [...out.values()];
	}

	/**
	 * Validate a model asked for BEFORE the session exists, and normalise it.
	 *
	 * `setModel` cannot serve this: it negotiates over RPC with a running agent,
	 * and there is nothing running yet. Here the pin is only ever a `--model`
	 * argument to the spawn, so the work is checking that the pair is one the
	 * host can actually run and handing back the canonical string.
	 *
	 * Refusing here rather than at spawn is the point. A model the host cannot
	 * run produces a child that dies on startup — an allocation queued, spent and
	 * lost — where this produces one sentence naming what it could have asked for.
	 */
	private resolvePin(host: string, agentName: AgentName | undefined, wanted: string): string {
		const requested = wanted.trim();
		if (!requested) throw new Error("model is empty — omit it to use the host default");
		if (isUnsupportedChatGptCodexModel(requested)) {
			throw new Error(`"${requested}" is retired for Codex with ChatGPT sign-in`);
		}
		const options = this.knownModels(host, agentName);
		const match = matchModel(requested, options);
		if (match === "ambiguous") throw new Error(`more than one provider offers "${requested}" — name it as provider/id`);
		const ref = splitModel(requested) ?? (match && splitModel(match.id));
		// Discovery is an in-memory cache and starts empty after a hub restart.
		// A qualified selection is checked against the running agent before any
		// prompt is delivered; an empty cache is not evidence it is unsupported.
		if (options.length === 0 && ref) {
			const blind = ref.thinking ?? this.defaultEffort(host, agentName);
			return joinModel(ref) + (blind ? `:${blind}` : "");
		}
		if (!ref || !match) {
			const known = options.map((option) => option.id).sort().join(", ");
			throw new Error(
				`"${requested}" is not a model ${agentName ?? "the agent"} runs on ${host}` +
					(known ? ` — it runs: ${known}` : " — this hub knows of none for that host"),
			);
		}
		const levels = match.reasoningLevels;
		if (ref.thinking && levels && !levels.includes(ref.thinking)) {
			throw new Error(`${match.name} does not support reasoning level "${ref.thinking}" — it supports: ${levels.join(", ")}`);
		}
		// An unqualified pin is not a preference for the model's own default, it
		// is silence — and silence must not resolve to the top rung. Filling it
		// here also makes the stored pin canonical, so a session respawned after a
		// walltime handover comes back at the effort it was running at rather than
		// re-inheriting the agent's default.
		const level = ref.thinking ?? this.defaultEffort(host, agentName, levels);
		return joinModel(ref) + (level ? `:${level}` : "");
	}

	/**
	 * What `host` can be delegated to — the phone's picker, for an agent.
	 *
	 * `rank` comes from the order of the configured `models` list, which is the
	 * only ranking here a person actually wrote down. Everything else is
	 * reported as the agent gave it, including the absence of a price.
	 */
	modelMenu(host: string, agentName?: AgentName): { host: string; agent?: AgentName; default?: string; defaultEffort?: ReasoningLevel; models: DelegationModel[]; detail?: string } {
		const entry = this.hosts.get(host);
		const agent = agentName ?? entry?.config.agent;
		const options = this.knownModels(host, agent);
		const ladder = this.configuredModelOptions(host, agent).map((option) => option.id);
		const hostDefault = this.hostModel(host, agent);
		const defaultId = hostDefault && joinModel(splitModel(hostDefault) ?? { provider: "", modelId: hostDefault });
		const models = options.map((option): DelegationModel => {
			const rank = ladder.indexOf(option.id);
			return {
				id: option.id,
				name: option.name,
				...(option.reasoningLevels?.length
					? { efforts: [...option.reasoningLevels].sort((a, b) => levelRank(a) - levelRank(b)) }
					: {}),
				...(rank >= 0 ? { rank: rank + 1 } : {}),
				...(option.contextWindow ? { contextWindow: option.contextWindow } : {}),
				...(option.cost ? { cost: option.cost } : {}),
				...(option.id === defaultId ? { isDefault: true } : {}),
			};
		});
		const defaultLevels = options.find((option) => option.id === defaultId)?.reasoningLevels;
		return {
			host,
			agent,
			// The same call a delegated child's spawn makes, so the menu cannot
			// promise one thing and the spawn do another.
			default: this.delegationPin(host, agent),
			defaultEffort: this.defaultEffort(host, agent, defaultLevels) ?? splitModel(hostDefault ?? "")?.thinking,
			models,
			detail: models.length === 0
				? "No model list yet for this host — the hub learns them from a live session, so name one you know or omit model to take the host default."
				: undefined,
		};
	}

	private configuredModelOptions(host: string, agentName: AgentName | undefined): ModelOption[] {
		const entry = this.hosts.get(host);
		const def = agentDef(entry, agentName);
		if (!def) return [];
		const configured = [def.model, ...(def.models ?? [])].filter(
			(value): value is string => typeof value === "string" && value.length > 0,
		);
		const seen = new Set<string>();
		const out: ModelOption[] = [];
		for (const value of configured) {
			const ref = splitModel(value);
			if (!ref) continue;
			const id = joinModel(ref);
			if (isUnsupportedChatGptCodexModel(id)) continue;
			if (seen.has(id)) continue;
			seen.add(id);
			out.push({
				id,
				name: friendlyModelName(ref.modelId),
				provider: ref.provider,
				reasoning: def.reasoningLevels !== undefined,
				reasoningLevels: def.reasoningLevels?.filter((level) => level !== "max" && level !== "ultra"),
			});
		}
		return out;
	}

	/**
	 * Everything the phone needs to draw a model picker for one session.
	 *
	 * An agent that answers `get_available_models` supplies the list. One that
	 * cannot list models falls back to the `models` its
	 * definition declares, which is also what makes the picker useful before the
	 * first prompt and while an archived transcript is dormant.
	 */
	async models(sessionId: string, refresh = false): Promise<ModelInfo> {
		const session = this.mustGet(sessionId);
		const entry = this.hosts.get(session.meta.host);
		const agent = session.meta.agent ?? entry?.config.agent;
		const def = agentDef(entry, agent);
		const configuredModels = this.configuredModelOptions(session.meta.host, session.meta.agent);
		const cacheKey = JSON.stringify([session.meta.host, agent, session.meta.cwd]);
		const cached = this.modelCatalogs.get(cacheKey);
		const pinned = session.meta.model && !isUnsupportedChatGptCodexModel(session.meta.model)
			? session.meta.model
			: undefined;
		const hostDefault = [this.modelPrefs.forHost(session.meta.host, agent), def?.model]
			.find((model): model is string =>
				typeof model === "string" && model.length > 0 && !isUnsupportedChatGptCodexModel(model));
		const info: ModelInfo = {
			sessionId,
			models: cached?.models ?? configuredModels,
			catalog: cached?.catalog ? { ...cached.catalog, stale: true, source: "cache" } : { source: "configured", stale: true },
			available: (cached?.models ?? configuredModels).length > 0,
			reasoningLevels: [],
			pinned,
			hostDefault,
			resolved: this.resolveModel(session),
		};
		const initialRef = splitModel(info.pinned ?? info.resolved ?? "");
		const initialOption = info.models.find((m) => m.id === (initialRef && joinModel(initialRef)));
		info.reasoningLevels = initialOption?.reasoningLevels ?? [];
		info.defaultReasoning = initialOption?.defaultReasoning;
		info.reasoningDescriptions = initialOption?.reasoningDescriptions;
		if (isReasoningLevel(initialRef?.thinking)) info.reasoning = initialRef.thinking;
		if (!this.opened.has(sessionId)) {
			info.detail = "the agent is not running; this choice applies when the session resumes";
			return info;
		}
		try {
			const discovered = await this.readModelCatalog(sessionId, refresh);
			info.models = discovered.models;
			info.catalog = discovered.catalog;
			if (configuredModels.length) {
				const byId = new Map(info.models.map((model) => [model.id, model]));
				for (const model of configuredModels) if (!byId.has(model.id)) byId.set(model.id, model);
				info.models = [...byId.values()];
			}
			info.available = info.models.length > 0;
			if (info.models.length) this.modelCatalogs.set(cacheKey, { models: info.models, catalog: info.catalog });
			if (info.catalog?.detail) info.detail = info.catalog.detail;
			if (!info.available) info.detail = "this agent does not list its models — type one instead";
		} catch (err) {
			info.detail = (err as Error).message;
		}
		// Best effort, and last: knowing what it is on now is worth having, but
		// not at the price of failing the whole call when the list did arrive.
		let currentOption: ModelOption | undefined;
		try {
			const state = await this.rpc(sessionId, { type: "get_state" });
			const data = state.data as { model?: unknown; thinkingLevel?: unknown; atomicModelSelection?: boolean; activeModel?: string; activeThinkingLevel?: unknown } | undefined;
			if (data?.atomicModelSelection) this.atomicModelSelection.add(sessionId);
			currentOption = toModelOption(data?.model);
			if (currentOption) info.current = currentOption.id;
			if (isReasoningLevel(data?.thinkingLevel)) info.reasoning = data.thinkingLevel;
			info.appliesNextTurn = this.isBusy(sessionId);
			if (data?.activeModel) info.activeCurrent = `openai/${data.activeModel}`;
			if (isReasoningLevel(data?.activeThinkingLevel)) info.activeReasoning = data.activeThinkingLevel;
		} catch {
			// Leave `current` absent; the phone falls back to showing the pin.
		}
		const selectedRef = splitModel(info.current ?? info.pinned ?? info.resolved ?? "");
		const selectedId = selectedRef ? joinModel(selectedRef) : undefined;
		const selectedOption = info.models.find((model) => model.id === selectedId) ?? currentOption;
		info.reasoningLevels = selectedOption?.reasoningLevels ?? [];
		info.defaultReasoning = selectedOption?.defaultReasoning;
		info.reasoningDescriptions = selectedOption?.reasoningDescriptions;
		if (!info.reasoning && isReasoningLevel(selectedRef?.thinking)) info.reasoning = selectedRef.thinking;
		const warning = this.proxyWarning(info.current ?? info.resolved);
		if (warning) info.detail = info.detail ? `${info.detail}. ${warning}` : warning;
		return info;
	}

	/**
	 * The one way a model switch can quietly stop working.
	 *
	 * `cluster/llm-proxy-extension.js` overrides exactly one provider — the one
	 * in `[llm] provider` — so with the proxy on, a model from any OTHER provider
	 * goes out from the compute node directly, on whatever credentials happen to
	 * be there. That is a legitimate setup and not something to refuse; it is
	 * also invisible until a turn fails with an auth error nobody can place.
	 */
	private proxyWarning(model: string | undefined): string | undefined {
		if (!this.config.llm.proxy || !model) return undefined;
		const ref = splitModel(model);
		if (!ref || ref.provider === this.config.llm.provider) return undefined;
		return `the hub's key is for ${this.config.llm.provider}, so ${ref.provider} traffic must be credentialed on the cluster itself`;
	}

	/** Verify the command is an extension before sending a slash-command request. */
	private async readModelCatalog(sessionId: string, refresh: boolean): Promise<Pick<ModelInfo, "models" | "catalog">> {
		const session = this.mustGet(sessionId);
		const def = agentDef(this.hosts.get(session.meta.host), session.meta.agent);
		this.modelExtensions.delete(sessionId);
		if (def?.modelCatalogCommand) {
			try {
				const response = await this.rpc(sessionId, { type: "get_commands" }, 1500);
				const commands = (response.data as { commands?: Array<{ name?: string; source?: string }> })?.commands;
				if (commands?.some((command) => command.name === def.modelCatalogCommand && command.source === "extension")) {
					this.modelExtensions.set(sessionId, def.modelCatalogCommand);
				}
			} catch { /* Older agents keep their native registry path. */ }
		}
		const extension = this.modelExtensions.get(sessionId);
		const res = await this.rpc(sessionId, extension
			? { type: "get_available_models", extensionCommand: extension, action: "list", refresh }
			: { type: "get_available_models", refresh });
		if (res.success === false) throw new Error(String(res.error ?? "Model discovery failed"));
		const data = res.data as { models?: unknown; catalog?: ModelInfo["catalog"]; atomicModelSelection?: boolean } | undefined;
		if (data?.atomicModelSelection) this.atomicModelSelection.add(sessionId);
		if (!Array.isArray(data?.models)) throw new Error("The agent returned an invalid model catalog");
		const models = data.models.map(toModelOption).filter((m): m is ModelOption => !!m && !isUnsupportedChatGptCodexModel(m.id));
		if (def?.reasoningLevels) for (const model of models) {
			model.reasoningLevels = model.reasoningLevels?.filter((level) => def.reasoningLevels!.includes(level));
			if (model.defaultReasoning && !model.reasoningLevels?.includes(model.defaultReasoning)) model.defaultReasoning = undefined;
		}
		return { models, catalog: data.catalog ?? { source: "registry", stale: false } };
	}

	setModel(sessionId: string, model: string, forNewSessions = false): Promise<ModelInfo> {
		return this.serializeModelChange(sessionId, () => this.changeModelSelection(sessionId, model, undefined, forNewSessions));
	}

	setReasoning(sessionId: string, level: ReasoningLevel | "default", forNewSessions = false): Promise<ModelInfo> {
		if (level !== "default" && !isReasoningLevel(level)) return Promise.reject(new Error(`unknown reasoning level "${String(level)}"`));
		return this.serializeModelChange(sessionId, () => this.changeModelSelection(sessionId, undefined, level, forNewSessions));
	}

	private serializeModelChange(sessionId: string, change: () => Promise<ModelInfo>): Promise<ModelInfo> {
		const result = (this.modelChanges.get(sessionId) ?? Promise.resolve()).catch(() => {}).then(change);
		this.modelChanges.set(sessionId, result);
		void result.finally(() => { if (this.modelChanges.get(sessionId) === result) this.modelChanges.delete(sessionId); }).catch(() => {});
		return result;
	}

	/** Persist the confirmed pair; serialize device races and undo partial legacy switches. */
	private async changeModelSelection(sessionId: string, wanted: string | undefined, effort: ReasoningLevel | "default" | undefined, forNewSessions: boolean): Promise<ModelInfo> {
		const session = this.mustGet(sessionId);
		const before = await this.models(sessionId);
		const previousId = before.current ?? before.pinned ?? before.resolved;
		const requested = wanted?.trim() ?? previousId ?? "";
		if (!requested) throw new Error("Choose a model before setting reasoning");
		const match = matchModel(requested, before.models);
		if (match === "ambiguous") throw new Error(`more than one provider offers "${requested}" — name it as provider/id`);
		if (isUnsupportedChatGptCodexModel(requested)) throw new Error("This model is retired for Codex with ChatGPT sign-in");
		const ref = splitModel(requested) ?? (match && splitModel(match.id));
		if (!ref) throw new Error(`"${requested}" is not one of this agent's models — name it as provider/id`);
		const option = match || undefined;
		const levels = option?.reasoningLevels;
		const explicit = effort ?? ref.thinking;
		let level = explicit === "default" ? option?.defaultReasoning : explicit ?? before.reasoning;
		if (explicit === "default" && !level) throw new Error("The agent has not advertised a default effort for this model");
		if (level && levels && !levels.includes(level)) {
			if (explicit) throw new Error(`${option?.name ?? ref.modelId} does not support reasoning level "${level}"`);
			level = option?.defaultReasoning ?? (levels.includes("medium") ? "medium" : levels[0]);
		}
		if (!level) level = option?.defaultReasoning;
		let pin = joinModel(ref) + (level ? `:${level}` : "");
		if (this.opened.has(sessionId)) {
			const extension = this.modelExtensions.get(sessionId);
			const checked = async (command: Record<string, unknown>) => {
				const response = await this.rpc(sessionId, command);
				if (response.success === false) throw new Error(String(response.error ?? "The agent refused the selection"));
				return response;
			};
			let changed = false;
			try {
				if (extension || this.atomicModelSelection.has(sessionId)) {
					await checked({ type: "set_model", ...(extension ? { extensionCommand: extension, action: "select" } : {}), provider: ref.provider, modelId: ref.modelId, reasoning: level });
					changed = true;
				} else {
					if (wanted !== undefined) {
						await checked({ type: "set_model", provider: ref.provider, modelId: ref.modelId });
						changed = true;
					}
					if (level) { await checked({ type: "set_thinking_level", level }); changed = true; }
				}
				const response = await checked({ type: "get_state" });
				const state = response.data as { model?: unknown; thinkingLevel?: unknown };
				const actual = toModelOption(state?.model);
				if (actual?.id !== joinModel(ref) || (level && state?.thinkingLevel !== level)) {
					throw new Error("The agent did not confirm the requested model and reasoning effort");
				}
				pin = actual.id + (isReasoningLevel(state.thinkingLevel) ? `:${state.thinkingLevel}` : "");
			} catch (error) {
				const previous = previousId && splitModel(previousId);
				if (changed && previous) {
					try {
						await checked({ type: "set_model", ...(extension ? { extensionCommand: extension, action: "select" } : {}), provider: previous.provider, modelId: previous.modelId, reasoning: before.reasoning });
						if (!extension && before.reasoning) await checked({ type: "set_thinking_level", level: before.reasoning });
					} catch {
						throw new Error(`${(error as Error).message}. Restoring the previous selection failed; refresh to check the agent's current settings.`);
					}
				}
				throw error;
			}
		}
		session.meta.model = pin;
		this.updateMeta(sessionId, { model: pin });
		const agent = session.meta.agent ?? this.hosts.get(session.meta.host)?.config.agent;
		if (forNewSessions) this.modelPrefs.setHost(session.meta.host, pin, agent);
		else if (!before.hostDefault && !before.resolved && before.current) {
			// Some agents save set_model to their native global settings. Capture
			// the original default so an unchecked checkbox still means this chat.
			this.modelPrefs.setHost(session.meta.host, before.current + (before.reasoning ? `:${before.reasoning}` : ""), agent);
		}
		this.emitRoster();
		return this.models(sessionId);
	}

	/**
	 * Has this session finished? The read cursor only controls which output is new.
	 *
	 * The shared answer to "is it done yet", asked by `session_wait` on the
	 * control plane and by a `session` watch. `starting`, `queued` and
	 * `reconnecting` are never settled no matter how quiet the log is — a
	 * session waiting in the Slurm queue is not idle, it is working, and
	 * reporting it done is how a caller ends up reading an empty transcript and
	 * concluding its child had nothing to say.
	 */
	isSettled(sessionId: string, sinceSeq: number): boolean {
		const session = this.sessions.get(sessionId);
		if (!session) return false;
		if (session.meta.pendingPrompt || (session.meta.task && ["queued", "running", "waiting"].includes(session.meta.task.status))) return false;
		if (session.state === "dead" || session.state === "archived") return true;
		return session.state === "running" && !this.isBusy(sessionId);
	}


	async reconcileDelegated(sessionId: string): Promise<void> {
		const session = this.mustGet(sessionId);
		if (session.meta.pendingPrompt) return;
		await this.ensureAttached(sessionId);
		await this.waitUntilOpened(sessionId, 20_000);
		const state = await this.rpc(sessionId, { type: "get_state" });
		if ((state.data as { isStreaming?: boolean })?.isStreaming === false && !this.isBusy(sessionId) && !session.meta.pendingPrompt && session.meta.task) {
			if (session.meta.task.status === "running") this.setTask(sessionId, { status: "partial", remainingWork: "The restored agent is idle; inspect its saved output before claiming task completion." });
			this.setTask(sessionId, { turnEnded: true });
		}
	}
	async suspendLegacyIfIdle(sessionId: string): Promise<void> {
		const session = this.mustGet(sessionId);
		if (session.meta.task || this.isBusy(sessionId)) return;
		await this.ensureAttached(sessionId);
		await this.waitUntilOpened(sessionId, 20_000);
		const state = await this.rpc(sessionId, { type: "get_state" });
		if ((state.data as { isStreaming?: boolean })?.isStreaming === false && !this.isBusy(sessionId) && !session.meta.task && !session.meta.pendingPrompt) await this.archive(sessionId);
	}
	recordWorkflowVersion(sessionId: string, version: string): void {
		const session = this.mustGet(sessionId);
		session.meta.workflowVersion = version;
		this.updateMeta(sessionId, { workflowVersion: version });
		if (version === "2026-09-17.1") this.workflowReload.delete(sessionId);
	}
	setTask(sessionId: string, patch: Partial<import("./protocol.js").TaskInfo>): import("./protocol.js").TaskInfo {
		const session = this.mustGet(sessionId);
		const task = { id: randomUUID(), status: "running" as const, ...session.meta.task, ...patch, ...(["running", "queued"].includes(patch.status ?? "") ? { turnEnded: false } : {}), updatedAt: Date.now() };
		session.meta.task = task;
		this.updateMeta(sessionId, { task });
		this.emitRoster();
		return task;
	}
	queuePrompt(sessionId: string, message: string, origin: "user" | "wake" = "user"): void {
		const session = this.mustGet(sessionId);
		if (session.meta.pendingPrompt) throw new Error("This session already has a queued prompt; wait for it to start before sending another.");
		session.meta.pendingPrompt = message;
		session.meta.pendingOrigin = origin;
		this.updateMeta(sessionId, { pendingPrompt: message, pendingOrigin: origin });
		this.setTask(sessionId, { id: origin === "wake" ? session.meta.task?.id ?? randomUUID() : randomUUID(), status: "queued", summary: undefined, artifacts: undefined, remainingWork: undefined });
	}
	clearQueuedPrompt(sessionId: string): void {
		const session = this.mustGet(sessionId);
		session.meta.pendingPrompt = undefined;
		this.updateMeta(sessionId, { pendingPrompt: undefined });
	}

	async create(opts: CreateOptions): Promise<SessionLog> {
		const entry = this.hosts.get(opts.host);
		if (!entry) throw new Error(`unknown host "${opts.host}"`);
		if (opts.agent && !entry.config.agentDefs[opts.agent]) {
			const known = Object.keys(entry.config.agentDefs).sort().join(", ");
			throw new Error(`host "${opts.host}" cannot run agent "${opts.agent}" — it runs: ${known}`);
		}

		const parent = opts.parentId ? this.metas.get(opts.parentId) : undefined;
		if (opts.parentId && !parent) throw new Error(`unknown parent session "${opts.parentId}"`);

		const agent = opts.agent ?? entry.config.agent;
		const refusal = await this.startCheck?.(opts.host, agent);
		if (refusal) throw new Error(refusal);
		const canUseSsh = this.sshAgentHosts().some(item => item.host === opts.host && item.agent === agent);
		const targetCluster = opts.targetCluster ?? (canUseSsh && parent?.host === opts.host ? parent.targetCluster : undefined);
		if (targetCluster !== undefined) {
			if (!canUseSsh) throw new Error("SSH clusters require a hub-side agent with SSH target support.");
			if (!this.sshHosts?.list().some(target => target.alias === targetCluster && target.status === "reachable")) {
				throw new Error("This SSH cluster is not verified. Open Add Host and check its connection first.");
			}
		}
		const workspace = targetCluster ? join(this.config.stateDir, "workspaces", "ssh", targetCluster) : undefined;
		if (workspace) mkdirSync(workspace, { recursive: true, mode: 0o700 });
		const cwd = opts.cwd?.trim() || workspace || entry.config.defaultCwd;
		// Refuse a cwd that cannot be a path, here, rather than letting it become
		// a session.
		//
		// The phone's new-session bar looks exactly like a message composer — a
		// select, a text input and a primary button — and the first thing a new
		// user does is type a greeting into it. That produced a session pinned to
		// cwd "прив": the hub accepted it, queued an allocation, waited for the
		// node, and only then did runner.py answer "cwd does not exist". By that
		// point the failure reads as "Reconnecting" on a session that retries
		// forever, and nothing on screen connects it to the word they typed.
		//
		// `~` or absolute only, which is all that ever worked: runner.py resolves
		// with expanduser and then isdir, so a relative path was being tested
		// against whatever directory the runner happened to be in.
		if (!/^(\/|~(\/|$))/.test(cwd)) {
			throw new Error(`"${cwd}" is not a directory — a working directory starts with / or ~, and the box is optional`);
		}

		if (opts.createdBy === "agent" && opts.cwd) {
			if (entry.config.runner === "local") {
				const path = cwd === "~" ? process.env.HOME! : cwd.startsWith("~/") ? join(process.env.HOME!, cwd.slice(2)) : cwd;
				if (!existsSync(path) || !statSync(path).isDirectory()) throw new Error(`cwd is not a directory on ${opts.host}: ${cwd}`);
			} else {
				const result = await sshExec(entry.config.sshAlias, `test -d ${remoteExpand(cwd)}`, 15_000);
				if (result.code !== 0) throw new Error(`Cannot use cwd ${cwd} on ${opts.host}. Choose that host's directory or omit cwd to use its default.`);
			}
		}
		const sessionId = randomUUID();
		const depth = parent ? (parent.depth ?? 0) + 1 : 0;
		const meta: PersistedMeta = {
			task: opts.task,
			pendingPrompt: opts.pendingPrompt,
			sessionId,
			host: opts.host,
			targetCluster,
			cwd,
			title: opts.title,
			createdAt: Date.now(),
			parentId: opts.parentId,
			// A session with no parent is the root of its own tree. Recording that
			// rather than deriving it keeps "which tree is this?" answerable once
			// an intermediate parent has been closed and forgotten.
			rootId: parent ? (parent.rootId ?? parent.sessionId) : sessionId,
			createdBy: opts.createdBy ?? "phone",
			depth,
			// Resolved at create, not read from config at spawn: a host's default
			// may change under a live session, and a codex session respawned as
			// Pi would silently lose its thread.
			agent: opts.agent ?? entry.config.agent,
			history: opts.history,
		};
		// Before the id is handed out and before any allocation is asked for:
		// a refusal now is one sentence, a refusal at spawn is a queue wait spent
		// on a child that cannot start.
		if (opts.model !== undefined) meta.model = this.resolvePin(opts.host, agent, opts.model);
		if (opts.effortReason) meta.effortReason = opts.effortReason.slice(0, 400);
		// Every session gets a credential, not just agent-created ones: the phone's
		// own session is exactly the one you want to be able to delegate from.
		if (this.config.agentControl.enabled) {
			meta.controlToken = this.controlTokens.mint(sessionId, depth).token;
		}
		if (opts.threadId) {
			meta.agentSessionFile = opts.threadId;
			this.agentSessionFiles.set(sessionId, opts.threadId);
		}
		const session = new SessionLog(this.sessionDir, meta);
		this.sessions.set(sessionId, session);
		this.persistMeta(meta);
		this.status(session, opts.deferStart ? "queued" : "starting", opts.deferStart ? "waiting for an execution slot" : `preparing ${opts.host}`);
		if (opts.deferStart) return session;

		// Bringing up an allocation can take minutes. Do it in the background so
		// the client gets its sessionId immediately and watches `status` events.
		void this.openSession(session).catch((err) => {
			this.dead(session, (err as Error).message);
		});
		return session;
	}

	/**
	 * What this session's child is told about itself.
	 *
	 * Read fresh at every `open`, never cached: a reattach after a restart must
	 * hand the child the token this process actually honours.
	 */
	private childSession(session: SessionLog): ChildSession {
		return {
			id: session.meta.sessionId,
			agent: session.meta.agent,
			token: this.controlTokens.forSession(session.meta.sessionId)?.token,
			depth: session.meta.depth ?? 0,
		};
	}

	/**
	 * The command line for this session's agent child.
	 *
	 * Both branches answer the same two questions — which binary, and how to
	 * rejoin the conversation this session already had. `agentSessionFiles` holds
	 * the answer to the second for either agent: Pi's session file path, or
	 * codex's thread id. It is populated the same way too, from a `get_state`
	 * response (§3.2), which is what makes a walltime handover resume rather than
	 * start blank.
	 */
	private agentArgv(entry: HostEntry, session: SessionLog): string[] {
		return buildAgentArgv(entry.config, {
			targetCluster: session.meta.targetCluster,
			agent: session.meta.agent,
			model: this.resolveModel(session),
			resume: this.agentSessionFiles.get(session.meta.sessionId),
			delegation: this.config.agentControl.enabled,
			watches: this.config.watches.enabled,
		});
	}

	/** Ensure the runner has a child for this session, and we are attached to it. */
	private async openSession(session: SessionLog): Promise<void> {
		const entry = this.hosts.get(session.meta.host);
		if (!entry) throw new Error(`unknown host "${session.meta.host}"`);
		const report = this.reporterFor(session);

		await entry.link.ensure(report);

		entry.link.send({
			type: "open",
			sessionId: session.meta.sessionId,
			cwd: session.meta.cwd,
			env: { ...entry.runner.childEnv(this.childSession(session)), ...(session.meta.targetCluster ? { AGENT_REMOTE_TARGET_CLUSTER: session.meta.targetCluster } : {}) },
			argv: this.agentArgv(entry, session),
		});
	}

	/** Re-establish every live session on a host after the link came back. */
	private async reattachAll(hostName: string): Promise<void> {
		const entry = this.hosts.get(hostName);
		if (!entry) return;
		for (const session of this.sessions.values()) {
			if (session.meta.host !== hostName || session.state === "dead" || session.meta.pendingPrompt) continue;
			if (session.state === "archived") {
				// An archive requested while the link was down may have missed its
				// close. Do not reattach it; clean up the remote child if it survived.
				entry.link.send({ type: "close", sessionId: session.meta.sessionId });
				continue;
			}
			// A prompt may have opened its own session while the reconnect loop
			// was sleeping. It already belongs to this connection; leave its new
			// in-flight turn intact and restore only the remaining sessions.
			if (this.opened.has(session.meta.sessionId)) continue;
			this.status(session, "reconnecting", "re-attaching");
			// `open` is idempotent — it resumes an existing child rather than
			// spawning a second one — and its reply says which child we got and
			// how far along it is. The attach is left to that reply (see the
			// `opened` handler): only it can tell a surviving child, whose
			// backlog we want, from a fresh one, whose numbering starts over.
			// Asking here as well meant asking blind, and asking twice.
			entry.link.send({
				type: "open",
				sessionId: session.meta.sessionId,
				cwd: session.meta.cwd,
				env: { ...entry.runner.childEnv(this.childSession(session)), ...(session.meta.targetCluster ? { AGENT_REMOTE_TARGET_CLUSTER: session.meta.targetCluster } : {}) },
				argv: this.agentArgv(entry, session),
			});
		}
	}

	async prompt(sessionId: string, message: string, opts: PromptOptions = {}): Promise<LoggedMessage> {
		const session = this.mustGet(sessionId);
		if (session.state === "archived" || session.state === "dead") {
			throw new Error("resume this history session before sending a message");
		}
		const entry = this.hosts.get(session.meta.host);
		if (!entry) throw new Error(`unknown host "${session.meta.host}"`);

		if (session.meta.task && !session.meta.pendingPrompt && opts.origin !== "wake" && !this.isBusy(sessionId)) {
			this.setTask(sessionId, { id: randomUUID(), status: "running", summary: undefined, artifacts: undefined, remainingWork: undefined });
		}
		// The turn is in flight from HERE, not from the send: bringing an
		// allocation up takes minutes, and anything polling that window would
		// otherwise see an idle session and conclude the answer had arrived.
		this.awaitingTurn.add(sessionId);
		// Busy is list state now, not only transcript state. Push it even on a
		// subsequent prompt where there is no first-prompt rename to update the
		// roster as a side effect.
		this.emitRoster();
		// From here to `agent_end` is one timed turn. Started before the open so
		// that a cold allocation is counted as latency the user waited through,
		// which is what it is — see turn-timings.ts.
		this.timings.begin(sessionId, session.meta.host, session.meta.agent);
		try {
			if (!entry.link.connected || !this.opened.has(sessionId)) {
				await this.openSession(session);
				await this.waitUntilOpened(sessionId, 180_000);
			}
		} catch (err) {
			this.awaitingTurn.delete(sessionId);
			this.emitRoster();
			this.timings.finish(sessionId, "failed", `open: ${(err as Error).message}`);
			throw err;
		}

		try {
			if (this.workflowReload.has(sessionId)) {
				const state = await this.rpc(sessionId, { type: "get_state" });
				if ((state.data as { isStreaming?: boolean })?.isStreaming === false) {
					this.workflowReload.delete(sessionId);
					await this.archive(sessionId, true);
					await this.resume(sessionId);
					this.awaitingTurn.add(sessionId);
					await this.waitUntilOpened(sessionId, 180_000);
					this.log(`[workflow] ${sessionId.slice(0, 8)} reloaded from saved context`);
				}
			}
			if (!this.streaming.has(sessionId)) {
				const wanted = this.resolveModel(session);
				if (wanted) {
					const state = await this.rpc(sessionId, { type: "get_state" });
					const data = state.data as { model?: unknown; thinkingLevel?: string } | undefined;
					const ref = splitModel(wanted);
					const actual = toModelOption(data?.model);
					if (!ref || !actual) throw new Error(`Cannot verify requested model ${wanted}`);
					if (actual.id !== joinModel(ref) || (ref.thinking && data?.thinkingLevel !== ref.thinking)) {
						const originalPin = session.meta.model;
						await this.setModel(sessionId, wanted);
						session.meta.model = originalPin;
						this.updateMeta(sessionId, { model: originalPin });
					}
				}
			}
		} catch (err) {
			this.awaitingTurn.delete(sessionId);
			this.emitRoster();
			this.timings.finish(sessionId, "failed", `model verification: ${(err as Error).message}`);
			throw err;
		}
		try {
			await this.untilPromptable(sessionId);
		} catch (err) {
			this.awaitingTurn.delete(sessionId);
			this.emitRoster();
			this.timings.finish(sessionId, "failed", `hold: ${(err as Error).message}`);
			throw err;
		}
		if (session.meta.task && opts.origin === "wake") this.setTask(sessionId, { status: "running" });
		this.timings.mark(sessionId, "open");

		// Pi rejects a bare prompt while it is streaming. Treat a second
		// prompt as steering — on a phone, the user typing again mid-answer means
		// "also do this", not "queue for later".
		const command: Record<string, unknown> = { type: "prompt", message };
		if (session.state === "running" && this.streaming.has(sessionId)) {
			command.streamingBehavior = "steer";
		}
		// Awaited, not fired and forgotten: everything below this line tells the
		// user their message is on its way, and none of it should run for one that
		// never left. A rejection here reaches the phone as "Message not sent",
		// with the text still in the composer.
		try {
			await this.deliver(entry, sessionId, command);
		} catch (err) {
			this.awaitingTurn.delete(sessionId);
			this.emitRoster();
			this.timings.finish(sessionId, "failed", `send: ${(err as Error).message}`);
			throw err;
		}
		this.timings.mark(sessionId, "send");

		// Pi emits no event for a prompt we sent it, so the transcript would
		// replay as a monologue of answers with no questions. Log it ourselves.
		//
		// A wake-up is logged as its OWN event type rather than as a user message.
		// The agent cannot tell the two apart — `docs/protocol.md` §3.5 records
		// that as a gap in the vocabulary, and building a second agent confirmed
		// it is not a Pi quirk, since `codex exec resume` takes a prompt
		// and nothing else — but the transcript can, and must: a phone that draws
		// a hub-injected nudge in the user's own bubble is telling the user they
		// said something they did not say.
		const echo = session.append(
			opts.origin === "wake"
				? { type: "event", sessionId, event: { type: "wake_message", text: message } }
				: { type: "event", sessionId, event: { type: "user_message", text: message } },
		);
		this.emit(sessionId, echo);
		// After the send, not before: a prompt that never left should not leave a
		// name behind claiming the session is doing something it was never told.
		// Never from a wake-up: naming a session after the hub's own nudge would
		// title it with machinery instead of with the work.
		if (opts.origin !== "wake") this.nameFromFirstPrompt(session, message);
		// The event-only Recents clock moved with the echo. Push it explicitly:
		// reconnect/status churn no longer (and must never again) move that clock.
		this.emitRoster();
		return echo;
	}

	async abort(sessionId: string): Promise<void> {
		const session = this.mustGet(sessionId);
		const entry = this.hosts.get(session.meta.host);
		if (!entry) return;
		this.timings.finish(sessionId, "aborted");
		this.sendRpc(entry, sessionId, { type: "abort" });
	}

	/** Give a session a durable user-facing name without touching its agent. */
	rename(sessionId: string, title: string): void {
		const session = this.mustGet(sessionId);
		const next = titleFromPrompt(title);
		if (!next) throw new Error("a session name cannot be empty");
		if (session.meta.title === next) return;
		session.meta.title = next;
		this.updateMeta(sessionId, { title: next });
		this.emitRoster();
	}

	async close(sessionId: string): Promise<void> {
		const session = this.mustGet(sessionId);
		const entry = this.hosts.get(session.meta.host);
		entry?.link.send({ type: "close", sessionId });
		this.opened.delete(sessionId);
		this.interruptedTurns.delete(sessionId);
		this.failPendingSends("the session was ended", { sessionId });
		this.failPendingRpc(sessionId, "the session was ended");
		this.streaming.delete(sessionId);
		this.awaitingTurn.delete(sessionId);
		this.forgetAgentWork(sessionId);
		this.timings.finish(sessionId, "aborted", "the session was ended");
		this.agentSessionFiles.delete(sessionId);
		this.observedModels.delete(sessionId);
		this.status(session, "dead", "closed");
		// Marked before it is deleted, deliberately. If the unlink fails — a
		// read-only mount, a permission the hub lost — the flag still keeps the
		// session out of every future restore, so a failure to delete degrades
		// to the old behaviour instead of resurrecting something the user
		// removed.
		this.updateMeta(sessionId, { closed: true });
		// A dead session's token opens nothing. Children it started stay live and
		// keep their own tokens — closing a parent must not orphan work.
		this.controlTokens.revoke(sessionId);
		this.sessions.delete(sessionId);
		this.metas.delete(sessionId);
		// Out of the maps first: nothing can append to a log that no longer has
		// a session behind it, and `appendFileSync` holds no handle to be
		// invalidated underneath us.
		this.discard(sessionId);
		// After the delete, not before. `status` above already fired a roster
		// push, but the session was still in the map then — a client acting on
		// that one would redraw a list still containing what it just closed.
		this.emitRoster();
	}

	/**
	 * Delete everything on disk for one session.
	 *
	 * `close` is what the app calls "remove", and until now it only wrote
	 * `closed: true` into the meta: the session vanished from every client and
	 * its transcript stayed on the disk for good. One account had 86 of them
	 * holding 1.4 GB, not one reachable by anything. Remove now means remove.
	 *
	 * Archive is the reversible half of this pair and is untouched — it keeps
	 * the transcript precisely so it can be resumed. Only the action the user
	 * confirms as permanent deletes anything.
	 *
	 * The id is minted by this process rather than taken off the wire, but the
	 * path is still checked: an id free to contain a separator would turn this
	 * into a delete-anything primitive, and that is too sharp an edge to leave
	 * resting on an invariant somebody else has to keep.
	 */
	private discard(sessionId: string): void {
		if (!/^[A-Za-z0-9._-]+$/.test(sessionId)) {
			this.log(`[registry] refusing to delete files for an unexpected session id`);
			return;
		}
		// The transcript first. If the meta went first and this failed, what was
		// left behind would be an unreferenced multi-megabyte log with nothing
		// naming it; this order leaves a marked-closed meta instead, which every
		// restore already knows to skip.
		for (const path of [join(this.sessionDir, `${sessionId}.jsonl`), this.metaPath(sessionId)]) {
			try {
				rmSync(path, { force: true });
			} catch (err) {
				this.log(`[registry] could not delete ${path}: ${(err as Error).message}`);
			}
		}
		this.log(`[registry] ${sessionId.slice(0, 8)} removed from disk`);
	}

	/** Stop compute activity but retain a reopenable transcript in History. */
	async archive(sessionId: string, preserveTask = false): Promise<void> {
		const session = this.mustGet(sessionId);
		if (session.state === "archived") return;
		if (!preserveTask && (session.meta.pendingPrompt || session.meta.task?.status === "running" || session.meta.task?.status === "queued")) {
			this.clearQueuedPrompt(sessionId);
			this.setTask(sessionId, { status: "cancelled", summary: "Session archived before the task finished", turnEnded: true });
		}
		const entry = this.hosts.get(session.meta.host);
		if (entry?.link.connected && this.opened.has(sessionId) && !this.closing.has(sessionId)) {
			let finish!: () => void;
			const promise = new Promise<void>((resolve, reject) => {
				const timer = setTimeout(() => reject(new Error("Timed out waiting for the previous agent process to close; reconnect before resuming.")), 15_000);
				timer.unref();
				finish = () => { clearTimeout(timer); resolve(); };
			});
			void promise.catch(() => { });
			this.closing.set(sessionId, { promise, finish, closed: false, exited: false });
		}
		entry?.link.send({ type: "close", sessionId });
		this.opened.delete(sessionId);
		this.interruptedTurns.delete(sessionId);
		this.failPendingSends("the session was archived", { sessionId });
		this.failPendingRpc(sessionId, "the session was archived");
		this.streaming.delete(sessionId);
		this.awaitingTurn.delete(sessionId);
		this.forgetAgentWork(sessionId);
		this.timings.finish(sessionId, "aborted", "the session was archived");
		this.status(session, "archived", "history only");
		this.updateMeta(sessionId, { archived: true });
		this.controlTokens.revoke(sessionId);
		this.log(`[registry] ${sessionId.slice(0, 8)} archived`);
	}

	/** Reopen an archived/dead transcript using its persisted agent context. */
	async resume(sessionId: string): Promise<void> {
		await this.closing.get(sessionId)?.promise;
		const session = this.mustGet(sessionId);
		if (session.state !== "archived" && session.state !== "dead") {
			await this.ensureAttached(sessionId);
			return;
		}
		let controlToken: string | undefined;
		if (this.config.agentControl.enabled) {
			this.controlTokens.revoke(sessionId);
			controlToken = this.controlTokens.mint(sessionId, session.meta.depth ?? 0).token;
		}
		this.updateMeta(sessionId, { archived: false, controlToken });
		this.status(session, "starting", `resuming on ${session.meta.host}`);
		void this.openSession(session).catch((err) => {
			this.dead(session, (err as Error).message);
		});
	}

	/** Attach an already-known session, bringing its host back up if needed. */
	async ensureAttached(sessionId: string): Promise<void> {
		const session = this.mustGet(sessionId);
		if (session.state === "archived" || session.state === "dead") return;
		if (this.opened.has(sessionId)) return;
		await this.openSession(session);
	}

	private mustGet(sessionId: string): SessionLog {
		const session = this.sessions.get(sessionId);
		if (!session) throw new Error(`unknown session "${sessionId}"`);
		return session;
	}

	private sendRpc(entry: HostEntry, sessionId: string, command: Record<string, unknown>): void {
		const ok = entry.link.send({ type: "send", sessionId, line: JSON.stringify(command) });
		if (!ok) throw new Error("the runner link is down — retrying in the background");
	}

	/**
	 * Send a command and wait for the runner to confirm the child received it.
	 *
	 * `sendRpc` alone cannot tell delivery from a successful write into a dead
	 * socket, and a half-open tunnel through `ssh -R` accepts bytes for up to
	 * three heartbeats before anyone notices. That window is how a prompt came
	 * to be logged, echoed to the phone, and never answered — a silence the user
	 * could only diagnose by waiting.
	 *
	 * Falls back to fire-and-forget against a runner older than protocol 2,
	 * which answers no ack: waiting for one would turn every prompt into a
	 * timeout the moment the cluster tree lags behind the hub.
	 */
	private async deliver(entry: HostEntry, sessionId: string, command: Record<string, unknown>): Promise<void> {
		const protocol = this.runnerProtocol.get(entry.config.name) ?? 1;
		if (protocol < 2) {
			this.sendRpc(entry, sessionId, command);
			return;
		}
		const id = `send:${++this.ackCounter}`;
		const line = JSON.stringify(command);
		await new Promise<void>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pendingSends.delete(id);
				reject(new Error("the runner did not confirm delivery — the link may be down"));
			}, RUNNER_ACK_TIMEOUT_MS);
			timer.unref?.();
			this.pendingSends.set(id, { sessionId, host: entry.config.name, resolve, reject, timer });
			if (!entry.link.send({ type: "send", sessionId, line, id })) {
				clearTimeout(timer);
				this.pendingSends.delete(id);
				reject(new Error("the runner link is down — retrying in the background"));
			}
		});
	}

	/** Fail unconfirmed sends — for one session, or for a whole host's worth. */
	private failPendingSends(reason: string, scope: { sessionId?: string; host?: string }): void {
		for (const [id, pending] of this.pendingSends) {
			if (scope.sessionId && pending.sessionId !== scope.sessionId) continue;
			if (scope.host && pending.host !== scope.host) continue;
			clearTimeout(pending.timer);
			this.pendingSends.delete(id);
			pending.reject(new Error(reason));
		}
	}

	/** An out-of-band line in the transcript, for facts the agent cannot report. */
	private noticeEvent(sessionId: string, text: string, level: "info" | "warn" | "error"): void {
		const session = this.sessions.get(sessionId);
		if (!session) return;
		const entry = session.append({ type: "event", sessionId, event: { type: "notice", level, text } });
		this.emit(sessionId, entry);
	}

	/**
	 * Ask the child something and wait for its answer.
	 *
	 * Only for the hub's OWN questions — never for a user turn, which is
	 * fire-and-forget by design (a turn's result arrives as events, over
	 * minutes, and a promise held that long is a promise lost to a tunnel
	 * rebuild). Every id carries `HUB_RPC_PREFIX`, which is also what keeps the
	 * answers out of the transcript.
	 */
	private rpc(
		sessionId: string,
		command: Record<string, unknown>,
		timeoutMs = HUB_RPC_TIMEOUT_MS,
	): Promise<Record<string, unknown>> {
		const session = this.mustGet(sessionId);
		const entry = this.hosts.get(session.meta.host);
		if (!entry) throw new Error(`unknown host "${session.meta.host}"`);
		if (!this.opened.has(sessionId)) throw new Error("the agent is not running");

		const id = `${HUB_RPC_PREFIX}${String(command.type)}:${++this.rpcCounter}`;
		return new Promise<Record<string, unknown>>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pendingRpc.delete(id);
				reject(new Error(`the agent did not answer "${String(command.type)}" within ${Math.round(timeoutMs / 1000)}s`));
			}, timeoutMs);
			timer.unref?.();
			this.pendingRpc.set(id, { sessionId, resolve, reject, timer });
			try {
				const { extensionCommand, ...parameters } = command;
				this.sendRpc(entry, sessionId, extensionCommand
					? { type: "prompt", id, message: `/${String(extensionCommand)} ${JSON.stringify({ ...parameters, id })}` }
					: { ...command, id });
			} catch (err) {
				clearTimeout(timer);
				this.pendingRpc.delete(id);
				reject(err as Error);
			}
		});
	}

	/** Hand a `response` to whoever asked for it. Unknown ids are ignored. */
	private settleRpc(id: string, response: Record<string, unknown>): void {
		const pending = this.pendingRpc.get(id);
		if (!pending) return;
		clearTimeout(pending.timer);
		this.pendingRpc.delete(id);
		pending.resolve(response);
	}

	/**
	 * Fail everything outstanding for a session whose child is gone.
	 *
	 * Without this a caller waits out the full timeout for an answer that can no
	 * longer come, and the phone shows a spinner over a dead session.
	 */
	private failPendingRpc(sessionId: string, reason: string): void {
		for (const [id, pending] of this.pendingRpc) {
			if (pending.sessionId !== sessionId) continue;
			clearTimeout(pending.timer);
			this.pendingRpc.delete(id);
			pending.reject(new Error(reason));
		}
	}

	private waitUntilOpened(sessionId: string, timeoutMs: number): Promise<void> {
		if (this.opened.has(sessionId)) return Promise.resolve();
		return new Promise((resolve, reject) => {
			const started = Date.now();
			const timer = setInterval(() => {
				if (this.opened.has(sessionId)) {
					clearInterval(timer);
					resolve();
				} else if (Date.now() - started > timeoutMs) {
					clearInterval(timer);
					reject(new Error("the agent did not start in time"));
				}
			}, 250);
			timer.unref?.();
		});
	}

	// ── runner message routing ────────────────────────────────────────────────

	/** Sessions currently mid-turn, tracked from agent_start/agent_end. */
	private streaming = new Set<string>();
	/** Prompts sent whose turn has not ended. Cleared by agent_end or death. */
	private awaitingTurn = new Set<string>();
	/** Unfinished turns whose current state must be reconciled after an outage. */
	private interruptedTurns = new Set<string>();
	/** Agents compacting their context, from `compaction_start` to `compaction_end`. */
	private compacting = new Set<string>();
	/**
	 * Turns that have ended whose agent may still be working: Pi retries,
	 * compacts and drains queued messages after `agent_end`, then says so with
	 * `agent_settled`. Cleared by that, or by a `get_state` answer showing no run,
	 * which is how an agent that never sends `agent_settled` is released.
	 */
	private settling = new Set<string>();
	/** Prompts held by `untilPromptable`, woken whenever their agent's state may have changed. */
	private promptWaiters = new Map<string, Set<() => void>>();
	/** Sends awaiting the runner's `sent` ack, keyed by correlation id. */
	private pendingSends = new Map<
		string,
		{ sessionId: string; host: string; resolve: () => void; reject: (err: Error) => void; timer: NodeJS.Timeout }
	>();
	private ackCounter = 0;
	/** Per host, the protocol version its runner announced in `hello`. */
	private runnerProtocol = new Map<string, number>();

	private onRunnerMessage(hostName: string, msg: RunnerMessage): void {
		switch (msg.type) {
			case "hello":
				this.runnerProtocol.set(hostName, msg.protocol);
				this.releasing.delete(hostName);
				this.log(`[${hostName}] runner protocol=${msg.protocol} node=${msg.node} job=${msg.jobId || "-"}`);
				return;

			case "sent": {
				const pending = this.pendingSends.get(msg.id);
				if (!pending) return;
				clearTimeout(pending.timer);
				this.pendingSends.delete(msg.id);
				pending.resolve();
				return;
			}

			case "opened": {
				const session = this.sessions.get(msg.sessionId);
				if (!session) return;
				if (session.state === "archived") {
					this.hosts.get(hostName)?.link.send({ type: "close", sessionId: msg.sessionId });
					return;
				}
				this.opened.add(msg.sessionId);
				if (!msg.resumed) this.interruptedTurns.delete(msg.sessionId);
				this.status(session, "running", msg.resumed ? "resumed" : "agent started");
				const next = runnerCursorOnOpen(
					{ runnerSeq: session.runnerSeq, known: session.runnerSeqKnown },
					{ resumed: msg.resumed, childSeq: msg.seq },
				);
				session.runnerSeq = next.runnerSeq;
				session.runnerSeqKnown = true;
				if (next.adopted) {
					this.log(`[registry] ${msg.sessionId.slice(0, 8)} has no runner cursor; adopting the child's position ${msg.seq}`);
				}
				if (next.attachSince !== undefined) {
					this.hosts.get(hostName)?.link.send({ type: "attach", sessionId: msg.sessionId, since: next.attachSince });
				}
				// Query after replay so an old agent_start cannot overwrite the
				// current answer. Reconcile surviving turns even when model/path
				// metadata is already cached.
				this.hosts.get(hostName)?.link.send({
					type: "send", sessionId: msg.sessionId,
					line: JSON.stringify({ id: STATE_PROBE_ID, type: "get_state" }),
				});
				return;
			}

			case "attached": {
				const session = this.sessions.get(msg.sessionId);
				if (!session) return;
				if (msg.gap) {
					// Be honest rather than presenting a transcript with a hole in it.
					this.status(session, "running", "some output was lost while disconnected");
				} else if (msg.alive) {
					this.status(session, "running", "reattached");
				} else {
					this.dead(session, "agent exited");
				}
				return;
			}

			case "line":
				this.onAgentLine(msg.sessionId, msg.seq, msg.line);
				return;

			case "stderr":
				this.log(`[${hostName}/${msg.sessionId.slice(0, 8)}] ${msg.text}`);
				return;

			case "exited": {
				if (this.noteClosed(msg.sessionId, "exited")) return;
				const session = this.sessions.get(msg.sessionId);
				const ended = allocationEnded(
					{ code: msg.code, busy: this.isBusy(msg.sessionId) },
					{ releasing: this.releasing.get(hostName), expiresAt: this.hosts.get(hostName)?.link.expiresAt ?? null },
				);
				this.opened.delete(msg.sessionId);
				this.streaming.delete(msg.sessionId);
				this.awaitingTurn.delete(msg.sessionId);
				this.forgetAgentWork(msg.sessionId);
				this.timings.finish(msg.sessionId, "failed", `agent exited (code ${msg.code})`);
				this.failPendingSends(`the agent exited (code ${msg.code})`, { sessionId: msg.sessionId });
				this.failPendingRpc(msg.sessionId, `the agent exited (code ${msg.code})`);
				if (!session || session.state === "archived") return;
				if (ended) {
					// The allocation went, not the agent. Like any session on a lapsed
					// host, this one comes back with the next message.
					this.releasing.set(hostName, ended);
					this.status(session, "reconnecting", ended);
				} else {
					this.dead(session, `agent exited (code ${msg.code})`);
				}
				return;
			}

			case "closed":
				if (this.noteClosed(msg.sessionId, "closed")) return;
				this.opened.delete(msg.sessionId);
				this.interruptedTurns.delete(msg.sessionId);
				this.streaming.delete(msg.sessionId);
				this.awaitingTurn.delete(msg.sessionId);
				this.forgetAgentWork(msg.sessionId);
				this.emitRoster();
				this.failPendingSends("the agent was closed", { sessionId: msg.sessionId });
				this.failPendingRpc(msg.sessionId, "the agent was closed");
				return;

			case "shutting_down": {
				this.log(`[${hostName}] runner shutting down: ${msg.reason}`);
				const why = `runner released the allocation (${msg.reason})`;
				// Its children are about to exit, and none of them has failed.
				this.releasing.set(hostName, why);
				this.invalidateHostSessions(hostName);
				for (const session of this.sessions.values()) {
					if (session.meta.host === hostName && session.state !== "dead" && session.state !== "archived") {
						this.status(session, "reconnecting", why);
						this.failPendingSends(`the ${why}`, { sessionId: session.meta.sessionId });
						this.failPendingRpc(session.meta.sessionId, `the ${why}`);
					}
				}
				return;
			}

			case "error": {
				const session = msg.sessionId ? this.sessions.get(msg.sessionId) : undefined;
				this.log(`[${hostName}] runner error: ${msg.message}`);
				if (msg.sessionId && msg.message === "no such session" && this.closing.has(msg.sessionId)) {
					this.noteClosed(msg.sessionId, "closed"); this.noteClosed(msg.sessionId, "exited"); return;
				}
				// A rejected `send` belongs to whoever sent it: failing the promise
				// puts it on the phone as "Message not sent", with the text back in
				// the composer, instead of a status flip nobody connects to a turn
				// that never began.
				if (msg.id) {
					const pending = this.pendingSends.get(msg.id);
					if (pending) {
						clearTimeout(pending.timer);
						this.pendingSends.delete(msg.id);
						pending.reject(new Error(msg.message));
						return;
					}
				}
				if (session && session.state !== "archived") {
					// Uncorrelated: a startup probe that timed out, a cwd that does not
					// exist, commands a dying child never read. These used to reach the
					// user as a banner saying "reconnecting" and nothing about what was
					// lost. `transient` ones are races the hub loses harmlessly and are
					// deliberately not among them.
					if (!msg.transient) {
						this.noticeEvent(session.meta.sessionId, msg.message, "error");
						// Nor is a lost race a reason to say "reconnecting": that fires on
						// an ordinary first prompt and puts a scary banner over a session
						// that is starting exactly as it should.
						this.status(session, session.state === "dead" ? "dead" : "reconnecting", msg.message);
					}
				}
				return;
			}

			default:
				return;
		}
	}

	/**
	 * One raw agent RPC line.
	 *
	 * The runner is a dumb pipe; this is the only place that interprets the
	 * agent's protocol.
	 */
	private onAgentLine(sessionId: string, runnerSeq: number, line: string): void {
		const session = this.sessions.get(sessionId);
		if (!session) return;

		// Runner seq is how we resume from the runner. It must advance even for
		// lines we cannot parse, or a reattach would replay them forever.
		if (runnerSeq > session.runnerSeq) session.runnerSeq = runnerSeq;
		// Anything that reaches the log from here on is a line we have consumed,
		// and it is written with the cursor that produced it — that is what lets
		// a restarted hub resume where it left off instead of from zero.
		session.runnerSeqKnown = true;

		let event: unknown;
		try {
			event = JSON.parse(line);
		} catch (err) {
			this.log(`[registry] unparseable agent line in ${sessionId}: ${(err as Error).message}`);
			return;
		}

		const probe = event as { id?: string; type?: string; data?: { sessionFile?: string; model?: unknown; isStreaming?: boolean; isCompacting?: boolean } };
		if (probe.type === "response" && typeof probe.id === "string" && probe.id.startsWith(HUB_RPC_PREFIX)) {
			// Any `get_state` answer teaches us where the conversation is being
			// persisted, whoever asked for it — the model picker asks too, and
			// the startup probe is simply the one nobody is awaiting.
			const patch: Partial<PersistedMeta> = {};
			const wasBusy = this.isBusy(sessionId);
			if (probe.data?.isStreaming === true) this.streaming.add(sessionId);
			else if (probe.data?.isStreaming === false) this.streaming.delete(sessionId);
			if (typeof probe.data?.isStreaming === "boolean") this.interruptedTurns.delete(sessionId);
			// No run means the post-turn work is over. A compaction is tracked on its
			// own, including one already running when the hub (re)attached.
			if (probe.data?.isStreaming === false) this.settling.delete(sessionId);
			if (probe.data?.isCompacting === true) this.compacting.add(sessionId);
			else if (probe.data?.isCompacting === false) this.compacting.delete(sessionId);
			if (wasBusy !== this.isBusy(sessionId)) this.emitRoster();
			this.wakePromptWaiters(sessionId);
			const file = probe.data?.sessionFile;
			if (file && this.agentSessionFiles.get(sessionId) !== file) {
				this.agentSessionFiles.set(sessionId, file);
				patch.agentSessionFile = file;
				this.log(`[registry] ${sessionId.slice(0, 8)} persists to ${file}`);
			}
			// The same answer names the model. Worth writing down for exactly the
			// reason the session file is: the next time anyone asks, the child may
			// be gone — queued behind an allocation, or between walltime
			// handovers — and an unpinned session would otherwise have no name for
			// the model it has been running on all along.
			const observed = toModelOption(probe.data?.model);
			if (observed && this.observedModels.get(sessionId) !== observed.id) {
				this.observedModels.set(sessionId, observed.id);
				patch.observedModel = observed.id;
			}
			if (Object.keys(patch).length) {
				this.updateMeta(sessionId, patch);
				// Both halves show on the roster: Codex history rows can now
				// identify this live owner, and the model bar has a name to draw.
				this.emitRoster();
			}
			this.settleRpc(probe.id, event as Record<string, unknown>);
			// Our own bookkeeping, not part of the user's transcript.
			return;
		}

		const type = probe.type;
		const wasBusy = this.isBusy(sessionId);
		if (type === "agent_start") {
			this.interruptedTurns.delete(sessionId);
			this.settling.delete(sessionId);
			this.streaming.add(sessionId);
			this.timings.mark(sessionId, "start");
		}
		// The first event a user could actually read ends the silent stretch,
		// whichever kind it is: a tool row appearing says "working" just as well
		// as prose does. `mark` keeps the first, so the rest cost nothing.
		if (type !== undefined && VISIBLE_EVENTS.has(type)) this.timings.mark(sessionId, "first");
		if (type === "agent_end") {
			this.interruptedTurns.delete(sessionId);
			this.streaming.delete(sessionId);
			this.awaitingTurn.delete(sessionId);
			this.settling.add(sessionId);
			this.timings.mark(sessionId, "tail");
			this.timings.finish(sessionId, "done");
		}
		if (type === "compaction_start") this.compacting.add(sessionId);
		if (type === "compaction_end") this.compacting.delete(sessionId);
		if (type === "agent_settled") {
			this.settling.delete(sessionId);
			this.streaming.delete(sessionId);
		}

		const entry = session.append({ type: "event", sessionId, rseq: runnerSeq, event });
		if (type === "message_end") {
			const message = (event as { message?: { stopReason?: string; errorMessage?: string } }).message;
			if (session.meta.task && message?.stopReason === "error") this.setTask(sessionId, { status: "failed", summary: message.errorMessage ?? "Agent turn failed" });
		}
		if (type === "agent_end" && session.meta.task?.status === "running") {
			this.setTask(sessionId, { status: "partial", remainingWork: "The agent ended its turn without recording a task outcome. Inspect its answer before treating this task as complete." });
		}
		if (type === "agent_end") {
			if (session.meta.task) this.setTask(sessionId, { turnEnded: true });
			// The cursor belongs to the durable log entry, so record it only after
			// append assigns the sequence number. This survives hub restarts while
			// each browser remains free to keep its own read position.
			this.updateMeta(sessionId, { completedSeq: entry.seq });
		}
		// Most turns are already busy via `awaitingTurn` before `agent_start`, but
		// a resumed child's backlog can begin a turn spontaneously after a hub
		// restart. Compare the real sets so that case reaches every Recents list too.
		if (type === "agent_end" || wasBusy !== this.isBusy(sessionId)) this.emitRoster();
		this.emit(sessionId, entry);
		if (type === "agent_end") void this.confirmSettled(sessionId);
		this.wakePromptWaiters(sessionId);
	}

	/** The control-plane credential for a session, for injection into its child. */
	controlTokenFor(sessionId: string): string | undefined {
		return this.controlTokens.forSession(sessionId)?.token;
	}

	private onLinkState(hostName: string, up: boolean, detail: string): void {
		this.emitHosts();
		if (up) {
			// Do NOT declare sessions healthy here. The link being up says nothing
			// about whether our children survived; reattachAll settles each one's
			// real state from the runner's `opened`/`attached` reply.
			return;
		}
		this.invalidateHostSessions(hostName);
		// A fresh connection re-announces its version; until then, assume nothing.
		this.runnerProtocol.delete(hostName);
		this.failPendingSends(`the link to ${hostName} went down before the agent confirmed delivery`, { host: hostName });
		for (const session of this.sessions.values()) {
			if (session.meta.host !== hostName || session.state === "dead" || session.state === "archived") continue;
			this.status(session, "reconnecting", detail);
		}
	}

	/** Lose observations only for this host; retain unfinished work until reconciliation. */
	private invalidateHostSessions(hostName: string): void {
		for (const session of this.sessions.values()) {
			if (session.meta.host !== hostName) continue;
			const id = session.meta.sessionId;
			if (session.state !== "dead" && session.state !== "archived" && this.isBusy(id)) this.interruptedTurns.add(id);
			this.opened.delete(id);
			this.streaming.delete(id);
			this.awaitingTurn.delete(id);
			this.forgetAgentWork(id);
		}
	}

	// ── supervision (Phase 4) ─────────────────────────────────────────────────

	/**
	 * What the hub can see of one host's sessions right now.
	 *
	 * Activity is `SessionLog.lastEvent`: a prompt or a tool row counts, a status
	 * entry the hub wrote itself does not. Counting those made the decision
	 * self-fulfilling — releasing an allocation statuses every session on the
	 * host, which would then read as activity a moment later.
	 *
	 * That clock is now restored from the transcript across a hub restart, so
	 * this answers the same way before and after a deploy. Deploying no longer
	 * resets every host's grace window.
	 */
	private hostActivity(hostName: string): HostActivity {
		let liveSessions = 0;
		let busySessions = 0;
		let lastActivity = 0;
		for (const session of this.sessions.values()) {
			if (session.meta.host !== hostName || session.state === "dead" || session.state === "archived") continue;
			liveSessions++;
			if (this.isBusy(session.meta.sessionId)) busySessions++;
			lastActivity = Math.max(lastActivity, session.lastEvent);
		}
		return { liveSessions, busySessions, lastActivity };
	}

	/**
	 * Should this host have an allocation right now?
	 *
	 * Only a slurm host is ever told no. A local or login runner holds nothing
	 * anyone is queuing for, so declining to rebuild one would cost a
	 * reconnection and save nothing.
	 */
	private allocationWanted(hostName: string): boolean {
		const entry = this.hosts.get(hostName);
		if (!entry) return false;
		if (entry.config.runner !== "slurm") return true;
		return allocationInUse(this.hostActivity(hostName), this.config.supervision.idleGraceMinutes * 60_000);
	}

	/**
	 * Renew an allocation before its walltime runs out.
	 *
	 * Waiting for expiry would mean the phone hits a queue wait at exactly the
	 * moment the user wants to type. Instead the hub notices the deadline
	 * approaching and rebuilds ahead of it.
	 */
	private startSupervisor(): void {
		const period = 60_000;
		this.supervisor = setInterval(() => {
			const renewMs = this.config.supervision.renewBeforeMinutes * 60_000;
			for (const [name, entry] of this.hosts) {
				const expiresAt = entry.link.expiresAt;
				if (!expiresAt || !entry.link.connected) continue;
				const remaining = expiresAt - Date.now();
				if (remaining > renewMs || remaining < 0) continue;

				if (!this.allocationWanted(name)) {
					// Once per allocation, not once a minute: this is the normal end of
					// an unused one, and it should read as a decision, not as churn.
					if (this.lettingGo.get(name) !== entry.link.jobId) {
						this.lettingGo.set(name, entry.link.jobId);
						this.log(
							`[${name}] allocation ${entry.link.jobId} expires in ${Math.round(remaining / 60000)} min and nothing is using it — letting it lapse`,
						);
					}
					continue;
				}
				this.lettingGo.delete(name);

				// A renewal that fails is very likely to fail the same way a minute
				// later — the node is full, the queue is jammed, a port is taken. The
				// tick is every 60 s, so retrying blind turns one broken handover into
				// one submitted allocation per minute until walltime. That is how a
				// single tunnel error became fifteen queued jobs.
				const notBefore = this.renewNotBefore.get(name) ?? 0;
				if (Date.now() < notBefore) continue;

				this.log(`[${name}] allocation expires in ${Math.round(remaining / 60000)} min — rebuilding`);
				void this.renew(name).catch((err) => this.log(`[${name}] renewal failed: ${(err as Error).message}`));
			}
		}, period);
		this.supervisor.unref?.();
	}

	/**
	 * Drop the link so the reconnect path submits a fresh allocation.
	 *
	 * Pi persists sessions to the cluster's shared filesystem, so the new
	 * child rehydrates the conversation rather than starting blank.
	 */
	private async renew(hostName: string): Promise<void> {
		const entry = this.hosts.get(hostName);
		if (!entry) return;
		if (this.renewing.has(hostName)) return;
		this.renewing.add(hostName);

		const affected = [...this.sessions.values()].filter(
			(s) => s.meta.host === hostName && s.state !== "dead" && s.state !== "archived",
		);
		// Deliberately NOT "reconnecting" — the current allocation is still up and
		// still usable while the replacement is built. Saying otherwise would put
		// a scary banner on the phone during a handover that is working fine.
		for (const session of affected) {
			this.status(session, "running", "preparing a fresh allocation");
		}

		try {
			await entry.link.renew((state, detail) => {
				for (const session of affected) this.status(session, state, detail);
			});
			this.renewFailures.delete(hostName);
			this.renewNotBefore.delete(hostName);
		} catch (err) {
			// Back off hard, and say when we will try again — a silent cooldown
			// reads as the supervisor having given up.
			const failures = (this.renewFailures.get(hostName) ?? 0) + 1;
			this.renewFailures.set(hostName, failures);
			const waitMs = renewBackoffMs(failures);
			this.renewNotBefore.set(hostName, Date.now() + waitMs);
			this.log(`[${hostName}] renewal attempt ${failures} failed — not retrying for ${Math.round(waitMs / 60000)} min`);
			throw err;
		} finally {
			this.renewing.delete(hostName);
		}
	}

	/**
	 * Ask a host about the codex conversations sitting on its filesystem.
	 *
	 * Runs `cluster/codex-threads.py` over the ssh connection this host already
	 * uses for `squeue`, and parses next to nothing: the script does the reading
	 * and the projecting on the far side. ~/.codex/sessions is ten megabytes, and
	 * shipping a rollout here so the hub could parse it would move all of it to
	 * produce a kilobyte.
	 *
	 * Nothing is created by either of these. A thread is history until adopted.
	 */
	async codexHistoryPage(
		hostName: string,
		limit = 5,
		cursor?: string,
		agent?: AgentName,
	): Promise<{ threads: CodexThread[]; nextCursor?: string; hasMore: boolean }> {
		const capped = Math.max(1, Math.min(20, Math.floor(limit)));
		const args = ["--list", "--limit", String(capped), "--max-threads", "20"];
		if (cursor) args.push("--cursor", cursor);
		const body = await this.runCodexTool(hostName, args, agent);
		const threads = ((body.threads as CodexThread[]) ?? []).map((thread) => ({
			...thread,
			host: hostName,
			agent: historyAgent(this.hosts.get(hostName), agent)?.name,
			activeSessionId: this.activeCodexSession(hostName, thread.threadId, agent)?.meta.sessionId,
		}));
		return {
			threads,
			nextCursor: typeof body.nextCursor === "string" ? body.nextCursor : undefined,
			hasMore: body.hasMore === true,
		};
	}

	/** Backward-compatible control-plane view: one bounded page, no cursor. */
	async codexThreads(hostName: string): Promise<CodexThread[]> {
		return (await this.codexHistoryPage(hostName, 20)).threads;
	}

	async codexHistoryRead(
		hostName: string,
		threadId: string,
		before?: number,
		through?: number,
		agent?: AgentName,
	): Promise<{ entries: ProjectedEntry[]; through: number; olderCursor?: number; hasOlder: boolean }> {
		const args = ["--read", threadId, "--tail", "--limit", "50", "--bytes", "32768"];
		if (before !== undefined) args.push("--before", String(Math.max(0, Math.floor(before))));
		if (through !== undefined) args.push("--through", String(Math.max(0, Math.floor(through))));
		const body = await this.runCodexTool(hostName, args, agent);
		return {
			entries: (body.entries as ProjectedEntry[]) ?? [],
			through: Number(body.through ?? through ?? 0),
			olderCursor: typeof body.olderCursor === "number" ? body.olderCursor : undefined,
			hasOlder: body.hasOlder === true,
		};
	}

	/** Projected Codex work for one deferred history group, fetched on a tap. */
	async codexHistorySteps(
		hostName: string,
		threadId: string,
		from: number,
		through: number,
		agent?: AgentName,
	): Promise<ProjectedEntry[]> {
		const body = await this.runCodexTool(hostName, [
			"--steps",
			threadId,
			"--from",
			String(Math.max(0, Math.floor(from))),
			"--through",
			String(Math.max(0, Math.floor(through))),
			"--limit",
			"1000",
			"--bytes",
			String(256 * 1024),
		], agent);
		return (body.entries as ProjectedEntry[]) ?? [];
	}

	/** Validate and bind history without sending a model prompt. */
	async adoptCodex(hostName: string, threadId: string, agent?: AgentName): Promise<{ session: SessionLog; existing: boolean }> {
		const already = this.activeCodexSession(hostName, threadId, agent);
		if (already) return { session: already, existing: true };

		const body = await this.runCodexTool(hostName, ["--inspect", threadId], agent);
		const thread = body.thread as CodexThread | undefined;
		if (!thread?.threadId || thread.threadId !== threadId) throw new Error(`codex history returned the wrong thread`);
		const through = Number(body.through ?? 0);
		if (!Number.isSafeInteger(through) || through < 0) throw new Error(`codex history returned an invalid boundary`);

		// The inspection awaited ssh, so another client may have adopted it while
		// that was in flight. Recheck before minting a second session.
		const raced = this.activeCodexSession(hostName, threadId, agent);
		if (raced) return { session: raced, existing: true };
		const def = historyAgent(this.hosts.get(hostName), agent)!;
		const history: CodexHistoryBinding = { kind: def.history!, agent: def.name, threadId, through };
		const session = await this.create({
			host: hostName,
			cwd: thread.cwd || undefined,
			title: thread.name || undefined,
			createdBy: "phone",
			agent: def.name,
			threadId,
			history,
		});
		return { session, existing: false };
	}

	private activeCodexSession(hostName: string, threadId: string, agent?: AgentName): SessionLog | undefined {
		for (const session of this.sessions.values()) {
			if (session.state === "archived" || session.state === "dead") continue;
			if (session.meta.host !== hostName) continue;
			if (session.meta.agent !== historyAgent(this.hosts.get(hostName), agent)?.name) continue;
			if (this.agentSessionFiles.get(session.meta.sessionId) === threadId) return session;
		}
		return undefined;
	}

	async codexRead(
		hostName: string,
		threadId: string,
		since: number,
		limit: number,
	): Promise<{ entries: ProjectedEntry[]; cursor: number; truncated: boolean }> {
		const body = await this.runCodexTool(hostName, [
			"--read",
			threadId,
			"--since",
			String(Math.max(0, since)),
			"--limit",
			String(limit),
			"--bytes",
			String(this.config.agentControl.readBytes),
		]);
		return {
			entries: (body.entries as ProjectedEntry[]) ?? [],
			cursor: Number(body.cursor ?? since),
			truncated: body.truncated === true,
		};
	}

	/**
	 * Whether a codex thread has finished its task — without adopting it.
	 *
	 * The point of asking rather than adopting: the user's terminal keeps its TUI
	 * and its ownership of the conversation while the hub only reads the rollout.
	 * That is the difference between "give up your interactive session to get
	 * notified" and "get notified". Backs the `codex_thread` watch kind.
	 */
	async codexStatus(hostName: string, threadId: string): Promise<{ state: string; lastMessage: string; modified: number }> {
		const body = await this.runCodexTool(hostName, ["--status", threadId]);
		return {
			state: String(body.state ?? "unknown"),
			lastMessage: String(body.lastMessage ?? ""),
			modified: Number(body.modified ?? 0),
		};
	}

	private async runCodexTool(hostName: string, args: string[], agent?: AgentName): Promise<Record<string, unknown>> {
		const entry = this.hosts.get(hostName);
		if (!entry) throw new Error(`unknown host "${hostName}"`);
		if (entry.config.runner === "local") {
			throw new Error(`host "${hostName}" runs locally; codex history is read over ssh`);
		}
		const def = historyAgent(entry, agent);
		if (!def?.historyPath) {
			throw new Error(`host "${hostName}" has no matching saved-history reader`);
		}
		const badArg = args.findIndex((arg) => typeof arg !== "string");
		if (badArg !== -1) throw new Error(`codex history argument ${badArg} is not a string`);
		const command = historyReaderCommand(def.historyPath, def.historyDirs, args);
		const res = await sshExec(entry.config.sshAlias, command, 60_000);
		if (res.code !== 0) {
			throw new Error(`codex history unavailable on ${hostName}: ${res.stderr.trim() || `exit ${res.code}`}`);
		}
		let body: Record<string, unknown>;
		try {
			body = JSON.parse(res.stdout.trim()) as Record<string, unknown>;
		} catch {
			throw new Error(`codex history on ${hostName} returned unparseable output`);
		}
		if (body.ok === false) throw new Error(String(body.error ?? "codex history unavailable"));
		return body;
	}

	async shutdown(): Promise<void> {
		clearInterval(this.supervisor);
		// Close links but leave allocations and children running: a hub restart
		// must not destroy work in progress.
		for (const entry of this.hosts.values()) await entry.link.close();
		// A streamed snapshot still held back from disk would go with the process.
		for (const session of this.sessions.values()) session.flush();
	}
}
