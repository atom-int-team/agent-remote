/**
 * runner = "login" — the runner runs directly on the host behind `ssh_alias`.
 *
 * Appropriate where login-node processes are not policed, or for a plain remote
 * workstation. On a cluster that clamps login-node memory (see PROBE-RESULTS.md
 * for `lab`, where 200 MB is SIGKILLed) this mode will get the agent reaped —
 * use runner = "slurm" there.
 */

import type { HostConfig } from "../config.js";
import { freePort, openTunnel, resolveRemoteUser, sshExec, type Tunnel } from "../ssh.js";
import { baseChildEnv, type ChildSession, egressForwards, type HostRunner, type RunnerHandle, type RunnerHostDeps, type StatusReporter } from "./host.js";
import { endpointPath, launchCommand, readEndpoint, tailRunnerLog, waitForEndpoint } from "./remote.js";

export class LoginRunner implements HostRunner {
	private tunnel: Tunnel | undefined;
	private handle: RunnerHandle | undefined;
	private starting: Promise<RunnerHandle> | undefined;

	constructor(
		readonly config: HostConfig,
		private deps: RunnerHostDeps,
	) {}

	async ensure(report: StatusReporter): Promise<RunnerHandle> {
		if (this.handle && this.tunnel?.alive) return this.handle;
		if (this.starting) return this.starting;
		this.starting = this.start(report).finally(() => {
			this.starting = undefined;
		});
		return this.starting;
	}

	private async start(report: StatusReporter): Promise<RunnerHandle> {
		const { sshAlias } = this.config;
		report("starting", `connecting to ${sshAlias}`);
		await this.disconnect();

		const path = endpointPath(this.config);
		let endpoint = await readEndpoint(sshAlias, path);

		// Reuse a live runner. The pid check is meaningful here precisely because
		// the runner is on the same host we are asking.
		if (endpoint) {
			const alive = await sshExec(sshAlias, `kill -0 ${endpoint.pid} 2>/dev/null && echo yes || echo no`, 30_000);
			if (alive.stdout.trim() !== "yes") endpoint = undefined;
		}

		if (!endpoint) {
			report("starting", `launching runner on ${sshAlias}`);
			const launch = await sshExec(sshAlias, launchCommand(this.config, {
				idleTimeoutSeconds: this.deps.idleTimeoutMinutes * 60,
			}), 60_000);
			if (launch.code !== 0) {
				throw new Error(`could not launch the runner on ${sshAlias}: ${launch.stderr.trim() || `exit ${launch.code}`}`);
			}
			try {
				endpoint = await waitForEndpoint(sshAlias, path, { timeoutMs: 30_000 });
			} catch (err) {
				const log = await tailRunnerLog(sshAlias);
				throw new Error(`${(err as Error).message}${log ? `\n--- ${sshAlias}:runner.log ---\n${log}` : ""}`);
			}
		} else {
			this.deps.log(`[${this.config.name}] reusing runner pid=${endpoint.pid} port=${endpoint.port}`);
		}

		report("starting", "opening tunnel");
		const localPort = await freePort();
		this.tunnel = await openTunnel({
			target: sshAlias,
			forwards: [
				{ type: "L", bindPort: localPort, targetHost: "127.0.0.1", targetPort: endpoint.port },
				// LLM egress back to the hub — keeps the API key off remote storage —
				// and the control port. Each only when it would be read: this used to
				// ask for the LLM forward unconditionally, which with llm.proxy = false
				// risked ExitOnForwardFailure killing the tunnel over a port nothing
				// was going to use.
				...egressForwards(this.deps),
			],
			onExit: (code, stderr) => {
				this.deps.log(`[${this.config.name}] tunnel closed code=${code} ${stderr}`);
				this.handle = undefined;
			},
		});

		this.handle = { localPort, node: endpoint.node, expiresAt: endpoint.expiresAt ?? null };
		report("running", `runner on ${endpoint.node}`);
		return this.handle;
	}

	async disconnect(): Promise<void> {
		this.tunnel?.close();
		this.tunnel = undefined;
		this.handle = undefined;
	}

	async shutdown(): Promise<void> {
		const endpoint = await readEndpoint(this.config.sshAlias, endpointPath(this.config));
		if (endpoint) {
			await sshExec(this.config.sshAlias, `kill ${endpoint.pid} 2>/dev/null || true`, 30_000);
		}
		await this.disconnect();
	}

	childEnv(session: ChildSession): Record<string, string> {
		return baseChildEnv(this.config, this.deps, session);
	}

	/** Exposed for the deploy script's benefit; also validates the alias early. */
	async remoteUser(): Promise<string> {
		return resolveRemoteUser(this.config.sshAlias, this.config.sshUser);
	}

}
