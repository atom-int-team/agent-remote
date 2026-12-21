/**
 * runner = "local" — the runner runs on the hub itself, no SSH involved.
 *
 * This is what Phase 1 is demonstrated against: it exercises the entire stack
 * (event log, seq replay, reconnect, PWA) with the cluster taken out of the
 * picture, so a failure there is unambiguously the hub's fault. It is also a
 * legitimate deployment for anyone whose work lives on the same box as the hub.
 */

import { type ChildProcess, spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultAgentBinary, type HostConfig } from "../config.js";
import { usesClusterGuide } from "../cluster-guide.js";
import { clusterAsset, repoRoot } from "../paths.js";
import { sleep } from "../ssh.js";
import { baseChildEnv, type ChildSession, type HostRunner, type RunnerHandle, type RunnerHostDeps, type StatusReporter } from "./host.js";

export class LocalRunner implements HostRunner {
	private child: ChildProcess | undefined;
	private handle: RunnerHandle | undefined;
	private starting: Promise<RunnerHandle> | undefined;

	constructor(
		readonly config: HostConfig,
		private deps: RunnerHostDeps,
		private stateDir: string,
	) {}

	async ensure(report: StatusReporter): Promise<RunnerHandle> {
		if (this.handle && this.child && this.child.exitCode === null) return this.handle;
		// Concurrent callers must not each spawn a runner.
		if (this.starting) return this.starting;
		this.starting = this.start(report).finally(() => {
			this.starting = undefined;
		});
		return this.starting;
	}

	private async start(report: StatusReporter): Promise<RunnerHandle> {
		report("starting", "starting local runner");
		const dir = join(this.stateDir, "local", encodeURIComponent(this.config.name));
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		// A short private path also works under systemd PrivateTmp and avoids the
		// Unix socket path-length limit when the state directory is deeply nested.
		const socketDir = mkdtempSync(join(realpathSync(tmpdir()), "ar-runner-"));
		chmodSync(socketDir, 0o700);
		const socketPath = join(socketDir, "control.sock");

		// No idle timeout. On a cluster it gives an allocation back; here there is
		// nothing to give back, and the link rebuilt the runner a second after it
		// left — 310 pointless restarts in two weeks on the VPS. What the timeout
		// also did, clean up a runner whose hub died, is --parent-pid's job: a
		// restarted hub never re-adopts its old runner, it spawns a new one.
		const args = [
			clusterAsset("runner.py"),
			"--socket", socketPath,
			"--agent-command", defaultAgentBinary(this.config),
			"--endpoint", join(realpathSync(dir), "endpoint.json"),
			"--idle-timeout", "0",
			"--parent-pid", String(process.pid),
		];
		const child = spawn("python3", args, {
			stdio: ["ignore", "ignore", "pipe"],
			env: { ...process.env },
		});
		this.child = child;
		child.stderr?.on("data", (c) => this.deps.log(`[runner:${this.config.name}] ${String(c).trimEnd()}`));
		child.on("close", (code) => {
			rmSync(socketDir, { recursive: true, force: true });
			this.deps.log(`[runner:${this.config.name}] exited code=${code}`);
			if (this.child === child) {
				this.child = undefined;
				this.handle = undefined;
			}
		});

		// Wait for the listener rather than assuming it is up.
		const deadline = Date.now() + 20_000;
		for (;;) {
			if (child.exitCode !== null) throw new Error(`local runner exited immediately (code ${child.exitCode})`);
			if (await accepts(socketPath)) break;
			if (Date.now() > deadline) {
				child.kill("SIGKILL");
				throw new Error("local runner did not listen on its private socket within 20s");
			}
			await sleep(200);
		}

		this.handle = { localPort: 0, socketPath };
		report("running", "local runner ready");
		return this.handle;
	}

	async disconnect(): Promise<void> {
		// Nothing to disconnect: there is no tunnel, and the runner keeps the
		// children alive on purpose.
	}

	async shutdown(): Promise<void> {
		this.child?.kill("SIGTERM");
		this.child = undefined;
		this.handle = undefined;
	}

	childEnv(session: ChildSession): Record<string, string> {
		const env = baseChildEnv(this.config, this.deps, session);
		if (usesClusterGuide(this.config, session.agent)) {
			const root = repoRoot();
			env.AGENT_REMOTE_REPO_ROOT = root;
			env.AGENT_REMOTE_CLUSTER_GUIDE = join(root, "skills", "cluster-tunnels", "SKILL.md");
			env.AGENT_REMOTE_STATE_DIR = this.stateDir;
		}
		return env;
	}
}

async function accepts(path: string): Promise<boolean> {
	const { connect } = await import("node:net");
	return new Promise((resolve) => {
		const s = connect({ path });
		const done = (ok: boolean) => {
			s.destroy();
			resolve(ok);
		};
		s.setTimeout(1500);
		s.once("connect", () => done(true));
		s.once("error", () => done(false));
		s.once("timeout", () => done(false));
	});
}
