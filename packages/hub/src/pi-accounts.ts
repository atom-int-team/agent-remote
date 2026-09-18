import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { DEFAULT_STATE_DIR } from "./config.js";
import { repoRoot } from "./paths.js";
import type { PiAccountsState, PiAccountAction, PiLoginPrompt, PiAuthNotice } from "./protocol.js";
import { discoverHubPi, type HubPi } from "./shared-pi.js";

/** What a chat refused for want of a login says, in the app and to an agent that asked for one. */
export const PI_NOT_SIGNED_IN = "Pi is not signed in to a model provider yet. Open Settings → Pi accounts to sign in, then start the chat.";

/**
 * How long the bridge stays up once nothing is happening. It is a Node process
 * holding the Pi SDK, started at hub startup to learn whether Pi can answer;
 * keeping it for good would cost that memory on every hub for nothing.
 */
const IDLE_MS = 10 * 60_000;

/** One bridge per Unix user's hub. All state is ephemeral; secrets go to stdin only. */
export class PiAccounts {
	private child?: ChildProcessWithoutNullStreams;
	private listeners = new Set<() => void>();
	private timeout?: NodeJS.Timeout;
	private idle?: NodeJS.Timeout;
	/** The bridge is being stopped on purpose, so its exit is not an error. */
	private stopping = false;
	private waiters = new Set<() => void>();
	private state: PiAccountsState;
	constructor(
		private installation?: HubPi,
		private enabled = true,
		private stateDir = DEFAULT_STATE_DIR,
		hosts: Array<{ host: string; agent: string }> = [],
	) {
		this.state = { available: Boolean(installation), version: installation?.version, providers: [], hosts: installation ? hosts : [] };
	}
	snapshot(): PiAccountsState { return structuredClone(this.state); }
	subscribe(fn: () => void): () => void { this.listeners.add(fn); return () => this.listeners.delete(fn); }
	private changed(): void { for (const fn of this.listeners) fn(); }
	private send(message: unknown): void { this.child?.stdin.write(JSON.stringify(message) + "\n"); }

	/** Learn whether Pi can answer before anybody asks, so New chat can say so on its first paint. */
	start(): void { if (this.installation) this.refresh(); }

	refresh(): void {
		clearTimeout(this.idle);
		if (!this.installation) {
			// The runtime host roster is fixed at startup. Recheck the installation
			// to explain a later install without pretending its host is already usable.
			this.state.error = undefined;
			this.state.unavailableReason = undefined;
			if (!this.enabled) this.state.unavailableReason = "Pi is turned off in this hub's configuration.";
			else {
				try {
					const installed = discoverHubPi(this.stateDir);
					if (installed) this.state.unavailableReason = `Pi ${installed.version} is installed. Restart your hub to enable it, then refresh accounts. Refreshing the page does not restart the hub.`;
				} catch {
					this.state.unavailableReason = "The Pi installation could not be validated. Check its installation.json and file permissions.";
				}
			}
			this.changed(); return;
		}
		if (this.child) { this.send({ action: "status" }); return; }
		this.state.error = undefined;
		this.stopping = false;
		const child = spawn(this.installation.node, [join(repoRoot(), "scripts/pi-auth.mjs"), this.installation.packageRoot], {
			stdio: "pipe", env: { ...process.env, NODE_TLS_REJECT_UNAUTHORIZED: "1" },
		});
		this.child = child;
		let buffer = "";
		child.stdout.setEncoding("utf8");
		child.stdout.on("data", (chunk: string) => {
			buffer += chunk;
			if (buffer.length > 128 * 1024) { this.fail("Pi authentication returned too much data."); return; }
			let newline: number;
			while ((newline = buffer.indexOf("\n")) >= 0) {
				const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
				try { this.receive(JSON.parse(line)); } catch { this.fail("Pi authentication returned an invalid response."); }
			}
		});
		// SDK/provider diagnostics can contain credentials. Do not log stderr.
		child.stderr.resume();
		child.stdin.on("error", () => {});
		child.on("error", () => this.fail("Could not start Pi authentication."));
		child.on("close", () => {
			if (this.child !== child) return;
			this.child = undefined;
			clearTimeout(this.timeout);
			clearTimeout(this.idle);
			if (this.state.operation?.running) {
				this.state.operation.running = false;
				this.state.operation.prompt = undefined;
				this.state.operation.notices = [];
			}
			if (!this.stopping) this.state.error ||= "Pi authentication stopped. Refresh to try again.";
			this.stopping = false;
			this.settle();
			this.changed();
		});
		this.timeout = setTimeout(() => this.fail("Pi authentication did not start in time."), 30_000);
		this.timeout.unref();
	}

	/**
	 * Why a new chat on this host would start a Pi that cannot answer, or
	 * undefined when it may start.
	 *
	 * Only the pairs running this Pi with the user's own credentials are checked;
	 * anything else signs in somewhere the hub cannot see. A signed-out answer is
	 * asked again first, because signing in from a terminal (`pi`, then /login)
	 * never passes through here. An unknown answer lets the chat start: Pi's own
	 * error is a better failure than a refusal made on a guess.
	 */
	async startRefusal(host: string, agent: string): Promise<string | undefined> {
		if (!this.installation || !this.state.hosts?.some(pair => pair.host === host && pair.agent === agent)) return undefined;
		if (this.state.ready !== true) await this.recheck();
		return this.state.ready === false ? PI_NOT_SIGNED_IN : undefined;
	}

	private recheck(): Promise<void> {
		return new Promise(resolve => {
			const done = (): void => { clearTimeout(timer); this.waiters.delete(done); resolve(); };
			const timer = setTimeout(done, 15_000);
			timer.unref();
			this.waiters.add(done);
			this.refresh();
		});
	}
	private settle(): void { for (const done of [...this.waiters]) done(); }

	private scheduleIdle(): void {
		clearTimeout(this.idle);
		this.idle = setTimeout(() => {
			if (this.state.operation?.running || !this.child) return;
			this.stopping = true;
			this.child.kill("SIGTERM");
		}, IDLE_MS);
		this.idle.unref();
	}

	act(action: PiAccountAction): void {
		if (!this.installation || !this.child) throw new Error("Refresh Pi accounts before signing in.");
		clearTimeout(this.idle);
		if (action.action === "login" || action.action === "logout") {
			if (this.state.operation?.running) throw new Error("Finish or cancel the current Pi sign-in first.");
			const provider = this.state.providers.find(p => p.id === action.provider);
			if (!provider || (action.action === "login" && !provider.methods.some(m => m.id === action.method))) throw new Error("Unknown Pi provider or login method.");
			const id = randomUUID();
			this.state.error = undefined;
			this.state.operation = { id, provider: provider.id, running: true, message: action.action === "logout" ? "Signing out…" : "Starting sign-in…", notices: [] };
			clearTimeout(this.timeout);
			this.timeout = setTimeout(() => this.fail("Pi sign-in timed out. Please try again."), 11 * 60_000);
			this.timeout.unref();
			this.send({ ...action, id });
		} else {
			const operation = this.state.operation;
			if (!operation?.running || action.id !== operation.id) throw new Error("That Pi sign-in has finished.");
			if (action.action === "input") {
				const prompt = operation.prompt;
				if (!prompt || action.promptId !== prompt.id || typeof action.value !== "string" || action.value.length > 16_384
					|| (prompt.type === "select" && !prompt.options?.some(o => o.id === action.value))) throw new Error("That login prompt is no longer active or the reply is invalid.");
				operation.prompt = undefined;
			}
			this.send(action);
		}
		this.changed();
	}

	private receive(message: Record<string, any>): void {
		if (message.type === "providers") {
			this.state.providers = message.providers;
			this.state.ready = typeof message.ready === "boolean" ? message.ready : undefined;
			if (!this.state.operation?.running) {
				clearTimeout(this.timeout);
				this.scheduleIdle();
			}
			this.settle();
		} else if (message.type === "fatal") {
			this.fail(String(message.message).slice(0, 512)); return;
		} else {
			const operation = this.state.operation;
			if (!operation?.running || operation.id !== message.id) return;
			if (message.type === "prompt") operation.prompt = message.prompt as PiLoginPrompt;
			else if (message.type === "prompt_clear" && operation.prompt?.id === message.promptId) operation.prompt = undefined;
			else if (message.type === "notice") {
				const event = message.event as PiAuthNotice;
				if (event.type === "progress") operation.message = event.message;
				else operation.notices = [...operation.notices.slice(-7), event];
			} else if (message.type === "done") {
				operation.running = false;
				operation.prompt = undefined;
				operation.notices = []; // Expired authorization URLs/device codes are not history.
				operation.message = message.message;
				clearTimeout(this.timeout);
				this.scheduleIdle();
			}
		}
		this.changed();
	}
	private fail(message: string): void {
		this.state.error = message;
		this.state.ready = undefined;
		this.child?.kill("SIGTERM");
		this.settle();
		this.changed();
	}
	shutdown(): void {
		clearTimeout(this.timeout);
		clearTimeout(this.idle);
		this.stopping = true;
		this.child?.kill("SIGTERM");
	}
}
