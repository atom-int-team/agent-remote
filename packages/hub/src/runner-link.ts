/**
 * The hub's connection to one host's runner.
 *
 * Owns reconnection. The tunnel WILL die — the hub's own network blips, the
 * allocation ends, sshd is restarted — and none of that is allowed to reach the
 * session layer as anything worse than a `reconnecting` status. On every
 * successful reconnect the link re-attaches each known session by sequence
 * number, so output produced while we were away is recovered rather than lost.
 */

import { type Socket, connect } from "node:net";
import type { HostRunner, RunnerHandle, StatusReporter } from "./hosts/host.js";
import { JsonlSplitter, serializeJsonLine } from "./jsonl.js";
import type { RunnerCommand, RunnerMessage, RunnerSessionInfo } from "./protocol.js";
import { sleep } from "./ssh.js";

/**
 * Delays between background rebuild attempts.
 *
 * The first minute is unchanged: a tunnel blip or a briefly busy login node is
 * over by then. Past it, a failure is usually one that only a person fixes — a
 * full home quota, a broken key, a refused submission — and it used to be
 * retried every 30 s for as long as the host was in use: 66 sbatch calls in
 * 34 minutes on a cluster, all failing the same way. Retrying does recover on its
 * own once the cause is cleared, so the loop slows down rather than stopping.
 * A prompt never waits on this: it starts its own connection attempt.
 */
const BACKOFF_MS = [1000, 2000, 5000, 10_000, 20_000, 30_000, 60_000, 120_000, 300_000];

/** How long to wait before background rebuild attempt `attempt` (0-based). */
export function reconnectDelay(attempt: number): number {
	return BACKOFF_MS[Math.min(Math.max(0, attempt), BACKOFF_MS.length - 1)]!;
}

const DETAIL_MAX = 200;

/**
 * A failed rebuild as one short status line for the phone.
 *
 * The first line only: a runner that never published its endpoint fails with
 * its whole job log attached, which belongs in the hub log, not in a status.
 */
export function rebuildFailureDetail(message: string): string {
	const first = message.split("\n", 1)[0]!.trim() || "the rebuild failed";
	const short = first.length > DETAIL_MAX ? `${first.slice(0, DETAIL_MAX - 1)}…` : first;
	return `${short} — retrying`;
}

export interface RunnerLinkDeps {
	heartbeatSeconds: number;
	log: (msg: string) => void;
	/** Fired for every runner→hub message. */
	onMessage: (msg: RunnerMessage) => void;
	/** Fired after a reconnect so the registry can re-attach its sessions. */
	onReconnect: () => Promise<void>;
	/** Fired when the link goes down and when it comes back. */
	onLinkState: (up: boolean, detail: string) => void;
	/** Host facts changed without necessarily changing any session. */
	onStatusChange?: () => void;
	/**
	 * Whether a link that just went down is worth rebuilding right now.
	 *
	 * False means the host is idle and its allocation was allowed to go — see
	 * `allocationInUse`. The link then sleeps instead of reconnecting, and the
	 * next `ensure()` (a prompt, a resume) brings a fresh allocation up.
	 */
	shouldRebuild: () => boolean;
}

export class RunnerLink {
	private socket: Socket | undefined;
	private splitter = new JsonlSplitter();
	private connecting: Promise<void> | undefined;
	private reconnecting: Promise<void> | undefined;
	private renewal: Promise<void> | undefined;
	private attempt = 0;
	private closed = false;
	private heartbeat: NodeJS.Timeout | undefined;
	private lastPong = 0;
	/**
	 * True while we are deliberately swapping allocations.
	 *
	 * Closing the outgoing tunnel closes its socket, which is indistinguishable
	 * from a real failure at the socket layer. Without this the handover reports
	 * "reconnecting" to the phone and kicks off a competing backoff loop, for an
	 * outage that is not happening.
	 */
	private renewing = false;
	/**
	 * True once the link has gone down on an idle host and we chose not to
	 * rebuild. Nothing is running on the far side to reconnect to; the next
	 * `ensure()` clears this by submitting for a fresh allocation.
	 */
	private dormant = false;
	/** A dormancy still tearing its tunnel down. See `ensure`. */
	private dormancy: Promise<void> | undefined;
	/** Latest heartbeat facts, surfaced to the supervisor. */
	jobId = "";
	node = "";
	expiresAt: number | null = null;
	allocationState: "active" | "unknown" | "released" = "unknown";
	lastSeenAt = 0;
	/** Sessions the runner said it holds, in its handshake hello and each pong since. */
	private runnerSessions = new Set<string>();

	constructor(
		readonly host: HostRunner,
		private deps: RunnerLinkDeps,
	) {}

	get connected(): boolean {
		return !!this.socket && !this.socket.destroyed;
	}

	/**
	 * Whether the connected runner reported holding this session, alive or not.
	 *
	 * A runner forgets a session once it is closed, and a fresh one never had
	 * it, so a `close` for anything else can only come back "no such session".
	 */
	holds(sessionId: string): boolean {
		return this.connected && this.runnerSessions.has(sessionId);
	}

	/** Connect if needed. Concurrent callers share one attempt. */
	async ensure(report: StatusReporter, opts?: { probeOnly?: boolean }): Promise<void> {
		if (this.closed) throw new Error("runner link is closed");
		// The old allocation remains usable while its replacement is queued.
		if (this.connected) return;
		if (this.renewal) await this.renewal;
		// A prompt can arrive in the same breath as the drop that put us to sleep.
		// Let the teardown finish first: its `disconnect()` would otherwise land
		// after ours and close the tunnel this call had just opened.
		if (this.dormancy) await this.dormancy;
		if (this.connected) return;
		if (this.connecting) {
            try { return await this.connecting; }
            catch (error) {
                // A background probe cannot consume an explicit start request.
                if (!opts?.probeOnly && (error as {code?:string}).code === "allocation_absent") return this.ensure(report, opts);
                throw error;
            }
        }
		this.connecting = this.doConnect(report, opts).finally(() => {
			this.connecting = undefined;
		});
		return this.connecting;
	}

	private async doConnect(report: StatusReporter, opts?: { probeOnly?: boolean }): Promise<void> {
		const handle = await this.host.ensure(report, opts);
		if (this.closed) { await this.host.disconnect(); throw new Error("runner link is closed"); }
		const endpoint = handle.socketPath ?? handle.localPort;
		this.deps.log(`[link:${this.host.config.name}] connecting to ${handle.socketPath ? "private socket" : `127.0.0.1:${handle.localPort}`}`);
		const socket = await openSocketWithRetry(endpoint);
		let held: RunnerSessionInfo[];
		try {
			held = await waitForRunnerHello(socket, handle.jobId, handle.expectedIdentity);
		} catch (err) {
			socket.destroy();
			await this.host.disconnect();
			throw err;
		}
		if (this.closed) { socket.destroy(); await this.host.disconnect(); throw new Error("runner link is closed"); }
		this.socket = socket;
		// Known before ensure() resolves, so onReconnect can rely on it.
		this.runnerSessions = sessionIds(held);
		this.splitter = new JsonlSplitter();
		this.dormant = false;
		this.attempt = 0;
		this.lastPong = Date.now();
		this.node = handle.node ?? "";
		this.jobId = handle.jobId ?? "";
		this.expiresAt = handle.expiresAt ?? null;
		this.allocationState = "unknown";

		socket.on("data", (chunk) => {
			if (this.socket !== socket) return;
			for (const line of this.splitter.push(chunk)) {
				if (!line) continue;
				let msg: RunnerMessage;
				try {
					msg = JSON.parse(line) as RunnerMessage;
				} catch (err) {
					this.deps.log(`[link:${this.host.config.name}] unparseable runner line: ${(err as Error).message}`);
					continue;
				}
				if (msg.type === "pong" || msg.type === "hello") {
					this.lastPong = Date.now();
					this.lastSeenAt = this.lastPong;
					this.jobId = msg.jobId;
					this.node = msg.node;
					this.expiresAt = msg.expiresAt;
					if (Array.isArray(msg.sessions)) this.runnerSessions = sessionIds(msg.sessions);
					this.allocationState = "active";
					this.deps.onStatusChange?.();
				} else if (msg.type === "shutting_down" || msg.type === "goodbye") {
					this.allocationState = "released";
					this.deps.onStatusChange?.();
				}
				this.deps.onMessage(msg);
			}
		});
		const drop = (why: string) => {
			if (this.socket !== socket) return;
			this.socket = undefined;
			socket.destroy();
			if (this.allocationState !== "released") this.allocationState = "unknown";
			this.deps.onStatusChange?.();
			// An expected close during a handover is not an outage.
			if (this.renewing || this.closed) return;
			this.deps.log(`[link:${this.host.config.name}] link dropped: ${why}`);
			// An allocation that ended on an idle host ended because we let it —
			// walltime passed unrenewed, or the runner hit its own idle timeout.
			// Reconnecting here would submit a replacement within seconds and undo
			// the release entirely, which is how an unused host stayed allocated
			// around the clock. Sleep instead, and wait to be asked for.
			if (!this.deps.shouldRebuild()) {
				void this.goDormant("not rebuilding until the next message");
				return;
			}
			this.deps.onLinkState(false, why);
			this.startReconnect();
		};
		socket.on("error", (err) => drop(err.message));
		socket.on("close", () => drop("connection closed"));

		socket.resume();
		this.startHeartbeat();
		this.deps.onLinkState(true, handle.node ? `connected to ${handle.node}` : "connected");
	}

	private startReconnect(): void {
		if (this.reconnecting || this.closed) return;
		this.reconnecting = this.reconnectLoop()
			.catch((err: Error) => this.deps.log(`[link:${this.host.config.name}] recovery failed: ${err.message}`))
			.finally(() => { this.reconnecting = undefined; });
	}

	private async reconnectLoop(): Promise<void> {
		// The last failure shown on the phone. Each distinct reason is shown once;
		// a repeat changes nothing and is not re-sent.
		let reported: string | undefined;
		while (!this.closed && !this.connected) {
			const delay = reconnectDelay(this.attempt);
			this.attempt++;
			this.deps.log(`[link:${this.host.config.name}] reconnecting in ${delay}ms (attempt ${this.attempt})`);
			await sleep(delay);
			if (this.closed) return;
			// A user prompt may already have rebuilt the link during backoff.
			if (this.connected) { await this.deps.onReconnect(); return; }
			// The backoff tops out at 5 min and never gives up, so a host whose link
			// went down while someone was working can still go quiet later. Re-ask
			// each round rather than only at the drop, or a rebuild that keeps
			// failing outlives everyone's interest in it.
			if (!this.deps.shouldRebuild()) {
				await this.goDormant("giving up the rebuild until the next message");
				return;
			}
			try {
				// A dead tunnel must be torn down before ensure() will rebuild it.
				// Nobody asked for this connection, so it may rejoin an allocation
				// but never request one.
				await this.host.disconnect();
				await this.ensure(() => {}, { probeOnly: true });
				if (this.connected) {
					this.deps.log(`[link:${this.host.config.name}] reconnected`);
					await this.deps.onReconnect();
					return;
				}
			} catch (err) {
				const error = err as Error & { code?: string };
				this.deps.log(`[link:${this.host.config.name}] reconnect failed: ${error.message}`);
				// Say why on the phone, not only in the hub log: the sessions sat on
				// "reconnecting — connection closed" for half an hour while every
				// attempt failed on a full disk quota. An absent allocation is not
				// news to repeat — the next round's shouldRebuild() turns it into
				// dormancy with its own message.
				const detail = rebuildFailureDetail(error.message);
				if (error.code !== "allocation_absent" && detail !== reported && !this.closed && !this.connected) {
					reported = detail;
					this.deps.onLinkState(false, detail);
				}
			}
		}
	}

	/**
	 * Stop trying, and hold nothing.
	 *
	 * The tunnel goes too: after an idle release the far end is gone, but the
	 * hub's own ssh to the login node survives it happily, and a handle pointing
	 * at a forward with nothing behind it would fail the first prompt that woke
	 * us. Only the tunnel — never scancel. If the allocation did outlive the
	 * link, the next `ensure()` adopts it instead of queuing for another.
	 */
	private goDormant(why: string): Promise<void> {
		this.dormant = true;
		this.deps.log(`[link:${this.host.config.name}] nothing is using this host — ${why}`);
		this.deps.onLinkState(false, this.allocationState === "released"
			? "the runner released the allocation; your next message reconnects"
			: "not connected; your next message reconnects to check the allocation");
		this.dormancy = this.host
			.disconnect()
			.catch((err: Error) => {
				this.deps.log(`[link:${this.host.config.name}] disconnect while going idle: ${err.message}`);
			})
			.finally(() => {
				this.dormancy = undefined;
			});
		return this.dormancy;
	}

	private startHeartbeat(): void {
		clearInterval(this.heartbeat);
		const period = Math.max(5, this.deps.heartbeatSeconds) * 1000;
		this.heartbeat = setInterval(() => {
			if (!this.connected) return;
			// Three missed heartbeats means the socket is open but nothing is home —
			// a half-open TCP connection through a dead tunnel looks exactly like this.
			if (Date.now() - this.lastPong > period * 3) {
				this.deps.log(`[link:${this.host.config.name}] heartbeat lost — dropping the link`);
				this.socket?.destroy();
				return;
			}
			this.send({ type: "ping" });
		}, period);
		this.heartbeat.unref?.();
	}

	send(cmd: RunnerCommand): boolean {
		const socket = this.socket;
		if (!socket || socket.destroyed) return false;
		try {
			socket.write(serializeJsonLine(cmd));
			return true;
		} catch (err) {
			this.deps.log(`[link:${this.host.config.name}] write failed: ${(err as Error).message}`);
			return false;
		}
	}

	/**
	 * Move to a fresh allocation without a visible outage.
	 *
	 * The delicate part is not the new tunnel — it is stopping the ordinary
	 * reconnect machinery from firing when we deliberately drop the old socket.
	 * Clearing `this.socket` before destroying it makes the drop handler a no-op,
	 * so no backoff loop starts underneath us and races the handover.
	 */
	async renew(report: StatusReporter): Promise<void> {
		if (this.closed) throw new Error("runner link is closed");
		if (this.renewal) return this.renewal;
		this.renewal = this.doRenew(report).finally(() => { this.renewal = undefined; });
		return this.renewal;
	}

	private async doRenew(report: StatusReporter): Promise<void> {
		this.renewing = true;
		try {
			if (this.connecting) await this.connecting;
			if (!this.host.renew) {
				// No warm path available: fall back to a cold rebuild.
				await this.host.shutdown();
			} else {
				await this.host.renew(report);
			}
			this.detachSocket();
			this.deps.onLinkState(false, "switching to the replacement allocation");
			await this.doConnect(report);
		} finally {
			this.renewing = false;
			// The old tunnel can close while a replacement is still queued, or
			// opening the replacement socket can fail after the old job was released.
			// The drop handler was suppressed: explicitly resume recovery here.
			if (!this.closed && !this.connected) {
				if (this.allocationState !== "released") this.allocationState = "unknown";
				this.deps.onLinkState(false, "allocation handover lost its connection; reconnecting");
				this.startReconnect();
			}
		}
		await this.deps.onReconnect();
	}

	/** Drop the current socket without triggering the reconnect loop. */
	private detachSocket(): void {
		const socket = this.socket;
		this.socket = undefined;
		socket?.destroy();
	}

	async close(): Promise<void> {
		this.closed = true;
		clearInterval(this.heartbeat);
		this.socket?.destroy();
		this.socket = undefined;
		await this.host.disconnect();
	}
}

/**
 * A freshly opened tunnel can refuse the first connection.
 *
 * ssh has bound the port by the time openTunnel() returns — that is polled —
 * but the very next connect still comes back ECONNREFUSED occasionally (seen on
 * WSL2). Failing here kills the session outright instead of entering the
 * ordinary reconnect loop, so absorb it: three tries costs half a second and
 * turns a dead session into an invisible hiccup.
 */
async function openSocketWithRetry(port: number | string, attempts = 3): Promise<Socket> {
	let lastErr: Error | undefined;
	for (let i = 0; i < attempts; i++) {
		try {
			return await openSocket(port);
		} catch (err) {
			lastErr = err as Error;
			if (i < attempts - 1) await sleep(250);
		}
	}
	throw lastErr ?? new Error(`cannot reach the runner on 127.0.0.1:${port}`);
}

function openSocket(port: number | string): Promise<Socket> {
	return new Promise((resolve, reject) => {
		const socket = connect(typeof port === "string" ? { path: port } : { host: "127.0.0.1", port });
		socket.setNoDelay(true);
		// Detect a tunnel that has gone away without an RST.
		socket.setKeepAlive(true, 30_000);
		const onError = (err: Error) => {
			socket.destroy();
			reject(new Error(`cannot reach the runner on 127.0.0.1:${port}: ${err.message}`));
		};
		socket.once("error", onError);
		socket.once("connect", () => {
			socket.off("error", onError);
			socket.setTimeout(0);
			resolve(socket);
		});
	});
}

function shortHost(value: unknown): string | undefined {
	return typeof value === "string" && value ? value.split(".")[0] : undefined;
}

function sessionIds(sessions: RunnerSessionInfo[]): Set<string> {
	return new Set(sessions.map((s) => s?.sessionId).filter((id): id is string => typeof id === "string"));
}

/**
 * A listening SSH port does not prove that its far end is our runner.
 * Resolves with the sessions the runner says it holds.
 */
function waitForRunnerHello(socket: Socket, jobId?: string, expected?:RunnerHandle["expectedIdentity"]): Promise<RunnerSessionInfo[]> {
	return new Promise((resolve, reject) => {
		const splitter = new JsonlSplitter();
		const chunks: Buffer[] = [];
		let held: RunnerSessionInfo[] = [];
		const timer = setTimeout(() => finish(new Error("runner handshake timed out after 10s; check the SSH relay")), 10_000);
		const onError = (err: Error) => finish(err);
		const onClose = () => finish(new Error("runner connection closed before hello"));
		const finish = (err?: Error) => {
			clearTimeout(timer);
			socket.off("data", onData);
			socket.off("error", onError);
			socket.off("close", onClose);
			if (err) { socket.destroy(); reject(err); return; }
			// Replay the hello and any coalesced events through normal routing.
			// Pause until doConnect has installed its listeners.
			socket.pause();
			socket.unshift(Buffer.concat(chunks));
			resolve(held);
		};
		const onData = (chunk: Buffer) => {
			// Use normal runner framing limits: a live tool result can exceed 1 MiB.
			// The handshake deadline still bounds how long we wait for hello.
			chunks.push(chunk);
			for (const line of splitter.push(chunk)) {
				if (!line) continue;
				let msg: RunnerMessage;
				try { msg = JSON.parse(line) as RunnerMessage; }
				catch { finish(new Error("invalid runner handshake")); return; }
				// A busy runner broadcasts to every connection; output can precede
				// the reply to our hello. Keep it for replay without treating it as readiness.
				if (msg && typeof msg.type === "string" && msg.type !== "hello") continue;
				if (!msg || msg.type !== "hello" || !Number.isInteger(msg.protocol) || msg.protocol < 1
					|| typeof msg.jobId !== "string" || typeof msg.node !== "string" || !Array.isArray(msg.sessions)) {
					finish(new Error("expected runner hello on the SSH relay")); return;
				}
				if (jobId && msg.jobId !== jobId) {
					finish(new Error(`runner handshake job mismatch: expected ${jobId}, received ${msg.jobId}`)); return;
				}
                if(expected) {
                    const identity=msg as unknown as Record<string,unknown>;
                    for(const [key,value] of Object.entries(expected)) {
                        // runner.py reports gethostname(), which can be fully
                        // qualified; mcodex names nodes by their short name.
                        const same=key==="node" ? shortHost(identity[key])===shortHost(value) : identity[key]===value;
                        if(!same) {finish(new Error(`runner handshake ${key} mismatch`));return;}
                    }
                }
				held = msg.sessions;
				finish(); return;
			}
		};
		socket.on("data", onData);
		socket.once("error", onError);
		socket.once("close", onClose);
		socket.write(serializeJsonLine({ type: "hello" }));
	});
}
