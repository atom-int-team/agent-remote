/** SSH targets usable by a hub-side agent before any HPC runner is installed.
 * The CLI remains the writer. This adapter supplies a PTY and reads its records;
 * neither passwords nor the interactive transcript go to the session log.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { repoRoot } from "./paths.js";

export interface SshTarget {
	alias: string;
	status: "reachable" | "pending" | "error";
	hostname: string;
	user: string;
	port: string;
	detail: string;
	updated?: string;
}

export interface SshSetupInput {
	alias: string;
	config?: string;
	hostname?: string;
	user?: string;
	port?: string;
	jump?: string;
	verify?: boolean;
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

/** Interactive prompts end without a newline; completed diagnostic lines do not
 * request input, even when they contain the text of an earlier question. */
export function sshSetupPrompt(output: string): SshSetupState["prompt"] {
	const tail = output.split("\n").pop()?.trim() ?? "";
	if (/\[y\/N\]$/.test(tail)) return /Try ssh-copy-id\?/.test(tail) ? "access" : "confirm";
	if (/continue connecting.*\?$/i.test(tail)) return "confirm";
	if (/(?:password|passphrase|verification|one[- ]?time|otp|code|pin|token|response|challenge).*[:?>]$/i.test(tail)) return "ssh";
	return undefined;
}

export function validSshAlias(value: unknown): value is string {
	return typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/.test(value);
}

/** A single exact Host block, so an addition cannot change other aliases.
 * Full advanced configurations can still be managed in ~/.ssh/config itself.
 */
export function sshConfigBlock(input: SshSetupInput): string {
	if (!validSshAlias(input.alias)) throw new Error("Use letters, numbers, dots, underscores or hyphens for the alias; start with a letter or number.");
	const field = (value: unknown, label: string, pattern: RegExp): string => {
		if (value === undefined || value === "") return "";
		if (typeof value !== "string" || value.length > 512 || !pattern.test(value)) throw new Error(`Invalid ${label}.`);
		return value;
	};
	if (input.config !== undefined && typeof input.config !== "string") throw new Error("SSH config must be text.");
	let block = input.config?.trim();
	if (!block) {
		const hostname = field(input.hostname, "hostname", /^[a-zA-Z0-9][a-zA-Z0-9.:%_-]*$/);
		if (!hostname) throw new Error("Enter a hostname or paste an SSH config block.");
		const user = field(input.user, "username", /^[a-zA-Z0-9_][a-zA-Z0-9_.@-]*$/);
		const port = field(input.port, "port", /^[0-9]+$/) || "22";
		if (Number(port) < 1 || Number(port) > 65535) throw new Error("Port must be between 1 and 65535.");
		const jump = field(input.jump, "jump host", /^[a-zA-Z0-9_][a-zA-Z0-9_.@,:\[\]-]*$/);
		block = `Host ${input.alias}\n    HostName ${hostname}\n    Port ${port}${user ? `\n    User ${user}` : ""}${jump ? `\n    ProxyJump ${jump}` : ""}`;
	}
	if (block.length > 16384 || /[\x00-\x08\x0b-\x1f\x7f]/.test(block)) throw new Error("SSH config is too large or contains control characters.");
	const allowed = new Set(["hostname", "user", "port", "proxyjump", "identityfile", "identitiesonly", "serveraliveinterval", "serveralivecountmax", "controlmaster", "controlpath", "controlpersist", "addressfamily", "compression"]);
	let hosts = 0;
	for (const line of block.split("\n")) {
		if (!line.trim() || line.trimStart().startsWith("#")) continue;
		const match = line.trim().match(/^(\w+)[\s=]+(.+)$/);
		if (!match) throw new Error("Each SSH setting needs a name and value.");
		const key = match[1]!.toLowerCase();
		if (key === "host") {
			if (++hosts !== 1 || match[2]!.trim() !== input.alias) throw new Error(`Paste one block beginning with Host ${input.alias}.`);
		} else if (!hosts || !allowed.has(key)) {
			throw new Error(`The Add Host form does not support ${match[1]}. Configure advanced SSH settings on the hub, then register the existing alias.`);
		}
	}
	if (hosts !== 1) throw new Error(`Paste a block beginning with Host ${input.alias}.`);
	return block + "\n";
}

export class SshHosts {
	private operation?: SshSetupState;
	private child?: ChildProcessWithoutNullStreams;
	private listeners = new Set<() => void>();
	private directory: string;
	private legacyDirectory: string;
	constructor(readonly stateDir: string, readonly sshHome = userInfo().homedir, private configuredAliases: string[] = []) {
		this.directory = join(stateDir, "hosts");
		this.legacyDirectory = join(sshHome, ".agent-remote", "hosts");
	}

	list(): SshTarget[] {
		const records = new Map<string, SshTarget>();
		for (const alias of this.configuredAliases) if (validSshAlias(alias)) {
			records.set(alias, { alias, status: "pending", hostname: alias, user: "", port: "22", detail: "Configured SSH alias; finish setup to use it with Pi." });
		}
		for (const dir of new Set([this.legacyDirectory, this.directory])) {
			if (!existsSync(dir)) continue;
			for (const file of readdirSync(dir)) {
				if (!file.endsWith(".json")) continue;
				try {
					const r = JSON.parse(readFileSync(join(dir, file), "utf8"));
					if (!validSshAlias(r.alias) || file !== `${r.alias}.json`) continue;
					if (r.status === "removed") { records.delete(r.alias); continue; }
					if (!["reachable", "pending", "error"].includes(r.status)) continue;
					records.set(r.alias, { alias: r.alias, status: r.status, hostname: String(r.hostname ?? ""), user: String(r.user ?? ""), port: String(r.port ?? "22"), detail: String(r.detail ?? ""), updated: r.updated });
				} catch { /* A partly written legacy record is retried at the next refresh. */ }
			}
		}
		return [...records.values()].sort((a, b) => a.alias.localeCompare(b.alias));
	}

	current(): SshSetupState | undefined { return this.operation ? { ...this.operation } : undefined; }
	subscribe(listener: () => void): () => void { this.listeners.add(listener); return () => this.listeners.delete(listener); }
	private changed(): void { for (const listener of this.listeners) listener(); }

	start(input: SshSetupInput): SshSetupState {
		if (this.child) throw new Error("A host setup or removal is already running. Finish or cancel it first.");
		if (!validSshAlias(input.alias)) throw new Error("Invalid SSH alias.");
		if (input.verify && !this.list().some(r => r.alias === input.alias)) throw new Error("Register this SSH alias first.");
		// An empty Host block registers an alias already present in the hub config.
		const block = input.verify ? undefined : sshConfigBlock(input.config || input.hostname ? input : { ...input, config: `Host ${input.alias}\n` });
		mkdirSync(this.stateDir, { recursive: true, mode: 0o700 });
		const previous = join(this.legacyDirectory, `${input.alias}.json`);
		const record = join(this.directory, `${input.alias}.json`);
		if (previous !== record && existsSync(previous) && !existsSync(record)) {
			mkdirSync(this.directory, { recursive: true, mode: 0o700 });
			writeFileSync(record, readFileSync(previous), { mode: 0o600, flag: "wx" });
		}
		const temp = mkdtempSync(join(this.stateDir, ".host-setup-"));
		const args = [join(repoRoot(), "scripts", "interactive-process.py"), "bash", join(repoRoot(), "scripts", "add-host.sh"), input.alias, "--ssh-home", this.sshHome];
		if (input.verify) args.push("--verify");
		else {
			const path = join(temp, "config");
			writeFileSync(path, block!, { mode: 0o600 });
			args.push("--config-file", path);
		}
		return this.launch(input.alias, args, temp);
	}

	remove(alias: string): SshSetupState {
		if (this.child) throw new Error("A host setup or removal is already running. Finish or cancel it first.");
		if (!validSshAlias(alias)) throw new Error("Invalid SSH alias.");
		if (!this.list().some(target => target.alias === alias)) throw new Error("This SSH host is no longer registered. Refresh the host list.");
		// The same CLI preview and confirmation as terminal removal. No --yes:
		// opening the review must not change configuration or registration.
		const args = [join(repoRoot(), "scripts", "interactive-process.py"), "python3", join(repoRoot(), "scripts", "remove-host.py"), alias, "--ssh-home", this.sshHome, "--state-dir", this.stateDir];
		return this.launch(alias, args, undefined, "remove");
	}

	private launch(alias: string, args: string[], temp?: string, kind?: "remove"): SshSetupState {
		this.operation = { id: randomUUID(), alias, kind, running: true, output: "" };
		const child = spawn("python3", args, { env: { ...process.env, AGENT_REMOTE_STATE_DIR: this.stateDir, TERM: "dumb" }, stdio: ["pipe", "pipe", "pipe"] });
		this.child = child;
		let exitCode: number | undefined;
		const append = (data: string): void => {
			if (!this.operation) return;
			const clean = data.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").replace(/\r/g, "");
			if (!clean) return;
			this.operation.output = (this.operation.output + clean).slice(-64000);
			this.operation.prompt = sshSetupPrompt(this.operation.output);
			this.changed();
		};
		const lines = createInterface({ input: child.stdout });
		lines.on("line", line => {
			try {
				const value = JSON.parse(line);
				if (typeof value.output === "string") append(value.output);
				if (typeof value.exit === "number") exitCode = value.exit;
			} catch { /* Only the private bridge's structured stdout is accepted. */ }
		});
		child.stderr.on("data", data => append(String(data)));
		// A reply can race with cancellation or the script's final exit.
		// Handle the pipe error without exposing the reply or crashing the hub.
		child.stdin.on("error", () => append("\nSetup has stopped accepting replies.\n"));
		child.on("error", error => append(`\nCould not start setup: ${error.message}\n`));
		child.on("close", code => {
			lines.close();
			if (temp) rmSync(temp, { recursive: true, force: true });
			this.child = undefined;
			if (this.operation) {
				this.operation.running = false;
				this.operation.exitCode = exitCode ?? (code || 130);
				if (kind === "remove" && this.operation.exitCode === 0) {
					this.operation.removalResult = this.list().some(target => target.alias === alias) ? "cancelled" : "removed";
				}
			}
			this.changed();
		});
		this.changed();
		return this.current()!;
	}

	input(id: string, input: string): void {
		if (!this.child || this.operation?.id !== id) throw new Error("This setup is no longer running.");
		if (typeof input !== "string" || input.length > 4096 || /[\x00-\x09\x0b-\x1f\x7f]/.test(input)) throw new Error("Invalid setup response.");
		this.child.stdin.write(JSON.stringify({ input }) + "\n");
		this.operation.prompt = undefined;
		this.changed();
	}
	cancel(id?: string): void {
		if (id && id !== this.operation?.id) throw new Error("This setup is no longer running.");
		this.child?.kill("SIGTERM");
	}
}
