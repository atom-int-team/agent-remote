/**
 * Watches — persistent questions the hub asks on your behalf.
 *
 * "Is job 8213 done yet?" is a question, not a job for an agent. The obvious
 * move is to spawn one that polls `squeue`, and it is the wrong unit of work:
 * a watcher agent costs a full LLM turn per poll, dies with the allocation it
 * lives in, does not survive a hub restart, occupies a child slot, and can be
 * wrong about what it read. A hub watch costs one `squeue`, runs from the VPS,
 * is persisted like session meta, and cannot misread an exit code. So the agent
 * does not *become* a watcher; it *creates* a watch — the same principle as
 * allocation in docs/agent-control-plane.md: **the agent asks, the always-on
 * component owns.**
 *
 * Kept apart from `notify.ts` on purpose. This file decides *whether something
 * happened*; that one decides *where the answer goes*. New kinds never touch
 * delivery and new sinks never touch polling.
 *
 * Three things here are load-bearing and easy to get wrong:
 *
 *  - **`squeue` going quiet is not success.** Plain `squeue -j` returns nothing
 *    once a job ends, and "gone" does not distinguish COMPLETED from FAILED
 *    from TIMEOUT from CANCELLED. The controller keeps the final state for
 *    MinJobAge (300 s by default) and `squeue -t all` shows it; after that it
 *    comes from `sacct`. Where neither answers, the honest notification says
 *    the final state is unavailable rather than cheerfully reporting
 *    completion — and an `squeue` that failed is a failed poll, never "gone".
 *    An array is every one of its tasks, not the first row.
 *  - **A watch that has been failing must say so.** Silence is what a watch
 *    with nothing to report looks like, so a broken one is invisible in exactly
 *    the channel it would have reported success in. That is not a hardening
 *    pass for later: this repo has the evidence, in an allocation-renewal bug
 *    whose second occurrence was harder to find than its first *because* the
 *    fix had removed the error message while leaving the loop.
 *  - **A `command` watch is a shell on a login node.** Floor the interval,
 *    jitter it, back off on failure, and expire the whole thing eventually.
 *
 * See docs/notifications.md.
 */

import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Config, HostConfig } from "./config.js";
import { lastAnswer, parseSink, type Notification, type Notifier } from "./notify.js";
import type { WatchKind, WatchSpec, WatchSummary } from "./protocol.js";
import type { SessionRegistry } from "./session-registry.js";
import { shellQuote, sshExec } from "./ssh.js";

export interface WatchRecord {
	status?: "active" | "paused" | "fired" | "cancelled" | "expired";
	taskId?: string;
	lastCheckedAt?: number;
	lastResult?: string;
	lastError?: string;
	id: string;
	kind: WatchKind;
	/** Which cluster to ask. Unused by `session`, which is answered from memory. */
	host?: string;
	spec: WatchSpec;
	/** `"phone"`, `"webhook"` or `"session:<id>"` — see `notify.ts`. */
	sink: string;
	/** Fire only on a terminal answer, or on every change of state. */
	notifyOn: "terminal" | "change";
	intervalSeconds: number;
	/** Delete after firing once. The usual case: "tell me when it is done". */
	oneShot: boolean;
	createdBy: "phone" | "agent";
	/** The session that created it, for quota and for cleanup. */
	sessionId?: string;
	/** What to call it in a notification. */
	label?: string;
	createdAt: number;
	expiresAt: number;

	// ── runtime, persisted so a hub restart does not re-fire everything ──
	/** Last observed state string. Change detection compares against it. */
	lastState?: string;
	/** `slurm_job`: Slurm's estimate of when a pending job starts, in epoch ms, as of the last poll. */
	startsAt?: number;
	/**
	 * `slurm_job`: known tasks and their latest observed states, by task id. The controller
	 * forgets a task minutes after it ends, so without accounting an array's
	 * early failure would be gone by the time its last task finishes.
	 */
	slurmTasks?: Record<string, { state: string; exitCode?: string }>;
	/** Membership exceeded the bounded record; never infer complete coverage. */
	slurmTasksOverflow?: boolean;
	/** Keep a failure witness even when the detailed record is full. */
	slurmOverflowFailure?: { id: string; state: string };
	/** kind = "session": only output after this seq counts as an answer. */
	sinceSeq?: number;
	failures: number;
	/** True once the failure has been reported, so it is reported once. */
	alarmed: boolean;
	nextPollAt: number;
	firedAt?: number;
}

/** What one poll learned. */
interface Observation {
	/** A short stable string; a change in it is a change of state. */
	state: string;
	/** Whether this is the terminal answer the watch was created for. */
	done: boolean;
	/** One line for the notification body. */
	summary: string;
	/** `slurm_job`, while pending: when Slurm expects it to start, in epoch ms. */
	startsAt?: number;
}

export interface WatchInput {
	kind: WatchKind;
	spec: WatchSpec;
	host?: string;
	sink?: string;
	notifyOn?: "terminal" | "change";
	intervalSeconds?: number;
	oneShot?: boolean;
	createdBy?: "phone" | "agent";
	sessionId?: string;
	label?: string;
}

export interface WatchOptions {
	config: Config;
	registry: SessionRegistry;
	notifier: Notifier;
	log: (msg: string) => void;
	/** Injectable so tests never touch a real cluster. */
	exec?: (alias: string, command: string, timeoutMs: number) => Promise<{ code: number; stdout: string; stderr: string }>;
	now?: () => number;
}

/** Refusals here are read by an agent as often as by a person. */
export class WatchError extends Error {}

/**
 * The record as a caller may see it.
 *
 * Deliberately not the record itself: `nextPollAt`, `failures` and `sinceSeq`
 * are this file's bookkeeping, and a caller that starts reasoning about them is
 * a caller whose behaviour changes when the backoff curve does.
 */
export function toSummary(watch: WatchRecord): WatchSummary {
	return {
		watchId: watch.id,
		sessionId: watch.sessionId,
		status: watch.status ?? "active",
		lastCheckedAt: watch.lastCheckedAt,
		lastResult: watch.lastResult,
		lastError: watch.lastError,
		firedAt: watch.firedAt,
		kind: watch.kind,
		host: watch.host,
		spec: watch.spec,
		sink: watch.sink,
		label: watch.label,
		intervalSeconds: watch.intervalSeconds,
		oneShot: watch.oneShot,
		createdAt: watch.createdAt,
		expiresAt: watch.expiresAt,
		lastState: watch.lastState,
		startsAt: watch.startsAt,
		failing: watch.alarmed,
	};
}

/**
 * How often the loop wakes up.
 *
 * Not the poll interval — each watch has its own, and this only bounds how
 * precisely one can be honoured. Ten seconds keeps a `session` watch feeling
 * immediate without a `command` watch on a login node ever seeing it.
 */
const TICK_MS = 10_000;
/** Cap on the exponential backoff after repeated failures. */
const BACKOFF_MAX_MS = 30 * 60_000;
/** A `command` watch that has not answered in this long is not going to. */
const EXEC_TIMEOUT_MS = 45_000;

const TERMINAL_SLURM = new Set([
	"COMPLETED",
	"FAILED",
	"TIMEOUT",
	"CANCELLED",
	"NODE_FAIL",
	"PREEMPTED",
	"BOOT_FAIL",
	"DEADLINE",
	"OUT_OF_MEMORY",
	"REVOKED",
	"SPECIAL_EXIT",
]);
/** Which state names a mixed array, most telling first: the one a reader must not miss. */
const SLURM_SEVERITY = ["OUT_OF_MEMORY", "NODE_FAIL", "BOOT_FAIL", "FAILED", "TIMEOUT", "DEADLINE", "PREEMPTED", "CANCELLED", "REVOKED", "SPECIAL_EXIT"];
/** A host whose `sacct` failed is asked again after this, not never. */
const ACCOUNTING_RETRY_MS = 15 * 60_000;
/** Bounds the persisted record for a very large array. */
const MAX_REMEMBERED_TASKS = 1000;

interface SlurmTask {
	/** `8213`, `8213_4`, or a pending range such as `8213_[5-9%2]`. */
	id: string;
	state: string;
	exitCode?: string;
	elapsed?: string;
	start?: string;
	where?: string;
}

const lastLine = (text: string): string => text.trim().split("\n").pop()?.trim() ?? "";
/** `CANCELLED by 1000` → `CANCELLED`; a fixed-width `CANCELLED+` too. */
const slurmState = (raw: string): string => raw.trim().split(/\s+/)[0]?.replace(/\+$/, "").toUpperCase() || "UNKNOWN";

/** `%i|%T|%M|%S|%R`, split on `|` because `%R` can contain spaces. */
function parseQueue(stdout: string): SlurmTask[] {
	return stdout.split("\n").map((line) => line.trim()).filter(Boolean).map((line) => {
		const [id = "", state = "", elapsed = "", start = "", ...rest] = line.split("|");
		return { id, state: slurmState(state), elapsed, start, where: rest.join("|").trim() };
	});
}

/** `sacct -X -P -o JobID,State,ExitCode`: one row per job, or per array task. */
function parseAccounting(stdout: string): SlurmTask[] {
	return stdout.split("\n").map((line) => line.trim()).filter(Boolean).map((line) => {
		const [id = "", state = "", exitCode = ""] = line.split("|");
		return { id, state: slurmState(state), exitCode: exitCode || undefined };
	});
}

/** `8213_[0-9%2]` is ten tasks waiting as one line; anything else is one. */
function taskCount(id: string): number {
	const range = /_\[(.+)\]$/.exec(id)?.[1];
	if (!range) return 1;
	let count = 0;
	for (const part of range.replace(/%\d+$/, "").split(",")) {
		const span = /^(\d+)-(\d+)(?::(\d+))?$/.exec(part);
		count += span ? Math.floor((Number(span[2]) - Number(span[1])) / Math.max(1, Number(span[3] ?? 1))) + 1 : 1;
	}
	return count;
}

/** Expand pending ranges only up to the storage bound, marking incomplete coverage. */
function expandTasks(tasks: SlurmTask[]): { tasks: SlurmTask[]; overflow: boolean } {
	const result: SlurmTask[] = [];
	let overflow = false;
	for (const task of tasks) {
		const match = /^(\d+)_\[(.+)\]$/.exec(task.id);
		if (!match) { result.push(task); continue; }
		let expanded = 0;
		for (const part of match[2]!.replace(/%\d+$/, "").split(",")) {
			const span = /^(\d+)(?:-(\d+)(?::(\d+))?)?$/.exec(part);
			if (!span) { overflow = true; continue; }
			const first = Number(span[1]), last = Number(span[2] ?? span[1]), step = Math.max(1, Number(span[3] ?? 1));
			if (last < first) { overflow = true; continue; }
			for (let i = first; i <= last; i += step) {
				if (expanded >= MAX_REMEMBERED_TASKS) { overflow = true; break; }
				result.push({ ...task, id: `${match[1]}_${i}` });
				expanded++;
			}
		}
	}
	return { tasks: result, overflow };
}

const isArray = (tasks: SlurmTask[]): boolean => tasks.length > 1 || tasks.some((task) => taskCount(task.id) > 1);

/** Later sources win on state; an exit code is kept from whichever had one. */
function mergeTasks(...sources: SlurmTask[][]): SlurmTask[] {
	const merged = new Map<string, SlurmTask>();
	for (const task of sources.flat()) {
		const before = merged.get(task.id);
		merged.set(task.id, { ...before, ...task, exitCode: task.exitCode ?? before?.exitCode, elapsed: task.elapsed || before?.elapsed });
	}
	return [...merged.values()];
}

/** "1 RUNNING, 3 PENDING, 2 COMPLETED": what is still going, then what has ended. */
function countStates(tasks: SlurmTask[]): string {
	const counts = new Map<string, number>();
	for (const task of tasks) counts.set(task.state, (counts.get(task.state) ?? 0) + taskCount(task.id));
	const ended = (state: string) => (TERMINAL_SLURM.has(state) ? 1 : 0);
	return [...counts].sort(([a], [b]) => ended(a) - ended(b)).map(([state, count]) => `${count} ${state}`).join(", ");
}

/** A job still queued or running. An array reads as its most advanced task, then the tally. */
function slurmActive(active: SlurmTask[], all: SlurmTask[]): Observation {
	const lead = active.find((task) => task.state === "RUNNING") ?? active[0]!;
	const { state, elapsed = "", start = "", where = "" } = lead;
	// `%R` is why a job waits, already in parentheses, or the nodes it runs
	// on. A pending job's `%M` is always 0:00, which is not a runtime.
	const reason = /^\(.*\)$/.test(where) ? where.slice(1, -1) : "";
	const nodes = reason || !where ? "" : where;
	const ran = state !== "PENDING" && elapsed && elapsed !== "0:00" ? ` after ${elapsed}` : "";
	// "N/A" or "Unknown" until the scheduler has placed the job.
	const startsAt = state === "PENDING" && /^\d{9,}$/.test(start) ? Number(start) * 1000 : undefined;
	const tally = isArray(all) ? ` — array: ${countStates(all)}` : "";
	return {
		state,
		done: false,
		summary: `${state}${nodes ? ` on ${nodes}` : ""}${ran}${reason && reason !== "None" && reason !== "null" ? ` (${reason})` : ""}${tally}`,
		startsAt,
	};
}

/** Every task has ended. Any task that did not complete names the whole. */
function slurmFinished(tasks: SlurmTask[], caveat?: string): Observation {
	const exit = (task: SlurmTask) => (task.exitCode && task.exitCode !== "0:0" ? ` (exit ${task.exitCode})` : "");
	const unfinished = tasks.filter((task) => task.state !== "COMPLETED");
	const rank = (state: string) => (SLURM_SEVERITY.includes(state) ? SLURM_SEVERITY.indexOf(state) : SLURM_SEVERITY.length);
	const state = unfinished.map((task) => task.state).sort((a, b) => rank(a) - rank(b))[0] ?? "COMPLETED";
	if (!isArray(tasks)) {
		const task = tasks[0]!;
		return { state, done: true, summary: `Finished as ${state}${task.elapsed ? ` after ${task.elapsed}` : ""}${exit(task)}.${caveat ? ` ${caveat}` : ""}` };
	}
	const listed = unfinished.slice(0, 8).map((task) => `${task.id} ${task.state}${exit(task)}`);
	const more = unfinished.length > listed.length ? `, and ${unfinished.length - listed.length} more` : "";
	return {
		state,
		done: true,
		summary: `Array finished: ${countStates(tasks)}.${listed.length ? ` Did not complete: ${listed.join(", ")}${more}.` : ""}${caveat ? ` ${caveat}` : ""}`,
	};
}

export class WatchRegistry {
	private readonly config: Config;
	private readonly registry: SessionRegistry;
	private readonly notifier: Notifier;
	private readonly log: (msg: string) => void;
	private readonly exec: NonNullable<WatchOptions["exec"]>;
	private readonly now: () => number;
	private readonly dir: string;

	private watches = new Map<string, WatchRecord>();
	private listeners = new Set<() => void>();
	subscribe(fn: () => void): () => void { this.listeners.add(fn); return () => { this.listeners.delete(fn); }; }
	private changed(): void { for (const fn of this.listeners) fn(); }
	snapshot(): WatchSummary[] { return [...this.watches.values()].sort((a, b) => b.createdAt - a.createdAt).map(toSummary); }
	pause(id: string, paused: boolean): void {
		const watch = this.get(id);
		if (!watch || !["active", "paused"].includes(watch.status ?? "active")) throw new WatchError("This watch is no longer active");
		watch.status = paused ? "paused" : "active";
		watch.nextPollAt = this.now();
		this.persist(watch);
	}
	private finish(watch: WatchRecord, status: "fired" | "cancelled" | "expired"): void {
		watch.status = status;
		this.persist(watch);
		const history = [...this.watches.values()].filter(w => !["active", "paused"].includes(w.status ?? "active")).sort((a, b) => b.createdAt - a.createdAt);
		for (const old of history.slice(100)) this.forget(old.id);
	}
	/**
	 * Hosts whose `sacct` just failed, and why, until a retry is due. Expires: a
	 * database restart must not turn every later job into "unavailable" for the
	 * life of the hub.
	 */
	private accountingDown = new Map<string, { until: number; reason: string }>();
	private timer?: NodeJS.Timeout;
	/** Guards re-entry: one slow ssh must not stack ticks on top of itself. */
	private polling = new Set<string>();

	constructor(opts: WatchOptions) {
		this.config = opts.config;
		this.registry = opts.registry;
		this.notifier = opts.notifier;
		this.log = opts.log;
		this.exec = opts.exec ?? sshExec;
		this.now = opts.now ?? Date.now;
		this.dir = join(opts.config.stateDir, "watches");
		mkdirSync(this.dir, { recursive: true, mode: 0o700 });
		this.restore();
	}

	// ── lifecycle ─────────────────────────────────────────────────────────────

	start(): void {
		if (this.timer) return;
		this.timer = setInterval(() => void this.tick().catch(error => this.log(`[watch] tick failed: ${error.message}`)), TICK_MS);
		this.timer.unref?.();
	}

	stop(): void {
		clearInterval(this.timer);
		this.timer = undefined;
	}

	// ── persistence ───────────────────────────────────────────────────────────

	private path(id: string): string {
		return join(this.dir, `${id}.json`);
	}

	private persist(watch: WatchRecord): void {
		this.watches.set(watch.id, watch);
		const file = this.path(watch.id);
		writeFileSync(file + ".tmp", `${JSON.stringify(watch, null, 2)}\n`, { mode: 0o600 });
		renameSync(file + ".tmp", file);
		this.changed();
	}

	private forget(id: string): void {
		this.watches.delete(id);
		this.changed();
		try {
			rmSync(this.path(id), { force: true });
		} catch (err) {
			this.log(`[watch] could not remove ${id}: ${(err as Error).message}`);
		}
	}

	/**
	 * Reload watches left by a previous hub process.
	 *
	 * A watch surviving a restart is most of the point — the job it is waiting on
	 * takes six hours and the hub does not. Two kinds do not come back: one that
	 * has already expired, and one whose `session:` sink names a session this
	 * process has never heard of, which could only ever poll and then fail to
	 * deliver.
	 */
	private restore(): void {
		if (!existsSync(this.dir)) return;
		let restored = 0;
		for (const file of readdirSync(this.dir)) {
			if (!file.endsWith(".json")) continue;
			try {
				const watch = JSON.parse(readFileSync(join(this.dir, file), "utf8")) as WatchRecord;
				if (!watch.id || !watch.kind) continue;
				if (watch.expiresAt <= this.now() && ["active", "paused"].includes(watch.status ?? "active")) {
					watch.status = "expired";
				}
				const sink = parseSink(watch.sink);
				if (sink?.kind === "session" && !this.registry.get(sink.sessionId)) {
					this.log(`[watch] dropping ${watch.id}: its session sink ${sink.sessionId.slice(0, 8)} is gone`);
					this.forget(watch.id);
					continue;
				}
				// Do not poll the whole restored set in the same instant.
				watch.nextPollAt = this.now() + this.jitter(Math.min(watch.intervalSeconds, 60));
				this.watches.set(watch.id, watch);
				restored++;
			} catch (err) {
				this.log(`[watch] could not restore ${file}: ${(err as Error).message}`);
			}
		}
		if (restored) this.log(`[watch] restored ${restored} watch(es) from disk`);
	}

	// ── public API ────────────────────────────────────────────────────────────

	list(filter?: { sessionId?: string }): WatchRecord[] {
		const all = [...this.watches.values()].filter(w => ["active", "paused"].includes(w.status ?? "active"));
		const kept = filter?.sessionId ? all.filter((w) => w.sessionId === filter.sessionId) : all;
		return kept.sort((a, b) => a.createdAt - b.createdAt);
	}

	get(id: string): WatchRecord | undefined {
		return this.watches.get(id);
	}

	cancel(id: string): boolean {
		const watch = this.get(id);
		if (!watch || !["active", "paused"].includes(watch.status ?? "active")) return false;
		this.finish(watch, "cancelled");
		return true;
	}

	create(input: WatchInput): WatchRecord {
		const settings = this.config.watches;
		if (!settings.enabled) throw new WatchError("watches are not enabled on this hub");

		const sinkString = input.sink ?? "phone";
		const sink = parseSink(sinkString);
		if (!sink) throw new WatchError(`sink "${sinkString}" is not one of: phone, webhook, session:<id>`);
		if (sink.kind === "session" && !this.registry.get(sink.sessionId)) {
			throw new WatchError(`sink session "${sink.sessionId}" does not exist`);
		}
		if (sink.kind !== "session" && !this.notifier.canReachUser) {
			throw new WatchError("this hub cannot reach you: subscribe this device to notifications, or set [notify] webhook_url. Only session:<id> sinks work until then");
		}

		// A second subscription to the same task returns the existing watch.
		// Labels and poll intervals do not make a second completion meaningful.
		const sinkKey = input.sink ?? "phone";
		const taskId = input.kind === "session" ? this.registry.get(String(input.spec.sessionId))?.meta.task?.id : undefined;
		const specKey = JSON.stringify(Object.entries(input.spec).filter(([, v]) => v !== undefined).sort());
		for (const existing of this.list({ sessionId: input.sessionId })) {
			if (existing.sessionId !== input.sessionId || existing.kind !== input.kind || existing.sink !== sinkKey || (existing.kind !== "session" && existing.host !== input.host)) continue;
			if (JSON.stringify(Object.entries(existing.spec).sort()) !== specKey || existing.notifyOn !== (input.notifyOn ?? "terminal") || existing.oneShot !== (input.oneShot ?? true)) continue;
			if (existing.taskId === taskId) return existing;
			this.finish(existing, "cancelled");
		}
		if (this.list().length >= settings.maxLive) {
			throw new WatchError(`${this.watches.size} watches are already live (max_live is ${settings.maxLive}) — cancel one first`);
		}
		if (input.sessionId) {
			const mine = this.list({ sessionId: input.sessionId }).length;
			if (mine >= settings.maxPerSession) {
				throw new WatchError(
					`this session already has ${mine} watches (max_per_session is ${settings.maxPerSession}) — cancel one with watch_cancel first`,
				);
			}
		}


		const spec = this.validateSpec(input.kind, input.spec, input.host);
		// Both the floor and the default exist because a poll costs a shell on
		// someone's login node. A `session` watch is answered out of this
		// process's own memory, so it costs nothing — and applying the ssh
		// numbers to it would make the headline case ("wake me when the child
		// finishes") arrive up to `default_interval_seconds` late for no reason.
		const isFree = input.kind === "session";
		const floor = isFree ? 1 : settings.minIntervalSeconds;
		const fallback = isFree ? TICK_MS / 1000 : settings.defaultIntervalSeconds;
		const intervalSeconds = Math.max(floor, Math.floor(input.intervalSeconds ?? fallback));

		const watch: WatchRecord = {
			id: `w_${randomBytes(4).toString("hex")}`,
			status: "active",
			taskId,
			kind: input.kind,
			host: input.host,
			spec,
			sink: sinkString,
			notifyOn: input.notifyOn ?? "terminal",
			intervalSeconds,
			oneShot: input.oneShot ?? true,
			createdBy: input.createdBy ?? "phone",
			sessionId: input.sessionId,
			label: input.label,
			createdAt: this.now(),
			expiresAt: this.now() + settings.maxHours * 3_600_000,
			// A session watch must not report output the creator has already read.
			sinceSeq: input.kind === "session" ? (this.registry.get(spec.sessionId as string)?.seq ?? 0) : undefined,
			failures: 0,
			alarmed: false,
			// Poll once almost immediately: "is it already done?" is a real answer,
			// and waiting two minutes to give it is the thing that reads as broken.
			nextPollAt: this.now() + 1_000,
		};
		this.persist(watch);
		this.log(`[watch] ${watch.id} ${watch.kind} → ${watch.sink} every ${watch.intervalSeconds}s`);
		return watch;
	}

	/**
	 * Reject a watch that cannot possibly work, at create time.
	 *
	 * A watch is set up once and then relied on for hours. A typo that only
	 * surfaces as a failure notification at 03:00 — or worse, as silence — is the
	 * failure mode this whole file is trying to avoid.
	 */
	private validateSpec(kind: WatchKind, spec: WatchSpec, host?: string): WatchSpec {
		const hostConfig = host ? this.config.hosts[host] : undefined;
		const needsHost = kind !== "session";
		if (needsHost) {
			if (!host) throw new WatchError(`a ${kind} watch needs a host`);
			if (!hostConfig) throw new WatchError(`unknown host "${host}"`);
			if (hostConfig.runner === "local") {
				throw new WatchError(`host "${host}" runs locally; a ${kind} watch is asked over ssh`);
			}
		}

		switch (kind) {
			case "session": {
				const sessionId = String(spec.sessionId ?? "").trim();
				if (!sessionId) throw new WatchError("a session watch needs a sessionId");
				if (!this.registry.get(sessionId)) throw new WatchError(`no session "${sessionId}"`);
				return { sessionId };
			}
			case "slurm_job": {
				const jobId = String(spec.jobId ?? "").trim();
				const jobName = String(spec.jobName ?? "").trim();
				if (!jobId && !jobName) throw new WatchError("a slurm_job watch needs a jobId or a jobName");
				if (jobId && !/^\d+(_\d+)?$/.test(jobId)) throw new WatchError(`"${jobId}" is not a Slurm job id`);
				return jobId ? { jobId } : { jobName };
			}
			case "command": {
				const command = String(spec.command ?? "").trim();
				if (!command) throw new WatchError("a command watch needs a command");
				if (spec.match) {
					// Compiled here so a bad regex is a refusal the caller can read,
					// not a poll that throws once a minute for two days.
					try {
						new RegExp(spec.match);
					} catch (err) {
						throw new WatchError(`match is not a valid regular expression: ${(err as Error).message}`);
					}
				}
				return { command, match: spec.match };
			}
			case "codex_thread": {
				const threadId = String(spec.threadId ?? "").trim();
				if (!threadId) throw new WatchError("a codex_thread watch needs a threadId — get one from codex_threads");
				return { threadId };
			}
			default:
				throw new WatchError(`unknown watch kind "${kind}" — one of: session, slurm_job, command, codex_thread`);
		}
	}

	// ── the loop ──────────────────────────────────────────────────────────────

	async tick(): Promise<void> {
		const now = this.now();
		for (const watch of this.list()) {

			// A watch whose sink session has closed can still poll perfectly well
			// and has nowhere to put the answer. Drop it rather than keep asking a
			// login node a question nobody will ever hear. A webhook-sinked watch
			// created by a session that has since closed is NOT dropped: the user
			// asked for the answer, not the session.
			const sink = parseSink(watch.sink);
			if (sink?.kind === "session" && !this.registry.get(sink.sessionId)) {
				this.log(`[watch] ${watch.id} dropped: its session sink is gone`);
				this.forget(watch.id);
				continue;
			}
			if (watch.expiresAt <= now) {
				await this.expire(watch);
				continue;
			}
			if (watch.status === "paused" || watch.nextPollAt > now || this.polling.has(watch.id)) continue;
			this.polling.add(watch.id);
			try {
				await this.pollOne(watch);
			} finally {
				this.polling.delete(watch.id);
			}
		}
	}

	private async pollOne(watch: WatchRecord): Promise<void> {
		let observation: Observation;
		try {
			observation = await this.observe(watch);
		} catch (err) {
			await this.onFailure(watch, (err as Error).message);
			return;
		}

		if (!this.watches.has(watch.id) || !["active", undefined].includes(watch.status)) return;
		watch.lastCheckedAt = this.now();
		watch.lastResult = observation.summary.slice(0, 4000);
		watch.startsAt = observation.startsAt;
		watch.lastError = undefined;
		if (watch.alarmed) {
			// Say so in the same channel the failure was reported in. A watch that
			// silently starts working again leaves the user believing it is broken.
			watch.alarmed = false;
			await this.notify(watch, {
				event: "watch_recovered",
				title: `${this.name(watch)} is working again`,
				body: `Now reporting ${observation.state}.`,
			});
		}
		watch.failures = 0;

		// A first look establishes the baseline; it cannot be a change.
		const changed = watch.lastState !== undefined && watch.lastState !== observation.state;
		watch.lastState = observation.state;
		watch.nextPollAt = this.now() + this.jitter(watch.intervalSeconds);
		this.persist(watch);

		const shouldFire = (observation.done && (!watch.firedAt || changed)) || (watch.notifyOn === "change" && changed);
		if (!shouldFire) return;

		await this.notify(watch, {
			event: "watch_fired",
			title: `${this.name(watch)}: ${observation.state}`,
			body: observation.summary,
		});
		watch.firedAt = this.now();
		if (watch.oneShot) {
			this.finish(watch, "fired");
			return;
		}
		if (watch.kind === "session") watch.sinceSeq = this.registry.get(String(watch.spec.sessionId))?.seq;
		this.persist(watch);
	}

	private async onFailure(watch: WatchRecord, reason: string): Promise<void> {
		if (watch.status && watch.status !== "active") return;
		watch.lastCheckedAt = this.now();
		watch.lastError = reason.slice(0, 2000);
		watch.failures++;
		// Back off hard rather than hammering whatever just refused us.
		const backoff = Math.min(watch.intervalSeconds * 1000 * 2 ** watch.failures, BACKOFF_MAX_MS);
		watch.nextPollAt = this.now() + this.jitter(backoff / 1000);
		this.log(`[watch] ${watch.id} poll ${watch.failures} failed: ${reason}`);

		if (!watch.alarmed && watch.failures >= this.config.watches.failuresBeforeAlarm) {
			watch.alarmed = true;
			await this.notify(watch, {
				event: "watch_failing",
				title: `${this.name(watch)} cannot be checked`,
				body: `${watch.failures} attempts in a row failed: ${reason}. Still trying, more slowly.`,
			});
		}
		this.persist(watch);
	}

	private async expire(watch: WatchRecord): Promise<void> {
		this.finish(watch, "expired");
		// Not silent. A watch that quietly stops existing looks identical to one
		// that is still waiting, and the user finds out by never being told.
		await this.notify(watch, {
			event: "watch_expired",
			title: `${this.name(watch)} expired`,
			body: `It ran for ${this.config.watches.maxHours}h without a terminal answer${
				watch.lastState ? ` (last seen: ${watch.lastState})` : ""
			}. Create it again if the work is still running.`,
		});
	}

	private async notify(watch: WatchRecord, partial: Omit<Notification, "watchId" | "sessionId">): Promise<void> {
		const sink = parseSink(watch.sink);
		if (!sink) return;
		await this.notifier.deliver(
			{
				...partial,
				watchId: watch.id,
				// The session the notification is ABOUT, so a tap lands somewhere
				// useful — the watched session for a session watch, otherwise the one
				// that asked the question.
				sessionId: watch.kind === "session" ? watch.spec.sessionId : watch.sessionId,
			},
			sink,
		);
	}

	private name(watch: WatchRecord): string {
		if (watch.label) return watch.label;
		switch (watch.kind) {
			case "session": {
				const target = watch.spec.sessionId ? this.registry.get(watch.spec.sessionId) : undefined;
				return target?.meta.title ?? `session ${watch.spec.sessionId?.slice(0, 8)}`;
			}
			case "slurm_job":
				return `job ${watch.spec.jobId ?? watch.spec.jobName}`;
			case "codex_thread":
				return `codex thread ${watch.spec.threadId?.slice(0, 8)}`;
			default:
				return `command on ${watch.host}`;
		}
	}

	/**
	 * Spread polls out so N watches created together do not arrive at a login
	 * node as one burst, minute after minute, forever.
	 */
	private jitter(seconds: number): number {
		return Math.round(seconds * 1000 * (0.85 + Math.random() * 0.3));
	}

	// ── the kinds ─────────────────────────────────────────────────────────────

	private observe(watch: WatchRecord): Promise<Observation> {
		switch (watch.kind) {
			case "session":
				return this.observeSession(watch);
			case "slurm_job":
				return this.observeSlurm(watch);
			case "command":
				return this.observeCommand(watch);
			case "codex_thread":
				return this.observeCodex(watch);
			default:
				throw new WatchError(`unknown watch kind "${watch.kind}"`);
		}
	}

	/** Free: the answer is already in this process. No ssh, no tokens, no queue. */
	private async observeSession(watch: WatchRecord): Promise<Observation> {
		const sessionId = watch.spec.sessionId as string;
		const session = this.registry.get(sessionId);
		if (!session) {
			// Closed, not crashed. It will never answer, and saying so is the
			// terminal answer — leaving the watch to poll a ghost for 48h is not.
			return { state: "closed", done: true, summary: "The session was closed before it answered." };
		}
		const task = session.meta.task;
		if (task && ["queued", "running", "waiting"].includes(task.status)) return { state: task.status, done: false, summary: task.remainingWork ?? "Task in progress" };
		if (task && !this.registry.isBusy(sessionId)) return { state: task.status, done: true, summary: [task.summary, task.remainingWork, ...(task.artifacts ?? [])].filter(Boolean).join("\n") || "Task ended without a report" };
		const done = this.registry.isSettled(sessionId, watch.sinceSeq ?? 0) && (watch.oneShot || session.seq > (watch.sinceSeq ?? 0));
		if (!done) {
			return {
				state: this.registry.isBusy(sessionId) ? "working" : session.state,
				done: false,
				summary: session.detail ?? "",
			};
		}
		if (session.state === "dead") {
			return { state: "dead", done: true, summary: session.detail ?? "The agent is gone." };
		}
		const answer = await lastAnswer(session, watch.sinceSeq, this.log);
		return { state: "idle", done: true, summary: answer || "It finished its turn." };
	}

	/**
	 * The controller first, accounting second, never the silence.
	 *
	 * `squeue -t all` answers for a job until MinJobAge after it ends, with the
	 * real final state; `sacct` answers after that, where the cluster keeps
	 * accounting at all. The sharp edges: an empty `squeue` is only "gone" when
	 * squeue itself succeeded, and an array is done only when every task is.
	 */
	private async observeSlurm(watch: WatchRecord): Promise<Observation> {
		const host = watch.host ?? "";
		const alias = this.aliasFor(watch.host);
		const jobId = watch.spec.jobId;
		const selector = jobId ? `-j ${shellQuote(jobId)}` : `-n ${shellQuote(watch.spec.jobName ?? "")}`;
		// `%S` is when a pending job is expected to start. SLURM_TIME_FORMAT=%s asks
		// for it in epoch seconds: by default it is the cluster's local time with no
		// zone, which nobody reading it on a phone elsewhere could place.
		const queued = await this.run(alias, `SLURM_BITSTR_LEN=0 SLURM_TIME_FORMAT=%s squeue -h -t all ${selector} -o '%i|%T|%M|%S|%R'`);
		// A job the controller has already forgotten is exit 1 with this message.
		// Anything else non-zero is a controller that did not answer, and reading
		// its empty output as "the job left" once called a running job finished.
		if (queued.code !== 0 && !/invalid job id/i.test(queued.stderr)) {
			throw new WatchError(`squeue failed on ${host}: ${lastLine(queued.stderr) || `exit ${queued.code}`}`);
		}
		const expanded = expandTasks(queued.code === 0 ? parseQueue(queued.stdout) : []);
		if (expanded.overflow) watch.slurmTasksOverflow = true;
		const queue = expanded.tasks;
		const seen = this.rememberTasks(watch, queue);
		const active = queue.filter((task) => !TERMINAL_SLURM.has(task.state));
		if (active.length) return slurmActive(active, mergeTasks(seen, queue));

		if (!jobId) {
			if (seen.length || queue.length) return this.finishSlurm(watch, mergeTasks(seen, queue));
			return { state: "GONE", done: true, summary: "No job with that name is in the queue any more." };
		}

		// The controller already confirms success for this exact job (or explicitly
		// selected array task). Array totals and failure exit codes need accounting.
		const only = queue.length === 1 ? queue[0] : undefined;
		if (only?.id === jobId && only.state === "COMPLETED" && seen.length === 1 && !watch.slurmTasksOverflow) {
			return slurmFinished(queue);
		}

		const accounting = await this.accounting(host, alias, jobId);
		// ssh dropped before sacct could answer. The controller's final state
		// from this poll stands on its own; with none, that is a failed poll to
		// retry, not "unavailable" — the next attempt may well get the record.
		if (accounting.transient && !queue.length) throw new WatchError(accounting.transient);
		const tasks = mergeTasks(seen, accounting.tasks, queue);
		if (!tasks.length) {
			return {
				state: "GONE",
				done: true,
				summary: accounting.unavailable
					? `The job left the queue; its final state is unavailable (sacct: ${accounting.unavailable}).`
					: "The job left the queue, and neither squeue nor sacct has a record of it.",
			};
		}
		return this.finishSlurm(watch, tasks, accounting.unavailable);
	}

	private finishSlurm(watch: WatchRecord, tasks: SlurmTask[], unavailable?: string): Observation {
		const missing = tasks.filter(task => !TERMINAL_SLURM.has(task.state));
		const terminal = tasks.filter(task => TERMINAL_SLURM.has(task.state));
		const resolved = tasks.find(task => task.id === watch.slurmOverflowFailure?.id);
		if (resolved && (!TERMINAL_SLURM.has(resolved.state) || resolved.state === "COMPLETED")) watch.slurmOverflowFailure = undefined;
		const failure = watch.slurmOverflowFailure;
		const incomplete = missing.length > 0 || watch.slurmTasksOverflow;
		const caveats = [
			missing.length ? `Final outcomes unknown for ${missing.length} previously observed tasks: ${missing.slice(0, 8).map(t => t.id).join(", ")}.` : "",
			watch.slurmTasksOverflow ? "Task tracking limit exceeded; totals and final outcomes are incomplete." : "",
			unavailable ? `Accounting unavailable: ${unavailable}.` : "",
		].filter(Boolean).join(" ");
		if (failure && !terminal.some(t => t.id === failure.id)) terminal.push(failure);
		if (incomplete) {
			const failed = terminal.filter(t => t.state !== "COMPLETED");
			if (failed.length) {
				const outcome = slurmFinished(failed);
				return { ...outcome, summary: `Observed failures: ${failed.slice(0, 8).map(t => `${t.id} ${t.state}`).join(", ")}. ${caveats}` };
			}
			return { state: "GONE", done: true, summary: `The job left the queue; its overall final state is unknown. ${caveats}` };
		}
		return slurmFinished(terminal, caveats || undefined);
	}

	/** Persist membership as well as outcomes so purged tasks cannot disappear from the audit. */
	private rememberTasks(watch: WatchRecord, queue: SlurmTask[]): SlurmTask[] {
		const seen = { ...watch.slurmTasks };
		let count = Object.keys(seen).length;
		for (const task of queue) {
			if (task.id === watch.slurmOverflowFailure?.id && (!TERMINAL_SLURM.has(task.state) || task.state === "COMPLETED")) watch.slurmOverflowFailure = undefined;
			if (!(task.id in seen) && count >= MAX_REMEMBERED_TASKS) {
				watch.slurmTasksOverflow = true;
				if (TERMINAL_SLURM.has(task.state) && task.state !== "COMPLETED") {
					const previous = watch.slurmOverflowFailure;
					if (!previous || SLURM_SEVERITY.indexOf(task.state) < SLURM_SEVERITY.indexOf(previous.state)) {
						watch.slurmOverflowFailure = { id: task.id, state: task.state };
					}
				}
				continue;
			}
			if (!(task.id in seen)) count++;
			seen[task.id] = { state: task.state, exitCode: task.exitCode };
		}
		if (count) watch.slurmTasks = seen;
		return Object.entries(seen).map(([id, task]) => ({ id, ...task }));
	}

	/** What `sacct` knows, or why it could not say. A failure is retried later, not cached for good. */
	private async accounting(host: string, alias: string, jobId: string): Promise<{ tasks: SlurmTask[]; unavailable?: string; transient?: string }> {
		const down = this.accountingDown.get(host);
		if (down && down.until > this.now()) return { tasks: [], unavailable: down.reason };
		// `-P`: fixed-width columns cut OUT_OF_MEMORY to OUT_OF_ME+.
		const res = await this.exec(alias, `sacct -j ${shellQuote(jobId)} -X -n -P -o JobID,State,ExitCode`, EXEC_TIMEOUT_MS);
		// ssh failing or timing out says nothing about accounting, so it is not
		// recorded against the host: that would answer every job there
		// "unavailable" for the next 15 min. 127 is not among them: that is a
		// cluster with no sacct at all.
		if (res.code === 255 || res.code === 124) {
			const reason = lastLine(res.stderr) || `ssh to ${alias} failed (exit ${res.code})`;
			return { tasks: [], unavailable: reason, transient: reason };
		}
		if (res.code !== 0) {
			const reason = lastLine(res.stderr).replace(/^sacct: error: /, "") || `exit ${res.code}`;
			this.accountingDown.set(host, { until: this.now() + ACCOUNTING_RETRY_MS, reason });
			this.log(`[watch] sacct failed on ${host}: ${reason}`);
			return { tasks: [], unavailable: reason };
		}
		this.accountingDown.delete(host);
		return { tasks: parseAccounting(res.stdout) };
	}

	/**
	 * The flexibility valve — every case nobody thought of, without new hub code.
	 *
	 * The price is a shell on a login node, so it is the kind with the interval
	 * floor, the output cap and the tightest timeout.
	 */
	private async observeCommand(watch: WatchRecord): Promise<Observation> {
		const alias = this.aliasFor(watch.host);
		const res = await this.run(alias, watch.spec.command as string);
		const cap = this.config.watches.outputBytes;
		const stdout = res.stdout.length > cap ? `${res.stdout.slice(0, cap)}…` : res.stdout;
		const excerpt = stdout.trim().split("\n").slice(-3).join(" / ").trim();

		if (watch.spec.match) {
			const hit = new RegExp(watch.spec.match).test(stdout);
			return {
				state: hit ? "matched" : `exit:${res.code}`,
				done: hit,
				summary: hit ? `Output matched /${watch.spec.match}/: ${excerpt || "(no output)"}` : excerpt,
			};
		}
		// Without a regex the exit code is the signal, and the FIRST poll is only
		// a baseline: a command that has been failing since before the watch
		// existed has not just changed, and announcing it as news would be wrong.
		const state = `exit:${res.code}`;
		const changed = watch.lastState !== undefined && watch.lastState !== state;
		return {
			state,
			done: changed,
			summary: changed ? `Exit code changed ${watch.lastState} → ${state}. ${excerpt}` : excerpt,
		};
	}

	/**
	 * A codex thread you have NOT adopted.
	 *
	 * That is the whole point of the kind: your terminal keeps its TUI and its
	 * ownership of the conversation while the hub only reads the rollout file.
	 * The generic `file` kind would fire on mtime, which says "it did something",
	 * not "it finished" — and would fire on every tool call.
	 */
	private async observeCodex(watch: WatchRecord): Promise<Observation> {
		const status = await this.registry.codexStatus(watch.host as string, watch.spec.threadId as string);
		if (status.state === "complete") {
			return { state: "complete", done: true, summary: status.lastMessage || "The thread finished its task." };
		}
		return { state: status.state, done: false, summary: status.lastMessage || "" };
	}

	// ── plumbing ──────────────────────────────────────────────────────────────

	private aliasFor(host: string | undefined): string {
		const config: HostConfig | undefined = host ? this.config.hosts[host] : undefined;
		if (!config) throw new WatchError(`unknown host "${host}"`);
		return config.sshAlias;
	}

	private async run(alias: string, command: string): Promise<{ code: number; stdout: string; stderr: string }> {
		const res = await this.exec(alias, command, EXEC_TIMEOUT_MS);
		// A non-zero exit is data for a `command` watch and a failure for the
		// others, so only ssh itself failing is thrown here.
		if (res.code === 255 || res.code === 127 || res.code === 124) {
			throw new WatchError(res.stderr.trim().split("\n").pop() || `ssh to ${alias} failed (exit ${res.code})`);
		}
		return res;
	}
}
