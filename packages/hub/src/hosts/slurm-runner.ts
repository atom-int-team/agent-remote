/**
 * runner = "slurm" — the agent lives on a compute node inside an allocation.
 *
 * Required wherever the login node clamps memory (on `lab`, anything over
 * ~80 MB RSS is reaped, and a Node process doing real work is well past that).
 * The login node stays in the picture only as a relay: sbatch/squeue are tiny C
 * binaries, and sshd forwards our tunnel.
 *
 * The hub — not the job — owns resubmission. The hub is the always-on component,
 * and sbatch-from-inside-a-job is disabled at some sites.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { defaultAgentBinary, type HostConfig } from "../config.js";
import { clusterAsset } from "../paths.js";
import type { RunnerEndpoint } from "../protocol.js";
import { type Forward, freePort, identityArgsFor, openTunnel, resolveRemoteUser, shellQuote, sleep, sshExec, type Tunnel } from "../ssh.js";
import { baseChildEnv, type ChildSession, egressForwards, handoverNeedsGap, type HostRunner, type RunnerHandle, type RunnerHostDeps, type StatusReporter, remoteExpand } from "./host.js";
import { endpointPath, readEndpoint, tailRunnerLog, waitForEndpoint } from "./remote.js";

export interface JobRow {
	jobId: string;
	state: string;
	node: string;
	reason: string;
}

const QUEUE_POLL_MS = 5_000;
const QUEUE_TIMEOUT_MS = 30 * 60_000;

/** Cluster-side key for the node -> login node hop. See deploy-cluster.sh --reverse. */
export const DEFAULT_RELAY_IDENTITY = "~/.ssh/id_mobile_agent_relay";

/**
 * Two different questions get asked of the same squeue output, and conflating
 * them cost two queue floods on 2026-08-19.
 *
 * `adoptable` — "is there an allocation of ours to attach to?" A running one
 * beats a pending one, and any of them will do. This is what `start()` wants.
 *
 * `byId` — "has THE job I just submitted started?" Nothing else counts.
 * Answering this with `adoptable` returns the OUTGOING allocation during a
 * renewal, because that one is running and the replacement is not — so renewal
 * swapped the tunnel onto the job it was replacing, left `expiresAt` untouched,
 * and was asked to renew again a minute later, abandoning what it had submitted.
 */
export function adoptableJob(rows: JobRow[]): JobRow | undefined {
	return rows.find((r) => r.state === "RUNNING") ?? rows[0];
}

export function jobById(rows: JobRow[], jobId: string): JobRow | undefined {
	return rows.find((r) => r.jobId === jobId);
}

export class SlurmRunner implements HostRunner {
	private cachedRelayHost: string | undefined;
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
		await this.disconnect();
		report("starting", `checking the queue on ${sshAlias}`);

		const user = await resolveRemoteUser(sshAlias, this.config.sshUser);
		let job = await this.findJob(user);

		if (!job) {
			report("queued", `submitting a ${this.config.walltime} allocation to ${this.config.partition}`);
			job = await this.submit(user);
		}

		if (job.state !== "RUNNING") {
			// The phone must say "waiting in queue", not hang on a spinner.
			report("queued", `queued as ${job.jobId}${job.reason && job.reason !== "None" ? ` (${job.reason})` : ""}`);
			job = await this.waitForRunning(user, job.jobId, report);
		}

		report("starting", `allocation ${job.jobId} running on ${job.node}`);

		let endpoint: RunnerEndpoint;
		try {
			endpoint = await waitForEndpoint(sshAlias, endpointPath(this.config), {
				timeoutMs: 120_000,
				requireJobId: job.jobId,
			});
		} catch (err) {
			const log = await this.jobLog(job.jobId);
			throw new Error(`${(err as Error).message}${log ? `\n--- job ${job.jobId} log ---\n${log}` : ""}`);
		}

		report("starting", `tunnelling to ${endpoint.node}`);
		const { tunnel, localPort } = await this.openRunnerTunnel(user, endpoint);
		this.tunnel = tunnel;

		this.handle = {
			localPort,
			node: endpoint.node,
			jobId: job.jobId,
			expiresAt: endpoint.expiresAt ?? null,
		};
		report("running", `${endpoint.node} (job ${job.jobId})`);
		return this.handle;
	}

	/**
	 * Our allocation, if we have one.
	 *
	 * Matched by job NAME, never by user alone: the account very likely has
	 * unrelated jobs running, and a `-u $USER` scancel would take them out.
	 */
	private async findJob(user: string): Promise<JobRow | undefined> {
		return adoptableJob(await this.jobRows(user));
	}

	/** Every job of ours, unfiltered. Callers that mean ONE job must say which. */
	private async jobRows(user: string): Promise<JobRow[]> {
		const cmd = `squeue -u ${shellQuote(user)} -n ${shellQuote(this.config.jobName)} -h -o '%i|%T|%N|%r'`;
		const res = await sshExec(this.config.sshAlias, cmd, 45_000);
		if (res.code !== 0) {
			throw new Error(`squeue failed on ${this.config.sshAlias}: ${res.stderr.trim() || `exit ${res.code}`}`);
		}
		const rows = res.stdout
			.split("\n")
			.map((l) => l.trim())
			.filter(Boolean)
			.map((line) => {
				const [jobId = "", state = "", node = "", reason = ""] = line.split("|");
				return { jobId, state, node, reason };
			})
			.filter((r) => r.jobId);
		return rows;
	}

	/**
	 * Bring up a replacement allocation before letting go of the current one.
	 *
	 * The naive version — scancel, then submit — hands the user a queue wait at
	 * exactly the moment they want to type, which is the whole thing this is
	 * meant to avoid. So: submit, wait for RUNNING, wait for the new runner to
	 * publish, open the new tunnel, and only then drop the old allocation.
	 */
	async renew(report: StatusReporter): Promise<RunnerHandle> {
		const { sshAlias } = this.config;
		const user = await resolveRemoteUser(sshAlias, this.config.sshUser);
		const previousJob = this.handle?.jobId;
		const previousNode = this.handle?.node;
		let previousTunnel = this.tunnel;

		report("running", "preparing a fresh allocation");
		let job = await this.submitFresh();

		// Everything past the submit owns an allocation. If any of it throws, that
		// allocation is one nobody will ever reach — it must not be left sitting in
		// the queue, or a renewal that keeps failing leaves one job behind per
		// attempt until walltime.
		try {
			if (job.state !== "RUNNING") job = await this.waitForRunning(user, job.jobId, report);

			// The new runner overwrites endpoint.json; requireJobId is what stops us
			// latching onto the outgoing allocation's record.
			const endpoint = await waitForEndpoint(sshAlias, endpointPath(this.config), {
				timeoutMs: 120_000,
				requireJobId: job.jobId,
			});

			// Slurm is free to place the replacement on the node we are already on,
			// and then the overlap below is impossible: the outgoing tunnel still
			// holds the reverse-forwarded ports on that node's loopback, the new
			// tunnel cannot bind them, and ExitOnForwardFailure=yes kills it
			// outright. Give up the overlap rather than the handover — a brief gap
			// is recoverable, a dead tunnel on every attempt is not.
			// Reverse transport shares login-node listeners on every handover;
			// its compute-side listeners are isolated by the runner itself.
			if (handoverNeedsGap(previousNode, endpoint.node, this.deps, this.config.transport)) {
				this.deps.log(`[${this.config.name}] handover shares service listeners — closing the old tunnel first`);
				previousTunnel?.close();
				previousTunnel = undefined;
			}

			if (previousJob && job.jobId === previousJob) {
				// Unreachable with the id-matching above, and cheap insurance: a
				// renewal that lands back on the allocation it is replacing leaves
				// expiresAt untouched, so the supervisor asks again every minute
				// forever. Fail loudly instead, and let the backoff hold.
				throw new Error(`renewal resolved to the outgoing allocation ${previousJob}`);
			}

			const { tunnel, localPort } = await this.openRunnerTunnel(user, endpoint);

			// Swap first, tear down second — nothing above should ever observe a
			// window with no usable handle.
			this.tunnel = tunnel;
			this.handle = { localPort, node: endpoint.node, jobId: job.jobId, expiresAt: endpoint.expiresAt ?? null };

			previousTunnel?.close();
			if (previousJob && previousJob !== job.jobId) {
				await sshExec(sshAlias, `scancel ${shellQuote(previousJob)}`, 30_000);
				this.deps.log(`[${this.config.name}] released the previous allocation ${previousJob}`);
			}
			report("running", `${endpoint.node} (job ${job.jobId})`);
			return this.handle;
		} catch (err) {
			await this.release(job.jobId, "renewal failed");
			throw err;
		}
	}

	/** Give an allocation back, best effort. Never throws over the original error. */
	private async release(jobId: string, why: string): Promise<void> {
		try {
			await sshExec(this.config.sshAlias, `scancel ${shellQuote(jobId)}`, 30_000);
			this.deps.log(`[${this.config.name}] ${why} — released ${jobId}`);
		} catch (err) {
			this.deps.log(`[${this.config.name}] ${why}, and ${jobId} could not be cancelled: ${(err as Error).message}`);
		}
	}

	/**
	 * A local port reaching the runner, whichever direction the connection had
	 * to be made in.
	 *
	 * transport = "proxyjump": we dial the node through the login node.
	 * transport = "reverse":   the JOB already dialled the login node, and the
	 *                          port we forward to lives on the login node's
	 *                          loopback — the compute node is never addressed.
	 */
	private async openRunnerTunnel(user: string, endpoint: RunnerEndpoint): Promise<{ tunnel: Tunnel; localPort: number }> {
		const { sshAlias } = this.config;
		const localPort = await freePort();
		const onExit = (code: number | null, stderr: string) => {
			this.deps.log(`[${this.config.name}] tunnel to ${endpoint.node} closed code=${code} ${stderr}`);
			this.handle = undefined;
		};

		if (this.config.transport === "reverse") {
			if (!endpoint.relayPort) {
				throw new Error(
					`runner on ${endpoint.node} published no relayPort — the job's own ssh -R to the login node did not come up ` +
						`(see ~/.agent-remote/logs/job-${endpoint.jobId}.log on ${sshAlias})`,
				);
			}
			const forwards: Forward[] = [
				{ type: "L", bindPort: localPort, targetHost: "127.0.0.1", targetPort: endpoint.relayPort },
			];
			this.deps.log(
				`[${this.config.name}] reverse transport: 127.0.0.1:${localPort} -> ${sshAlias}:127.0.0.1:${endpoint.relayPort}` +
					` -> ${endpoint.node}:${endpoint.port}`,
			);
			// The compute node cannot reach the hub either, so hub services are
			// relayed in two legs: this -R publishes them on the LOGIN node's
			// loopback, and the job's own ssh -L (runner.py, --relay-*-port) carries
			// them to per-runner ports on the node. The runner rewrites the child's
			// injected service URLs and retains those ports across reconnects.
			forwards.push(...egressForwards(this.deps));
			const tunnel = await openTunnel({ target: sshAlias, forwards, onExit });
			return { tunnel, localPort };
		}

		const tunnel = await openTunnel({
			// The compute node is not in ~/.ssh/config, so it MUST be addressed as
			// <user>@<node>. Without the username OpenSSH uses the local one and the
			// node rejects it with a "Permission denied (publickey)" that reads
			// exactly like pam_slurm_adopt refusing the hop. See PROBE-RESULTS.md.
			jumpAlias: sshAlias,
			target: `${user}@${endpoint.node}`,
			// Each allocation can land on a node we have never touched before,
			// and a handover happens with nobody watching a terminal.
			acceptNewHostKeysIn: this.knownHostsPath(),
			// The node matches no Host block, so carry the alias's key across.
			extraArgs: await identityArgsFor(sshAlias),
			// The reverse forwards only when something would actually read them —
			// see egressForwards() for why asking regardless costs sessions.
			forwards: [
				{ type: "L", bindPort: localPort, targetHost: "127.0.0.1", targetPort: endpoint.port },
				...egressForwards(this.deps),
			],
			onExit,
		});
		return { tunnel, localPort };
	}

	/** Where compute-node host keys are remembered (never the user's known_hosts). */
	private knownHostsPath(): string {
		return join(this.deps.stateDir, "known_hosts_nodes");
	}

	/** Write the job script and sbatch it, unconditionally. */
	private async submitFresh(): Promise<JobRow> {
		const script = this.renderJobScript(await this.relayHost());
		const remotePath = remoteExpand(`~/.agent-remote/job-${this.config.name}.sh`);

		// Write via a heredoc rather than scp: one round trip, and it works when
		// the hub has no scp (or a restricted-command key that only allows ssh).
		// Stop on write errors (e.g. disk quota exceeded): chmod can succeed on
		// the empty file left behind and otherwise hide the real failure.
		const write = await sshExec(
			this.config.sshAlias,
			`set -e\nmkdir -p $HOME/.agent-remote/logs\ncat > ${remotePath} <<'AGENT_REMOTE_EOF'\n${script}\nAGENT_REMOTE_EOF\ntest -s ${remotePath}\nchmod +x ${remotePath}\necho written`,
			60_000,
		);
		if (write.code !== 0 || !write.stdout.includes("written")) {
			throw new Error(`could not write the job script to ${this.config.sshAlias}: ${write.stderr.trim() || `exit ${write.code}; script was not confirmed written`}`);
		}

		// $HOME is expanded by the remote shell here; inside the script's #SBATCH
		// directives it would not be, and the job would die before starting.
		const logPattern = "$HOME/.agent-remote/logs/job-%j.log";
		const res = await sshExec(
			this.config.sshAlias,
			`sbatch --parsable --output=${logPattern} --error=${logPattern} ${remotePath}`,
			60_000,
		);
		const jobId = res.stdout.trim().split(";")[0]?.trim() ?? "";
		if (res.code !== 0 || !/^\d+$/.test(jobId)) {
			throw new Error(`sbatch failed on ${this.config.sshAlias}: ${res.stderr.trim() || res.stdout.trim() || `exit ${res.code}`}`);
		}
		this.deps.log(`[${this.config.name}] submitted job ${jobId}`);
		return { jobId, state: "PENDING", node: "", reason: "" };
	}

	/** Reuse an existing allocation if there is one, else submit. */
	private async submit(user: string): Promise<JobRow> {
		const existing = await this.findJob(user);
		if (existing) return existing;
		return this.submitFresh();
	}

	private async waitForRunning(user: string, jobId: string, report: StatusReporter): Promise<JobRow> {
		const deadline = Date.now() + QUEUE_TIMEOUT_MS;
		let lastReason = "";
		for (;;) {
			await sleep(QUEUE_POLL_MS);
			// THIS job, not merely a job with our name. `findJob` prefers a RUNNING
			// row, and during a renewal the running row is the OUTGOING allocation —
			// so waiting through it returned the old job instantly, as if the
			// replacement had started. Renewal then swapped the tunnel onto the
			// allocation it was replacing, left `expiresAt` unchanged, and got
			// asked to renew again a minute later, abandoning the job it had just
			// submitted. Fifteen queued allocations, twice, came from this line.
			const row = jobById(await this.jobRows(user), jobId);
			if (!row) {
				const why = await this.whyGone(jobId);
				throw await this.allocationEnded(jobId, why);
			}
			if (row.state === "RUNNING" && row.node) return row;
			if (["COMPLETED", "FAILED", "CANCELLED", "TIMEOUT", "NODE_FAIL", "BOOT_FAIL"].includes(row.state)) {
				throw await this.allocationEnded(row.jobId, row.state);
			}
			if (row.reason && row.reason !== lastReason) {
				lastReason = row.reason;
				report("queued", `queued as ${row.jobId}${row.reason !== "None" ? ` (${row.reason})` : ""}`);
			}
			if (Date.now() > deadline) {
				throw new Error(`allocation ${jobId} still queued after ${Math.round(QUEUE_TIMEOUT_MS / 60000)} min — the partition may be full`);
			}
		}
	}

	private async whyGone(jobId: string): Promise<string> {
		const res = await sshExec(
			this.config.sshAlias,
			`sacct -j ${shellQuote(jobId)} -n -o State,ExitCode 2>/dev/null | head -1 || true`,
			30_000,
		);
		return res.stdout.trim();
	}

	private async allocationEnded(jobId: string, why: string): Promise<Error> {
		// A runner can start and exit between two queue polls. Include its own
		// job log instead of claiming it never ran (or showing another runner's log).
		const log = await this.jobLog(jobId, 25, false);
		return new Error(`allocation ${jobId} ended while waiting for runner readiness${why ? ` (${why})` : ""}` +
			(log ? `\n--- job ${jobId} log ---\n${log}` : ""));
	}

	private async jobLog(jobId: string, lines = 25, fallback = true): Promise<string> {
		// jobId comes from sbatch --parsable and is validated as digits, so it is
		// safe to interpolate into the path.
		const res = await sshExec(
			this.config.sshAlias,
			`tail -n ${lines} $HOME/.agent-remote/logs/job-${jobId}.log 2>/dev/null || true`,
			30_000,
		);
		return res.stdout.trim() || (fallback ? await tailRunnerLog(this.config.sshAlias, lines) : "");
	}

	/**
	 * What the COMPUTE NODE should dial back to for transport = "reverse".
	 *
	 * The login node's own fully-qualified name by default: the hub's ~/.ssh
	 * alias is meaningless inside the cluster, and the short hostname often is
	 * too. Overridable per host for sites where neither resolves from the nodes.
	 */
	private async relayHost(): Promise<string> {
		if (this.config.transport !== "reverse") return "";
		if (this.config.relayHost) return this.config.relayHost;
		if (this.cachedRelayHost) return this.cachedRelayHost;
		const res = await sshExec(this.config.sshAlias, "hostname -f", 30_000);
		const host = res.stdout.trim();
		if (res.code !== 0 || !host) {
			throw new Error(`cannot resolve the relay host on ${this.config.sshAlias} — set relay_host in the config`);
		}
		this.cachedRelayHost = host;
		return host;
	}

	renderJobScript(relayHost = ""): string {
		const tmpl = readFileSync(clusterAsset("job.sh.tmpl"), "utf8");
		const extra = (this.config.sbatchExtra ?? []).map((line) => `#SBATCH ${line}`).join("\n");
		const values: Record<string, string> = {
			RELAY_ARGS: this.config.transport === "reverse" ? this.relayArgs(relayHost) : "",
			JOB_NAME: this.config.jobName,
			PARTITION: this.config.partition ?? "",
			CPUS: String(this.config.cpus ?? 1),
			MEM: this.config.mem ?? "2G",
			WALLTIME: this.config.walltime ?? "24:00:00",
			WALLTIME_SECONDS: String(walltimeSeconds(this.config.walltime ?? "24:00:00")),
			ACCOUNT_LINE: this.config.account ? `#SBATCH --account=${this.config.account}\n` : "",
			EXTRA_LINES: extra ? `${extra}\n` : "",
			ENDPOINT: remoteExpand(endpointPath(this.config)),
			RUNNER_PATH: remoteExpand(this.config.runnerPath),
			// Passed as --atom-cli: every runner.py already on a cluster accepts that
			// name, while only newer ones also take --agent-command.
			AGENT_COMMAND: remoteExpand(defaultAgentBinary(this.config)),
			IDLE_TIMEOUT: String(this.deps.idleTimeoutMinutes * 60),
		};
		return tmpl.replace(/\{\{(\w+)\}\}/g, (_m, key: string) => values[key] ?? "");
	}

	/**
	 * The `--relay-*` arguments that make the runner dial out. Empty for proxyjump.
	 *
	 * A dedicated cluster-side key: the hop is node → login node, so none of the
	 * hub's own keys are involved. `deploy-cluster.sh --reverse` creates it and
	 * authorises it with `restrict,port-forwarding`.
	 */
	private relayArgs(relayHost: string): string {
		if (!relayHost) throw new Error(`[${this.config.name}] transport = "reverse" needs a relay host`);
		const identity = this.config.relayIdentity ?? DEFAULT_RELAY_IDENTITY;
		const args = [`--relay-host ${JSON.stringify(relayHost)}`];
		if (identity) args.push(`--relay-identity ${JSON.stringify(remoteExpand(identity))}`);
		// Only when the hub publishes them: the node pulls each service from the
		// relay host's loopback, where the hub's own -R put it. Asking for a leg
		// the hub never published would bind a port to nothing.
		if (this.deps.llmProxyEnabled) args.push(`--relay-llm-port ${this.deps.llmProxyPort}`);
		if (this.deps.controlEnabled) args.push(`--relay-control-port ${this.deps.controlPort}`);
		return args.map((arg) => ` \\\n\t${arg}`).join("");
	}

	async disconnect(): Promise<void> {
		this.tunnel?.close();
		this.tunnel = undefined;
		this.handle = undefined;
	}

	/** Release the allocation. Only ever cancels a job we submitted, by id. */
	async shutdown(): Promise<void> {
		try {
			const user = await resolveRemoteUser(this.config.sshAlias, this.config.sshUser);
			const job = await this.findJob(user);
			if (job) {
				await sshExec(this.config.sshAlias, `scancel ${shellQuote(job.jobId)}`, 30_000);
				this.deps.log(`[${this.config.name}] cancelled allocation ${job.jobId}`);
			}
		} catch (err) {
			this.deps.log(`[${this.config.name}] shutdown: ${(err as Error).message}`);
		}
		await this.disconnect();
	}

	childEnv(session: ChildSession): Record<string, string> {
		return baseChildEnv(this.config, this.deps, session);
	}
}

/** "24:00:00" / "2-00:00:00" → seconds. */
export function walltimeSeconds(walltime: string): number {
	const m = /^(?:(\d+)-)?(\d{1,2}):(\d{2}):(\d{2})$/.exec(walltime);
	if (!m) return 24 * 3600;
	const [, days = "0", hours = "0", minutes = "0", seconds = "0"] = m;
	return Number(days) * 86400 + Number(hours) * 3600 + Number(minutes) * 60 + Number(seconds);
}
