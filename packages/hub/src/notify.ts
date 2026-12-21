/**
 * Delivery — one answer, one sink, one time.
 *
 * Two things are kept apart in docs/notifications.md and therefore here: a
 * **watch** is a persistent question the hub asks on your behalf ("is job 8213
 * done yet?"), and a **notification** is one delivery of one answer. New things
 * to watch never touch this file; new places to deliver never touch
 * `watches.ts`.
 *
 * Half the work was already done and thrown away. The hub tracks turn
 * boundaries from `agent_start`/`agent_end` to decide whether the phone shows a
 * spinner (`session-registry.ts`), which is exactly the signal behind "the
 * agent finished and is waiting for you". Detection was never the problem; this
 * is a delivery and policy problem. `registry.subscribe()` already fans logged
 * messages out to `ws-client.ts`, so the notifier is a **second subscriber**
 * rather than new plumbing — and no longer the first of its kind, since the
 * roster push landed on the same mechanism.
 *
 * It covers codex sessions at no extra cost: `cluster/codex-rpc-shim.py`
 * brackets every `codex exec` with `agent_start`/`agent_end`, so an adopted
 * thread reports turn boundaries exactly as Pi does. Nothing below knows
 * either agent exists, which is the return on having written `docs/protocol.md`
 * §3 down as a subset.
 *
 * **The policy list is the design.** Notification systems die of fatigue: you
 * mute one once and the feature is over. So — never notify what is already on
 * screen, debounce a turn that is only pausing between tool calls, coalesce to
 * one "waiting for you" per idle period, respect quiet hours, and rate-limit
 * wake-ups so a watch that wakes an agent that creates a watch cannot become a
 * loop with a token bill.
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { NotifyConfig } from "./config.js";
import type { Presence } from "./presence.js";
import type { PushStore } from "./push.js";
import { projectEntries } from "./projection.js";
import type { LoggedMessage } from "./protocol.js";
import type { SessionLog } from "./session-log.js";
import type { SessionRegistry } from "./session-registry.js";

/**
 * Where one notification goes.
 *
 * `phone` and `webhook` are the same delivery today: Web Push is phase 3 of
 * docs/notifications.md and needs VAPID keys, a service worker and a PWA the
 * user installed, while a URL is twenty lines and already reaches a laptop.
 * They are separate names anyway, because a caller asking for `phone` is
 * expressing an intent that phase 3 will honour differently, and rewriting
 * every stored watch on that day is the thing worth avoiding.
 */
export type Sink = { kind: "phone" } | { kind: "webhook" } | { kind: "session"; sessionId: string };

/** `"phone"`, `"webhook"` or `"session:<id>"`, as stored in a watch record. */
export function parseSink(raw: string): Sink | undefined {
	if (raw === "phone") return { kind: "phone" };
	if (raw === "webhook") return { kind: "webhook" };
	if (raw.startsWith("session:")) {
		const sessionId = raw.slice("session:".length).trim();
		return sessionId ? { kind: "session", sessionId } : undefined;
	}
	return undefined;
}

export interface Notification {
	/** What happened, so a webhook consumer can switch on it without parsing prose. */
	event: "session_idle" | "session_input" | "session_dead" | "watch_fired" | "watch_failing" | "watch_recovered" | "watch_expired" | "wake_failing" | "wake_recovered";
	title: string;
	body: string;
	/**
	 * Every notification carries a session id where one exists, so the tap lands
	 * somewhere useful rather than on the session list.
	 */
	sessionId?: string;
	watchId?: string;
}

export interface NotifierOptions {
	stateDir?: string;
	config: NotifyConfig;
	registry: SessionRegistry;
	presence: Presence;
	/**
	 * Web Push, when the hub has it. Absent leaves every `phone` sink falling
	 * through to the webhook exactly as it did before phase 3.
	 */
	push?: PushStore;
	log: (msg: string) => void;
	/** Injectable for tests, which must not make real HTTP requests. */
	post?: (url: string, init: { headers: Record<string, string>; body: string }) => Promise<{ ok: boolean; status: number }>;
	now?: () => number;
	/** Injectable for tests, which should not wait out `DEATH_WINDOW_MS`. */
	deathWindowMs?: number;
}

/** How far back to look for the answer when we have no better mark. */
const BODY_LOOKBACK = 60;
/** One notification body is a nudge, not the transcript. */
const BODY_MAX = 400;
/**
 * Deaths this close together are one event. An allocation that goes down takes
 * every child on it along, and nine buzzes for one lost node is exactly the
 * fatigue the policy list exists to prevent.
 */
const DEATH_WINDOW_MS = 3_000;
/** A combined notification names this many sessions, then counts the rest. */
const DEATH_NAMES = 5;
/**
 * First retry after a wake-up could not be delivered; it doubles per failure
 * up to the ceiling. On 2026-10-10 a retry on every one-second tick sent 351
 * ssh attempts at a login node that was already refusing connections.
 */
const WAKE_RETRY_MS = 30_000;
const WAKE_RETRY_MAX_MS = 30 * 60_000;
/** How long to wait after the `failures`-th failed wake delivery in a row, jittered so recipients do not retry in step. */
export function wakeRetryDelay(failures: number): number {
	return Math.round(Math.min(WAKE_RETRY_MS * 2 ** (failures - 1), WAKE_RETRY_MAX_MS) * (0.85 + Math.random() * 0.3));
}
/** Failed attempts in a row before the user hears that a wake-up is stuck. */
export const WAKE_FAILURES_BEFORE_ALARM = 3;

interface SessionState {
	/** Armed at `agent_end`, cancelled by anything that means a new turn. */
	timer?: NodeJS.Timeout;
	/** Coalescing: one "waiting for you" per idle period, never one per turn. */
	notified: boolean;
	/** Log seq when the current turn began — where to read the answer from. */
	turnStartSeq?: number;
	/** One notification per native request, including replay after reconnect. */
	nativeRequests?: Set<string>;
}

/**
 * The last thing the agent actually said, for a notification body.
 *
 * Read through the same projection `session_read` uses, for the same reason: a
 * live transcript is ~96% `message_update` snapshots, and the one line worth
 * pushing to a lock screen is the finished message underneath them.
 *
 * Shared with `watches.ts`, so a `session` watch firing and an idle session
 * notifying itself quote the same sentence rather than two different summaries
 * of the same turn.
 */
export async function lastAnswer(session: SessionLog, since: number | undefined, log: (msg: string) => void): Promise<string> {
	try {
		const from = since ?? Math.max(0, session.seq - BODY_LOOKBACK);
		const raw = await session.replay(from);
		const { entries } = projectEntries(raw, { maxEntries: 200, maxBytes: 64 * 1024 });
		const answer = [...entries].reverse().find((e) => e.kind === "assistant");
		const text = (answer?.text ?? "").replace(/\s+/g, " ").trim();
		return text.length > BODY_MAX ? `${text.slice(0, BODY_MAX - 1)}…` : text;
	} catch (err) {
		// A body we could not read is not a reason to swallow the notification:
		// "it finished" is the part that matters.
		log(`[notify] could not read ${session.meta.sessionId.slice(0, 8)} for a body: ${(err as Error).message}`);
		return "";
	}
}

export class Notifier {
	private readonly config: NotifyConfig;
	private readonly registry: SessionRegistry;
	private readonly presence: Presence;
	private readonly push?: PushStore;
	private readonly log: (msg: string) => void;
	private readonly post: NonNullable<NotifierOptions["post"]>;
	private readonly now: () => number;
	private readonly deathWindowMs: number;

	private states = new Map<string, SessionState>();
	/** Deaths waiting out the window, so that several arrive as one notification. */
	private deaths: { sessionId: string; name: string; detail?: string }[] = [];
	private deathTimer?: NodeJS.Timeout;
	/** Wake-up timestamps per session, for the sliding hourly cap. */
	private wakeups = new Map<string, number[]>();
	private unsubscribe?: () => void;
	private inbox = new Map<string, { sessionId: string; notification: Notification; at: number }>();
	private delivered = new Map<string, number>();
	private inboxFile?: string;
	private wakeTimer?: NodeJS.Timeout;
	/** Per recipient: failed deliveries in a row and when to try again. Persisted, so a restart does not reset the backoff. */
	private retries = new Map<string, { failures: number; at: number; alarmed?: boolean }>();
	/** Recipients with a delivery in flight. One unreachable host must not hold up the rest. */
	private delivering = new Set<string>();
	/** Queued deliveries still need their conversation, even after a watch fires. */
	pendingWakeSessionIds(): Set<string> {
		return new Set([...this.inbox.values()].map(wake => wake.sessionId));
	}
	private saveInbox(): void {
		if (!this.inboxFile) return;
		writeFileSync(this.inboxFile + ".tmp", JSON.stringify({ pending: [...this.inbox], delivered: [...this.delivered], wakeups: [...this.wakeups], retries: [...this.retries] }), { mode: 0o600 });
		renameSync(this.inboxFile + ".tmp", this.inboxFile);
	}
	/** Accepted wake-ups are persisted before a watch is marked fired. */
	private enqueueWake(sessionId: string, notification: Notification): void {
		const key = createHash("sha256").update(JSON.stringify([sessionId, notification.watchId, notification.event, notification.title, notification.body])).digest("hex");
		if (this.inbox.has(key) || this.delivered.has(key)) return;
		// "Cannot be checked" that has not reached the agent yet is moot once the
		// watch answers again. Usually it could not reach it for the same reason:
		// the agent lives on the host that stopped answering.
		let moot = false;
		if (notification.watchId && notification.event !== "watch_failing") {
			for (const [pending, wake] of this.inbox) {
				if (wake.sessionId !== sessionId || wake.notification.watchId !== notification.watchId || wake.notification.event !== "watch_failing") continue;
				this.inbox.delete(pending);
				moot = true;
			}
		}
		if (!(moot && notification.event === "watch_recovered")) this.inbox.set(key, { sessionId, notification, at: this.now() });
		this.saveInbox();
	}
	/**
	 * Start every delivery that is due, each on its own.
	 *
	 * Resolves when the deliveries started by this call settle, which tests rely
	 * on; the next tick does not wait for them, so a 45-second ssh timeout on
	 * one host no longer holds up every other recipient.
	 */
	async flushWakeups(): Promise<void> {
		const started: Promise<void>[] = [];
		for (const id of new Set([...this.inbox.values()].map(x => x.sessionId))) {
			if (this.delivering.has(id)) continue;
			if ((this.retries.get(id)?.at ?? 0) > this.now()) continue;
			const batch = [...this.inbox].filter(([, x]) => x.sessionId === id);
			const session = this.registry.get(id);
			if (!session) { for (const [key] of batch) this.inbox.delete(key); this.retries.delete(id); this.saveInbox(); continue; }
			if (this.registry.isBusy(id) || session.meta.pendingPrompt) continue;
			// Batch close completions; do not steer an unrelated active turn.
			if (this.now() - Math.min(...batch.map(([, x]) => x.at)) < 500) continue;
			if (!this.allowWakeup(id)) continue;
			this.delivering.add(id);
			started.push(this.deliverWake(session, batch).finally(() => this.delivering.delete(id)));
		}
		await Promise.all(started);
	}

	private async deliverWake(session: SessionLog, batch: [string, { sessionId: string; notification: Notification; at: number }][]): Promise<void> {
		const id = session.meta.sessionId;
		const name = session.meta.title ?? id.slice(0, 8);
		try {
			const selected = batch.slice(0, 20);
			const text = selected.map(([, x]) => `${x.notification.watchId ? `[${x.notification.watchId}] ` : ""}${x.notification.title}. ${x.notification.body}`).join("\n\n");
			const prompt = `[automated wake-up from the hub, not the user]\n${text}\nContinue the task. Check all child outcomes and remaining dependencies; report one combined result when ready.`;
			if (session.meta.createdBy === "agent") this.registry.queuePrompt(id, prompt, "wake");
			else {
				if (session.state === "archived" || session.state === "dead") await this.registry.resume(id);
				await this.registry.prompt(id, prompt, { origin: "wake" });
			}
			for (const [key] of selected) { this.inbox.delete(key); this.delivered.set(key, this.now()); }
			const retry = this.retries.get(id);
			this.retries.delete(id);
			if (retry?.alarmed) {
				await this.deliverToDefault({ event: "wake_recovered", sessionId: id, title: `${name} was woken`, body: `The queued wake-up was delivered after ${retry.failures} failed attempts.` });
			}
		} catch (error) {
			const reason = (error as Error).message;
			// A failed delivery must not exhaust the hourly budget.
			this.wakeups.get(id)?.pop();
			const previous = this.retries.get(id);
			const failures = (previous?.failures ?? 0) + 1;
			const retry = { failures, at: this.now() + wakeRetryDelay(failures), alarmed: previous?.alarmed };
			this.retries.set(id, retry);
			this.log(`[notify] wake for ${id.slice(0, 8)} retained (attempt ${failures}, next in ${Math.round((retry.at - this.now()) / 1000)}s): ${reason}`);
			if (!retry.alarmed && failures >= WAKE_FAILURES_BEFORE_ALARM) {
				retry.alarmed = true;
				await this.deliverToDefault({
					event: "wake_failing",
					sessionId: id,
					title: `${name} cannot be woken`,
					body: `${failures} attempts in a row failed: ${reason}. The wake-up is kept and retried, more slowly.`,
				});
			}
		}
		const cutoff = this.now() - 3_600_000;
		for (const [key, at] of this.delivered) if (this.now() - at > 7 * 86400_000) this.delivered.delete(key);
		for (const [sessionId, times] of this.wakeups) if (!times.some(t => t > cutoff)) this.wakeups.delete(sessionId);
		this.saveInbox();
	}

	constructor(opts: NotifierOptions) {
		this.config = opts.config;
		if (opts.stateDir) {
			mkdirSync(opts.stateDir, { recursive: true, mode: 0o700 });
			this.inboxFile = join(opts.stateDir, "wake-inbox.json");
			if (existsSync(this.inboxFile)) {
				const saved = JSON.parse(readFileSync(this.inboxFile, "utf8"));
				this.inbox = new Map(saved.pending ?? []);
				this.delivered = new Map(saved.delivered ?? []);
				this.wakeups = new Map(saved.wakeups ?? []);
				this.retries = new Map(saved.retries ?? []);
			}
		}
		this.registry = opts.registry;
		this.presence = opts.presence;
		this.push = opts.push;
		this.log = opts.log;
		this.now = opts.now ?? Date.now;
		this.deathWindowMs = opts.deathWindowMs ?? DEATH_WINDOW_MS;
		this.post =
			opts.post ??
			(async (url, init) => {
				const res = await fetch(url, { method: "POST", headers: init.headers, body: init.body });
				return { ok: res.ok, status: res.status };
			});
	}

	/** Start watching turn boundaries. Idempotent. */
	start(): void {
		if (this.unsubscribe) return;
		this.wakeTimer = setInterval(() => void this.flushWakeups(), 1000);
		this.wakeTimer.unref();
		this.unsubscribe = this.registry.subscribe((sessionId, message) => this.onLogged(sessionId, message));
	}

	stop(): void {
		clearInterval(this.wakeTimer);
		this.saveInbox();
		this.unsubscribe?.();
		this.unsubscribe = undefined;
		for (const state of this.states.values()) clearTimeout(state.timer);
		this.states.clear();
		clearTimeout(this.deathTimer);
		this.deathTimer = undefined;
		this.deaths = [];
	}

	/** Whether a webhook URL is configured. Used for the boot banner. */
	get webhookConfigured(): boolean {
		return Boolean(this.config.webhookUrl);
	}

	/**
	 * Whether anything at all can reach the user right now.
	 *
	 * `watches.ts` gates non-session sinks on this. It used to ask
	 * `webhookConfigured`, which conflated "is a URL set" with "can we reach
	 * them" — so a hub with a subscribed phone and no webhook refused to create
	 * the very watches Web Push exists to deliver, and said so in a message
	 * about a config key the user no longer needs.
	 */
	get canReachUser(): boolean {
		return Boolean(this.config.webhookUrl) || Boolean(this.push?.subscribed);
	}

	// ── the session half ──────────────────────────────────────────────────────

	private onLogged(sessionId: string, message: LoggedMessage): void {
		if (message.type === "status") {
			// A session the user closed themselves is not news. Everything else
			// that reaches `dead` is: an agent that crashed at 03:00 is precisely
			// what you want to hear about, and it is exactly the case a debounce
			// on idleness would never catch, because a dead session is very quiet.
			if (message.state === "dead" && message.detail !== "closed") {
				const state = this.stateFor(sessionId);
				clearTimeout(state.timer);
				state.timer = undefined;
				this.sessionDied(sessionId, message.detail);
			}
			return;
		}

		const type = (message.event as { type?: string } | undefined)?.type;
		const state = this.stateFor(sessionId);
		if (type === "native_request" || type === "native_state") {
			const event = message.event as { request?: { id: string | number; generation?: string }; data?: { requests?: Array<{ id: string | number; generation?: string }> } };
			const requests = type === "native_request" && event.request ? [event.request] : event.data?.requests ?? [];
			const seen = state.nativeRequests ??= new Set();
			const unseen = requests.filter(request => !seen.has(`${request.generation ?? ""}:${request.id}`));
			for (const request of requests) seen.add(`${request.generation ?? ""}:${request.id}`);
			const session = this.registry.get(sessionId);
			if (unseen.length && session && !this.presence.isWatched(sessionId)) {
				void this.deliverToDefault({event: "session_input", sessionId,
					title: `${session.meta.title ?? session.meta.cwd} needs a response`,
					body: "Codex is waiting for a decision or answer. Open the shared conversation to review it."});
			}
			return;
		}

		// A turn is starting: cancel any pending "it finished" and let the next
		// idle period notify again. `user_message` counts because the hub logs it
		// when it sends the prompt, which is before the agent says anything.
		if (type === "agent_start" || type === "user_message") {
			clearTimeout(state.timer);
			state.timer = undefined;
			state.notified = false;
			if (type === "agent_start") state.turnStartSeq = message.seq;
			return;
		}

		if (type !== "agent_end") return;

		// Debounce rather than fire here. An agent pausing between tool calls
		// goes briefly idle, and one buzz per tool call is the fastest possible
		// route to being muted.
		clearTimeout(state.timer);
		state.timer = setTimeout(() => {
			state.timer = undefined;
			void this.sessionIdle(sessionId);
		}, Math.max(0, this.config.debounceSeconds) * 1000);
		state.timer.unref?.();
	}

	private async sessionIdle(sessionId: string): Promise<void> {
		const state = this.stateFor(sessionId);
		if (state.notified) return;

		const session = this.registry.get(sessionId);
		if (!session) return;
		// The debounce is long enough for the next turn to have started inside it.
		if (this.registry.isBusy(sessionId)) return;
		// The rule that matters most: it is already on their screen.
		if (this.presence.isWatched(sessionId)) return;

		state.notified = true;
		const name = session.meta.title ?? session.meta.cwd;
		await this.deliverToDefault({
			event: "session_idle",
			sessionId,
			title: `${name} is waiting for you`,
			body: (await lastAnswer(session, state.turnStartSeq, this.log)) || "The agent finished its turn.",
		});
	}

	private sessionDied(sessionId: string, detail?: string): void {
		if (this.presence.isWatched(sessionId)) return;
		const session = this.registry.get(sessionId);
		this.deaths.push({ sessionId, name: session?.meta.title ?? sessionId.slice(0, 8), detail });
		if (this.deathTimer) return;
		this.deathTimer = setTimeout(() => void this.flushDeaths(), this.deathWindowMs);
		this.deathTimer.unref?.();
	}

	/** One death reads as it always has; several become one notification that names them. */
	private async flushDeaths(): Promise<void> {
		const deaths = this.deaths;
		this.deaths = [];
		this.deathTimer = undefined;
		const [first] = deaths;
		if (!first) return;
		if (deaths.length === 1) {
			await this.deliverToDefault({
				event: "session_dead",
				sessionId: first.sessionId,
				title: `${first.name} died`,
				body: first.detail ?? "The agent is gone.",
			});
			return;
		}
		const lines = deaths.slice(0, DEATH_NAMES).map((d) => `${d.name}: ${d.detail ?? "gone"}`);
		if (deaths.length > DEATH_NAMES) lines.push(`and ${deaths.length - DEATH_NAMES} more`);
		// No sessionId: with several, the session list is where a tap is useful.
		await this.deliverToDefault({
			event: "session_dead",
			title: `${deaths.length} sessions died`,
			body: lines.join("\n"),
		});
	}

	private stateFor(sessionId: string): SessionState {
		const existing = this.states.get(sessionId);
		if (existing) return existing;
		const fresh: SessionState = { notified: false };
		this.states.set(sessionId, fresh);
		return fresh;
	}

	// ── delivery ──────────────────────────────────────────────────────────────

	/** Session events go to the user; a watch names its own sink. */
	private deliverToDefault(notification: Notification): Promise<void> {
		return this.deliver(notification, { kind: "phone" });
	}

	async deliver(notification: Notification, sink: Sink): Promise<void> {
		if (!this.config.enabled) return;
		if (sink.kind === "session") { this.enqueueWake(sink.sessionId, notification); return; }

		// Hoisted out of `toWebhook` in phase 3, because quiet hours are a
		// property of the person being disturbed rather than of the transport
		// that disturbs them — a rule that silenced a webhook but not a lock
		// screen would be the same feature with a hole in it.
		if (this.inQuietHours()) {
			this.log(`[notify] quiet hours — dropped "${notification.title}"`);
			return;
		}

		try {
			// A `phone` sink prefers the device and falls back to the URL; an
			// explicit `webhook` sink means the URL and nothing else. The fallback
			// is deliberately on "nothing was delivered" rather than on "push is
			// unconfigured": a subscription that has expired without the hub
			// noticing yet is the case where a missed notification costs the most,
			// and `session_dead` at 03:00 is exactly that case.
			const pushed = sink.kind === "phone" && this.push ? (await this.push.send({ ...notification, ts: this.now() })).sent : 0;
			if (pushed === 0) await this.toWebhook(notification);
		} catch (err) {
			// Delivery failing must never take down the thing that produced the
			// notification — a supervisor tick, or a logged message being fanned out.
			this.log(`[notify] ${notification.event} could not be delivered: ${(err as Error).message}`);
		}
	}

	private async toWebhook(notification: Notification): Promise<void> {
		const url = this.config.webhookUrl;
		if (!url) return;

		const headers: Record<string, string> = { ...this.config.webhookHeaders };
		let body: string;
		if (this.config.webhookFormat === "text") {
			// ntfy's own shape: the message is the body, the rest is headers.
			headers["content-type"] = headers["content-type"] ?? "text/plain; charset=utf-8";
			headers.Title = notification.title;
			if (notification.sessionId) headers["X-Mobile-Agent-Session"] = notification.sessionId;
			body = notification.body;
		} else {
			headers["content-type"] = headers["content-type"] ?? "application/json";
			body = JSON.stringify({ ...notification, ts: this.now() });
		}

		const res = await this.post(url, { headers, body });
		if (!res.ok) this.log(`[notify] webhook returned HTTP ${res.status} for "${notification.title}"`);
	}

	/**
	 * Inject a wake-up into a live agent session.
	 *
	 * This is what lets a parent wait for a six-hour job without holding a turn
	 * open: it creates a watch, ends its turn, and is woken here. See "Waiting is
	 * a watch, not a held turn" in docs/agent-control-plane.md.
	 *
	 * `origin: "wake"` is load-bearing. The hub synthesises a `user_message` echo
	 * for its own prompts, which is right for the phone and wrong here: a child
	 * that believes the user asked it something answers *the user*. Until an
	 * agent can express prompt origin natively (docs/protocol.md §3.5), the text
	 * says unmistakably where it came from and the transcript logs it as a
	 * distinct event so the phone does not draw it as the user talking.
	 */

	/** Sliding hourly window. A wake-up loop between agents costs real money. */
	private allowWakeup(sessionId: string): boolean {
		const cutoff = this.now() - 3_600_000;
		const recent = (this.wakeups.get(sessionId) ?? []).filter((t) => t > cutoff);
		if (recent.length >= this.config.maxWakeupsPerHour) {
			this.wakeups.set(sessionId, recent);
			return false;
		}
		recent.push(this.now());
		this.wakeups.set(sessionId, recent);
		return true;
	}

	/** Local hours, wrapping past midnight. Sessions are never quiet-houred. */
	private inQuietHours(): boolean {
		const window = this.config.quietHours;
		if (!window) return false;
		const hour = new Date(this.now()).getHours();
		return window.from < window.to
			? hour >= window.from && hour < window.to
			: hour >= window.from || hour < window.to;
	}
}
