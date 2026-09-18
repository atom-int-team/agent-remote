import { escapeHtml as esc } from "./render/markdown.js";
import type { ConnectionState, ServerMessage, SessionSummary, Transport, WatchKind, WatchSummary } from "./transport.js";

/** One of the sidebar's status dots, so a watch reads like the sessions and hosts beside it. */
type Tone = "working" | "pending" | "failed" | "unread" | "connected";
type View = "active" | "history";
/** What the add form's one field names: a Slurm job, or one of the live chats. */
type Target = { kind: "slurm_job"; id: string } | { kind: "session"; id: string; chat: SessionSummary };

const active = (w: WatchSummary): boolean => ["active", "paused"].includes(w.status ?? "active");
const retrying = (w: WatchSummary): boolean => active(w) && (w.failing || !!w.lastError);
/** When a finished watch stopped. A cancellation records no time, so its last check stands in. */
const ended = (w: WatchSummary): number => w.firedAt ?? (w.status === "expired" ? w.expiresAt : w.lastCheckedAt ?? w.createdAt);
/** The chats a watch is about, was asked from, or reports to. */
const chatsOf = (w: WatchSummary): Set<string> => new Set([w.sessionId, w.spec.sessionId, w.sink.startsWith("session:") ? w.sink.slice(8) : undefined].filter((id): id is string => !!id));
/** A Slurm job id, as the hub accepts one. */
const JOB = /^\d+(_\d+)?$/;
/** A chat as the add form suggests it: the host tells namesakes apart. */
const chatLabel = (s: SessionSummary): string => `${s.title ?? s.cwd} · ${s.host}`;
/** A chat watched on its own behalf would only wake itself, so that answer goes to the user instead. */
const sinkFor = (target: Target | undefined, sink: string): string => target?.kind === "session" && sink === `session:${target.id}` ? "phone" : sink;

// Slurm's states and the hub's own (`working`, `idle`, `exit:1`) arrive in the same field.
const RUNNING = /^(running|completing|working)$/i;
const QUEUED = /^(pending|configuring|requeued|queued|waiting|starting)$/i;
const FAILED = /^(failed|timeout|cancelled|node_fail|preempted|boot_fail|deadline|out_of_memory|revoked|dead|closed)$/i;
const WORDS: Record<string, string> = { PENDING: "Queued", CONFIGURING: "Starting", COMPLETING: "Finishing", TIMEOUT: "Timed out", NODE_FAIL: "Node failed", BOOT_FAIL: "Boot failed", OUT_OF_MEMORY: "Out of memory", GONE: "Left the queue" };
const KINDS: Record<WatchKind, string> = { session: "chat", slurm_job: "job", command: "command", codex_thread: "Codex thread" };
const PLUS = '<svg class="ui-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>';

/** "Queued", "Timed out", "Exit 1": what the poller last saw, as a word for the row. */
function stateWord(state: string): string {
	if (WORDS[state]) return WORDS[state];
	if (state.startsWith("exit:")) return `Exit ${state.slice(5)}`;
	const words = state.replaceAll("_", " ").toLowerCase();
	return words.charAt(0).toUpperCase() + words.slice(1);
}

export function watchLabel(w: WatchSummary): string {
	if (w.status === "fired") return w.lastState && w.lastState !== "idle" ? stateWord(w.lastState) : "Finished";
	if (w.status && w.status !== "active") return ({ paused: "Paused", cancelled: "Cancelled", expired: "Expired" })[w.status];
	if (retrying(w)) return "Retrying";
	return w.lastState ? stateWord(w.lastState) : "Starting";
}

function watchTone(w: WatchSummary): Tone {
	const state = w.lastState ?? "";
	if (w.status === "fired") return FAILED.test(state) ? "failed" : state === "GONE" || state.startsWith("exit:") ? "connected" : "unread";
	if (!active(w) || w.status === "paused") return "pending";
	if (retrying(w)) return "failed";
	if (RUNNING.test(state)) return "working";
	return !state || QUEUED.test(state) ? "pending" : "connected";
}

/** Trouble first, then work in progress, then the queue; paused last. */
const rank = (w: WatchSummary): number => w.status === "paused" ? 5 : ({ failed: 0, working: 1, connected: 2, pending: 3, unread: 4 })[watchTone(w)];

/** "4m", "3h", "2d": a distance from now in either direction. */
function span(ms: number): string {
	const minutes = Math.round(Math.abs(ms) / 60_000);
	if (minutes < 60) return `${Math.max(1, minutes)}m`;
	const hours = Math.round(minutes / 60);
	return hours < 48 ? `${hours}h` : `${Math.round(hours / 24)}d`;
}
const ago = (at: number): string => Date.now() - at < 60_000 ? "just now" : `${span(Date.now() - at)} ago`;
const every = (seconds: number): string => seconds < 60 ? `${seconds}s` : seconds % 3600 === 0 ? `${seconds / 3600}h` : `${Math.round(seconds / 60)} min`;
const clock = (at: number): string => new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
/** "03:10" today, "Sat 03:10" this week, "Sep 20, 03:10" after that. */
function when(at: number): string {
	const date = new Date(at);
	if (date.toDateString() === new Date().toDateString()) return clock(at);
	const week = at - Date.now() < 6 * 86_400_000;
	return date.toLocaleString([], week ? { weekday: "short", hour: "2-digit", minute: "2-digit" } : { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

/** A live, keyboard-accessible list of durable watches. Updates preserve form drafts and open rows. */
export class WatchesDialog {
	private dialog?: HTMLDialogElement;
	private watches: WatchSummary[] = [];
	private online = false;
	private enabled = false;
	private loaded = false;
	private error = "";
	private scope?: string;
	private view: View = "active";
	private expanded = new Set<string>();
	private pending?: string;
	private requests = 0;
	/** Set while a `watch_add` is in flight, so that its success can clear the form. */
	private adding = false;
	/** Live watches per chat, for the markers on its row and in its header. */
	private byChat = new Map<string, number>();
	/** The control a repaint replaced while it was disabled, to be focused again once it is not. */
	private focusKey?: string;
	private timer?: number;
	private returnFocus?: HTMLElement;
	constructor(
		private transport: Transport,
		private sessions: () => SessionSummary[],
		private clusters: () => string[],
		private current: () => string | undefined,
		private openSession: (id: string) => void,
		private onCounts: () => void,
	) { }
	/** Live watches concerning this chat: about it, asked from it, or reporting to it. */
	liveFor(sessionId: string): number {
		return this.byChat.get(sessionId) ?? 0;
	}
	connection(state: ConnectionState): void {
		this.online = state === "online";
		if (!this.online) { this.pending = undefined; this.adding = false; }
		else this.transport.sendEphemeral({ type: "watches_list" });
		this.paint();
	}
	receive(message: ServerMessage): boolean {
		if (message.type === "watches") {
			this.watches = message.watches; this.enabled = message.enabled; this.loaded = true;
			if (message.requestId === this.pending) { this.pending = undefined; this.error = ""; if (this.adding) this.added(); }
			this.recount(); this.paint(); return true;
		}
		if (message.type === "error" && message.requestId?.startsWith("watch-ui-")) {
			this.error = message.message; this.pending = undefined; this.adding = false; this.paint(); return true;
		}
		return false;
	}
	open(sessionId?: string): void {
		if (this.dialog?.open) return;
		this.scope = sessionId; this.view = "active"; this.error = ""; this.expanded.clear();
		this.returnFocus = document.activeElement as HTMLElement;
		const dialog = document.createElement("dialog"); this.dialog = dialog;
		dialog.className = "watches-dialog"; dialog.setAttribute("aria-labelledby", "watches-title");
		// The add form assumes the chat on screen: its cluster, and that it wants the answer.
		const here = sessionId ?? this.current();
		const chat = here ? this.sessions().find(s => s.sessionId === here) : undefined;
		const clusters = this.clusters();
		const cluster = [chat?.host, chat?.targetCluster].find(host => host && clusters.includes(host)) ?? clusters[0];
		dialog.innerHTML = `<header><div class="watch-heading"><h2 id="watches-title">Watches</h2><button type="button" class="icon" data-close aria-label="Close watches">✕</button></div>
   <div class="watch-toolbar"><div class="watch-views" role="group" aria-label="Show"><button type="button" data-view="active">Active <span class="watch-view-count" data-active-count></span></button><button type="button" data-view="history">History</button></div><button type="button" class="watch-scope" data-scope aria-label="This chat only: show every chat" hidden>This chat<span aria-hidden="true">✕</span></button></div></header>
   <p class="watch-status" data-status role="status" aria-live="polite" hidden></p><p class="watch-status watch-alert" data-error role="alert" hidden></p>
   <section class="watch-list" data-list aria-label="Watch list"></section>
   <details class="watch-create"><summary>${PLUS}<span>Add watch</span></summary><form data-create>
    <div class="watch-create-main"><label class="watch-target">Job ID or chat<input name="target" list="watch-chats" autocomplete="off" enterkeyhint="go" placeholder="e.g. 88403, or pick a chat"></label><button type="submit">Start watching</button></div>
    <datalist id="watch-chats">${this.chats().map(s => `<option value="${esc(chatLabel(s))}"></option>`).join("")}</datalist>
    <p class="watch-create-hint" data-hint aria-live="polite"></p>
    <details class="watch-more"><summary>More options</summary><div class="watch-more-fields">
     <label>Cluster<select name="host">${clusters.map(h => `<option${h === cluster ? " selected" : ""}>${esc(h)}</option>`).join("")}</select></label>
     <label>Deliver to<select name="sink"><option value="phone">My notification service</option>${this.sessions().map(s => `<option value="session:${esc(s.sessionId)}"${s.sessionId === here ? " selected" : ""}>Continue: ${esc(s.title ?? s.sessionId.slice(0, 8))}</option>`).join("")}</select></label>
     <label>Label (optional)<input name="label" maxlength="200" placeholder="Training evaluation"></label>
    </div></details>
   </form></details>`;
		document.body.append(dialog);
		dialog.querySelector<HTMLButtonElement>("[data-close]")!.onclick = () => dialog.close();
		// Keeps "checked 2m ago" true. A selection is left alone: copying a job ID should not lose to the clock.
		this.timer = window.setInterval(() => { if (document.getSelection()?.isCollapsed !== false) this.paint(); }, 30_000);
		dialog.addEventListener("close", () => { window.clearInterval(this.timer); dialog.remove(); this.dialog = undefined; this.returnFocus?.focus(); });
		const form = dialog.querySelector<HTMLFormElement>("form[data-create]")!;
		form.oninput = () => this.hint();
		form.onchange = () => this.hint();
		form.onsubmit = event => {
			event.preventDefault();
			if (this.pending) return;
			const data = new FormData(form), target = this.targetOf(String(data.get("target") ?? "").trim());
			if (!target) { this.error = "Enter a Slurm job ID, or pick a chat from the list."; this.paint(); return; }
			this.adding = true;
			this.act({ type: "watch_add", kind: target.kind, target: target.id, host: target.kind === "slurm_job" ? data.get("host") : undefined, sink: sinkFor(target, String(data.get("sink") ?? "phone")), label: data.get("label") });
		};
		dialog.addEventListener("click", event => {
			const button = (event.target as HTMLElement).closest<HTMLButtonElement>("[data-toggle],[data-view],[data-scope],[data-watch-action],[data-open-session]");
			if (!button) return;
			if (button.dataset.toggle) this.toggle(button);
			else if (button.dataset.view) { this.view = button.dataset.view as View; this.paint(); }
			else if (button.hasAttribute("data-scope")) { this.scope = undefined; this.paint(); dialog.querySelector<HTMLElement>("[data-view][aria-pressed=true]")?.focus(); }
			else if (button.dataset.openSession) { dialog.close(); this.openSession(button.dataset.openSession); }
			else { this.focusKey = button.dataset.key; this.act({ type: "watch_action", action: button.dataset.watchAction, watchId: button.dataset.id }); }
		});
		dialog.showModal(); this.paint(); this.transport.sendEphemeral({ type: "watches_list" });
	}
	/** Chats a new watch can be about: the ones that can still answer. */
	private chats(): SessionSummary[] {
		return this.sessions().filter(s => s.state !== "archived" && s.state !== "dead");
	}
	/** A job id is a Slurm job; anything else must name a live chat, by its suggestion or its title. */
	private targetOf(value: string): Target | undefined {
		if (JOB.test(value)) return { kind: "slurm_job", id: value };
		const chats = this.chats();
		const chat = chats.find(s => chatLabel(s) === value) ?? chats.find(s => (s.title ?? s.cwd) === value);
		return chat ? { kind: "session", id: chat.sessionId, chat } : undefined;
	}
	/** Says what "Start watching" will do, including the defaults the form has not asked about. */
	private hint(): void {
		const form = this.dialog?.querySelector<HTMLFormElement>("form[data-create]"), hint = this.dialog?.querySelector<HTMLElement>("[data-hint]");
		if (!form || !hint) return;
		const data = new FormData(form), value = String(data.get("target") ?? "").trim();
		const target = value ? this.targetOf(value) : undefined, sink = sinkFor(target, String(data.get("sink") ?? "phone"));
		const to = sink === "phone" ? "notifies you" : `continues “${this.sessions().find(s => `session:${s.sessionId}` === sink)?.title ?? sink.slice(8, 16)}”`;
		const what = target?.kind === "session" ? `Chat “${target.chat.title ?? target.chat.cwd}”` : `Slurm job ${value} on ${String(data.get("host") ?? "") || "no cluster"}`;
		hint.textContent = !value ? "" : target ? `${what} · ${to}` : "Enter a Slurm job ID, or pick a chat from the list.";
	}
	/** A watch was added: clear what was typed, keep the options, and show it among the live ones. */
	private added(): void {
		this.adding = false; this.view = "active";
		const form = this.dialog?.querySelector<HTMLFormElement>("form[data-create]");
		if (!form) return;
		for (const name of ["target", "label"]) (form.elements.namedItem(name) as HTMLInputElement).value = "";
		this.hint();
	}
	/** Tells the page only when a chat's count changes: updates arrive with every poll, and most change nothing it shows. */
	private recount(): void {
		const counts = new Map<string, number>();
		for (const w of this.watches) if (active(w)) for (const id of chatsOf(w)) counts.set(id, (counts.get(id) ?? 0) + 1);
		const changed = counts.size !== this.byChat.size || [...counts].some(([id, n]) => this.byChat.get(id) !== n);
		this.byChat = counts;
		if (changed) this.onCounts();
	}
	/** Opens a row in place. Not a repaint, so the button keeps focus and the other rows their state. */
	private toggle(head: HTMLButtonElement): void {
		const id = head.dataset.toggle!, open = !this.expanded.has(id);
		if (open) this.expanded.add(id); else this.expanded.delete(id);
		head.setAttribute("aria-expanded", String(open));
		head.parentElement!.classList.toggle("open", open);
		(head.nextElementSibling as HTMLElement).hidden = !open;
	}
	private act(message: Record<string, unknown>): void {
		if (this.pending) return;
		// Not `crypto.randomUUID`: it does not exist outside a secure context, and
		// the hub is routinely reached over plain http on a LAN.
		this.pending = `watch-ui-${Date.now().toString(36)}-${++this.requests}`;
		if (!this.transport.sendEphemeral({ ...message, requestId: this.pending })) { this.pending = undefined; this.adding = false; this.error = "Connection lost. Reconnect and try again."; }
		this.paint();
	}
	private paint(): void {
		const live = this.watches.filter(active);
		const badge = document.getElementById("watch-count");
		if (badge) { badge.textContent = live.length ? String(live.length) : ""; badge.hidden = !live.length; badge.classList.toggle("warn", live.some(retrying)); }
		const dialog = this.dialog; if (!dialog?.open) return;
		const status = dialog.querySelector<HTMLElement>("[data-status]")!;
		status.textContent = !this.online ? "Reconnecting… Showing the last received state." : !this.loaded ? "Loading watches…" : !this.enabled ? "Watches are disabled on this hub." : "";
		status.hidden = !status.textContent;
		const error = dialog.querySelector<HTMLElement>("[data-error]")!; error.textContent = this.error; error.hidden = !this.error;
		const scoped = this.watches.filter(w => !this.scope || chatsOf(w).has(this.scope));
		const history = this.view === "history";
		const shown = history ? scoped.filter(w => !active(w)).sort((a, b) => ended(b) - ended(a)) : scoped.filter(active).sort((a, b) => rank(a) - rank(b));
		for (const view of dialog.querySelectorAll<HTMLElement>("[data-view]")) view.setAttribute("aria-pressed", String(view.dataset.view === this.view));
		const count = scoped.filter(active).length;
		dialog.querySelector<HTMLElement>("[data-active-count]")!.textContent = count ? String(count) : "";
		dialog.querySelector<HTMLElement>("[data-scope]")!.hidden = !this.scope;
		const focused = document.activeElement as HTMLElement | null;
		const key = focused?.dataset?.key ?? (focused === dialog || focused === document.body ? this.focusKey : undefined);
		dialog.querySelector<HTMLElement>("[data-list]")!.innerHTML = shown.length ? shown.map(w => this.row(w)).join("") : history
			? `<div class="watch-empty"><h3>No finished watches yet</h3><p>Watches that trigger, expire or are cancelled are kept here, the last 100 of them.</p></div>`
			: `<div class="watch-empty"><h3>Nothing is being watched here</h3><p>Follow jobs and delegated work while you’re away: add a watch below, or ask an agent to follow a job. Pausing or cancelling a watch leaves the job running.</p></div>`;
		for (const control of dialog.querySelectorAll<HTMLButtonElement | HTMLInputElement | HTMLSelectElement>("form button,form input,form select,[data-watch-action]")) control.disabled = !this.online || !this.enabled || !!this.pending;
		// Pause and Resume share a key, so the keyboard stays on the control it used.
		const target = key ? dialog.querySelector<HTMLButtonElement>(`[data-key="${CSS.escape(key)}"]`) : null;
		if (target && !target.disabled) target.focus();
		this.focusKey = target?.disabled ? key : undefined;
	}
	private row(w: WatchSummary): string {
		const sessions = this.sessions();
		const target = w.spec.sessionId ? sessions.find(s => s.sessionId === w.spec.sessionId) : undefined;
		const sinkId = w.sink.startsWith("session:") ? w.sink.slice(8) : undefined;
		const sink = sinkId ? sessions.find(s => s.sessionId === sinkId)?.title ?? sinkId.slice(0, 8) : "Your notification service";
		const job = w.spec.jobId ?? w.spec.jobName;
		const title = w.label || target?.title || (w.kind === "slurm_job" ? `Job ${job}` : w.kind === "session" ? `Chat ${w.spec.sessionId?.slice(0, 8) ?? ""}` : w.spec.command ?? "Codex thread");
		const live = active(w), open = this.expanded.has(w.watchId), id = esc(w.watchId), tone = watchTone(w);
		// An estimate more than a minute stale says nothing about when it will start.
		const starts = live && w.startsAt && w.startsAt > Date.now() - 60_000 ? w.startsAt : undefined;
		const meta = [w.host ?? target?.host ?? "Hub", w.kind === "slurm_job" ? `job ${job}` : KINDS[w.kind], starts ? `starts ${when(starts)}` : "", live ? (w.lastCheckedAt ? `checked ${ago(w.lastCheckedAt)}` : "not checked yet") : ago(ended(w))].filter(Boolean).join(" · ");
		const colour = retrying(w) ? " warn" : w.status !== "fired" ? "" : tone === "failed" ? " bad" : tone === "unread" ? " good" : "";
		const facts: [string, string][] = [[sinkId ? "Continues" : "Notifies", sink]];
		if (starts) facts.push(["Expected start", `${when(starts)}, ${starts > Date.now() ? `in ${span(starts - Date.now())}` : "any moment"}`]);
		facts.push(["Checks", `every ${every(w.intervalSeconds)}${w.lastCheckedAt ? `, last at ${clock(w.lastCheckedAt)}` : ""}`]);
		if (live) facts.push(["Expires", w.expiresAt > Date.now() ? `in ${span(w.expiresAt - Date.now())}` : "now"]);
		facts.push(["Watch ID", w.watchId]);
		// The conversation this watch is about, else the one it reports to, else the one that asked.
		const chat = [w.kind === "session" ? w.spec.sessionId : sinkId, w.sessionId].find(candidate => candidate && sessions.some(s => s.sessionId === candidate));
		return `<article class="watch-row${open ? " open" : ""}" data-watch-id="${id}" data-state="${esc(w.status ?? "active")}">
    <button type="button" class="watch-row-head" data-toggle="${id}" data-key="${id}:row" aria-expanded="${open}" aria-controls="watch-body-${id}"><span class="status-dot status-${tone}"></span><span class="watch-copy"><span class="watch-line"><span class="watch-title">${esc(title)}</span><span class="watch-state${colour}">${esc(watchLabel(w))}</span></span><span class="watch-meta">${esc(meta)}</span></span><span class="watch-chevron" aria-hidden="true"></span></button>
    <div class="watch-body" id="watch-body-${id}"${open ? "" : " hidden"}>
     ${w.lastResult ? `<p class="watch-result">${esc(w.lastResult)}</p>` : ""}${w.lastError ? `<p class="watch-error">${esc(w.lastError)}</p>` : ""}
     <dl class="watch-facts">${facts.map(([name, value]) => `<dt>${name}</dt><dd>${esc(value)}</dd>`).join("")}</dl>${w.spec.command ? `<pre>${esc(w.spec.command)}</pre>` : ""}
     <div class="watch-actions">${chat ? `<button type="button" data-open-session="${esc(chat)}" data-key="${id}:open">Open chat</button>` : ""}${live ? `<button type="button" data-id="${id}" data-key="${id}:pause" data-watch-action="${w.status === "paused" ? "resume" : "pause"}">${w.status === "paused" ? "Resume" : "Pause"}</button><button type="button" data-id="${id}" data-key="${id}:cancel" data-watch-action="cancel">Cancel watch</button>` : ""}</div>
    </div></article>`;
	}
}
