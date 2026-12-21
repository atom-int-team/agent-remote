/**
 * SSH helpers.
 *
 * Everything here goes through an alias in ~/.ssh/config. We never pass a
 * hostname, port, identity file or ProxyJump chain — that is the user's SSH
 * config's job, and duplicating it is what makes a project like this
 * uninstallable by anyone but its author.
 */

import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, readFileSync, readdirSync, readlinkSync, lstatSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join, isAbsolute } from "node:path";
import { tmpdir } from "node:os";
import { homedir } from "node:os";
import { createServer } from "node:net";
import { connect } from "node:net";

const BASE_SSH_OPTS = [
	"-o", "BatchMode=yes",
	"-o", "ConnectTimeout=15",
	"-o", "ServerAliveInterval=15",
	"-o", "ServerAliveCountMax=3",
];

export interface ExecResult {
	code: number;
	stdout: string;
	stderr: string;
}

export function sshExec(alias: string, command: string, timeoutMs = 60_000): Promise<ExecResult> {
	return new Promise((resolve) => {
		const child = spawn("ssh", [...BASE_SSH_OPTS, alias, command], { stdio: ["ignore", "pipe", "pipe"] });
		let stdout = "";
		let stderr = "";
		let settled = false;
		const timer = setTimeout(() => {
			if (settled) return;
			settled = true;
			child.kill("SIGKILL");
			resolve({ code: 124, stdout, stderr: `${stderr}\nssh timed out after ${timeoutMs}ms` });
		}, timeoutMs);

		child.stdout.on("data", (c) => {
			stdout += c;
		});
		child.stderr.on("data", (c) => {
			stderr += c;
		});
		child.on("error", (err) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolve({ code: 127, stdout, stderr: String(err) });
		});
		child.on("close", (code) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolve({ code: code ?? -1, stdout, stderr });
		});
	});
}

/**
 * Run a command on a host and hand back the child with stdout unread.
 *
 * `sshExec` accumulates stdout into a string, which is the wrong shape for a
 * file. A 200 MB report would sit in the hub's heap in one piece, and the
 * base64 that a JSON transport would need is worse still on the far side —
 * the ~100 MB login-node ceiling that shapes this whole project is met by the
 * ENCODER, not by the file. Callers here pipe stdout straight to a socket, so
 * `cat` holds nothing and neither does the hub.
 */
export function sshSpawn(alias: string, command: string): ChildProcess {
	return spawn("ssh", [...BASE_SSH_OPTS, alias, command], { stdio: ["ignore", "pipe", "pipe"] });
}

const remoteUserCache = new Map<string, string>();

/**
 * The cluster-side username for an alias.
 *
 * This exists because of a real failure: compute nodes are not in
 * ~/.ssh/config, so `ssh -J lab cnode21` uses the LOCAL username for the final
 * hop. Where local and cluster usernames differ that is rejected with
 * "Permission denied (publickey…)" — indistinguishable from pam_slurm_adopt
 * refusing the connection, and it will send you down the wrong rabbit hole.
 * Always address compute nodes as <user>@<node>.
 */
export async function resolveRemoteUser(alias: string, override?: string): Promise<string> {
	if (override) return override;
	const cached = remoteUserCache.get(alias);
	if (cached) return cached;
	const res = await sshExec(alias, "echo $USER", 30_000);
	const user = res.stdout.trim();
	if (res.code !== 0 || !user) {
		throw new Error(`cannot determine the remote username on "${alias}": ${res.stderr.trim() || `exit ${res.code}`}`);
	}
	remoteUserCache.set(alias, user);
	return user;
}

const identityCache = new Map<string, string[]>();

/**
 * The identity files OpenSSH would use for an alias, as `-i` arguments.
 *
 * Needed because a compute node is addressed as `<user>@<node>`, which matches
 * no `Host` block in ~/.ssh/config. Any key bound to the login-node alias — very
 * much including a purpose-made one with a non-default filename — is therefore
 * not offered on that hop, and the node rejects it with a bare
 * "Permission denied (publickey)" that looks like an authorisation problem
 * rather than a key-selection one.
 *
 * Asking `ssh -G` means we inherit whatever the user configured for the alias
 * without them having to duplicate it for every node name their cluster uses.
 */
export async function identityArgsFor(alias: string): Promise<string[]> {
	const cached = identityCache.get(alias);
	if (cached) return cached;

	const res = await sshExec_local(["-G", alias]);
	const args: string[] = [];
	for (const line of res.split("\n")) {
		const match = /^identityfile\s+(.+)$/.exec(line.trim());
		if (!match?.[1]) continue;
		const path = match[1].replace(/^~(?=\/)/, homedir());
		// `ssh -G` lists the built-in defaults too; only pass what exists, or a
		// long list of absent files buries the one that matters.
		if (existsSync(path)) args.push("-i", path);
	}
	identityCache.set(alias, args);
	return args;
}

/** `ssh <args>` capturing stdout only — used for `-G` config queries. */
function sshExec_local(args: string[]): Promise<string> {
	return new Promise((resolve) => {
		const child = spawn("ssh", args, { stdio: ["ignore", "pipe", "ignore"] });
		let out = "";
		child.stdout.on("data", (c) => {
			out += c;
		});
		child.on("close", () => resolve(out));
		child.on("error", () => resolve(""));
	});
}

export interface Forward {
	/** "L" exposes a remote port locally; "R" exposes a local port remotely. */
	type: "L" | "R";
	bindPort: number;
	targetHost: string;
	targetPort: number;
}

export interface UnixForward {
	localPath: string;
	remotePath: string;
}

/** A fresh private directory prevents another local user claiming the listener. */
export function createPrivateSocketPath(): { path: string; cleanup: () => void } {
	const dir = mkdtempSync(join(realpathSync(tmpdir()), "mcodex-"));
	return { path: join(dir, "runner.sock"), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function validateUnixForward(f: UnixForward): void {
	for (const path of [f.localPath, f.remotePath]) {
		if (!isAbsolute(path) || /[:\r\n\0]/.test(path)) throw new Error("Unix forward requires absolute paths without colons or control characters");
	}
	const parent = f.localPath.slice(0, f.localPath.lastIndexOf("/")) || "/";
	const st = lstatSync(parent);
	if (!st.isDirectory() || realpathSync(parent) !== parent || st.uid !== process.getuid?.() || (st.mode & 0o077)) {
		throw new Error("Unix forward parent must be a private directory owned by this user, without symlinks");
	}
	try {
		lstatSync(f.localPath);
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
		throw err;
	}
	throw new Error("Unix forward listener path already exists");
}

export interface TunnelOptions {
	unixForwards?: UnixForward[];
	/** Alias to jump through, e.g. the login node. Omit for a direct connection. */
	jumpAlias?: string;
	/** Target as OpenSSH should address it — "user@node", or a plain alias. */
	target: string;
	forwards: Forward[];
	onExit?: (code: number | null, stderr: string) => void;
	/** Extra ssh arguments, e.g. the `-i` list from identityArgsFor(). */
	extraArgs?: string[];
	/**
	 * Trust-on-first-use for the target, recording keys in this file.
	 *
	 * For compute nodes only. Every allocation can land on a different node, so
	 * strict checking fails the first time we ever touch each one — and it fails
	 * during a walltime handover, which is precisely when nobody is watching a
	 * terminal to type "yes". The exposure is small: we reach the node *through*
	 * the login node, which IS strictly verified, so an attacker would already
	 * have to be inside the cluster. Kept in its own file so the user's
	 * ~/.ssh/known_hosts is never touched.
	 */
	acceptNewHostKeysIn?: string;
}

export class Tunnel {
	private child: ChildProcess;
	private stderrBuf = "";
	private closed = false;
	readonly forwards: Forward[];

	constructor(child: ChildProcess, forwards: Forward[], onExit?: (code: number | null, stderr: string) => void) {
		this.child = child;
		this.forwards = forwards;
		child.stderr?.on("data", (c) => {
			this.stderrBuf = (this.stderrBuf + c).slice(-8192);
		});
		child.on("error", (error) => {
			this.stderrBuf = String(error);
			this.closed = true;
		});
		child.on("close", (code, signal) => {
			this.closed = true;
			onExit?.(code, `${signal ? `signal=${signal} ` : ""}${this.stderrBuf.trim()}`);
		});
	}

	get alive(): boolean {
		return !this.closed && this.child.exitCode === null;
	}

	get stderr(): string {
		return this.stderrBuf.trim();
	}

	close(): void {
		if (this.closed) return;
		this.closed = true;
		this.child.kill("SIGTERM");
	}
}

/**
 * Open an SSH tunnel and wait until its local forwards actually accept.
 *
 * `-N` keeps us owning the process, so a dead hub never leaves orphaned
 * tunnels; `ExitOnForwardFailure` turns a silently-unforwarded port into a
 * visible failure instead of a connect timeout ten seconds later.
 */
export async function openTunnel(opts: TunnelOptions): Promise<Tunnel> {
	// Never multiplex a tunnel. With ControlMaster set for the alias — which this
	// project's own README recommends, because the hub polls squeue — the forward
	// is handed to the master and our client exits immediately, so the hub owns a
	// tunnel it cannot watch, close, or even prove is up. sshExec still reuses the
	// master; only tunnels opt out.
	const args = [...BASE_SSH_OPTS, "-o", "ControlPath=none", "-o", "ExitOnForwardFailure=yes", "-N"];
	if (opts.acceptNewHostKeysIn) {
		args.push("-o", "StrictHostKeyChecking=accept-new", "-o", `UserKnownHostsFile=${opts.acceptNewHostKeysIn}`);
	}
	if (opts.extraArgs?.length) args.push(...opts.extraArgs);
	if (opts.jumpAlias) args.push("-J", opts.jumpAlias);
	for (const f of opts.forwards) {
		// Bind forwards to loopback explicitly — an unqualified "-L 9000:..." is
		// loopback-only by default, but being explicit survives a GatewayPorts
		// setting in the user's ssh_config.
		args.push(`-${f.type}`, `127.0.0.1:${f.bindPort}:${f.targetHost}:${f.targetPort}`);
	}
	for (const f of opts.unixForwards ?? []) {
		validateUnixForward(f);
		args.push("-o", "StreamLocalBindMask=0177", "-o", "StreamLocalBindUnlink=no", "-L", `${f.localPath}:${f.remotePath}`);
	}
	args.push(opts.target);

	const child = spawn("ssh", args, { stdio: ["ignore", "ignore", "pipe"] });
	const tunnel = new Tunnel(child, opts.forwards, opts.onExit);

	const localForwards = opts.forwards.filter((f) => f.type === "L");
	const deadline = Date.now() + 30_000;
	for (const f of localForwards) {
		while (!(await forwardIsBound(f.bindPort, child.pid))) {
			if (!tunnel.alive) {
				throw new Error(`ssh tunnel to ${opts.target} exited: ${tunnel.stderr || "no output"}`);
			}
			if (Date.now() > deadline) {
				tunnel.close();
				throw new Error(`ssh tunnel to ${opts.target} did not open port ${f.bindPort} in time: ${tunnel.stderr}`);
			}
			await sleep(250);
		}
	}
	for (const f of opts.unixForwards ?? []) {
		for (;;) {
			if (!tunnel.alive) throw new Error(`ssh tunnel to ${opts.target} exited: ${tunnel.stderr || "no output"}`);
			try {
				const st = lstatSync(f.localPath);
				if (!st.isSocket() || st.uid !== process.getuid?.() || (st.mode & 0o077)) throw new Error("unsafe Unix forward listener");
				break;
			} catch (err) {
				if ((err as NodeJS.ErrnoException).code !== "ENOENT") { tunnel.close(); throw err; }
			}
			if (Date.now() > deadline) { tunnel.close(); throw new Error("ssh Unix forward did not open in time"); }
			await sleep(50);
		}
	}
	// RunnerLink must still perform its protocol hello before treating this as ready.
	// A reverse-only tunnel has nothing local to poll; give ssh a moment to fail
	// loudly on ExitOnForwardFailure rather than reporting a phantom success.
	if (localForwards.length === 0 && !opts.unixForwards?.length) {
		await sleep(1000);
		if (!tunnel.alive) throw new Error(`ssh tunnel to ${opts.target} exited: ${tunnel.stderr || "no output"}`);
	}
	return tunnel;
}

/**
 * Is the forward bound by OUR ssh yet?
 *
 * "Can I connect to it?" is not a usable answer, and the reason cost hours: the
 * port `freePort()` hands out is still in LISTEN for one event-loop tick after
 * its socket is closed, and it accepts a connection during that tick and then
 * resets it. So the readiness poll passed instantly, the hub connected to that
 * corpse instead of to ssh, and the first read died with ECONNRESET — every time,
 * because each replacement tunnel raced identically. Nothing ever reached the
 * cluster, which reads exactly like the far end refusing us.
 *
 * So ask who owns the listener: the socket inode from /proc/net/tcp has to be one
 * of our ssh child's file descriptors. Where /proc is unavailable (not Linux)
 * fall back to the connect probe, which is correct everywhere else.
 */
async function forwardIsBound(port: number, pid: number | undefined): Promise<boolean> {
	const inodes = listeningInodes(port);
	if (inodes === undefined || pid === undefined) return portAccepts(port);
	if (inodes.length === 0) return false;
	return inodes.some((inode) => processHoldsSocket(pid, inode));
}

/**
 * Socket inodes listening on 127.0.0.1:port per /proc/net/tcp.
 * undefined when /proc cannot be read at all.
 */
function listeningInodes(port: number): string[] | undefined {
	const hex = port.toString(16).toUpperCase().padStart(4, "0");
	const inodes: string[] = [];
	let sawProc = false;
	for (const path of ["/proc/net/tcp", "/proc/net/tcp6"]) {
		let text: string;
		try {
			text = readFileSync(path, "utf8");
		} catch {
			continue;
		}
		sawProc = true;
		for (const line of text.split("\n").slice(1)) {
			// sl  local_address rem_address st ... uid timeout inode
			const cols = line.trim().split(/\s+/);
			const local = cols[1];
			// st 0A is LISTEN.
			if (!local || cols[3] !== "0A" || !local.endsWith(`:${hex}`)) continue;
			const inode = cols[9];
			if (inode) inodes.push(inode);
		}
	}
	return sawProc ? inodes : undefined;
}

function processHoldsSocket(pid: number, inode: string): boolean {
	let fds: string[];
	try {
		fds = readdirSync(`/proc/${pid}/fd`);
	} catch {
		return false;
	}
	const target = `socket:[${inode}]`;
	for (const fd of fds) {
		try {
			if (readlinkSync(`/proc/${pid}/fd/${fd}`) === target) return true;
		} catch {
			// The fd table moves under us; a vanished entry is simply not a match.
		}
	}
	return false;
}

function portAccepts(port: number): Promise<boolean> {
	return new Promise((resolve) => {
		const socket = connect({ host: "127.0.0.1", port });
		const done = (ok: boolean) => {
			socket.destroy();
			resolve(ok);
		};
		socket.setTimeout(2000);
		socket.once("connect", () => done(true));
		socket.once("error", () => done(false));
		socket.once("timeout", () => done(false));
	});
}

/**
 * Ask the OS for a free loopback port.
 *
 * The port stays in LISTEN for a tick after close(), and during that tick it
 * still accepts connections it cannot serve. Waiting for it to actually leave the
 * table means whoever binds it next — ssh — is the only thing answering on it.
 */
export async function freePort(): Promise<number> {
	const port = await bindEphemeralPort();
	const deadline = Date.now() + 1000;
	while (Date.now() < deadline) {
		const inodes = listeningInodes(port);
		if (inodes === undefined || inodes.length === 0) break;
		await sleep(10);
	}
	return port;
}

function bindEphemeralPort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const srv = createServer();
		srv.on("error", reject);
		srv.listen(0, "127.0.0.1", () => {
			const addr = srv.address();
			if (typeof addr === "object" && addr) {
				const { port } = addr;
				srv.close(() => resolve(port));
			} else {
				srv.close(() => reject(new Error("could not allocate a local port")));
			}
		});
	});
}

export function sleep(ms: number): Promise<void> {
	return new Promise((r) => setTimeout(r, ms));
}

/** Single-quote for a remote POSIX shell. Nothing inside is expanded. */
export function shellQuote(value: string): string {
	return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Quote a remote PATH so the remote shell still expands `$HOME`.
 *
 * Paths come from config as `~/...` and are rewritten to `$HOME/...` so they
 * resolve as the cluster user rather than as whoever the hub runs as.
 * shellQuote would defeat that — single quotes make `$HOME` literal, `cat`
 * looks for a directory actually named "$HOME", and the failure reads as "the
 * file was never written". Double quotes keep the expansion while still
 * tolerating spaces.
 */
export function remoteQuote(path: string): string {
	const expanded = path === "~" ? "$HOME" : path.startsWith("~/") ? `$HOME/${path.slice(2)}` : path;
	return `"${expanded.replace(/(["\\`])/g, "\\$1")}"`;
}
