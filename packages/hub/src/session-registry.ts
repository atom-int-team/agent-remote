/**
 * Session lifecycle.
 *
 * A session is a conversation with one agent process (`docs/protocol.md` §3) on
 * one host. It is deliberately NOT tied to a WebSocket, a tunnel, or even this
 * process: the agent runs on the cluster, the transcript is on disk here, and
 * both sides resume by sequence number. Clients come and go.
 */

import { McodexHandoff } from "./mcodex-handoff.js";
import type { CodexOwnership } from "./codex-ownership.js";
import { McodexHistory } from "./mcodex-history.js";
import { ContextUsageTracker } from "./context-usage.js";
import type { PiAccounts } from "./pi-accounts.js";
import { randomUUID } from "node:crypto";
import { accessSync, closeSync, fsyncSync, openSync, constants, existsSync, statSync, mkdirSync, readFileSync, readdirSync, rmSync, renameSync, writeFileSync } from "node:fs";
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
import { McodexRunner, chooseMcodexNode } from "./hosts/mcodex-runner.js";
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
	const characters = Array.from(flat);
	return characters.length > max ? `${characters.slice(0, max - 1).join("")}…` : flat;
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
const NATIVE_REATTACH_ID = `${HUB_RPC_PREFIX}reattach`;
/**
 * Delays before reopening a native adapter that exited on its own. A crash
 * mid-turn rejoins the still-running daemon turn; a refusal that repeats
 * (version mismatch, journal lock held) becomes history with its reason.
 */
const NATIVE_REOPEN_DELAYS_MS = [1000, 5000, 30_000];
/** An adapter that stayed up this long has earned a fresh set of attempts. */
const NATIVE_REOPEN_STABLE_MS = 60_000;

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
	"Anything the user has to look at goes in the message as a markdown link with an absolute path, which the app",
	"opens in place: ![label](/abs/path.png) shows a plot inline, [label](/abs/path.md) opens a report or a table,",
	"and the same works for .txt, .log and .csv. So write the figure to a file and link it — a plot drawn in the",
	"terminal, an SVG, or a LaTeX formula reaches the user as unreadable text. Images must be under 8 MB and live",
	"on this session's host, not on a compute node's local disk.",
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
	"Before starting a child, name what it does that this session cannot: reach a host you cannot reach, or",
	"run while you carry on with something else. Splitting off reading, searching or working out what to use",
	"is neither — it spends a whole session, and its whole context, to save a few tool calls. Never start one",
	"to wait on a job or another session either: that is what a watch is for.",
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

/**
 * Appended for a session another agent started.
 *
 * Everything above is identical for every session, and a brief arrives as an
 * ordinary user message — so a delegate had no way to tell it was one, and read
 * "delegate only when a child does something you cannot" as advice for a lead.
 * Nine of eleven depth-2 sessions were started within two minutes of their
 * parent receiving its own brief, before it had read anything. Depth is the one
 * fact that settles it, and the hub is the only one who knows it.
 */
function delegatePrompt(depth: number, maxDepth: number): string {
	return [
		`This session was started by another agent, not by the user: its first message is a brief from that`,
		`agent, and what you report goes back to it. You are at delegation depth ${depth} of ${maxDepth},`,
		depth >= maxDepth
			? "so you cannot start further sessions at all — carry out the brief here."
			: "so carry out the brief here: it was written for one session to do, investigation included.",
	].join(" ");
}

export interface AgentArgvOptions {
	targetCluster?: string;
	/** Delegation depth of this session: 0 for one the user started. */
	depth?: number;
	/** `[agent_control] max_depth`, so a delegate knows whether it has any left. */
	maxDepth?: number;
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
			opts.delegation && (opts.depth ?? 0) > 0 ? delegatePrompt(opts.depth ?? 0, opts.maxDepth ?? 0) : "",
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
 nativeDetachPending?:boolean;
 nativeCreatedThreadId?:string;
 nativeInterrupted?:{threadId:string;turnId:string;generation:string;at:number};
	/** Outstanding work survives replacement of the process that was doing it. */
	recovery?: TurnRecovery;
	/** Stop remains authoritative even if its RPC is lost with the connection. */
	recoverySuppressed?: boolean;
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
	/** Internal continuation, cancelled if a newer user instruction takes over. */
	recoveryId?: string;
	/** Correlates the persisted user echo with its optimistic browser bubble. */
	requestId?: string;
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

interface TurnRecovery {
	id: string;
	interruptedAt: number;
	turnSeq: number;
	previousJobId?: string;
	sessionFile?: string;
	announced?: boolean;
	status: "pending" | "sending" | "failed";
	replacement?: boolean;
}

/** Everything `create()` needs. An options object because it keeps growing. */
export interface CreateOptions {
 /** Internal discovery only: a view of a parent-managed native child. */
 nativeSubagent?: import("./protocol.js").NativeCodexState["subagent"];
 piAccountId?: string;
	deferStart?: boolean;
	task?: import("./protocol.js").TaskInfo;
	pendingPrompt?: string;
	host: string;
	targetCluster?: string;
	cwd?: string;
	title?: string;
	/** Internal provenance; API callers cannot choose this. */
	titleSource?: SessionLogMeta["titleSource"];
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
	private openWaiters = new Map<string, Set<(reason?: string) => void>>();
	/** The runner may refuse the open before its caller registers a waiter. */
	private openRefusals = new WeakMap<SessionLog, string>();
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
	private contextUsage = new ContextUsageTracker(
		(id) => this.rpc(id, { type: "get_session_stats" }, 5000),
		() => this.emitRoster(),
	);
	/** Host defaults for new sessions, chosen from the phone. See model-prefs.ts. */
	private modelPrefs: ModelPrefs;
	/** Commands the hub is waiting on an answer to, keyed by correlation id. */
	private pendingRpc = new Map<string, PendingRpc>();
	private modelSnapshots = new Map<string, ModelInfo>();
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
 piAccounts?: PiAccounts;
 private accountChanges = new Map<string, Promise<void>>();
 private accountTimer?: NodeJS.Timeout;
 setPiAccounts(accounts: PiAccounts): void {
  this.piAccounts = accounts;
  accounts.modelForHost = (host, agent) => this.hostModel(host, agent);
  accounts.subscribe(() => { this.modelCatalogs.clear(); this.modelSnapshots.clear(); this.emitRoster(); });
  accounts.inUse = id => [...this.sessions.values()].filter(s => s.state !== "archived" && s.state !== "dead" && (Object.values(s.meta.piAccounts ?? {}).includes(id) || s.meta.piAccountSwitch?.accountId === id))
   .map(s => ({ sessionId: s.meta.sessionId, title: s.meta.title || s.meta.sessionId.slice(0, 8) }));
  this.accountTimer = setInterval(() => {
   for (const session of this.sessions.values()) {
    if (!accounts.manages(session.meta.host, session.meta.agent ?? "pi")) continue;
    if (!session.meta.piAccounts && accounts.snapshot().legacy) this.updatePiMeta(session.meta.sessionId, { piAccounts: { ...accounts.snapshot().legacy } });
    if (session.meta.piAccountSwitch && !this.isBusy(session.meta.sessionId) && !this.accountChanges.has(session.meta.sessionId)) void this.applyAccountSwitch(session.meta.sessionId).catch(() => {});
   }
  }, 500);
  this.accountTimer.unref();
 }
 async selectPiAccount(sessionId: string, accountId: string, model?: string, defaultModel = false): Promise<void> {
  const session = this.mustGet(sessionId), accounts = this.piAccounts;
  if (!accounts?.manages(session.meta.host, session.meta.agent ?? "pi")) throw new Error("Saved accounts are available for hub-managed Pi chats.");
  if (session.meta.piAccountSwitch || this.accountChanges.has(sessionId)) throw new Error("Finish or cancel the pending account switch first.");
  const account = accounts.account(accountId);
  const current = await this.models(sessionId);
  const previousModel = current.current ?? this.resolveModel(session);
  const selected = model ?? previousModel;
  const ref = splitModel(selected ?? "");
  if (!ref || ref.provider !== account.provider) throw new Error("Select a model from this account's provider first.");
  const pin = joinModel(ref) + (ref.thinking || current.reasoning ? `:${ref.thinking ?? current.reasoning}` : "");
  const previous = session.meta.piAccounts ?? await accounts.bindings(session.meta.host, session.meta.agent ?? "pi");
  const next = { ...previous, [account.provider]: accountId };
  await accounts.check(next, pin, session.meta.cwd.replace(/^~(?=\/|$)/, homedir()));
  if (this.sessions.get(sessionId) !== session || session.meta.piAccountSwitch) throw new Error("This chat changed. Try again.");
  this.updatePiMeta(sessionId, { piAccountError: undefined, piAccountSwitch: { accountId, provider: account.provider, previous: previous ?? {}, previousModel: previousModel ? `${previousModel.replace(/:(off|minimal|low|medium|high|xhigh|max|ultra)$/, "")}${current.reasoning ? `:${current.reasoning}` : ""}` : undefined, model: pin, defaultModel, phase: "pending" } });
  this.emitRoster();
  if (!this.isBusy(sessionId)) await this.applyAccountSwitch(sessionId);
 }
 cancelPiAccountSwitch(sessionId: string): void {
  const session = this.mustGet(sessionId);
  if (session.meta.piAccountSwitch?.phase === "switching") throw new Error("The account switch is already applying.");
  this.updatePiMeta(sessionId, { piAccountSwitch: undefined, piAccountError: undefined }); this.emitRoster();
 }
 private async restartPiProcess(session: SessionLog): Promise<void> {
  const id = session.meta.sessionId, entry = this.hosts.get(session.meta.host)!;
  await entry.link.ensure(this.reporterFor(session));
  {
   let finish!: () => void;
   const promise = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("The previous Pi process did not close.")), 15_000);
    finish = () => { clearTimeout(timer); resolve(); };
   });
   void promise.catch(() => {});
   this.closing.set(id, { promise, finish, closed: false, exited: false });
   entry.link.send({ type: "close", sessionId: id });
   await promise;
  }
  this.opened.delete(id); this.contextUsage.disconnect(id); this.modelSnapshots.delete(id); this.observedModels.delete(id);
  this.status(session, "starting", "Switching account…");
  await this.openSession(session); await this.waitUntilOpened(id, 30_000);
 }
 private applyAccountSwitch(sessionId: string): Promise<void> {
  const active = this.accountChanges.get(sessionId); if (active) return active;
  const run = (async () => {
   await this.modelChanges.get(sessionId)?.catch(() => {});
   const session = this.mustGet(sessionId), change = session.meta.piAccountSwitch;
   if (!change || this.isBusy(sessionId)) return;
   const oldModel = change.previousModel;
   if (session.state === "archived") {
    if (change.defaultModel && change.model) this.modelPrefs.setHost(session.meta.host, change.model, session.meta.agent);
    this.updatePiMeta(sessionId, { piAccounts: { ...change.previous, [change.provider]: change.accountId }, model: change.model, piAccountSwitch: undefined }); this.emitRoster(); return;
   }
   let savedFile = this.agentSessionFiles.get(sessionId);
   try {
    if (!this.opened.has(sessionId)) { await this.openSession(session); await this.waitUntilOpened(sessionId, 30_000); }
    if (this.opened.has(sessionId)) {
     const state = await this.rpc(sessionId, { type: "get_state" });
     const data = state.data as {sessionFile?: string; isStreaming?: boolean; isCompacting?: boolean; messageCount?: number};
     if (data?.isStreaming || data?.isCompacting) return;
     if (session.meta.piAccountSwitch !== change) return;
     if (data?.sessionFile && existsSync(data.sessionFile)) { savedFile = data.sessionFile; this.agentSessionFiles.set(sessionId, data.sessionFile); this.updatePiMeta(sessionId, { agentSessionFile: data.sessionFile }); }
     else if (!data.messageCount) { savedFile = undefined; this.agentSessionFiles.delete(sessionId); this.updatePiMeta(sessionId, { agentSessionFile: undefined }); }
     else throw new Error("The saved conversation file is unavailable.");
    }
    if (!this.opened.has(sessionId) && savedFile && !existsSync(savedFile)) throw new Error("The saved Pi conversation is unavailable; the account was not changed.");
    this.updatePiMeta(sessionId, { piAccountSwitch: { ...change, phase: "switching" }, piAccounts: { ...change.previous, [change.provider]: change.accountId }, model: change.model });
    this.emitRoster();
    await this.restartPiProcess(session);
    const state = await this.rpc(sessionId, { type: "get_state" });
    const data = state.data as { model?: unknown; thinkingLevel?: string; sessionFile?: string };
    const wanted = splitModel(change.model!);
    const actual = toModelOption(data?.model);
    if (actual?.id !== (wanted && joinModel(wanted)) || (wanted?.thinking && wanted.thinking !== data?.thinkingLevel) || (savedFile && data?.sessionFile !== savedFile)) throw new Error("Pi could not confirm the saved conversation and model.");
    if (change.defaultModel && change.model) this.modelPrefs.setHost(session.meta.host, change.model, session.meta.agent);
    this.updatePiMeta(sessionId, { piAccountSwitch: undefined, piAccountError: undefined });
    this.noticeEvent(sessionId, `Account changed to ${this.piAccounts!.account(change.accountId).label}.`, "info", true);
   } catch (error) {
    if (savedFile) this.agentSessionFiles.set(sessionId, savedFile);
    this.updatePiMeta(sessionId, { agentSessionFile: savedFile, piAccounts: change.previous, model: oldModel, piAccountSwitch: undefined, piAccountError: (error as Error).message });
    try { await this.restartPiProcess(session); }
    catch { this.dead(session, "Account switch failed. Your conversation is saved; reconnect or select another account."); }
   }
   this.modelCatalogs.clear(); this.emitRoster();
  })();
  this.accountChanges.set(sessionId, run);
  void run.finally(() => { this.accountChanges.delete(sessionId); }).catch(() => {});
  return run;
 }

 private updatePiMeta(sessionId: string, patch: Partial<PersistedMeta>): void {
  const session = this.sessions.get(sessionId);
  if (session) Object.assign(session.meta, patch);
  this.updateMeta(sessionId, patch);
 }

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
						: hostConfig.runner === "mcodex" ? new McodexRunner(hostConfig, deps, () => this.liveNativeSessions(name).length > 0) : new SlurmRunner(hostConfig, deps);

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

        this.restoreNativeDetaches();
		this.restore();
		this.startSupervisor();
		// Recovery cannot depend on the phone reconnecting or sending a nudge.
		const recoveries = [...this.metas].filter(([, meta]) => meta.recovery && meta.recovery.status !== "failed" && !meta.archived);
		queueMicrotask(() => {
			if (this.stopping) return;
            this.retryNativeDetaches();
            for(const session of this.sessions.values()) {
                if(this.isNative(session.meta.sessionId) && this.metas.get(session.meta.sessionId)?.nativeInterrupted && session.state!=="archived") {
                    void this.ensureAttached(session.meta.sessionId,{probeOnly:true}).catch(error=>this.log(`[native] active thread reattach: ${(error as Error).message}`));
                }
            }
			for (const [id, meta] of recoveries) {
				if (this.metas.get(id)?.recovery?.id !== meta.recovery!.id) continue;
				void this.ensureAttached(id).catch((err) => this.failRecovery(id, meta.recovery!.id, (err as Error).message));
			}
		});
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
				if (this.nativeDetaches.has(meta.sessionId)) { this.discard(meta.sessionId); continue; }
				if (meta.closed || !hostConfig) continue;
				const log = new SessionLog(this.sessionDir, {
					sessionId: meta.sessionId,
					host: meta.host,
                    publicHost: meta.publicHost ?? hostConfig.publicHost, native:meta.native,
					targetCluster: meta.targetCluster,
					cwd: meta.cwd,
					title: meta.title,
					titleSource: meta.titleSource,
					createdAt: meta.createdAt,
					parentId: meta.parentId,
					rootId: meta.rootId,
					createdBy: meta.createdBy,
					depth: meta.depth,
					agent: meta.agent,
					// Bindings adopted before the rename recorded the pi format as "atom".
					history: meta.history && (meta.history.kind as string) === "atom" ? { ...meta.history, kind: "pi" } : meta.history,
					model: meta.model,
                    piAccounts: meta.piAccounts, piAccountSwitch: meta.piAccountSwitch, piAccountError: meta.piAccountError,
					workflowVersion: meta.workflowVersion,
					task: meta.task,
					pendingPrompt: meta.pendingPrompt,
					pendingOrigin: meta.pendingOrigin,
					wakeRetry: meta.wakeRetry,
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
						log.meta.titleSource = meta.titleSource = "fallback";
						this.persistMeta(meta);
					}
				}
				this.sessions.set(meta.sessionId, log);
				this.metas.set(meta.sessionId, meta);
                if(hostConfig.runner==="mcodex" && !meta.archived) {
                    if(meta.nativeInterrupted) this.interruptedTurns.add(meta.sessionId);
                    else this.rememberNativeInterruption(log);
                }
				if (meta.recovery && meta.recovery.status !== "failed" && !meta.archived) this.interruptedTurns.add(meta.sessionId);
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

	private status(session: SessionLog, state: SessionState, detail?: string, rseq?: number): void {
		if (state === "dead" || state === "archived") this.finishOpenWaiters(session.meta.sessionId, detail || `the session is ${state}`);
		if (session.state === state && session.detail === detail && rseq === undefined) return;
		const entry = session.append({ type: "status", sessionId: session.meta.sessionId, state, detail, rseq });
		this.emit(session.meta.sessionId, entry);
		// The list shows state, and this is guarded on an actual change, so the
		// roster push here is bounded by real transitions rather than by traffic.
		this.emitRoster();
	}

	/** A child that cannot run becomes durable History, never restart churn. */
	private dead(session: SessionLog, detail: string): void {
		const recovery = this.metas.get(session.meta.sessionId)?.recovery;
		if (recovery) this.failRecovery(session.meta.sessionId, recovery.id, detail);
		this.cancelNativeReopen(session.meta.sessionId);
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
		session.meta.titleSource = "fallback";
		this.updateMeta(session.meta.sessionId, { title, titleSource: "fallback" });
	}

	private reporterFor(session: SessionLog): StatusReporter {
		return (state, detail) => {
			if (!this.stopping && this.sessions.get(session.meta.sessionId) === session && session.state !== "archived" && session.state !== "dead") {
				this.status(session, state, detail);
			}
		};
	}

	// ── public API ────────────────────────────────────────────────────────────

	hostNames(): string[] {
		return [...this.hosts.entries()].filter(([,entry]) => !entry.config.publicHost).map(([name])=>name);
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
                publicHost: entry.config.publicHost, native: entry.config.runner === "mcodex",
				connected,
				sessions: activity.liveSessions,
				busy: activity.busySessions,
				lastActivity: activity.lastActivity,
				allocationState: entry.config.runner === "slurm" ? entry.link.allocationState : undefined,
				lastSeenAt: entry.link.lastSeenAt || undefined,
				...((entry.link.node || entry.config.mcodexNode) ? {node:entry.link.node || entry.config.mcodexNode}: {}),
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
            if(entry.config.publicHost) continue;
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
			.filter(([, entry]) => !entry.config.publicHost && entry.config.runner !== "local" && historyAgent(entry) !== undefined)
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
					contextUsage: this.contextUsage.get(sessionId),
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
	async models(sessionId: string, refresh = false, onUpdate?: (info: ModelInfo) => void): Promise<ModelInfo> {
		const session = this.mustGet(sessionId);
		const entry = this.hosts.get(session.meta.host);
		const agent = session.meta.agent ?? entry?.config.agent;
		const def = agentDef(entry, agent);
		const configuredModels = this.configuredModelOptions(session.meta.host, session.meta.agent);
		const cacheKey = JSON.stringify([session.meta.host, agent, session.meta.cwd, session.meta.piAccounts ?? null]);
		const cached = this.modelCatalogs.get(cacheKey);
		const pinned = !this.isNative(sessionId) && session.meta.model && !isUnsupportedChatGptCodexModel(session.meta.model)
			? session.meta.model
			: undefined;
		const hostDefault = this.isNative(sessionId) ? undefined : [this.modelPrefs.forHost(session.meta.host, agent), def?.model]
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
			resolved: this.isNative(sessionId) ? undefined : this.resolveModel(session),
		};
		const previous = this.modelSnapshots.get(sessionId);
		if (previous && previous.resolved === info.resolved && previous.pinned === info.pinned) {
			info.current = previous.current;
			info.reasoning = previous.reasoning;
			info.reasoningLevels = previous.reasoningLevels;
		}
		const initialRef = splitModel(info.current ?? info.pinned ?? info.resolved ?? "");
		const initialOption = info.models.find((m) => m.id === (initialRef && joinModel(initialRef)));
		info.reasoningLevels = initialOption?.reasoningLevels ?? info.reasoningLevels;
		info.defaultReasoning = initialOption?.defaultReasoning;
		info.reasoningDescriptions = initialOption?.reasoningDescriptions;
		if (isReasoningLevel(initialRef?.thinking)) info.reasoning = initialRef.thinking;
		if (!this.opened.has(sessionId)) {
			info.detail = this.isNative(sessionId) ? "Connect the native conversation to read and change its settings" : "the agent is not running; this choice applies when the session resumes";
			return info;
		}
		let currentOption: ModelOption | undefined;
		const update = (): void => {
			const ref = splitModel(info.current ?? info.pinned ?? info.resolved ?? "");
			const option = info.models.find((model) => model.id === (ref && joinModel(ref))) ?? currentOption;
			if (option) {
				info.reasoningLevels = option.reasoningLevels ?? [];
				info.defaultReasoning = option.defaultReasoning;
				info.reasoningDescriptions = option.reasoningDescriptions;
			}
			onUpdate?.({ ...info, refreshing: true });
		};
		update();
		const catalogRequest = (async () => {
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
			update();
		})();
		// Publish either answer as soon as it arrives; a slow catalog must not
		// hide the current selection, and a slow state read must not hide choices.
		const stateRequest = (async () => {
			try {
				const state = await this.rpc(sessionId, { type: "get_state" });
				const data = state.data as { model?: unknown; thinkingLevel?: unknown; atomicModelSelection?: boolean; activeModel?: string; activeThinkingLevel?: unknown } | undefined;
				if (data?.atomicModelSelection) this.atomicModelSelection.add(sessionId);
				currentOption = toModelOption(data?.model);
				if (currentOption) info.current = currentOption.id;
				if (isReasoningLevel(data?.thinkingLevel)) info.reasoning = data.thinkingLevel;
				info.appliesNextTurn = !this.isNative(sessionId) && this.isBusy(sessionId);
				if (data?.activeModel) info.activeCurrent = `openai/${data.activeModel}`;
				if (isReasoningLevel(data?.activeThinkingLevel)) info.activeReasoning = data.activeThinkingLevel;
			} catch {
				// Leave `current` absent; the phone falls back to showing the pin.
			}
			update();
		})();
		await Promise.all([catalogRequest, stateRequest]);
		const selectedRef = splitModel(info.current ?? info.pinned ?? info.resolved ?? "");
		const selectedId = selectedRef ? joinModel(selectedRef) : undefined;
		const selectedOption = info.models.find((model) => model.id === selectedId) ?? currentOption;
		info.reasoningLevels = selectedOption?.reasoningLevels ?? [];
		info.defaultReasoning = selectedOption?.defaultReasoning;
		info.reasoningDescriptions = selectedOption?.reasoningDescriptions;
		if (!info.reasoning && isReasoningLevel(selectedRef?.thinking)) info.reasoning = selectedRef.thinking;
		const warning = this.proxyWarning(info.current ?? info.resolved);
		if (warning) info.detail = info.detail ? `${info.detail}. ${warning}` : warning;
		this.modelSnapshots.set(sessionId, info);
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
		const data = res.data as { models?: unknown; catalog?: ModelInfo["catalog"]; atomicModelSelection?: boolean; contextWindowUpdated?: boolean } | undefined;
		if (data?.contextWindowUpdated) this.contextUsage.refresh(sessionId);
		if (data?.atomicModelSelection) this.atomicModelSelection.add(sessionId);
		if (!Array.isArray(data?.models)) throw new Error("The agent returned an invalid model catalog");
		const models = data.models.map(toModelOption).filter((m): m is ModelOption => !!m && !isUnsupportedChatGptCodexModel(m.id));
		if (def?.reasoningLevels) for (const model of models) {
			model.reasoningLevels = model.reasoningLevels?.filter((level) => def.reasoningLevels!.includes(level));
			if (model.defaultReasoning && !model.reasoningLevels?.includes(model.defaultReasoning)) model.defaultReasoning = undefined;
		}
		return { models, catalog: data.catalog ?? { source: "registry", stale: false } };
	}

	async setModel(sessionId: string, model: string, forNewSessions = false): Promise<ModelInfo> {
        if(this.isNative(sessionId) && forNewSessions) throw new Error("Native model settings apply to this conversation only");
        const session = this.mustGet(sessionId), provider = splitModel(model)?.provider;
        if (provider && session.meta.piAccounts && !session.meta.piAccounts[provider] && this.piAccounts?.manages(session.meta.host, session.meta.agent ?? "pi")) {
            const id = this.piAccounts.snapshot().defaults?.[provider];
            if (id) { await this.selectPiAccount(sessionId, id, model, forNewSessions); return this.models(sessionId); }
        }
		return this.serializeModelChange(sessionId, () => this.changeModelSelection(sessionId, model, undefined, forNewSessions));
	}

	setReasoning(sessionId: string, level: ReasoningLevel | "default", forNewSessions = false): Promise<ModelInfo> {
        if(this.isNative(sessionId) && forNewSessions) return Promise.reject(new Error("Native model settings apply to this conversation only"));
		if (level !== "default" && !isReasoningLevel(level)) return Promise.reject(new Error(`unknown reasoning level "${String(level)}"`));
		return this.serializeModelChange(sessionId, () => this.changeModelSelection(sessionId, undefined, level, forNewSessions));
	}

	private serializeModelChange(sessionId: string, change: () => Promise<ModelInfo>): Promise<ModelInfo> {
		const result = (this.modelChanges.get(sessionId) ?? Promise.resolve()).catch(() => {}).then(async () => {
			this.contextUsage.selection(sessionId, true);
			try { return await change(); }
			finally { this.contextUsage.selection(sessionId, false); }
		});
		this.modelChanges.set(sessionId, result);
		void result.finally(() => { if (this.modelChanges.get(sessionId) === result) this.modelChanges.delete(sessionId); }).catch(() => {});
		return result;
	}

 private async changeNativeModelSelection(sessionId:string,wanted:string|undefined,effort:ReasoningLevel|"default"|undefined):Promise<ModelInfo> {
  const session=this.mustGet(sessionId);
  this.assertNativeWritable(session);
  if(!this.opened.has(sessionId)) throw new Error("Connect the native conversation before changing its settings");
  const available=await this.models(sessionId,true);
  const observed=this.requireNativeSuccess(await this.rpc(sessionId,{type:"get_state"}));
  if(observed.native) this.recordNativeState(sessionId,observed.native as import("./protocol.js").NativeCodexState);
  const current=toModelOption(observed.model);
  const requested=wanted?.trim() ?? current?.id;
  if(!requested) throw new Error("Native conversation did not report its current model");
  const matched=matchModel(requested,available.models);
  if(matched==="ambiguous") throw new Error("Name the model as provider/id");
  const ref=splitModel(requested) ?? (matched && splitModel(matched.id));
  if(!ref) throw new Error("Name the model as provider/id");
  const option=matched || undefined;
  const explicit=effort ?? ref.thinking;
  let reasoning=explicit==="default" ? option?.defaultReasoning : explicit ?? (isReasoningLevel(observed.thinkingLevel) ? observed.thinkingLevel : undefined);
  if(explicit==="default" && !reasoning) throw new Error("The daemon has not advertised a default effort for this model");
  if(reasoning && option?.reasoningLevels && !option.reasoningLevels.includes(reasoning)) {
   if(explicit) throw new Error(`The model does not support reasoning level "${reasoning}"`);
   reasoning=option.defaultReasoning;
  }
  const history=new McodexHistory(this.config,this.config.stateDir);
  if(session.meta.publicHost && history.enabled(session.meta.publicHost)) {
   await this.claimNativeOwner(sessionId);
   await history.validate(session.meta.publicHost,this.agentSessionFiles.get(sessionId)!);
  }
  // The native daemon owns settings and concurrent terminal clients. A refused
  // change or mismatch never writes a stale previous pair back to that daemon.
  this.requireNativeSuccess(await this.rpc(sessionId,{type:"set_model",provider:ref.provider,modelId:ref.modelId,reasoning}));
  const confirmed=this.requireNativeSuccess(await this.rpc(sessionId,{type:"get_state"}));
  if(confirmed.native) this.recordNativeState(sessionId,confirmed.native as import("./protocol.js").NativeCodexState);
  const actual=toModelOption(confirmed.model);
  if(actual?.id!==joinModel(ref) || (reasoning && confirmed.thinkingLevel!==reasoning)) throw new Error("Native settings changed concurrently. Refresh to see the conversation's current settings.");
  this.observedModels.set(sessionId,actual.id);
  session.meta.model=undefined;
  this.updateMeta(sessionId,{model:undefined,observedModel:actual.id});
  this.contextUsage.model(sessionId,actual.id);
  this.contextUsage.refresh(sessionId);
  this.emitRoster();
  return this.models(sessionId,true);
 }

	/** Persist the confirmed pair; serialize device races and undo partial legacy switches. */
	private async changeModelSelection(sessionId: string, wanted: string | undefined, effort: ReasoningLevel | "default" | undefined, forNewSessions: boolean): Promise<ModelInfo> {
		const session = this.mustGet(sessionId);
        if(this.isNative(sessionId)) return this.changeNativeModelSelection(sessionId,wanted,effort);
        if (session.meta.piAccountSwitch) throw new Error("Finish or cancel the account switch before changing models.");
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
		this.contextUsage.model(sessionId, joinModel(ref));
		this.contextUsage.refresh(sessionId);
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
			if (session.meta.task.status === "running") this.endTurnWithoutOutcome(sessionId, "The restored agent is idle; inspect its saved output before claiming task completion.");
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
	/**
	 * Watches that will wake a session, as the control plane counts them. Set
	 * there because it owns the watches; this file must not import them.
	 */
	private watchedDependencies?: (sessionId: string) => boolean;
	setDependencyProbe(probe: (sessionId: string) => boolean): void {
		this.watchedDependencies = probe;
	}
	/**
	 * Whether work this session is waiting on is still out: a child still at it,
	 * or a watch that will wake it. While there is, a turn that ends without an
	 * outcome is a pause in the task, not its result.
	 */
	hasPendingDependencies(sessionId: string): boolean {
		const children = this.children(sessionId).some(s => this.isBusy(s.meta.sessionId) || s.meta.pendingPrompt || s.meta.task?.status === "waiting");
		return children || (this.watchedDependencies?.(sessionId) ?? false);
	}
	/**
	 * The turn ended and the agent reported no outcome. With dependencies still
	 * out it is waiting for them — a parent's watch must not fire on it, as it
	 * did on 2026-10-11 when a child acknowledged a clarification while its
	 * endpoint jobs were still running.
	 *
	 * Otherwise only a delegated task owes an outcome, and is partial without
	 * one. A chat the user started answers them in the transcript: once its
	 * agent had called `session_result`, every later reply ended "partial —
	 * without recording a task outcome", and a watch on the chat quoted that
	 * instead of the answer. There the task is dropped, and the chat is a chat
	 * again until it next reports or waits.
	 */
	private endTurnWithoutOutcome(sessionId: string, remainingWork: string): void {
		if (this.hasPendingDependencies(sessionId)) this.setTask(sessionId, { status: "waiting", remainingWork: "Waiting for watched dependencies; resume and verify outputs when woken." });
		else if (this.mustGet(sessionId).meta.createdBy === "agent") this.setTask(sessionId, { status: "partial", remainingWork });
		else this.clearTask(sessionId);
	}
	private clearTask(sessionId: string): void {
		this.mustGet(sessionId).meta.task = undefined;
		this.updateMeta(sessionId, { task: undefined });
		this.emitRoster();
	}
	/**
	 * The task id a new instruction runs under. A message to a session whose
	 * task is unfinished — a clarification while its job runs — continues that
	 * task, so watches on it stay valid; after an outcome it starts a new one.
	 */
	private taskIdFor(session: SessionLog, origin: "user" | "wake" | undefined): string {
		const task = session.meta.task;
		return task && (origin === "wake" || ["queued", "running", "waiting"].includes(task.status)) ? task.id : randomUUID();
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
		this.setTask(sessionId, { id: this.taskIdFor(session, origin), status: "queued", summary: undefined, artifacts: undefined, remainingWork: undefined });
	}
	setWakeRetry(sessionId: string, wakeRetry: SessionLogMeta["wakeRetry"]): void {
		this.mustGet(sessionId).meta.wakeRetry = wakeRetry;
		this.updateMeta(sessionId, { wakeRetry });
	}
	clearQueuedPrompt(sessionId: string): void {
		const session = this.mustGet(sessionId);
		session.meta.pendingPrompt = undefined;
		session.meta.wakeRetry = undefined;
		this.updateMeta(sessionId, { pendingPrompt: undefined, wakeRetry: undefined });
	}

	async create(opts: CreateOptions): Promise<SessionLog> {
        const publicConfig = this.hosts.get(opts.host)?.config;
        if(publicConfig?.mcodexNodes?.length && (opts.agent ?? publicConfig.agent)==="codex") {
            // An existing thread runs where its history is owned, as adoption
            // does. Any node with a free allocation would resume it against
            // another home, or have every prompt refused by ownership.
            if(opts.threadId) {
                const owned=await this.nativeThreadOwner(opts.host,opts.threadId);
                return this.create({...opts,host:`${opts.host}@${owned.node}`,agent:"codex",
                    history:opts.history ?? {kind:"codex",agent:"codex",threadId:opts.threadId,through:0}});
            }
            if(publicConfig.mcodexNewSessions!==false) {
                const node=await chooseMcodexNode(publicConfig);
                return this.create({...opts,host:`${opts.host}@${node}`,agent:"codex"});
            }
        }
		const entry = this.hosts.get(opts.host);
		if (!entry) throw new Error(`unknown host "${opts.host}"`);
        if(entry.config.runner==="mcodex" && opts.model!==undefined) throw new Error("Choose native conversation settings after the session connects");
		if (opts.agent && !entry.config.agentDefs[opts.agent]) {
			const known = Object.keys(entry.config.agentDefs).sort().join(", ");
			throw new Error(`host "${opts.host}" cannot run agent "${opts.agent}" — it runs: ${known}`);
		}

		const parent = opts.parentId ? this.metas.get(opts.parentId) : undefined;
		if (opts.parentId && !parent) throw new Error(`unknown parent session "${opts.parentId}"`);

		const agent = opts.agent ?? entry.config.agent;
		const bindings = await this.piAccounts?.bindings(opts.host, agent, parent && this.piAccounts?.manages(parent.host, parent.agent ?? "pi") ? parent.piAccounts : undefined, opts.piAccountId);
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

		if (opts.createdBy === "agent" && opts.cwd && !opts.nativeSubagent) {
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
            piAccounts: bindings,
			pendingPrompt: opts.pendingPrompt,
			sessionId,
			host: opts.host,
            publicHost: entry.config.publicHost,
            native: entry.config.runner === "mcodex" ? {node:entry.config.mcodexNode, ...(opts.nativeSubagent ? {subagent:opts.nativeSubagent,threadId:opts.threadId} : {})} : undefined,
			targetCluster,
			cwd,
			title: opts.title,
			titleSource: opts.title ? opts.titleSource ?? (opts.parentId ? "parent" : "user") : undefined,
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
		if (opts.piAccountId && this.piAccounts) {
            const selected = this.piAccounts.account(opts.piAccountId);
            const configured = opts.model ?? this.hostModel(opts.host, agent);
            if (configured && splitModel(configured)?.provider !== selected.provider) throw new Error("Choose an account for the default model's provider, or choose the account inside the new chat.");
        }
        if (opts.model !== undefined) meta.model = this.resolvePin(opts.host, agent, opts.model);
		if (opts.effortReason) meta.effortReason = opts.effortReason.slice(0, 400);
		// Every session gets a credential, not just agent-created ones: the phone's
		// own session is exactly the one you want to be able to delegate from.
		if (this.config.agentControl.enabled && !opts.nativeSubagent) {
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
		void this.openSession(session).catch((err) => this.failOpen(session, err as Error));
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
		const argv = buildAgentArgv(entry.config, {
			targetCluster: session.meta.targetCluster,
			agent: session.meta.agent,
			model: entry.config.runner === "mcodex" ? undefined : this.resolveModel(session),
			resume: this.agentSessionFiles.get(session.meta.sessionId),
			delegation: this.config.agentControl.enabled,
			depth: session.meta.depth,
			maxDepth: this.config.agentControl.maxDepth,
			watches: this.config.watches.enabled,
		});
        return session.meta.piAccounts && this.piAccounts?.manages(session.meta.host, session.meta.agent ?? "pi")
            ? this.piAccounts.launcher(session.meta.piAccounts, argv) : argv;
	}

	/** Ensure the runner has a child for this session, and we are attached to it. */
	private async openSession(session: SessionLog, opts?: { probeOnly?: boolean }): Promise<void> {
        this.assertNativeWritable(session, true);
        await this.prepareNativeHome(session);
        if (!session.meta.piAccounts && this.piAccounts?.manages(session.meta.host, session.meta.agent ?? "pi")) {
            await this.piAccounts.bindings(session.meta.host, session.meta.agent ?? "pi");
            this.updatePiMeta(session.meta.sessionId, { piAccounts: { ...this.piAccounts.snapshot().legacy } });
        }
		const entry = this.hosts.get(session.meta.host);
		if (!entry) throw new Error(`unknown host "${session.meta.host}"`);
		const report = this.reporterFor(session);

		await entry.link.ensure(report, session.meta.native?.subagent ? {probeOnly:true} : opts);
		// An archive, deletion or shutdown may have completed while the link was starting.
		if (this.stopping || this.sessions.get(session.meta.sessionId) !== session || session.state === "archived" || session.state === "dead") return;
		this.openRefusals.delete(session);
		// A move may have acquired its fence while startup awaited the link.
		this.assertNativeWritable(session, true);
		if (this.isNative(session.meta.sessionId)) this.nativeOpening.add(session.meta.sessionId);
		const sent = entry.link.send({
			type: "open",
			sessionId: session.meta.sessionId,
			cwd: session.meta.cwd,
			env: { ...entry.runner.childEnv(this.childSession(session)), ...this.nativeRuntimeEnv(session), ...(session.meta.targetCluster ? { AGENT_REMOTE_TARGET_CLUSTER: session.meta.targetCluster } : {}) },
			argv: this.agentArgv(entry, session),
		});
		if (!sent) this.refuseOpen(session, "the runner link went down before the agent could start");
	}

	/** Re-establish every live session on a host after the link came back. */
	private async reattachAll(hostName: string): Promise<void> {
		if (this.nativeMaintenanceHosts.has(hostName)) return;
		const entry = this.hosts.get(hostName);
		if (!entry) return;
        this.flushNativeDetaches(hostName);
		for (const session of this.sessions.values()) {
			if (this.nativeOwner(session)?.handoff) continue;
			if (session.meta.host !== hostName || session.state === "dead" || session.meta.pendingPrompt || this.accountChanges.has(session.meta.sessionId)) continue;
			if (session.state === "archived") {
				// An archive requested while the link was down may have missed its
				// close. Do not reattach it; clean up the remote child if it survived.
				// Only one the runner says it still holds: closing every archived
				// session on every reconnect sent 177 closes to a cluster host each time, and
				// every one came back as "no such session".
				if(entry.config.runner !== "mcodex") {
					if (entry.link.holds(session.meta.sessionId)) entry.link.send({ type: "close", sessionId: session.meta.sessionId });
				}
                else if(this.metas.get(session.meta.sessionId)?.nativeDetachPending) entry.link.send({type:"open",sessionId:session.meta.sessionId,attachOnly:true,cwd:session.meta.cwd,
                    env:{...entry.runner.childEnv(this.childSession(session)),...this.nativeRuntimeEnv(session)},argv:this.agentArgv(entry,session)});
				continue;
			}
			// A prompt may have opened its own session while the reconnect loop
			// was sleeping. It already belongs to this connection; leave its new
			// in-flight turn intact and restore only the remaining sessions.
			if (this.opened.has(session.meta.sessionId)) continue;
			if (this.nativeOpening.has(session.meta.sessionId)) continue;
			this.status(session, "reconnecting", "re-attaching");
			// `open` is idempotent — it resumes an existing child rather than
			// spawning a second one — and its reply says which child we got and
			// how far along it is. The attach is left to that reply (see the
			// `opened` handler): only it can tell a surviving child, whose
			// backlog we want, from a fresh one, whose numbering starts over.
			// Asking here as well meant asking blind, and asking twice.
			this.openRefusals.delete(session);
			if (this.isNative(session.meta.sessionId)) this.nativeOpening.add(session.meta.sessionId);
			const sent = entry.link.send({
				type: "open",
				sessionId: session.meta.sessionId,
				cwd: session.meta.cwd,
				env: { ...entry.runner.childEnv(this.childSession(session)), ...this.nativeRuntimeEnv(session), ...(session.meta.targetCluster ? { AGENT_REMOTE_TARGET_CLUSTER: session.meta.targetCluster } : {}) },
				argv: this.agentArgv(entry, session),
			});
			if (!sent) this.refuseOpen(session, "the runner link went down before the agent could start");
		}
	}

 private nativeMoves = new Map<string, {action:"move"|"retry"|"cancel";target?:string;work:Promise<void>}>();
 private nativeOpening = new Set<string>();
 private nativeMaintenanceHosts = new Set<string>();
 private nativeStderr = new Map<string, string>();
 private nativeReopens = new Map<string, {attempts:number;timer?:NodeJS.Timeout;openedAt?:number}>();
 /**
  * Bring back an adapter that exited while its session was live.
  *
  * Without this the session stayed "reconnecting" and busy with nothing
  * scheduled to change either, and a startup refusal never reached the phone.
  */
 private reopenNative(session:SessionLog,hostName:string,reason:string):void {
  const id=session.meta.sessionId, entry=this.hosts.get(hostName);
  // A move detaches on purpose and waits for exactly this exit. A runner that
  // is itself going away is restored by reattachAll once the link is back.
  if(this.nativeMaintenanceHosts.has(hostName) || this.nativeOwner(session)?.handoff || !entry?.link.connected || this.releasing.has(hostName)) {
   this.status(session,"reconnecting",reason);
   return;
  }
  const reopen=this.nativeReopens.get(id) ?? {attempts:0};
  clearTimeout(reopen.timer);
  if(reopen.openedAt && Date.now()-reopen.openedAt>=NATIVE_REOPEN_STABLE_MS) reopen.attempts=0;
  reopen.openedAt=undefined;
  const delay=NATIVE_REOPEN_DELAYS_MS[reopen.attempts];
  if(delay===undefined) {this.cancelNativeReopen(id);this.dead(session,reason);return;}
  reopen.attempts++;
  this.nativeReopens.set(id,reopen);
  this.status(session,"reconnecting",`${reason} — reconnecting`);
  reopen.timer=setTimeout(()=>{
   reopen.timer=undefined;
   if(this.stopping || this.sessions.get(id)!==session || session.state==="archived" || session.state==="dead") return;
   // The link can disappear during the delay or prepareNativeHome's awaits.
   // An automatic adapter retry may only rejoin an existing allocation.
   void this.ensureAttached(id,{probeOnly:true}).catch(error=>this.reopenNative(session,hostName,(error as Error).message));
  },delay);
  reopen.timer.unref?.();
 }
 private liveNativeSessions(hostName:string):SessionLog[] {
  return [...this.sessions.values()].filter(session=>session.meta.host===hostName && session.state!=="archived" && session.state!=="dead");
 }
 private cancelNativeReopen(sessionId:string):void {
  clearTimeout(this.nativeReopens.get(sessionId)?.timer);
  this.nativeReopens.delete(sessionId);
 }
 private assertNativeWritable(session: SessionLog, viewing = false): void {
  if (!viewing && session.meta.native?.subagent?.readOnly) {
   throw new Error(session.meta.native.subagent.reason ?? "This Codex subagent is read-only. Send instructions in its parent conversation.");
  }
  if (this.nativeMaintenanceHosts.has(session.meta.host) || this.nativeOwner(session)?.handoff) {
   throw new Error("Conversation maintenance is incomplete. Retry or recover the move in Details before writing.");
  }
 }
 /** Detach subscriptions without interrupting native turns or killing adapters. */
 private async detachNativeForHandoff(hosts: string[]): Promise<void> {
  const sessions = [...this.sessions.values()].filter(session => hosts.includes(session.meta.host) && this.isNative(session.meta.sessionId));
  for (const session of sessions) {
   if (this.nativeOpening.has(session.meta.sessionId)) throw new Error("Codex is still connecting. Wait for it to finish before moving the conversation.");
   if (this.isBusy(session.meta.sessionId)) throw new Error("Finish active work on both nodes before moving the conversation");
  }
  for (const session of sessions) {
   const id = session.meta.sessionId, entry = this.hosts.get(session.meta.host);
   if (!this.opened.has(id) || !entry?.link.connected) continue;
   const data = this.requireNativeSuccess(await this.rpc(id, {type:"get_state"}));
   const native = data.native as import("./protocol.js").NativeCodexState | undefined;
   if (!native || native.turnId || native.busyUnknown || native.requests?.length || (Array.isArray(native.queue) && native.queue.length)) {
    throw new Error("Codex has active or unresolved work. Finish it before moving the conversation.");
   }
   this.requireNativeSuccess(await this.rpc(id, {type:"detach"}));
   const deadline = Date.now() + 10_000;
   while (this.opened.has(id) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50));
   if (this.opened.has(id)) throw new Error("A Codex subscription is still active; no work was interrupted. Retry after it finishes.");
  }
 }
 private nativeOwner(session:SessionLog):CodexOwnership|undefined {
  const host=session.meta.publicHost, thread=this.agentSessionFiles.get(session.meta.sessionId);
  return host && this.config.hosts[host]?.mcodexNodes?.length && thread && this.isNative(session.meta.sessionId) ? new McodexHistory(this.config,this.config.stateDir).ownership(host).get(thread) : undefined;
 }
 private applyNativeOwner(host:string,thread:string,owner:CodexOwnership):void {
  for(const session of this.sessions.values()) {
   if(session.meta.publicHost!==host || this.agentSessionFiles.get(session.meta.sessionId)!==thread) continue;
   const id=session.meta.sessionId;
   const native={...session.meta.native,threadId:thread,handoff:owner.handoff,handoffAvailable:this.config.hosts[host]?.mcodexHandoff === true};
   // Rebind only after activation finished. Until then every old route is fenced.
   const nextHost=owner.handoff ? session.meta.host : `${host}@${owner.sourceId}`;
   if(nextHost!==session.meta.host) {
    this.opened.delete(id); this.streaming.delete(id); this.awaitingTurn.delete(id);
    this.failPendingRpc(id,"Conversation moved to another node");
    this.contextUsage.disconnect(id);
    Object.assign(native,{node:owner.sourceId,codexHome:owner.codexHome,requests:[],queue:[],turnId:null});
   }
   this.updateMeta(id,{host:nextHost,native});
   session.meta.host=nextHost; session.meta.native=native;
   this.emit(id,session.append({type:"event",sessionId:id,event:{type:"native_state",data:native}}));
  }
  this.emitRoster();
 }
 async nativeHandoff(sessionId:string,action:"move"|"retry"|"cancel",automaticTarget?:string):Promise<void> {
  if(!this.isNative(sessionId)) throw new Error("This session has no native conversation");
  const session=this.mustGet(sessionId), host=session.meta.publicHost!, thread=this.agentSessionFiles.get(sessionId);
  if(session.meta.native?.subagent || Object.keys(session.meta.native?.children ?? {}).length) throw new Error("Moving a native subagent tree is not supported. Keep this conversation on its current node.");
  if(!thread) throw new Error("Conversation has not been initialized");
  if(action === "move" && !this.config.hosts[host]?.mcodexHandoff) throw new Error("Cross-node handoff is not enabled on this host yet");
  const key=`${host}/${thread}`, pending=this.nativeMoves.get(key);
  if(pending) {
   if(pending.action!==action || pending.target!==automaticTarget) throw new Error(`Cannot ${action} while ${pending.action} is in progress. This action was not performed; wait for it to finish before trying again.`);
   await pending.work; return;
  }
  const work=(async()=>{
   const service=new McodexHandoff(this.config), owner=service.history.ownership(host).get(thread);
   if(!owner) throw new Error("Conversation ownership is not initialized");
   if(action !== "move" && !owner.handoff) { this.applyNativeOwner(host,thread,owner); return; }
   if(action==="move" && !owner.handoff && this.isBusy(sessionId)) throw new Error("Finish or stop the current turn before moving the conversation");
   const target=owner.handoff?.target ?? automaticTarget ?? (action==="move" ? await service.destination(host,owner.sourceId,false) : undefined);
   if (!target) throw new Error("No other mcodex allocation is ready. Start mcodex on the destination node first.");
   const homes = [owner.handoff?.source ?? owner.sourceId, target].map(node => `${host}@${node}`);
   if (homes.some(home => this.nativeMaintenanceHosts.has(home))) throw new Error("Another conversation is being moved on these nodes");
   homes.forEach(home => this.nativeMaintenanceHosts.add(home));
   try {
    await this.detachNativeForHandoff(homes);
    await service.move(host,thread,action,target,current=>this.applyNativeOwner(host,thread,current));
   } finally {
    homes.forEach(home => this.nativeMaintenanceHosts.delete(home));
    // Maintenance may have put both links to sleep. Rejoin existing compute
    // for all unfenced views, including unrelated conversations on either node.
    for (const candidate of this.sessions.values()) {
     if (!homes.includes(candidate.meta.host) || candidate.state === "archived" || candidate.state === "dead" || this.nativeOwner(candidate)?.handoff) continue;
     void this.ensureAttached(candidate.meta.sessionId,{probeOnly:true}).catch(error=>this.log(`[native] post-handoff reattach: ${(error as Error).message}`));
    }
   }
  })();
  this.nativeMoves.set(key,{action,target:automaticTarget,work});
  try { await work; } finally { this.nativeMoves.delete(key); }
 }
 private async prepareNativeHome(session:SessionLog):Promise<void> {
  if(!this.isNative(session.meta.sessionId)) return;
  // Parent-managed threads must never be independently migrated or scheduled.
  if(session.meta.native?.subagent || Object.keys(session.meta.native?.children ?? {}).length) return;
  const owner=this.nativeOwner(session);
  if(!owner) return;
  if(owner.handoff) {
   this.applyNativeOwner(session.meta.publicHost!,owner.threadId,owner);
   throw new Error("Conversation handoff is incomplete. Retry or recover it in Details.");
  }
  if(session.meta.host!==`${session.meta.publicHost}@${owner.sourceId}`) this.applyNativeOwner(session.meta.publicHost!,owner.threadId,owner);
  if(this.opened.has(session.meta.sessionId)) return;
  if(!this.config.hosts[session.meta.publicHost!]?.mcodexHandoff) return;
  const target=await new McodexHandoff(this.config).destination(session.meta.publicHost!,owner.sourceId,true);
  if(target) await this.nativeHandoff(session.meta.sessionId,"move",target);
 }
 private nativeRuntimeEnv(session:SessionLog):Record<string,string> {
  if(!this.isNative(session.meta.sessionId)) return {};
  const interrupted=this.metas.get(session.meta.sessionId)?.nativeInterrupted;
  const handoff=this.nativeOwner(session)?.lastHandoff;
  return {AGENT_REMOTE_SESSION_ID:session.meta.sessionId,
   ...(session.meta.native?.subagent ? {AGENT_REMOTE_CODEX_PARENT_THREAD_ID:session.meta.native.subagent.parentThreadId,AGENT_REMOTE_CODEX_READ_ONLY:"1"} : {}),
   ...(handoff ? {AGENT_REMOTE_CODEX_HANDOFF:handoff}: {}),
   ...(interrupted ? {AGENT_REMOTE_CODEX_INTERRUPTED_TURN_ID:interrupted.turnId,AGENT_REMOTE_CODEX_INTERRUPTED_GENERATION:interrupted.generation}: {})};
 }
 private rememberNativeInterruption(session:SessionLog):void {
  if(!this.isNative(session.meta.sessionId) || session.state==="archived" || session.state==="dead") return;
  const native=session.meta.native;
  if(native?.subagent) return;
  if(typeof native?.threadId!=="string" || typeof native.turnId!=="string" || !native.turnId || typeof native.generation!=="string") return;
  const nativeInterrupted={threadId:native.threadId,turnId:native.turnId,generation:native.generation,at:Date.now()};
  this.updateMeta(session.meta.sessionId,{nativeInterrupted});
  this.interruptedTurns.add(session.meta.sessionId);
 }
 private nativeClaims=new Map<string,Promise<void>>();
 private claimNativeOwner(sessionId:string):Promise<void> {
  const pending=this.nativeClaims.get(sessionId);if(pending) return pending;
  const session=this.mustGet(sessionId);
  const host=session.meta.publicHost;
  const native=session.meta.native;
  if(native?.subagent) return Promise.resolve();
  const history=new McodexHistory(this.config,this.config.stateDir);
  if(!host || !history.enabled(host)) return Promise.resolve();
  if(typeof native?.threadId!=="string" || typeof native.codexHome!=="string" || typeof native.node!=="string") return Promise.reject(new Error("Native thread ownership is not initialized"));
  const pinned=history.ownership(host).get(native.threadId);
  if(!pinned && (session.meta.history || (native.createdHere!==true && this.metas.get(sessionId)?.nativeCreatedThreadId!==native.threadId))) return Promise.reject(new Error("Unowned resumed Codex history requires an explicit source selection"));
  const promise=history.claimNew(host,native.threadId,native.node,native.codexHome).then(()=>{});
  this.nativeClaims.set(sessionId,promise);
  void promise.finally(()=>{if(this.nativeClaims.get(sessionId)===promise)this.nativeClaims.delete(sessionId);}).catch(()=>{});
  return promise;
 }
 private isNative(sessionId:string):boolean {
  const session=this.sessions.get(sessionId);
  return !!session && this.hosts.get(session.meta.host)?.config.runner==="mcodex";
 }
 private requireNativeSuccess(response:Record<string,unknown>):Record<string,unknown> {
  if(response.success===false) {
   const detail=response.error as {message?:string;code?:string}|undefined;
   throw Object.assign(new Error(typeof response.error==="string" ? response.error : detail?.message ?? "Native request failed"),{code:response.code ?? detail?.code});
  }
  return (response.data ?? {}) as Record<string,unknown>;
 }
 private nativeChildRegistrations=new Map<string,Promise<SessionLog|undefined>>();
 private nativeChildLinks=new Map<string,string>();
 private async registerNativeSubagent(parentId:string,event:Record<string,unknown>):Promise<SessionLog|undefined> {
  const parent=this.sessions.get(parentId);
  if(!parent || !this.isNative(parentId) || parent.state==="archived" || parent.state==="dead") return;
  const parentThread=this.agentSessionFiles.get(parentId) ?? parent.meta.native?.threadId;
  const thread=event.threadId, tool=event.toolCallId;
  if(typeof parentThread!=="string" || event.parentThreadId!==parentThread || typeof thread!=="string" ||
     !/^[a-zA-Z0-9-]+$/.test(thread) || thread===parentThread || typeof tool!=="string" || !tool.startsWith(parentThread+"/")) return;
  const key=`${parent.meta.publicHost}/${thread}`;
  let pending=this.nativeChildRegistrations.get(key);
  if(!pending) {
   pending=(async()=>{
    const bound=parent.meta.native?.children?.[thread];
    // Keep removed views removed when parent history is replayed.
    if(bound && !this.sessions.has(bound)) return;
    let child=bound ? this.sessions.get(bound) : [...this.sessions.values()].find(candidate=>
     candidate.meta.publicHost===parent.meta.publicHost && (this.agentSessionFiles.get(candidate.meta.sessionId) ?? candidate.meta.native?.threadId)===thread);
    if(child && child.meta.host!==parent.meta.host) return;
    let treeParent=parent;
    if(child?.meta.parentId && child.meta.parentId!==parentId) {
     const canonical=this.sessions.get(child.meta.parentId);
     if(!canonical || canonical.meta.host!==parent.meta.host ||
        (this.agentSessionFiles.get(canonical.meta.sessionId) ?? canonical.meta.native?.threadId)!==parentThread) return;
     // Two hub views of one native parent link to one child view. Preserve its
     // canonical tree position, while allowing either parent's activity card.
     treeParent=canonical;
    }
    const agentPath=typeof event.agentPath==="string" ? event.agentPath : thread;
    const subagent={parentThreadId:parentThread,agentPath,readOnly:true,
     reason:"Codex manages this subagent through its parent. Send instructions in the parent conversation."};
    if(!child) child=await this.create({host:parent.meta.host,agent:"codex",parentId,createdBy:"agent",
     cwd:parent.meta.cwd,title:agentPath.split("/").filter(Boolean).pop() ?? "Codex subagent",titleSource:"parent",
     threadId:thread,deferStart:true,nativeSubagent:subagent});
    if(this.sessions.get(parentId)!==parent || parent.state==="archived" || parent.state==="dead") {
     await this.archive(child.meta.sessionId);return;
    }
    const native={...child.meta.native,threadId:thread,subagent,handoffAvailable:false};
    child.meta.native=native;
    child.meta.parentId=treeParent.meta.sessionId;child.meta.rootId=treeParent.meta.rootId ?? treeParent.meta.sessionId;child.meta.depth=(treeParent.meta.depth ?? 0)+1;
    this.updateMeta(child.meta.sessionId,{native,parentId:child.meta.parentId,rootId:child.meta.rootId,depth:child.meta.depth});
    if(child.state!=="archived" && child.state!=="dead" && !this.opened.has(child.meta.sessionId) && !this.nativeOpening.has(child.meta.sessionId)) {
     this.status(child,"reconnecting","Connecting to Codex subagent");
     void this.ensureAttached(child.meta.sessionId,{probeOnly:true}).catch(error=>this.failOpen(child!,error as Error));
    }
    this.emitRoster();
    return child;
   })();
   this.nativeChildRegistrations.set(key,pending);
   void pending.finally(()=>{if(this.nativeChildRegistrations.get(key)===pending)this.nativeChildRegistrations.delete(key);}).catch(()=>{});
  }
  const child=await pending;
  if(!child || this.sessions.get(parentId)!==parent || this.sessions.get(child.meta.sessionId)!==child) return;
  // A second view of the same parent can join an in-flight registration. Each
  // view needs the durable binding even though only one created the child.
  if(parent.meta.native?.children?.[thread]!==child.meta.sessionId) {
   const native={...parent.meta.native,children:{...parent.meta.native?.children,[thread]:child.meta.sessionId},handoffAvailable:false};
   parent.meta.native=native;this.updateMeta(parentId,{native});this.emitRoster();
  }
  const linkKey=`${parentId}/${tool}`;
  // Existing activity cards have one child link. A wait/list call may name
  // several children: keep its first link stable; all children remain in the tree.
  if(!this.nativeChildLinks.has(linkKey)) {
   this.nativeChildLinks.set(linkKey,child.meta.sessionId);
   this.emit(parentId,parent.append({type:"event",sessionId:parentId,event:{type:"native_subagent_link",toolCallId:tool,nativeChildSessionId:child.meta.sessionId}}));
  }
  return child;
 }
 private recordNativeState(sessionId:string,native:import("./protocol.js").NativeCodexState|undefined):void {
  if(!native || typeof native!=="object") return;
  const session=this.mustGet(sessionId);
  const interrupted=this.metas.get(sessionId)?.nativeInterrupted;
  const active=(typeof native.turnId==="string" && !!native.turnId) || native.busyUnknown===true;
  if(interrupted && native.threadId===interrupted.threadId && native.generation!==interrupted.generation && !active && native.lastTurnStatus!=="completed") {
   native.interrupted=true;native.canContinue=true;
   native.interruptedTurnId=interrupted.turnId;
  }
  const owner=this.nativeOwner(session);
  // These bindings belong to the hub and survive adapter reports/restarts.
  if(session.meta.native?.subagent) native.subagent=session.meta.native.subagent;
  if(session.meta.native?.children) native.children=session.meta.native.children;
  native.handoffAvailable=!native.subagent && !Object.keys(native.children ?? {}).length && this.config.hosts[session.meta.publicHost ?? ""]?.mcodexHandoff === true;
  if(owner?.handoff) native.handoff=owner.handoff;
  if(owner && native.node && native.node!==owner.sourceId) return;
  const wasBusy=this.isBusy(sessionId);
  const contextChanged=JSON.stringify(session.meta.native?.contextUsage)!==JSON.stringify(native.contextUsage);
  session.meta.native=native;
  // Token updates can arrive during tool work or from a terminal turn, without
  // a message_end. Refresh the existing composer meter on those updates too.
  if(contextChanged) this.contextUsage.refresh(sessionId);
  this.interruptedTurns.delete(sessionId);
  const patch:Partial<PersistedMeta>={native};
  if(native.createdHere===true && typeof native.threadId==="string" && !session.meta.history) patch.nativeCreatedThreadId=native.threadId;
  if(interrupted && (active || native.lastTurnStatus==="completed" || native.interrupted===true)) patch.nativeInterrupted=undefined;
  if(typeof native.threadId==="string") {this.agentSessionFiles.set(sessionId,native.threadId);patch.agentSessionFile=native.threadId;}
  if((typeof native.turnId==="string" && native.turnId) || native.busyUnknown===true) this.streaming.add(sessionId);
  else {this.streaming.delete(sessionId);this.awaitingTurn.delete(sessionId);}
  // Every adapter report arrives twice (native_state, then its get_state
  // answer). Repeating one must not cost a meta write and a roster push.
  const persisted=this.metas.get(sessionId) as Record<string,unknown>|undefined;
  const unchanged=!!persisted && Object.entries(patch).every(([key,value])=>JSON.stringify(persisted[key])===JSON.stringify(value));
  if(unchanged && wasBusy===this.isBusy(sessionId)) return;
  this.updateMeta(sessionId,patch);
  if(typeof native.threadId==="string" && typeof native.codexHome==="string" && typeof native.node==="string") void this.claimNativeOwner(sessionId).catch(error=>this.log(`[native] ownership: ${(error as Error).message}`));
  this.emitRoster();
 }
 private async nativePrompt(sessionId:string,message:string,opts:PromptOptions):Promise<LoggedMessage> {
  const session=this.mustGet(sessionId);
  this.assertNativeWritable(session);
  if(session.state==="archived" || session.state==="dead") throw new Error("resume this history session before sending a message");
  if(!this.opened.has(sessionId) || !this.hosts.get(session.meta.host)?.link.connected) {
   await this.openSession(session); await this.waitUntilOpened(sessionId,180_000);
  }
  const nativeHistory=new McodexHistory(this.config,this.config.stateDir);
  const publicHost=session.meta.publicHost;
  if(publicHost && nativeHistory.enabled(publicHost)) {
   const state=await this.rpc(sessionId,{type:"get_state"},60_000);
   const data=this.requireNativeSuccess(state);
   if(data.native) this.recordNativeState(sessionId,data.native as import("./protocol.js").NativeCodexState);
   await this.claimNativeOwner(sessionId);
   const threadId=this.agentSessionFiles.get(sessionId);
   if(!threadId) throw new Error("Native thread is not initialized");
   await nativeHistory.validate(publicHost,threadId);
  }
  const requestId=opts.requestId ?? randomUUID();
  this.assertNativeWritable(session);
  let response:Record<string,unknown>;
  let written=false;
  try {response=await this.rpc(sessionId,{type:"prompt",message,requestId,clientUserMessageId:requestId},60_000,()=>{written=true;});}
  catch(error) {throw Object.assign(error as Error,{code:written ? "delivery_unconfirmed" : "not_sent"});}
  const data=this.requireNativeSuccess(response);
  if(data.nativeAccepted!==true) throw Object.assign(new Error("Native delivery is unconfirmed"),{code:"delivery_unconfirmed"});
  // Receipt has no user bubble: the daemon's native user item supplies it.
  const receipt=session.append({type:"event",sessionId,event:{type:"native_receipt",requestId,turnId:data.turnId}});
  this.emit(sessionId,receipt);
  this.nameFromFirstPrompt(session,message);
  this.emitRoster();
  return receipt;
 }
 async nativeReply(sessionId:string,requestId:string|number,result:unknown,generation:string,turnId?:string):Promise<void> {
  if(!this.isNative(sessionId)) throw new Error("This session has no native requests");
  const session=this.mustGet(sessionId);
  this.assertNativeWritable(session);
  const history=new McodexHistory(this.config,this.config.stateDir);
  if(session.meta.publicHost && history.enabled(session.meta.publicHost)) {
   await this.claimNativeOwner(sessionId);
   await history.validate(session.meta.publicHost,this.agentSessionFiles.get(sessionId)!);
  }
  this.requireNativeSuccess(await this.rpc(sessionId,{type:"native_reply",requestId,result,generation,turnId}));
 }
 async nativeAction(sessionId:string,action:"guardian_override"|"continue",event?:unknown,requestId?:string):Promise<void> {
  if(!this.isNative(sessionId)) throw new Error("This session has no native actions");
  this.assertNativeWritable(this.mustGet(sessionId));
  if(action==="continue") {await this.nativePrompt(sessionId,"Continue.",{requestId:requestId ?? randomUUID()});return;}
  this.requireNativeSuccess(await this.rpc(sessionId,{type:"native_action",action,event}));
 }

	async prompt(sessionId: string, message: string, opts: PromptOptions = {}): Promise<LoggedMessage> {
        if(this.isNative(sessionId)) return this.nativePrompt(sessionId,message,opts);
        while (this.mustGet(sessionId).meta.piAccountSwitch || this.accountChanges.has(sessionId)) {
            if (this.accountChanges.has(sessionId)) await this.accountChanges.get(sessionId);
            else await new Promise(resolve => setTimeout(resolve, 100));
        }
		const session = this.mustGet(sessionId);
        if (session.meta.piAccountError) throw new Error(session.meta.piAccountError);
		if (session.state === "archived" || session.state === "dead") {
			throw new Error("resume this history session before sending a message");
		}
		const entry = this.hosts.get(session.meta.host);
		if (!entry) throw new Error(`unknown host "${session.meta.host}"`);
		const displacedRecovery = !opts.recoveryId ? this.metas.get(sessionId)?.recovery : undefined;
		const recoveryCheck = opts.recoveryId ? this.recoveryChecks.get(sessionId) : undefined;
		if (displacedRecovery) this.clearRecovery(sessionId);
		if (!opts.recoveryId) this.updateMeta(sessionId, { recoverySuppressed: undefined });

		if (session.meta.task && !session.meta.pendingPrompt && opts.origin !== "wake" && !this.isBusy(sessionId)) {
			this.setTask(sessionId, { id: this.taskIdFor(session, opts.origin), status: "running", summary: undefined, artifacts: undefined, remainingWork: undefined });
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
			this.timings.mark(sessionId, "open");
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
			this.timings.mark(sessionId, "workflow");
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
			this.timings.mark(sessionId, "model");
		} catch (err) {
			this.awaitingTurn.delete(sessionId);
			this.emitRoster();
			this.timings.finish(sessionId, "failed", `model verification: ${(err as Error).message}`);
			throw err;
		}
		try {
			await this.untilPromptable(sessionId);
			this.timings.mark(sessionId, "hold");
		} catch (err) {
			this.awaitingTurn.delete(sessionId);
			this.emitRoster();
			this.timings.finish(sessionId, "failed", `hold: ${(err as Error).message}`);
			throw err;
		}
		// A wake-up starts a new attempt at the same task. What the last attempt
		// reported — a failure, a note that it was waiting — is history now, and
		// the transcript keeps it; left on the task it reads as the current state.
		if (session.meta.task && opts.origin === "wake") this.setTask(sessionId, { status: "running", summary: undefined, artifacts: undefined, remainingWork: undefined });

		// Pi rejects a bare prompt while it is streaming. Treat a second
		// prompt as steering — on a phone, the user typing again mid-answer means
		// "also do this", not "queue for later".
		if (opts.recoveryId) {
			const recovery = this.metas.get(sessionId)?.recovery;
			if (this.stopping || recovery?.id !== opts.recoveryId || !this.opened.has(sessionId) ||
				!recoveryCheck || this.recoveryChecks.get(sessionId) !== recoveryCheck) {
				throw new Error("automatic continuation was superseded");
			}
			// Persist before sending. An ambiguous delivery must never be blindly
			// retried into the same process after a hub restart.
			this.updateMeta(sessionId, { recovery: { ...recovery, status: "sending" } });
		}
		const context = displacedRecovery
			? "[Hub recovery context: the previous turn was interrupted. Continue from saved progress, checking files and submitted jobs before repeating uncertain actions. The following is the newer instruction.]\n\n"
			: "";
		const command: Record<string, unknown> = { type: "prompt", message: context + message };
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
				? { type: "event", sessionId, event: { type: "wake_message", text: message, ...(opts.recoveryId ? { source: "recovery" } : {}) } }
				: { type: "event", sessionId, event: { type: "user_message", text: message, ...(opts.requestId ? { requestId: opts.requestId } : {}) } },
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
        if(this.isNative(sessionId)) {
            const session=this.mustGet(sessionId);
            this.assertNativeWritable(session);
            const turnId=session.meta.native?.turnId;
            if(typeof turnId!=="string" || !turnId) throw new Error("No active native turn to interrupt");
            const response=await this.rpc(sessionId,{type:"abort",expectedTurnId:turnId});
            this.requireNativeSuccess(response);
            return;
        }
		const session = this.mustGet(sessionId);
		this.clearRecovery(sessionId);
		this.updateMeta(sessionId, { recoverySuppressed: true });
		const entry = this.hosts.get(session.meta.host);
		if (!entry) return;
		this.timings.finish(sessionId, "aborted");
		this.sendRpc(entry, sessionId, { type: "abort" });
	}

    // Removal outlives the remote view. Persist only identity/routing, never
    // credentials or commands capable of creating another adapter.
    private nativeDetaches = new Map<string,string>();
    private nativeDetachPath(id:string):string { return join(this.config.stateDir,"native-detaches",`${id}.json`); }
    private restoreNativeDetaches():void {
        const directory=join(this.config.stateDir,"native-detaches");
        if (!existsSync(directory)) return;
        for (const file of readdirSync(directory)) {
            if (!/^[0-9a-f-]+\.json$/.test(file)) continue;
            const data=JSON.parse(readFileSync(join(directory,file),"utf8"));
            if (file !== `${data.sessionId}.json` || typeof data.host !== "string") throw new Error("Invalid native detach record");
            this.nativeDetaches.set(data.sessionId,data.host);
        }
    }
    private queueNativeDetach(id:string,host:string):void {
        const directory=join(this.config.stateDir,"native-detaches");
        mkdirSync(directory,{recursive:true,mode:0o700});
        const path=this.nativeDetachPath(id),temporary=`${path}.${randomUUID()}.tmp`;
        const fd=openSync(temporary,"wx",0o600);
        try { writeFileSync(fd,JSON.stringify({sessionId:id,host})); fsyncSync(fd); } finally { closeSync(fd); }
        renameSync(temporary,path);
        const parent=openSync(directory,"r");
        try { fsyncSync(parent); } finally { closeSync(parent); }
        this.updateMeta(id,{closed:true});
        this.nativeDetaches.set(id,host);
        this.flushNativeDetaches(host);
    }
    private finishNativeDetach(id:string):void {
        rmSync(this.nativeDetachPath(id),{force:true});
        this.nativeDetaches.delete(id);
    }
    private flushNativeDetaches(host:string):void {
        const entry=this.hosts.get(host);
        if (entry?.config.runner !== "mcodex" || !entry.link.connected || this.nativeMaintenanceHosts.has(host)) return;
        for (const [id,target] of this.nativeDetaches) if(target===host)
            entry.link.send({type:"open",sessionId:id,attachOnly:true,cwd:"~",env:{},argv:[]});
    }
    private retryNativeDetaches():void {
        for (const host of new Set(this.nativeDetaches.values())) {
            const entry=this.hosts.get(host);
            if (entry?.config.runner !== "mcodex" || this.nativeMaintenanceHosts.has(host)) continue;
            if (entry.link.connected) this.flushNativeDetaches(host);
            else void entry.link.ensure(()=>{},{probeOnly:true}).then(()=>this.flushNativeDetaches(host)).catch(error=>this.log(`[native] pending detach: ${(error as Error).message}`));
        }
    }
    private handleNativeDetach(host:string,msg:RunnerMessage):boolean {
        if (!("sessionId" in msg) || !msg.sessionId || this.nativeDetaches.get(msg.sessionId)!==host) return false;
        const id=msg.sessionId,entry=this.hosts.get(host),requestId=`native-detach:${id}`;
        if (msg.type==="opened") {
            if (msg.replayOnly) this.finishNativeDetach(id);
            else {
                entry?.link.send({type:"attach",sessionId:id,since:msg.seq});
                entry?.link.send({type:"send",sessionId:id,id:requestId,line:JSON.stringify({id:requestId,type:"detach"})});
            }
        } else if (msg.type==="line") {
            try {
                const response=JSON.parse(msg.line);
                if(response.type==="response" && response.id===requestId && response.success===true) this.finishNativeDetach(id);
            } catch { /* Other native output is not a detach acknowledgement. */ }
        } else if (msg.type==="exited" || msg.type==="closed" ||
            msg.type==="error" && ["no such session","agent process ended; explicit resume required"].includes(msg.message)) this.finishNativeDetach(id);
        return true;
    }

	/** Give a session a durable user-facing name without touching its agent. */
	rename(sessionId: string, title: string): void {
		const session = this.mustGet(sessionId);
		const next = titleFromPrompt(title);
		if (!next) throw new Error("a session name cannot be empty");
		if (session.meta.title === next && session.meta.titleSource === "user") return;
		session.meta.title = next;
		session.meta.titleSource = "user";
		this.updateMeta(sessionId, { title: next, titleSource: "user" });
		this.emitRoster();
	}

	/** Legacy/explicit names and an accepted suggestion are never replaced automatically. */
	needsGeneratedTitle(sessionId: string): boolean {
		const { title, titleSource } = this.mustGet(sessionId).meta;
		return titleSource === "fallback" || (!title && !titleSource);
	}

	/** Metadata only: no transcript event, activity timestamp, or agent wake-up. */
	setGeneratedTitle(sessionId: string, title: string): { title?: string; updated: boolean } {
		const session = this.mustGet(sessionId);
		const next = titleFromPrompt(title);
		if (!next) throw new Error("a session name cannot be empty");
		if (!this.needsGeneratedTitle(sessionId)) return { title: session.meta.title, updated: false };
		session.meta.title = next;
		session.meta.titleSource = "generated";
		this.updateMeta(sessionId, { title: next, titleSource: "generated" });
		this.emitRoster();
		return { title: next, updated: true };
	}

	async close(sessionId: string): Promise<void> {
        if(this.isNative(sessionId)) {
            const host = this.mustGet(sessionId).meta.host;
            try {
                await this.archive(sessionId);
                if (this.metas.get(sessionId)?.nativeDetachPending) this.queueNativeDetach(sessionId,host);
            }
            catch(error) {
                // Removing the remote view must remain possible when its
                // subscriber is unresponsive. Never close/interrupt native work.
                this.cancelNativeReopen(sessionId);
                this.log(`[native] removing view despite failed detach: ${(error as Error).message}`);
                this.queueNativeDetach(sessionId,host);
            }
        }
        await this.accountChanges.get(sessionId)?.catch(() => {});
		const session = this.mustGet(sessionId);
		this.clearRecovery(sessionId);
		const entry = this.hosts.get(session.meta.host);
		if(!this.isNative(sessionId)) entry?.link.send({ type: "close", sessionId });
		this.opened.delete(sessionId);
		this.contextUsage.disconnect(sessionId);
		this.interruptedTurns.delete(sessionId);
		this.failPendingSends("the session was ended", { sessionId });
		this.failPendingRpc(sessionId, "the session was ended");
		this.streaming.delete(sessionId);
		this.awaitingTurn.delete(sessionId);
		this.forgetAgentWork(sessionId);
		this.timings.finish(sessionId, "aborted", "the session was ended");
		this.agentSessionFiles.delete(sessionId);
		this.observedModels.delete(sessionId);
		this.modelSnapshots.delete(sessionId);
		this.nativeStderr.delete(sessionId);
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
		this.contextUsage.forget(sessionId);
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
        if(this.isNative(sessionId)) {
            const session=this.mustGet(sessionId);
            this.cancelNativeReopen(sessionId);
            if(this.opened.has(sessionId) && this.hosts.get(session.meta.host)?.link.connected) {
                this.requireNativeSuccess(await this.rpc(sessionId,{type:"detach"}));
            }
            this.status(session,"archived","detached from native thread");
            this.updateMeta(sessionId,{archived:true,nativeDetachPending:!this.opened.has(sessionId) || !this.hosts.get(session.meta.host)?.link.connected});
            return;
        }
        await this.accountChanges.get(sessionId)?.catch(() => {});
		const session = this.mustGet(sessionId);
		this.clearRecovery(sessionId);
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
		this.contextUsage.disconnect(sessionId);
		this.interruptedTurns.delete(sessionId);
		this.failPendingSends("the session was archived", { sessionId });
		this.failPendingRpc(sessionId, "the session was archived");
		this.streaming.delete(sessionId);
		this.awaitingTurn.delete(sessionId);
		this.forgetAgentWork(sessionId);
		// An internal workflow reload closes the child while the same prompt is waiting.
		if (!preserveTask) this.timings.finish(sessionId, "aborted", "the session was archived");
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
		// A detach still owed from an offline archive no longer applies.
		this.updateMeta(sessionId, { archived: false, controlToken, ...(this.isNative(sessionId) ? { nativeDetachPending: false } : {}) });
		// Explicitly continuing a saved conversation is activity. Persist it so
		// the next cleanup (or hub restart) cannot immediately archive it again.
		this.emit(sessionId, session.append({ type: "event", sessionId, event: { type: "session_resumed" } }));
		this.openRefusals.delete(session);
		this.status(session, "starting", `resuming on ${session.meta.host}`);
		void this.openSession(session).catch((err) => this.failOpen(session, err as Error));
	}

	/**
	 * A start that failed becomes durable History with its reason, unless the
	 * user already archived or removed the session while it waited: a removed
	 * session's log must not be written again, or its deleted file comes back.
	 */
	private failOpen(session: SessionLog, err: Error): void {
		if (this.sessions.get(session.meta.sessionId) !== session || session.state === "archived") {
			this.log(`[registry] ${session.meta.sessionId.slice(0, 8)} start abandoned: ${err.message}`);
			return;
		}
		this.dead(session, err.message);
	}

	/** Attach an already-known session, bringing its host back up if needed. */
	async ensureAttached(sessionId: string, opts?: { probeOnly?: boolean }): Promise<void> {
		const session = this.mustGet(sessionId);
		if (session.state === "archived" || session.state === "dead") return;
		if (this.opened.has(sessionId)) return;
		await this.openSession(session, opts);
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
	private noticeEvent(sessionId: string, text: string, level: "info" | "warn" | "error", interrupted = false): void {
		const session = this.sessions.get(sessionId);
		if (!session) return;
		const entry = session.append({ type: "event", sessionId, event: { type: "notice", level, text, ...(interrupted ? { interrupted: true } : {}) } });
		this.emit(sessionId, entry);
	}

	private stopping = false;
	private recoveryChecks = new Map<string, object>();
	private recoveryTimers = new Map<string, NodeJS.Timeout>();

	private rememberRecovery(session: SessionLog): void {
        if(this.isNative(session.meta.sessionId)) return;
		const id = session.meta.sessionId;
		const meta = this.metas.get(id);
		// Post-turn compaction and idle watches are not unfinished user turns.
		if (!meta || meta.recovery || meta.recoverySuppressed || !this.streaming.has(id) || this.settling.has(id)) return;
		this.updateMeta(id, { recovery: {
			id: randomUUID(), interruptedAt: Date.now(), turnSeq: session.seq,
			sessionFile: this.agentSessionFiles.get(id),
			previousJobId: this.hosts.get(session.meta.host)?.link.jobId ?? undefined, status: "pending",
		} });
	}

	private clearRecovery(sessionId: string): void {
		this.recoveryChecks.delete(sessionId);
		clearTimeout(this.recoveryTimers.get(sessionId));
		this.recoveryTimers.delete(sessionId);
		this.interruptedTurns.delete(sessionId);
		if (this.metas.get(sessionId)?.recovery) this.updateMeta(sessionId, { recovery: undefined });
	}

	private failRecovery(sessionId: string, recoveryId: string, reason: string): void {
		const recovery = this.metas.get(sessionId)?.recovery;
		if (this.stopping || recovery?.id !== recoveryId || recovery.status === "failed") return;
		this.clearRecovery(sessionId);
		this.updateMeta(sessionId, { recovery: { ...recovery, status: "failed" } });
		this.awaitingTurn.delete(sessionId);
		this.noticeEvent(sessionId, `Automatic continuation failed: ${reason}. Send a message to continue.`, "error");
		this.log(`[recovery] ${sessionId.slice(0, 8)} ${recoveryId} failed: ${reason}`);
		this.emitRoster();
	}

	/** Reconcile replay and current state before deciding to start more work. */
	private async recoverTurn(sessionId: string, resumed: boolean): Promise<void> {
		const recovery = this.metas.get(sessionId)?.recovery;
		if (!recovery || recovery.status === "failed" || this.recoveryChecks.has(sessionId)) return;
		const check = {};
		this.recoveryChecks.set(sessionId, check);
		const current = () => !this.stopping && this.recoveryChecks.get(sessionId) === check &&
			this.metas.get(sessionId)?.recovery?.id === recovery.id && this.opened.has(sessionId);
		try {
			// Sent after attach: the runner replays the backlog before answering.
			const state = await this.rpc(sessionId, { type: "get_state" });
			if (!current()) return;
			const data = state.data as { isStreaming?: boolean; isCompacting?: boolean; sessionFile?: string } | undefined;
			if (state.success === false || typeof data?.isStreaming !== "boolean") throw new Error("the agent did not report its current state");
			if (data.isStreaming) {
				this.clearRecovery(sessionId);
				this.emitRoster();
				return; // The existing run survived. Never steer it with a duplicate.
			}
			if (resumed && !recovery.replacement) {
				this.clearRecovery(sessionId);
				this.emitRoster();
				return; // The original process finished while disconnected.
			}
			if (resumed && recovery.status === "sending") {
				throw new Error("the previous continuation was sent but its start could not be confirmed");
			}
			const saved = recovery.sessionFile;
			if (!saved || data.sessionFile !== saved) throw new Error("the saved conversation could not be verified");
			await this.untilPromptable(sessionId);
			if (!current()) return;
			if (this.streaming.has(sessionId)) {
				this.clearRecovery(sessionId);
				this.emitRoster();
				return; // Compaction may have drained a queued turn itself.
			}
			await this.prompt(sessionId,
				`[automated recovery from the hub, not the user; recovery ${recovery.id}]\n` +
				"Your previous turn was interrupted when the agent process was replaced. Continue the outstanding request from the saved conversation. " +
				"Check existing files, running processes and submitted jobs before repeating actions whose results are uncertain. " +
				"If the task already finished, report the outcome rather than doing it again.",
				{ origin: "wake", recoveryId: recovery.id });
			if (!current()) return; // agent_start may already have confirmed it.
			const timer = setTimeout(() => this.failRecovery(sessionId, recovery.id,
				"the replacement agent did not start the continuation within 30 seconds"), 30_000);
			timer.unref();
			this.recoveryTimers.set(sessionId, timer);
		} catch (err) {
			if (current()) this.failRecovery(sessionId, recovery.id, (err as Error).message);
		}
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
        onWritten?:()=>void,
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
                onWritten?.();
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

	private finishOpenWaiters(sessionId: string, reason?: string): void {
		const waiters = this.openWaiters.get(sessionId);
		if (!waiters) return;
		for (const finish of waiters) finish(reason);
	}

	private refuseOpen(session: SessionLog, reason: string): void {
		this.nativeOpening.delete(session.meta.sessionId);
		this.openRefusals.set(session, reason);
		this.finishOpenWaiters(session.meta.sessionId, reason);
	}

	private async waitUntilOpened(sessionId: string, timeoutMs: number): Promise<void> {
		if (this.stopping) throw new Error("the hub is shutting down");
		const session = this.mustGet(sessionId);
		// Archived native adapters may be opened solely to deliver a deferred detach.
		if (session.state === "archived" || session.state === "dead") throw new Error(session.detail || `the session is ${session.state}`);
		if (this.opened.has(sessionId)) return;
		const refused = this.openRefusals.get(session);
		if (refused) throw new Error(refused);
		await new Promise<void>((resolve, reject) => {
			const waiters = this.openWaiters.get(sessionId) ?? new Set<(reason?: string) => void>();
			const finish = (reason?: string) => {
				clearTimeout(timer);
				waiters.delete(finish);
				if (!waiters.size) this.openWaiters.delete(sessionId);
				if (reason !== undefined) reject(new Error(reason));
				else resolve();
			};
			const timer = setTimeout(() => finish("the agent did not start in time"), timeoutMs);
			timer.unref();
			waiters.add(finish);
			this.openWaiters.set(sessionId, waiters);
		});
		// A close can follow an opened frame in the same socket read.
		if (this.stopping || !this.opened.has(sessionId) || this.metas.get(sessionId)?.archived) {
			throw new Error(this.openRefusals.get(session) || "the session ended while the agent was starting");
		}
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
	/**
	 * Sessions whose task was failed by a provider error the agent may still
	 * retry. `auto_retry_start` takes that failure back: on 2026-10-11 a stream
	 * that broke with "terminated" was retried successfully two minutes later,
	 * and the task stayed failed — summary "terminated" — through every later turn.
	 */
	private retryableFailures = new Set<string>();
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
        if (this.handleNativeDetach(hostName,msg)) return;
		if (msg.type === "opened" || msg.type === "exited" || msg.type === "closed") this.nativeOpening.delete(msg.sessionId);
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
				if (session.state === "archived" || session.state === "dead") {
					if(!this.isNative(msg.sessionId)) this.hosts.get(hostName)?.link.send({ type: "close", sessionId: msg.sessionId });
                    else if(this.metas.get(msg.sessionId)?.nativeDetachPending) {
                        if (msg.replayOnly) { this.updateMeta(msg.sessionId,{nativeDetachPending:false}); return; }
                        this.opened.add(msg.sessionId);
                        this.hosts.get(hostName)?.link.send({type:"attach",sessionId:msg.sessionId,since:msg.seq});
                        void this.rpc(msg.sessionId,{type:"detach"}).then(response=>{
                            this.requireNativeSuccess(response);this.updateMeta(msg.sessionId,{nativeDetachPending:false});
                        }).catch(error=>this.log(`[native] deferred detach: ${(error as Error).message}`));
                    }
					return;
				}
				this.opened.add(msg.sessionId);
				this.openRefusals.delete(session);
				this.finishOpenWaiters(msg.sessionId);
                if(this.isNative(msg.sessionId)) {
                    this.nativeStderr.delete(msg.sessionId);
                    const reopen=this.nativeReopens.get(msg.sessionId);
                    if(reopen) reopen.openedAt=Date.now();
                    // `open` returned an existing adapter. An archive may have
                    // left it detached, which would stop it once its turn idles.
                    if(msg.resumed) this.hosts.get(hostName)?.link.send({type:"send",sessionId:msg.sessionId,line:JSON.stringify({id:NATIVE_REATTACH_ID,type:"reattach"})});
                }
				this.contextUsage.connect(msg.sessionId, agentDef(this.hosts.get(hostName), session.meta.agent)?.history !== "codex", this.observedModels.get(msg.sessionId));
				const recovery = this.metas.get(msg.sessionId)?.recovery;
				if (!msg.resumed && recovery && recovery.status !== "failed") {
					this.updateMeta(msg.sessionId, { recovery: { ...recovery, replacement: true, announced: true } });
					if (!recovery.announced) {
						this.noticeEvent(msg.sessionId, "Agent interrupted — its process was replaced. Restoring the conversation and checking unfinished work…", "warn", true);
					}
					this.log(`[recovery] ${msg.sessionId.slice(0, 8)} ${recovery.id} replacement ready; allocation ${recovery.previousJobId ?? "unknown"} → ${this.hosts.get(hostName)?.link.jobId ?? "unknown"}`);
				} else if (!recovery) this.interruptedTurns.delete(msg.sessionId);
				const next = runnerCursorOnOpen(
					{ runnerSeq: session.runnerSeq, known: session.runnerSeqKnown },
					{ resumed: msg.resumed, childSeq: msg.seq },
				);
				session.runnerSeq = next.runnerSeq;
				session.runnerSeqKnown = true;
				// Persist a replacement/adopted cursor even before its first output.
				this.status(session, "running", msg.resumed ? "resumed" : "agent started", next.adopted || !msg.resumed ? next.runnerSeq : undefined);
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
				if(!this.isNative(msg.sessionId)) void this.recoverTurn(msg.sessionId, msg.resumed);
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
				// The adapter's last stderr line is its reason for exiting; nothing
				// else carries a startup refusal back to the phone.
				if (this.isNative(msg.sessionId) && msg.text.trim()) this.nativeStderr.set(msg.sessionId, msg.text.trim().slice(0, 500));
				return;

			case "exited": {
				if (this.noteClosed(msg.sessionId, "exited")) return;
				const session = this.sessions.get(msg.sessionId);
				if (session && this.renewing.has(hostName) && (msg.code === 143 || msg.code === -15)) {
					// The old runner can report SIGTERM before its socket closes.
					// Preserve the turn for the replacement instead of archiving it.
					this.rememberRecovery(session);
					this.invalidateHostSessions(hostName);
					this.status(session, "reconnecting", "switching to the replacement allocation");
					return;
				}
                if(session && this.isNative(msg.sessionId)) {
                    const wasBusy=this.isBusy(msg.sessionId);
                    // A daemon turn outlives its subscriber; this keeps it busy
                    // until the reopened adapter reports what really happened.
                    this.rememberNativeInterruption(session);
                    this.opened.delete(msg.sessionId);
                    this.contextUsage.disconnect(msg.sessionId);
                    this.streaming.delete(msg.sessionId);
                    this.awaitingTurn.delete(msg.sessionId);
                    this.forgetAgentWork(msg.sessionId);
                    const stderr=this.nativeStderr.get(msg.sessionId);
                    const reason=`Codex connection ended (code ${msg.code})${stderr ? `: ${stderr}` : ""}`;
                    this.failPendingSends(reason,{sessionId:msg.sessionId});
                    this.failPendingRpc(msg.sessionId,reason);
                    if(session.state!=="archived" && session.state!=="dead") this.reopenNative(session,hostName,reason);
                    if(wasBusy!==this.isBusy(msg.sessionId)) this.emitRoster();
                    return;
                }
				const ended = allocationEnded(
					{ code: msg.code, busy: this.isBusy(msg.sessionId) },
					{ releasing: this.releasing.get(hostName), expiresAt: this.hosts.get(hostName)?.link.expiresAt ?? null },
				);
				this.opened.delete(msg.sessionId);
				this.contextUsage.disconnect(msg.sessionId);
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

			case "closed": {
				if (this.noteClosed(msg.sessionId, "closed")) return;
				const session = this.sessions.get(msg.sessionId);
				if (session) this.refuseOpen(session, "the agent was closed");
				this.opened.delete(msg.sessionId);
				this.contextUsage.disconnect(msg.sessionId);
				this.interruptedTurns.delete(msg.sessionId);
				this.streaming.delete(msg.sessionId);
				this.awaitingTurn.delete(msg.sessionId);
				this.forgetAgentWork(msg.sessionId);
				this.emitRoster();
				this.failPendingSends("the agent was closed", { sessionId: msg.sessionId });
				this.failPendingRpc(msg.sessionId, "the agent was closed");
				return;
			}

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
                if (session?.state === "archived" && this.metas.get(session.meta.sessionId)?.nativeDetachPending &&
                    ["no such session","agent process ended; explicit resume required"].includes(msg.message)) {
                    this.updateMeta(session.meta.sessionId,{nativeDetachPending:false}); return;
                }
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
						if (!msg.id && !this.opened.has(session.meta.sessionId)) this.refuseOpen(session, msg.message);
						const recovery = this.metas.get(session.meta.sessionId)?.recovery;
						if (recovery) this.failRecovery(session.meta.sessionId, recovery.id, msg.message);
						else this.noticeEvent(session.meta.sessionId, msg.message, "error");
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

        if(session.isDuplicateNative(event)) return;
        const discovery=event as Record<string,unknown>;
        if(this.isNative(sessionId) && discovery.type==="native_subagent") {
         void this.registerNativeSubagent(sessionId,discovery).catch(error=>this.log(`[native] subagent discovery: ${(error as Error).message}`));
         return;
        }
        if(typeof discovery.toolCallId==="string") {
         const child=this.nativeChildLinks.get(`${sessionId}/${discovery.toolCallId}`);
         if(child) discovery.nativeChildSessionId=child;
        }
        const nativeEvent=event as {type?:string;native?:import("./protocol.js").NativeCodexState;data?:{native?:import("./protocol.js").NativeCodexState}};
        if(this.isNative(sessionId) && nativeEvent.type==="native_state") this.recordNativeState(sessionId,nativeEvent.native ?? nativeEvent.data?.native ?? nativeEvent.data as import("./protocol.js").NativeCodexState);
		const probe = event as { id?: string; type?: string; data?: { native?: import("./protocol.js").NativeCodexState; sessionFile?: string; model?: unknown; isStreaming?: boolean; isCompacting?: boolean } };
		if (probe.type === "response" && typeof probe.id === "string" && probe.id.startsWith(HUB_RPC_PREFIX)) {
			// Any `get_state` answer teaches us where the conversation is being
			// persisted, whoever asked for it — the model picker asks too, and
			// the startup probe is simply the one nobody is awaiting.
			if(probe.data?.native && this.isNative(sessionId)) this.recordNativeState(sessionId,probe.data.native);
			const patch: Partial<PersistedMeta> = {};
			const wasBusy = this.isBusy(sessionId);
			if (probe.data?.isStreaming === true) this.streaming.add(sessionId);
			else if (probe.data?.isStreaming === false) this.streaming.delete(sessionId);
			if (typeof probe.data?.isStreaming === "boolean" && !this.metas.get(sessionId)?.recovery) this.interruptedTurns.delete(sessionId);
			// No run means the post-turn work is over. A compaction is tracked on its
			// own, including one already running when the hub (re)attached.
			if (probe.data?.isStreaming === false) this.settling.delete(sessionId);
			if (probe.data?.isCompacting === true) { this.compacting.add(sessionId); this.contextUsage.compaction(sessionId, true); }
			else if (probe.data?.isCompacting === false) { this.compacting.delete(sessionId); this.contextUsage.compaction(sessionId, false); }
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
				this.contextUsage.model(sessionId, observed.id);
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
		if (type === "message_end") this.contextUsage.assistant(sessionId, (event as { message?: unknown }).message);
		if (["message_end", "tool_execution_end", "agent_end", "turn_end", "agent_settled"].includes(type ?? "")) this.contextUsage.refresh(sessionId);
		const wasBusy = this.isBusy(sessionId);
		if (type === "agent_start") {
			const recovery = this.metas.get(sessionId)?.recovery;
			if (recovery?.status === "sending") {
				this.clearRecovery(sessionId);
				this.noticeEvent(sessionId, "Work resumed — the agent started continuing the interrupted request.", "info");
				this.log(`[recovery] ${sessionId.slice(0, 8)} ${recovery.id} continuation started`);
			}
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
			this.clearRecovery(sessionId);
			this.interruptedTurns.delete(sessionId);
			this.streaming.delete(sessionId);
			this.awaitingTurn.delete(sessionId);
			this.settling.add(sessionId);
			this.timings.mark(sessionId, "tail");
			this.timings.finish(sessionId, "done");
		}
		if (type === "compaction_start") { this.compacting.add(sessionId); this.contextUsage.compaction(sessionId, true); }
		if (type === "compaction_end") { this.compacting.delete(sessionId); this.contextUsage.compaction(sessionId, false); }
		if (type === "agent_settled") {
			this.settling.delete(sessionId);
			this.streaming.delete(sessionId);
		}

		// Backlog replay can overlap live runner output. Persist the cursor
		// reached by this child even when this particular line arrived late.
		const entry = session.append({ type: "event", sessionId, rseq: session.runnerSeq, event }, line);
		if (type === "message_end") {
			const message = (event as { message?: { stopReason?: string; errorMessage?: string } }).message;
			if (session.meta.task && message?.stopReason === "error") {
				this.setTask(sessionId, { status: "failed", summary: message.errorMessage ?? "Agent turn failed" });
				this.retryableFailures.add(sessionId);
			}
		}
		// The agent is retrying the request that failed, so that error was not the
		// outcome. Pi 0.85 retries after `agent_end`, by which time the failure is
		// recorded — it has to be taken back, not merely not made.
		if (type === "auto_retry_start" && this.retryableFailures.delete(sessionId) && session.meta.task?.status === "failed") {
			this.setTask(sessionId, { status: "running", summary: undefined });
		}
		// Cancelling during backoff ends the retry without another agent_end.
		// Record its terminal outcome, but let settlement confirm the agent is idle.
		const retryEnd = event as { success?: boolean; finalError?: string };
		const retryFailed = type === "auto_retry_end" && retryEnd.success === false;
		if (type === "auto_retry_end") this.retryableFailures.delete(sessionId);
		if (retryFailed && session.meta.task && ["running", "failed"].includes(session.meta.task.status)) {
			const summary = retryEnd.finalError || "Agent retry failed";
			this.setTask(sessionId, {
				status: /^retry cancel(?:l)?ed$/i.test(summary) ? "cancelled" : "failed",
				summary, remainingWork: undefined, artifacts: undefined, turnEnded: true,
			});
			this.updateMeta(sessionId, { completedSeq: entry.seq });
		}
		if (type === "agent_end" && session.meta.task?.status === "running") {
			this.endTurnWithoutOutcome(sessionId, "The agent ended its turn without recording a task outcome. Inspect its answer before treating this task as complete.");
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
		if (type === "agent_end" || retryFailed) void this.confirmSettled(sessionId);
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
		if (this.renewing.has(hostName) || /replacement allocation/.test(detail)) {
			for (const session of this.sessions.values()) {
				if (session.meta.host !== hostName) continue;
				const recovery = this.metas.get(session.meta.sessionId)?.recovery;
				if (!recovery || recovery.announced || recovery.status === "failed") continue;
				this.updateMeta(session.meta.sessionId, { recovery: { ...recovery, announced: true } });
				this.noticeEvent(session.meta.sessionId, "Agent interrupted — its compute allocation is being replaced. Restoring the session…", "warn", true);
			}
		}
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
            this.rememberNativeInterruption(session);
			if (session.state !== "dead" && session.state !== "archived") this.rememberRecovery(session);
			this.recoveryChecks.delete(id);
			clearTimeout(this.recoveryTimers.get(id));
			this.recoveryTimers.delete(id);
			if (session.state !== "dead" && session.state !== "archived" && this.isBusy(id)) this.interruptedTurns.add(id);
			this.opened.delete(id);
			this.nativeOpening.delete(id);
			this.contextUsage.disconnect(id);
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
        if(this.nativeMaintenanceHosts.has(hostName)) return false;
        if(entry.config.runner==="mcodex") {
            const live=this.liveNativeSessions(hostName).filter(session=>!this.nativeOwner(session)?.handoff);
            if(live.some(session=>!session.meta.native?.subagent && this.isBusy(session.meta.sessionId))) return true;
            // Idle sessions still want their subscription back while the
            // allocation that served them lives: a turn started in the terminal
            // can ask for approval at any moment. That reconnect only probes
            // (see RunnerLink.reconnectLoop), so it can never submit a job.
            const expiresAt=entry.link.expiresAt;
            return live.length>0 && entry.runner instanceof McodexRunner && !entry.runner.allocationEnded
                && entry.link.allocationState!=="released" && expiresAt!==null && expiresAt>Date.now();
        }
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
            this.retryNativeDetaches();
			const renewMs = this.config.supervision.renewBeforeMinutes * 60_000;
			for (const [name, entry] of this.hosts) {
                if(entry.config.runner === "mcodex") continue;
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
			// Record before releasing the old allocation, while its turn is known.
			this.rememberRecovery(session);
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
		const nativeHistory = new McodexHistory(this.config, this.config.stateDir);
		const body: Record<string, unknown> = nativeHistory.enabled(hostName) && (!agent || agent === "codex")
			? await nativeHistory.list(hostName, capped, cursor)
			: await this.runCodexTool(hostName, args, agent);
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
        source?:string,
	): Promise<{ entries: ProjectedEntry[]; through: number; olderCursor?: number; hasOlder: boolean }> {
		const args = ["--read", threadId, "--tail", "--limit", "50", "--bytes", "32768"];
		if (before !== undefined) args.push("--before", String(Math.max(0, Math.floor(before))));
		if (through !== undefined) args.push("--through", String(Math.max(0, Math.floor(through))));
		const body = await this.runCodexTool(hostName, args, agent, source);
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
        source?:string,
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
		], agent, source);
		return (body.entries as ProjectedEntry[]) ?? [];
	}

	/** Validate and bind history without sending a model prompt. */
	async adoptCodex(hostName: string, threadId: string, agent?: AgentName, source?:string): Promise<{ session: SessionLog; existing: boolean }> {
		const already = this.activeCodexSession(hostName, threadId, agent);
		if (already) return { session: already, existing: true };

        const nativeHistory=new McodexHistory(this.config,this.config.stateDir);
        if(nativeHistory.enabled(hostName) && (!agent || agent==="codex")) {
            const owned=await this.nativeThreadOwner(hostName,threadId,source);
            const hidden=`${hostName}@${owned.node}`;
            const existing=this.activeCodexSession(hostName,threadId,"codex");
            if(existing) return {session:existing,existing:true};
            const session=await this.create({host:hidden,cwd:owned.thread.cwd || undefined,title:owned.thread.name || undefined,
                createdBy:"phone",agent:"codex",threadId,
                history:{kind:"codex",agent:"codex",threadId,through:0}});
            return {session,existing:false};
        }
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

	/** The node a native thread must run on: its pin, or a newly claimed one. */
	private nativeThreadOwner(hostName: string, threadId: string, source?: string) {
		return new McodexHistory(this.config, this.config.stateDir).chooseOwner(hostName, threadId,
			(nodes) => chooseMcodexNode({ ...this.hosts.get(hostName)!.config, mcodexNodes: nodes }), source);
	}

	private activeCodexSession(hostName: string, threadId: string, agent?: AgentName): SessionLog | undefined {
		for (const session of this.sessions.values()) {
			if (session.state === "archived" || session.state === "dead") continue;
			if (session.meta.host !== hostName && session.meta.publicHost !== hostName) continue;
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

	private async runCodexTool(hostName: string, args: string[], agent?: AgentName, source?:string): Promise<Record<string, unknown>> {
        const publicHost=this.hosts.get(hostName)?.config.publicHost ?? hostName;
        const nativeHistory=new McodexHistory(this.config,this.config.stateDir);
        if(nativeHistory.enabled(publicHost) && (!agent || agent==="codex")) return nativeHistory.run(publicHost,args,source);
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
		this.contextUsage.dispose();
        clearInterval(this.accountTimer);
		this.stopping = true;
		for (const id of this.openWaiters.keys()) this.finishOpenWaiters(id, "the hub is shutting down");
		for (const session of this.sessions.values()) this.rememberRecovery(session);
		for (const timer of this.recoveryTimers.values()) clearTimeout(timer);
		this.recoveryTimers.clear();
		clearInterval(this.supervisor);
		// Close links but leave allocations and children running: a hub restart
		// must not destroy work in progress.
		for (const entry of this.hosts.values()) await entry.link.close();
		// A streamed snapshot still held back from disk would go with the process.
		for (const session of this.sessions.values()) session.flush();
	}
}
