/**
 * The agent control plane — a second front door onto the same SessionRegistry.
 *
 * A session started through here is created by the same `registry.create()` the
 * phone uses, logged by the same `SessionLog`, and is therefore attachable from
 * the phone. That is the whole prize: delegation produces something you can
 * take over from the couch, not a subprocess buried in someone's tool output.
 *
 * Three rules hold this together:
 *
 *  - **Loopback only, always.** The bind address is not configurable. The port
 *    reaches a compute node through `ssh -R` (phase 2), never by listening on
 *    anything a network can route to.
 *  - **The caller never names itself.** The bearer token resolves to exactly one
 *    session, and every verb is scoped from that. A child that claims to be its
 *    parent gets a 403, because nothing it says about its identity is read.
 *  - **Projected text, never raw events.** See `projection.ts`.
 *
 * See docs/agent-control-plane.md.
 */

import type { Notifier } from "./notify.js";
import { randomUUID } from "node:crypto";
import { DelegationScheduler } from "./delegation.js";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { bearerFromHeader } from "./auth.js";
import type { Config } from "./config.js";
import type { ControlToken } from "./control-tokens.js";
import { isReasoningLevel, joinModel, levelRank, splitModel, withLevel } from "./model-prefs.js";
import { projectEntries } from "./projection.js";
import type { AgentName, ControlErrorCode, ControlRequest, ControlResponse, ReasoningLevel } from "./protocol.js";
import { titleFromPrompt, type SessionRegistry } from "./session-registry.js";
import type { SessionLog } from "./session-log.js";
import { toSummary, WatchError, type WatchRegistry } from "./watches.js";

/** A tool call is a small JSON object. Anything larger is a mistake or an attack. */
const MAX_BODY_BYTES = 256 * 1024;
/**
 * `session_wait` is a short poll, not a way to wait out a job.
 *
 * Holding a parent's turn open for hours pins its context on nothing and dies
 * with its allocation. Anything slower than a minute is a watch — see
 * docs/notifications.md.
 */
const MAX_WAIT_SECONDS = 60;
const DEFAULT_WAIT_SECONDS = 20;

class ControlError extends Error {
	constructor(
		readonly code: ControlErrorCode,
		readonly status: number,
		message: string,
	) {
		super(message);
	}
}

export interface ControlOptions {
	config: Config;
	registry: SessionRegistry;
	/**
	 * Absent when `[watches] enabled = false`.
	 *
	 * The watch verbs then refuse with one line naming the config key, rather
	 * than not existing: a tool that is registered and always fails is bad, but a
	 * verb that 404s is worse — an agent reads that as "I got the name wrong" and
	 * tries three spellings before giving up.
	 */
	watches?: WatchRegistry;
	notifier?: Pick<Notifier, "deliver">;
	log: (msg: string) => void;
}

export interface ControlServer {
	start(): Promise<void>;
	stop(): Promise<void>;
	readonly port: number;
}

export function createControlServer(opts: ControlOptions): ControlServer {
	const { config, registry, watches, log } = opts;
	const settings = config.agentControl;
	const scheduler = new DelegationScheduler(registry, config, log, opts.notifier);
	// What the registry counts as "still waiting on something" when a turn ends
	// with no outcome — the same watches that refuse a premature "completed".
	registry.setDependencyProbe((sessionId) => watches?.list({ sessionId }).some((w) => w.sink === `session:${sessionId}`) ?? false);
	let admission: Promise<unknown> = Promise.resolve();

	const server = createServer((req, res) => {
		void handle(req, res).catch((err) => {
			log(`[control] ${(err as Error).message}`);
			respond(res, 500, { ok: false, code: "internal", error: "internal error" });
		});
	});

	async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
		const url = new URL(req.url ?? "/", "http://127.0.0.1");

		// Unauthenticated on purpose and deliberately empty: phase 2 needs a way
		// to prove the reverse forward reaches the hub at all, from inside an
		// allocation, before any token exists to test it with.
		if (url.pathname === "/healthz") {
			respond(res, 200, { ok: true, control: true });
			return;
		}

		const caller = registry.controlTokens.lookup(bearerFromHeader(req.headers.authorization));
		if (!caller) {
			respond(res, 401, { ok: false, code: "unauthorized", error: "invalid or missing control token" });
			return;
		}
		// A token outlives nothing: if its session is gone, so is its authority.
		if (!registry.get(caller.sessionId)) {
			respond(res, 401, { ok: false, code: "unauthorized", error: "this session is closed" });
			return;
		}

		try {
			let request: ControlRequest;
			if (req.method === "GET" && url.pathname === "/sessions") {
				// The one REST-shaped convenience, so `curl` can prove the transport
				// works without composing a JSON body.
				request = { op: "sessions_list" };
			} else if (req.method === "POST" && url.pathname === "/control") {
				// Parsing lives inside the try: a malformed body is the caller's
				// mistake and must come back as one, not as an opaque 500.
				request = parseRequest(await readBody(req));
			} else {
				respond(res, 404, { ok: false, code: "not_found", error: "POST /control, GET /sessions or GET /healthz" });
				return;
			}
			respond(res, 200, await dispatch(request, caller));
		} catch (err) {
			if (err instanceof ControlError) {
				// Refusals are read by an agent, not a human: say what was refused
				// and what would work instead, in one line.
				respond(res, err.status, { ok: false, code: err.code, error: err.message });
				return;
			}
			respond(res, 400, { ok: false, code: "bad_request", error: (err as Error).message });
		}
	}

	async function dispatch(request: ControlRequest, caller: ControlToken): Promise<ControlResponse> {
		switch (request.op) {
			case "session_hello":
				registry.recordWorkflowVersion(caller.sessionId, String(request.version).slice(0, 80));
				log(`[workflow] ${caller.sessionId.slice(0, 8)} extension=${String(request.version).slice(0, 80)}`);
				return { ok: true, op: "session_hello", version: "2026-09-17.1", needsTitle: registry.needsGeneratedTitle(caller.sessionId) };
			case "session_set_title": {
				if (typeof request.title !== "string" || !request.title.trim()) {
					throw new ControlError("bad_request", 400, "title must be a nonempty string");
				}
				if ("sessionId" in request) throw new ControlError("bad_request", 400, "session_set_title only names the calling session; omit sessionId");
				return { ok: true, op: "session_set_title", ...registry.setGeneratedTitle(caller.sessionId, request.title) };
			}
			case "sessions_list":
				return { ok: true, op: "sessions_list", sessions: registry.subtree(caller.sessionId).map((s) => s.summary()) };

			case "models_list": {
				const host = request.host ?? registry.get(caller.sessionId)?.meta.host;
				if (!host) throw new ControlError("bad_request", 400, "no host given and the calling session has none");
				if (!allowedHosts().includes(host)) {
					throw new ControlError("forbidden", 403, `host "${host}" is not available here — allowed: ${allowedHosts().join(", ")}`);
				}
				return { ok: true, op: "models_list", ...registry.modelMenu(host, request.agent) };
			}

			case "session_start":
				{
					const accepted = admission.catch(() => { }).then(() => sessionStart(request, caller));
					admission = accepted;
					return await accepted;
				}

			case "session_say": {
				const target = mustOwn(caller, request.sessionId);
				const message = String(request.message ?? "").trim();
				if (!message) throw new ControlError("bad_request", 400, "message is empty");
				if (registry.isBusy(target.meta.sessionId)) {
					// New instructions mid-turn supersede anything reported so far in it.
					registry.setTask(target.meta.sessionId, { status: "running", summary: undefined, artifacts: undefined, remainingWork: undefined });
					const pending = registry.prompt(target.meta.sessionId, message);
					const watchId = autoWatch(target.meta.sessionId, caller, request.watch);
					await pending;
					return { ok: true, op: "session_say", watchId };
				}
				registry.queuePrompt(target.meta.sessionId, message);
				const watchId = autoWatch(target.meta.sessionId, caller, request.watch);
				void scheduler.tick();
				return { ok: true, op: "session_say", watchId };
			}

			case "session_result": {
				if (!["completed", "partial", "failed"].includes(request.status)) throw new ControlError("bad_request", 400, "Invalid task outcome");
				const summary = String(request.summary ?? "").trim();
				if (!summary || summary.length > 8000) throw new ControlError("bad_request", 400, "Supply a summary of 1–8000 characters");
				if (request.artifacts && (!Array.isArray(request.artifacts) || request.artifacts.length > 50 || request.artifacts.some(x => typeof x !== "string" || x.length > 2000))) throw new ControlError("bad_request", 400, "Invalid artifact paths");
				if (request.status === "completed") {
					if (registry.hasPendingDependencies(caller.sessionId)) throw new ControlError("bad_request", 400, "Work is still pending. Wait for dependencies or report a partial result with remainingWork.");
				}
				const task = registry.setTask(caller.sessionId, { status: request.status, summary, artifacts: request.artifacts, remainingWork: String(request.remainingWork ?? "").slice(0, 8000) || undefined });
				return { ok: true, op: "session_result", task };
			}
			case "session_read": {
				const target = mustSee(caller, request.sessionId);
				return { ok: true, op: "session_read", ...(await read(target, request.since, request.limit)) };
			}

			case "session_wait": {
				const target = mustSee(caller, request.sessionId);
				const since = Math.max(0, Number(request.since ?? 0));
				const seconds = clampNumber(request.timeoutSeconds, DEFAULT_WAIT_SECONDS, 1, MAX_WAIT_SECONDS);
				const done = await waitForIdle(target, since, seconds * 1000);
				return { ok: true, op: "session_wait", done, ...(await read(target, since)) };
			}

			case "codex_threads": {
				const host = codexHost(request.host, caller);
				return { ok: true, op: "codex_threads", host, threads: await registry.codexThreads(host) };
			}

			case "codex_read": {
				const host = codexHost(request.host, caller);
				const threadId = String(request.threadId ?? "").trim();
				if (!threadId) throw new ControlError("bad_request", 400, "threadId is required — get one from codex_threads");
				const limit = clampNumber(request.limit, settings.readLimit, 1, settings.readLimit);
				const read = await registry.codexRead(host, threadId, Math.max(0, Number(request.since ?? 0)), limit);
				return { ok: true, op: "codex_read", threadId, host, ...read };
			}

			case "watch_create":
				return watchCreate(request, caller);

			case "watch_list":
				return {
					ok: true,
					op: "watch_list",
					// Scoped like everything else: a session sees the watches it
					// created, never another tree's.
					watches: mustWatches().list({ sessionId: caller.sessionId }).map(toSummary),
				};

			case "watch_cancel": {
				const registryOfWatches = mustWatches();
				const watch = registryOfWatches.get(String(request.watchId ?? ""));
				if (!watch || watch.sessionId !== caller.sessionId) {
					throw new ControlError("not_found", 404, `no watch "${request.watchId}" created by this session`);
				}
				registryOfWatches.cancel(watch.id);
				return { ok: true, op: "watch_cancel" };
			}

			case "session_stop": {
				const target = mustOwn(caller, request.sessionId);
				if ((registry.isBusy(target.meta.sessionId) || target.meta.pendingPrompt || target.meta.task?.status === "waiting") && request.cancel !== true) {
					throw new ControlError("bad_request", 400, "This child has unfinished work. Wait for its result; to intentionally cancel it, pass cancel: true.");
				}
				if (request.cancel) {
					registry.clearQueuedPrompt(target.meta.sessionId);
					registry.setTask(target.meta.sessionId, { status: "cancelled", summary: "Cancelled by the parent" });
				}
				// Drop the caller's own watches on it first. `observeSession` reads a
				// session that is gone as a terminal answer — "closed before it
				// answered" — and fires, so without this a parent stopping a child it
				// started is woken to be told about its own decision, and pays one of
				// its six hourly wake-ups for the privilege. Only the caller's own are
				// dropped: a watch the phone put on this session, or one another
				// session is holding, is news to whoever owns it and still theirs.
				dropWatchesBy(caller.sessionId, target.meta.sessionId);
				// ARCHIVE, not close. `registry.close` is what the phone's "remove"
				// calls: it unlinks the transcript and the meta from disk. Routing an
				// agent's `session_stop` into it meant a parent tidying up after
				// itself — which it is told to do, since children count against
				// `max_children` — destroyed the record of the work it had just
				// delegated. The tool's own description promises the opposite ("its
				// transcript is kept and stays readable by the user"), and a user who
				// went looking for two finished audits found the sessions gone.
				//
				// Archiving releases everything stopping is for: the agent process is
				// closed, the control token revoked, and the session leaves `children`
				// and `agentCreated` so the quota is freed. What it keeps is the
				// transcript, which was never the agent's to delete — removing it is
				// the user's call, from the phone.
				await registry.archive(target.meta.sessionId);
				return { ok: true, op: "session_stop" };
			}

			default:
				throw new ControlError("bad_request", 400, `unknown op "${(request as { op?: string }).op}"`);
		}
	}

	async function sessionStart(
		request: Extract<ControlRequest, { op: "session_start" }>,
		caller: ControlToken,
	): Promise<ControlResponse> {
		const task = String(request.task ?? "").trim();
		if (!task) throw new ControlError("bad_request", 400, "task is empty — it is sent to the new session as its first prompt");
		if (caller.depth >= settings.maxDepth) {
			throw new ControlError(
				"forbidden",
				403,
				`this session is at depth ${caller.depth} and max_depth is ${settings.maxDepth} — do this work yourself rather than delegating it further`,
			);
		}

		const pending = registry.list().filter(s => registry.get(s.sessionId)?.meta.pendingPrompt);
		if (pending.length >= settings.maxLive * 4 || pending.filter(s => s.parentId === caller.sessionId).length >= settings.maxChildren * 4) {
			throw new ControlError("quota", 429, "The bounded delegation queue is full; wait for a queued task to finish.");
		}

		// Profiles are phase (b) of the per-session-resources fork. Refusing is
		// the honest answer: silently ignoring "give this one 24 cores" would hand
		// back a session with two, and nothing would say so.
		if (request.profile) {
			throw new ControlError(
				"unsupported",
				400,
				`profiles are not configured on this hub — pick a host with the resources you need instead (${allowedHosts().join(", ")})`,
			);
		}

		const callerHost = registry.get(caller.sessionId)?.meta.host;
		const host = request.host ?? callerHost;
		if (!host) throw new ControlError("bad_request", 400, "no host given and the calling session has none");
		if (!allowedHosts().includes(host)) {
			throw new ControlError("forbidden", 403, `host "${host}" is not available here — allowed: ${allowedHosts().join(", ")}`);
		}

		// Adoption: bind the new session to a conversation that already exists
		// rather than starting a blank one. Which agent can do that is a property
		// of the host, not a fixed name — so it is looked up rather than assumed,
		// and asking for a thread on a host that keeps no readable history is
		// refused here instead of producing a session bound to nothing.
		let agent = request.agent;
		if (request.threadId) {
			const historyAgent = registry.historyAgentName(host);
			if (!historyAgent) {
				throw new ControlError("bad_request", 400, `host "${host}" runs no agent whose conversation history can be adopted`);
			}
			if (agent && agent !== historyAgent) {
				throw new ControlError("bad_request", 400, `threadId names a ${historyAgent} conversation, so agent must be "${historyAgent}"`);
			}
			agent = historyAgent;
		}

		const { model, effort, effortReason } = resolveEffort(request, host, agent);

		// `create` validates the model against what this host and agent can run and
		// throws a sentence naming the alternatives, which reaches the caller as a
		// 400 through the dispatch handler. Nothing is allocated before that check.
		const session = await registry.create({
			host,
			deferStart: true,
			task: { id: randomUUID(), status: "queued", updatedAt: Date.now() },
			pendingPrompt: task,
			cwd: request.cwd,
			title: request.title ?? titleFromPrompt(task),
			titleSource: request.title ? "parent" : "fallback",
			parentId: caller.sessionId,
			createdBy: "agent",
			agent,
			model,
			effortReason,
			threadId: request.threadId,
		});
		const sessionId = session.meta.sessionId;
		// The effort is logged even when nobody escalated: this line is the only
		// record of what a child was started on that survives the session itself,
		// and "astra, and nobody knows at what effort" is how this went wrong.
		log(`[control] ${caller.sessionId.slice(0, 8)} started ${sessionId.slice(0, 8)} on ${host}`
			+ `${session.meta.model ? ` on ${session.meta.model}` : ""}`
			+ `${effortReason ? ` — effort raised: ${effortReason}` : ""}`);

		// The durable queued task already makes isSettled false, before a
		// process exists. Register the watch before admitting execution.
		const watchId = autoWatch(sessionId, caller, request.watch);
		void scheduler.tick();

		return {
			ok: true, op: "session_start", sessionId, host, cwd: session.meta.cwd,
			agent: session.meta.agent, model: session.meta.model,
			// Reported back rather than left implicit: a parent that cannot see the
			// effort its child got cannot notice it was wrong, and this one could
			// not — it asked for a model, was told "on <that model>", and learned
			// what effort that meant when the user asked why the bill looked like
			// that.
			effort: splitModel(session.meta.model ?? "")?.thinking ?? effort,
			watchId,
		};
	}

	/**
	 * One canonical pin from `model` and `effort`, and a reason for an escalation.
	 *
	 * These arrive as two fields because they are two decisions — which is the
	 * fix for the case that prompted it: a parent asked for `gpt-6-astra`, named
	 * no effort, and got xhigh, because "no effort" meant "the model's own
	 * default" and astra's default is its top rung. Nobody chose that, nobody
	 * was told, and the first sign of it was the user asking why.
	 *
	 * So: an effort on its own is legal and applies to whatever model the child
	 * ends up on, an effort in two places must agree, and an effort above the
	 * host's default has to say what makes this task worth it. Refusals happen
	 * here, before an id exists and before anything is queued.
	 */
	function resolveEffort(
		request: Extract<ControlRequest, { op: "session_start" }>,
		host: string,
		agent: AgentName | undefined,
	): { model?: string; effort?: ReasoningLevel; effortReason?: string } {
		const asked = request.effort;
		if (asked !== undefined && !isReasoningLevel(asked)) {
			throw new ControlError("bad_request", 400, `"${asked}" is not a reasoning effort — use low, medium, high or xhigh`);
		}
		// A level inside `model` is the same decision said differently, so it is
		// read as the effort rather than sliding past these checks.
		const suffix = request.model ? splitModel(request.model)?.thinking : undefined;
		if (asked && suffix && asked !== suffix) {
			throw new ControlError("bad_request", 400, `model asks for ":${suffix}" and effort asks for "${asked}" — name the effort once`);
		}
		const effort = asked ?? suffix;

		let model = request.model;
		if (effort && !model) {
			// "The usual model, but cheaper" is a real request and the commonest
			// sensible one, so it must not require naming a model to express.
			const base = registry.hostModel(host, agent);
			if (!base) {
				throw new ControlError(
					"bad_request",
					400,
					`no model is configured for ${host}, so an effort on its own has nothing to attach to — name a model as well (models_list shows what this host runs)`,
				);
			}
			model = base;
		}
		if (model && effort) model = withLevel(model, effort);

		const reason = String(request.effortReason ?? "").trim().slice(0, 400);
		const menu = registry.modelMenu(host, agent);
		if (effort) {
			// Refused here rather than discovered at spawn. An agent that has never
			// advertised reasoning levels cannot confirm one, model verification
			// fails, and the child dies with an allocation already spent — so a
			// sentence now is worth a queue wait later.
			const ref = splitModel(model ?? "");
			const chosen = ref && menu.models.find((option) => option.id === joinModel(ref));
			if (!(chosen?.efforts?.length || menu.defaultEffort)) {
				throw new ControlError(
					"bad_request",
					400,
					`${agent ?? "the agent"} on ${host} does not advertise reasoning levels, so effort cannot be set for it — omit effort`,
				);
			}
		}
		const baseline = menu.defaultEffort ?? "medium";
		if (effort && levelRank(effort) > levelRank(baseline) && !reason) {
			throw new ControlError(
				"bad_request",
				400,
				`effort "${effort}" is above this host's default (${baseline}) — pass effortReason naming the specific risk that needs it, or omit effort to take the default`,
			);
		}
		return { model, effort, effortReason: reason || undefined };
	}

	/** Cancel `caller`'s own session-watches aimed at `sessionId`. */
	function dropWatchesBy(callerSessionId: string, sessionId: string): void {
		if (!watches) return;
		const sink = `session:${callerSessionId}`;
		for (const watch of watches.list({ sessionId: callerSessionId })) {
			if (watch.kind !== "session") continue;
			if (watch.spec.sessionId !== sessionId || watch.sink !== sink) continue;
			watches.cancel(watch.id);
			log(`[control] dropped watch ${watch.id}: ${callerSessionId.slice(0, 8)} stopped ${sessionId.slice(0, 8)} itself`);
		}
	}

	/**
	 * Watch a just-started child, so its parent is woken when the child settles.
	 *
	 * Created by the hub rather than left to the agent because the mechanism was
	 * never the missing part. `watch_create` existed, the system prompt said to
	 * use it and end the turn, and a parent still delegated two long audits, said
	 * "the audits are underway", ended its turn and stopped — the work sat
	 * finished for eleven minutes until the user thought to ask. An agent that
	 * forgets produces exactly the silence it would produce if the feature did
	 * not exist, which is the worst failure available here: the user cannot tell
	 * the difference and has to poll.
	 *
	 * So the default is a watch, and forgetting is no longer possible. It is
	 * free — `observeSession` is answered from this process's own memory, with no
	 * ssh, no tokens and no queue — so the only budget it spends is the wake-up
	 * rate limit in `notify.ts`, and that is the budget it exists to spend.
	 *
	 * Failure here is deliberately not the caller's problem: the child is already
	 * running and already has its task. Losing the wake-up costs a poll; losing
	 * the child would cost the work.
	 */
	function autoWatch(childId: string, caller: ControlToken, requested: boolean | undefined): string | undefined {
		if (requested === false) return undefined;
		// `[watches] enabled = false` — the hub holds no watches at all.
		if (!watches) return undefined;
		try {
			const watch = watches.create({
				kind: "session",
				spec: { sessionId: childId },
				// The caller, not the phone: this wakes the delegating agent so it can
				// pick the work back up. The user hears about it through the parent.
				sink: `session:${caller.sessionId}`,
				notifyOn: "terminal",
				oneShot: true,
				createdBy: "agent",
				sessionId: caller.sessionId,
				// No label: `WatchRegistry.name` falls back to the child's own title,
				// which `session_start` has already set from the task.
			});
			if (registry.get(caller.sessionId)?.meta.task) registry.setTask(caller.sessionId, { status: "waiting", remainingWork: "Waiting for delegated task outcomes" });
			log(`[control] ${caller.sessionId.slice(0, 8)} auto-watching ${childId.slice(0, 8)} as ${watch.id}`);
			return watch.id;
		} catch (err) {
			// Usually max_per_session: a parent driving four children with watches of
			// its own can legitimately run out. Say so once, in the log, and let the
			// caller fall back to session_read.
			log(`[control] could not auto-watch ${childId.slice(0, 8)}: ${(err as Error).message}`);
			return undefined;
		}
	}

	/**
	 * Create a watch on the caller's behalf.
	 *
	 * This is the verb the whole "waiting is a watch, not a held turn" argument
	 * exists for. A parent that needs to wait out a six-hour job creates one of
	 * these, **ends its turn**, and is woken when it fires — instead of pinning
	 * itself mid-turn for hours, burning context on nothing and dying with its
	 * allocation. So the default sink is the caller itself: that is the case
	 * worth making effortless.
	 */
	async function watchCreate(
		request: Extract<ControlRequest, { op: "watch_create" }>,
		caller: ControlToken,
	): Promise<ControlResponse> {
		const watches = mustWatches();
		const callerHost = registry.get(caller.sessionId)?.meta.host;

		// A session watch may only target something the caller can already see,
		// for exactly the reason `session_read` is scoped that way: a watch is a
		// read that arrives later.
		if (request.kind === "session") {
			mustSee(caller, String(request.spec?.sessionId ?? ""));
		}

		const sink = request.sink ?? `session:${caller.sessionId}`;
		if (sink.startsWith("session:")) {
			const target = sink.slice("session:".length);
			// Waking a session is prompting it, so it is bounded by what
			// `session_say` allows plus the caller itself. Anything else would let
			// a child schedule a prompt into its parent — the one thing the whole
			// token design exists to prevent, arriving on a delay.
			if (target !== caller.sessionId) mustOwn(caller, target);
		}

		const host = request.host ?? callerHost;
		if (request.kind !== "session" && host && !allowedHosts().includes(host)) {
			throw new ControlError("forbidden", 403, `host "${host}" is not available here — allowed: ${allowedHosts().join(", ")}`);
		}

		try {
			const watch = watches.create({
				kind: request.kind,
				spec: request.spec ?? {},
				host: request.kind === "session" ? undefined : host,
				sink,
				notifyOn: request.notifyOn,
				intervalSeconds: request.intervalSeconds,
				oneShot: request.oneShot,
				createdBy: "agent",
				sessionId: caller.sessionId,
				label: request.label,
			});
			if (sink === `session:${caller.sessionId}` && registry.get(caller.sessionId)?.meta.task) registry.setTask(caller.sessionId, { status: "waiting", remainingWork: "Waiting for watched dependencies; resume and verify outputs when woken." });
			log(`[control] ${caller.sessionId.slice(0, 8)} created watch ${watch.id} (${watch.kind} → ${watch.sink})`);
			return { ok: true, op: "watch_create", watch: toSummary(watch) };
		} catch (err) {
			// The WatchRegistry writes its refusals to be read; pass them through
			// rather than replacing them with a code and a shrug.
			if (err instanceof WatchError) throw new ControlError("bad_request", 400, err.message);
			throw err;
		}
	}

	function mustWatches(): WatchRegistry {
		if (!watches) {
			throw new ControlError(
				"unsupported",
				400,
				"watches are not enabled on this hub — set [watches] enabled = true in its config; until then, poll with session_read",
			);
		}
		return watches;
	}

	async function read(target: SessionLog, since?: number, limit?: number) {
		const from = Math.max(0, Number(since ?? 0));
		const raw = await target.replay(from);
		const projection = projectEntries(raw, {
			maxEntries: clampNumber(limit, settings.readLimit, 1, settings.readLimit),
			maxBytes: settings.readBytes,
		});
		return {
			// The cursor, not the log head: a caller that reads back `seq` and
			// passes it as `since` must not skip what a cap left behind.
			seq: Math.max(from, projection.cursor),
			entries: projection.entries,
			state: target.state,
			streaming: registry.isStreaming(target.meta.sessionId),
			busy: registry.isBusy(target.meta.sessionId),
			hasNewOutput: projection.entries.length > 0,
			task: target.meta.task,
			truncated: projection.truncated,
		};
	}

	/**
	 * Resolve when the session is idle with something new to show, dormant, or
	 * the timeout runs out.
	 *
	 * Returns whether it actually settled, so the caller can tell "finished" from
	 * "still going, ask again".
	 *
	 * `starting`, `queued` and `reconnecting` are never settled no matter how
	 * quiet the log is — a session waiting in the Slurm queue is not idle, it is
	 * working, and reporting it done is how a parent ends up reading an empty
	 * transcript and concluding its child had nothing to say.
	 */
	function waitForIdle(target: SessionLog, since: number, timeoutMs: number): Promise<boolean> {
		const sessionId = target.meta.sessionId;
		// The same predicate a `session` watch fires on, so "done" means one thing
		// on this hub rather than two that drift apart.
		const settled = () => registry.isSettled(sessionId, since);
		if (settled()) return Promise.resolve(true);

		return new Promise((resolve) => {
			const finish = (done: boolean) => {
				clearTimeout(timer);
				unsubscribe();
				resolve(done);
			};
			const timer = setTimeout(() => finish(false), timeoutMs);
			timer.unref?.();
			const unsubscribe = registry.subscribe((id) => {
				if (id !== sessionId) return;
				if (settled()) finish(true);
			});
		});
	}

	/** Sessions the caller may look at: its own subtree, itself included. */
	function mustSee(caller: ControlToken, sessionId: string): SessionLog {
		const found = registry.subtree(caller.sessionId).find((s) => s.meta.sessionId === sessionId);
		if (!found) throw new ControlError("not_found", 404, `no session "${sessionId}" below this one`);
		return found;
	}

	/** Sessions the caller may drive: the ones it started, and only those. */
	function mustOwn(caller: ControlToken, sessionId: string): SessionLog {
		const session = registry.get(sessionId);
		if (!session) throw new ControlError("not_found", 404, `no session "${sessionId}"`);
		if (session.meta.parentId !== caller.sessionId) {
			throw new ControlError("forbidden", 403, "a session may only drive the sessions it started");
		}
		return session;
	}

	/**
	 * Which host's codex history to look at.
	 *
	 * Defaults to the caller's own, because a thread only exists on the
	 * filesystem that recorded it — `~/.codex/sessions` on one cluster means
	 * nothing on another, and `codex exec resume` can only replay it there.
	 */
	function codexHost(requested: string | undefined, caller: ControlToken): string {
		const host = requested ?? registry.get(caller.sessionId)?.meta.host;
		if (!host) throw new ControlError("bad_request", 400, "no host given and the calling session has none");
		if (!allowedHosts().includes(host)) {
			throw new ControlError("forbidden", 403, `host "${host}" is not available here — allowed: ${allowedHosts().join(", ")}`);
		}
		return host;
	}

	function allowedHosts(): string[] {
		return settings.hosts.length ? settings.hosts : registry.hostNames();
	}

	return {
		port: settings.port,
		start(): Promise<void> {
			return new Promise((resolve, reject) => {
				const onError = (err: NodeJS.ErrnoException) => {
					server.off("error", onError);
					reject(
						err.code === "EADDRINUSE"
							? new Error(`127.0.0.1:${settings.port} is in use — set [agent_control] port to something else`)
							: err,
					);
				};
				server.once("error", onError);
				// Loopback is not a default here, it is the design. Nothing on a
				// network may reach this port; the compute node gets it over ssh -R.
				server.listen(settings.port, "127.0.0.1", () => {
					scheduler.start();
					server.off("error", onError);
					resolve();
				});
			});
		},
		stop(): Promise<void> {
			scheduler.stop();
			return new Promise((resolve) => server.close(() => resolve()));
		},
	};
}

function parseRequest(body: string): ControlRequest {
	let parsed: unknown;
	try {
		parsed = JSON.parse(body || "{}");
	} catch {
		throw new ControlError("bad_request", 400, "body is not JSON");
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		throw new ControlError("bad_request", 400, "body must be a JSON object");
	}
	const op = (parsed as { op?: unknown }).op;
	if (typeof op !== "string") throw new ControlError("bad_request", 400, 'body must carry an "op"');
	return parsed as ControlRequest;
}

function readBody(req: IncomingMessage): Promise<string> {
	return new Promise((resolve, reject) => {
		let size = 0;
		const chunks: Buffer[] = [];
		req.on("data", (chunk: Buffer) => {
			size += chunk.length;
			if (size > MAX_BODY_BYTES) {
				reject(new ControlError("bad_request", 413, "request body is too large"));
				req.destroy();
				return;
			}
			chunks.push(chunk);
		});
		req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
		req.on("error", reject);
	});
}

/** `/healthz` answers before any token exists, so it is not a ControlResponse. */
type ControlBody = ControlResponse | { ok: true; control: true };

function respond(res: ServerResponse, status: number, body: ControlBody): void {
	const payload = JSON.stringify(body);
	res.writeHead(status, {
		"content-type": "application/json; charset=utf-8",
		"content-length": Buffer.byteLength(payload),
		"cache-control": "no-store",
		"x-content-type-options": "nosniff",
	});
	res.end(payload);
}

function clampNumber(value: unknown, fallback: number, min: number, max: number): number {
	const n = Number(value);
	if (!Number.isFinite(n) || n <= 0) return Math.min(fallback, max);
	return Math.min(Math.max(Math.floor(n), min), max);
}
