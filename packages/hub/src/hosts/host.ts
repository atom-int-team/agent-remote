/**
 * The host abstraction.
 *
 * Everything above this line (session registry, event log, WebSocket layer)
 * talks to a runner through a local TCP port or a private Unix socket and knows nothing about
 * Slurm, SSH or compute nodes. That is deliberate: the reverse-tunnel
 * transport can be dropped in as a fourth implementation without the session
 * logic noticing.
 */

import type { HostConfig } from "../config.js";
import type { SessionState } from "../protocol.js";
import type { Forward } from "../ssh.js";

/** Progress reporting while a runner is being brought up — the phone shows this. */
export type StatusReporter = (state: SessionState, detail: string) => void;

export interface RunnerHandle {
 expectedIdentity?: {node:string;jobId:string;runtimeId:string;generation:string;ownerPid:number};
	/** Loopback port on the hub that speaks the runner protocol. */
	localPort: number;
	/** Private Unix socket for a runner on this hub; localPort is then 0. */
	socketPath?: string;
	/** Compute node name, when there is one. */
	node?: string;
	jobId?: string;
	/** Wall-clock ms when the allocation ends; null when it does not expire. */
	expiresAt?: number | null;
}

export interface HostRunner {
	readonly config: HostConfig;
	/**
	 * Bring a runner up if needed and return a local endpoint reaching it.
	 * Must be idempotent and safe to call concurrently — callers race on
	 * reconnect. Implementations should reuse an existing allocation.
	 *
	 * `probeOnly` is a reconnect nobody asked for: it may rejoin an allocation
	 * that still exists but must not request one. Runners that never request
	 * allocations can ignore it.
	 */
	ensure(report: StatusReporter, opts?: { probeOnly?: boolean }): Promise<RunnerHandle>;
	/** Drop tunnels. Does NOT kill the runner — sessions are meant to outlive us. */
	disconnect(): Promise<void>;
	/**
	 * Replace the current allocation with a fresh one WITHOUT a gap.
	 *
	 * Must bring the replacement all the way up — allocated, runner listening,
	 * tunnel open — before releasing the old one, so the user never waits in the
	 * queue at the seam. Implementations that cannot do better may omit this and
	 * the caller falls back to shutdown-then-restart.
	 */
	renew?(report: StatusReporter): Promise<RunnerHandle>;
	/** Drop tunnels AND release the allocation. */
	shutdown(): Promise<void>;
	/**
	 * Environment for ONE agent child on this host.
	 *
	 * Per-session rather than per-host because the control-plane credential is
	 * per-session: a token minted for session A must never reach session B's
	 * child, or the scoping in `control.ts` is decoration.
	 */
	childEnv(session: ChildSession): Record<string, string>;
}

/** What a child is told about the session it serves. */
export interface ChildSession {
	id: string;
	/** The session's chosen agent, which can differ from the host default. */
	agent?: string;
	/** Its control-plane credential. Absent when the control plane is off. */
	token?: string;
	/** 0 for phone-created, parent + 1 for agent-created. */
	depth: number;
}

export interface RunnerHostDeps {
	/** Port the hub's LLM proxy listens on, reverse-forwarded to the runner. */
	llmProxyPort: number;
	idleTimeoutMinutes: number;
	/** False when the agent supplies its own credentials on the cluster. */
	llmProxyEnabled: boolean;
	/** ~/.agent-remote — used for the compute-node known_hosts file. */
	stateDir: string;
	/** Loopback port the hub's control plane listens on, reverse-forwarded too. */
	controlPort: number;
	/** False when `agent_control.enabled` is off — then nothing is forwarded. */
	controlEnabled: boolean;
	/**
	 * Whether this hub can hold watches — `[watches] enabled`.
	 *
	 * Told to the child rather than left for it to discover, because the
	 * cluster-side extension registers its watch tools only when it is true. A
	 * tool that is always refused is worse than a missing one: an agent reads a
	 * refusal as its own mistake and tries three spellings before giving up.
	 */
	watchesEnabled: boolean;
	log: (msg: string) => void;
}

/**
 * Env handed to every agent child.
 *
 * The real API key is never in here. The cluster gets a placeholder so
 * the agent's own "is a key configured?" checks pass, and the hub's proxy
 * substitutes the real one on the way out. Anyone grepping cluster storage for
 * the key finds this string instead.
 */
export function baseChildEnv(config: HostConfig, deps: RunnerHostDeps, session: ChildSession): Record<string, string> {
	const env: Record<string, string> = { AGENT_REMOTE_HOST: config.name };
	const codexCommand = config.agentDefs.codex?.command;
	const codexFlag = codexCommand?.indexOf("--codex") ?? -1;
	if (codexCommand && codexFlag >= 0 && codexCommand[codexFlag + 1]) {
		env.AGENT_REMOTE_CODEX = codexCommand[codexFlag + 1]!;
	}

	// When the agent already has working credentials of its own — a subscription,
	// a site proxy, a wrapper script — injecting a placeholder key and a proxy
	// URL would only override something that works.
	if (deps.llmProxyEnabled && !config.ownCredentials) {
		// A placeholder, so the agent's "is a key configured?" checks pass. The hub
		// swaps in the real key; this string is all the cluster ever stores.
		env.ANTHROPIC_API_KEY = "agent-remote-proxied-key";
		// Read by cluster/llm-proxy-extension.js, which does the actual provider
		// override. Pi reads no ANTHROPIC_BASE_URL from the environment, so the
		// extension — not an environment variable — is what redirects traffic.
		env.AGENT_REMOTE_LLM_PROXY = `http://127.0.0.1:${deps.llmProxyPort}`;
	}

	// The whole quartet appears together or not at all: the cluster-side
	// extension is inert unless AGENT_REMOTE_CONTROL_URL is set, which is what
	// keeps it out of the way of ordinary interactive Pi use on the same
	// machine. A session with no token (the control plane is off) gets nothing.
	if (deps.controlEnabled && session.token) {
		// 127.0.0.1 on the CHILD's machine: the hub's port arrives there by
		// `ssh -R`, exactly as the LLM proxy does. For runner = "local" the child
		// is on the hub already and the same URL needs no forward at all.
		env.AGENT_REMOTE_CONTROL_URL = `http://127.0.0.1:${deps.controlPort}`;
		env.AGENT_REMOTE_CONTROL_TOKEN = session.token;
		env.AGENT_REMOTE_SESSION_ID = session.id;
		env.AGENT_REMOTE_DEPTH = String(session.depth);
		if (deps.watchesEnabled) env.AGENT_REMOTE_WATCHES = "1";
	}
	return env;
}

/**
 * The reverse forwards that carry hub services to wherever the agent runs.
 *
 * Both are `-R <port>:127.0.0.1:<port>` — the same port number on both ends, so
 * a rebuilt tunnel restores the same address and a child spawned under the old
 * one keeps working. That is also why the remote port is not randomised per
 * allocation as a co-tenancy defence: the child's environment is fixed when it
 * spawns, and a fresh port on every reconnect would leave live children holding
 * a URL that no longer resolves.
 * For reverse transport these forwards end on the login node; runner.py owns
 * the additional hop to stable, per-runner ports on the compute node.
 *
 * Each is asked for ONLY when it would be used. `ExitOnForwardFailure=yes`
 * (ssh.ts) is unforgiving: a port already taken on the far side — a second hub,
 * another allocation of your own, a co-tenant — kills the whole tunnel, and
 * losing every session for a forward nothing would have read is a bad trade.
 */
export function egressForwards(deps: RunnerHostDeps): Forward[] {
	const forwards: Forward[] = [];
	if (deps.llmProxyEnabled) {
		forwards.push({ type: "R", bindPort: deps.llmProxyPort, targetHost: "127.0.0.1", targetPort: deps.llmProxyPort });
	}
	if (deps.controlEnabled) {
		forwards.push({ type: "R", bindPort: deps.controlPort, targetHost: "127.0.0.1", targetPort: deps.controlPort });
	}
	return forwards;
}

/**
 * Must the outgoing tunnel be closed before the replacement one is opened?
 *
 * Renewal normally overlaps the two allocations so the user never waits in the
 * queue at the seam. That is impossible when Slurm places the replacement on the
 * node we are already tunnelled to: the outgoing tunnel still holds the
 * reverse-forwarded ports on that node's loopback, the new tunnel asks for the
 * same ones, and `ExitOnForwardFailure=yes` kills it rather than continuing
 * without them.
 *
 * This is the failure that took down a live handover on 2026-08-19 and, through
 * a supervisor that retried every 60 s, left fifteen allocations in the queue.
 * A brief gap is recoverable; a tunnel that dies on every attempt is not.
 *
 * Only forwards make it a problem — with none requested there is nothing to
 * collide, and the overlap is kept.
 */
export function handoverNeedsGap(previousNode: string | undefined, nextNode: string, deps: RunnerHostDeps, transport?: HostConfig["transport"]): boolean {
	// Reverse transport publishes the services on the same LOGIN node even
	// when the replacement runs on a different compute node.
	if (!previousNode || (transport !== "reverse" && previousNode !== nextNode)) return false;
	return egressForwards(deps).length > 0;
}

/** `~/foo` → `$HOME/foo` for use inside a remote shell command. */
export function remoteExpand(path: string): string {
	if (path === "~") return "$HOME";
	if (path.startsWith("~/")) return `$HOME/${path.slice(2)}`;
	return path;
}
