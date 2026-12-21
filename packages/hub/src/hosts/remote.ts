/**
 * Shared machinery for runners that live on the far side of an SSH hop.
 *
 * `endpoint.json` is the rendezvous: the runner writes where it is listening to
 * the cluster's **shared** filesystem, and the hub reads it from the login node.
 * That works because $HOME is on shared storage; /tmp is node-local and
 * would not.
 */

import { defaultAgentBinary, type HostConfig } from "../config.js";
import type { RunnerEndpoint } from "../protocol.js";
import { type ExecResult, remoteQuote, sshExec, sleep } from "../ssh.js";

export const RUNNER_LOG = "~/.agent-remote/runner.log";

export function endpointPath(config: HostConfig): string {
	return `~/.agent-remote/endpoint-${config.name}.json`;
}

/** Read and validate the published endpoint. Absent/garbage → undefined. */
export async function readEndpoint(alias: string, path: string): Promise<RunnerEndpoint | undefined> {
	const res = await sshExec(alias, `cat ${remoteQuote(path)} 2>/dev/null || true`, 30_000);
	const text = res.stdout.trim();
	if (!text) return undefined;
	try {
		const parsed = JSON.parse(text) as RunnerEndpoint;
		if (!parsed.node || (typeof parsed.port !== "number" && typeof parsed.socketPath !== "string")) return undefined;
		if (parsed.socketPath !== undefined && (!parsed.socketPath.startsWith("/") || /[\r\n\0:]/.test(parsed.socketPath))) return undefined;
		return parsed;
	} catch {
		return undefined;
	}
}

/**
 * Build the shell that launches runner.py detached.
 *
 * `setsid` + `nohup` + `</dev/null` together are what make it survive the SSH
 * session closing; drop any one and the runner dies with the connection that
 * started it, which defeats the entire point of this project.
 */
export function launchCommand(config: HostConfig, opts: { idleTimeoutSeconds: number; walltimeSeconds?: number }): string {
	// Every path is remoteQuote'd, never shellQuote'd: these must expand $HOME on
	// the cluster. runner.py's expanduser() handles "~" but not "$HOME".
	const args = [
		"--port", "0",
		// The runner on the far side was deployed earlier and may predate
		// --agent-command; --atom-cli is the name every version has accepted.
		// Only safe to change once every cluster has been redeployed, because an
		// unknown flag fails argparse and takes the whole allocation down.
		"--atom-cli", remoteQuote(defaultAgentBinary(config)),
		"--endpoint", remoteQuote(endpointPath(config)),
		"--idle-timeout", String(opts.idleTimeoutSeconds),
	];
	if (opts.walltimeSeconds) args.push("--walltime-seconds", String(opts.walltimeSeconds));
	return [
		`mkdir -p $HOME/.agent-remote`,
		`rm -f ${remoteQuote(endpointPath(config))}`,
		`setsid nohup python3 ${remoteQuote(config.runnerPath)} ${args.join(" ")} > ${remoteQuote(RUNNER_LOG)} 2>&1 < /dev/null &`,
		`echo launched`,
	].join("; ");
}

/** Poll until the runner republishes its endpoint (pid differs from `stale`). */
export async function waitForEndpoint(
	alias: string,
	path: string,
	opts: { timeoutMs: number; stalePid?: number; requireJobId?: string },
): Promise<RunnerEndpoint> {
	const deadline = Date.now() + opts.timeoutMs;
	let last: RunnerEndpoint | undefined;
	for (;;) {
		const ep = await readEndpoint(alias, path);
		if (ep) {
			last = ep;
			const fresh = opts.stalePid === undefined || ep.pid !== opts.stalePid;
			const rightJob = !opts.requireJobId || ep.jobId === opts.requireJobId;
			if (fresh && rightJob) return ep;
		}
		if (Date.now() > deadline) {
			const detail = last ? `last saw pid=${last.pid} job=${last.jobId || "-"}` : "nothing was published";
			throw new Error(`runner on "${alias}" never published a usable ${path} (${detail}) — check ${RUNNER_LOG}`);
		}
		await sleep(1000);
	}
}

/** Tail the remote runner log — the first thing worth seeing when startup fails. */
export async function tailRunnerLog(alias: string, lines = 20): Promise<string> {
	const res: ExecResult = await sshExec(alias, `tail -n ${lines} ${remoteQuote(RUNNER_LOG)} 2>/dev/null || true`, 30_000);
	return res.stdout.trim();
}
