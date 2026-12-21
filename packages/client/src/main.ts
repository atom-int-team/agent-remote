/**
 * App shell.
 *
 * Two screens: a session list and a session. Mobile-first throughout — large
 * tap targets, a sticky composer above the keyboard, safe-area insets, and a
 * connection banner that tells the truth rather than pretending everything is
 * fine while the socket is dead.
 */

import "./styles.css";
import { icon } from "./render/icons.js";
import { copyButton, copyContent } from "./clipboard.js";
import { contextRingMarkup, bindContextRing, paintCacheNotice, paintContextRing } from "./context-ring.js";
import { HostSetupDialog } from "./host-setup.js";
import { WatchesDialog } from "./watches.js";
import { PiAccountsDialog } from "./pi-accounts.js";
import { NotificationsDialog } from "./notifications.js";
import type { SshTarget } from "./transport.js";
import { showPairing } from "./pairing.js";
import { agentLabel, dateGroup, filterSessions, matchesConversation } from "./navigation.js";
import { fitSidebarWidth, installSidebarResize, installInspectorResize, WIDE_LAYOUT } from "./sidebar.js";
import { FollowBottom } from "./follow-bottom.js";
import { bindFileSession, closeFileSheet, closeFileViewer, configureFiles, handleFileClick, hydrateFiles } from "./files.js";
import {
	emptyHistoryPage,
	initialHistorySource,
	continuationSource,
	historyCanContinue,
	isCurrentRequest,
	mergeHistoryThreads,
	prependHistoryEntries,
	type HistoryPageState,
	type HistoryPreviewState,
} from "./codex-history.js";
import { Transcript, type StepsItem, type ToolItem } from "./render/transcript.js";
import { visibleForest } from "./render/forest.js";
import { hasLiveWork, sessionStateLabel, toolInput, TranscriptView } from "./render/view.js";
import { connectionStatus, connectionIndicator, cableIcon, recentConnectionEvents, sessionEndStatus } from "./render/session-status.js";
import { type CodexThread, type ConnectionState, type HostStatus, type ModelInfo, type ReasoningLevel, type ServerMessage, type SessionSummary, Transport } from "./transport.js";
import { applyNativeEvent, nativeReadOnlyReason, renderNativeDetails, renderNativePanel } from "./native.js";
import { Outbox } from "./outbox.js";

const TOKEN_KEY = "agent-remote.token";
const LAST_SESSION_KEY = "agent-remote.lastSession";
const NEW_SESSION_AGENT_KEY = "agent-remote.newSessionAgent";
const SIDEBAR_KEY = "agent-remote.sidebarCollapsed";
const COLLAPSED_SECTIONS_KEY = "agent-remote.collapsedSections";
const READ_SESSIONS_KEY = "agent-remote.readSessions";
const NEW_SESSION_HOST_KEY = "agent-remote.newSessionHost";
const NEW_SESSION_TARGET_KEY = "agent-remote.newSessionTarget";
const EXPANDED_TREES_KEY = "agent-remote.expandedSessionTrees";

type ScreenKind = "sessions" | "codex" | "history" | "session";
/**
 * Which list the list region is showing.
 *
 * Split out from `screen` because the two stopped being the same question.
 * With both regions mounted at once, a desktop can be looking at a session
 * (`screen === "session"`) while the sessions list beside it still has to
 * repaint on every roster push — which the old single-screen check made
 * impossible to express.
 */
type Section = "sessions" | "codex";

interface SessionHistoryState {
	before?: number;
	hasOlder: boolean;
	loading: boolean;
	requestId?: string;
	error?: string;
	/** That request went out on a live socket, and is lost if the socket is. */
	sent?: boolean;
}

interface App {
	sshTargets: SshTarget[];
	sshAgentHosts: Array<{ host: string; agent: string }>;
	hostSetupEnabled: boolean;
	hostSetup?: HostSetupDialog;
	piAccounts?: PiAccountsDialog;
	watches?: WatchesDialog;
	notifications?: NotificationsDialog;
	newSessionTarget?: string;
	transport: Transport;
	hosts: string[];
	historyHosts: string[];
	/** host → the agent whose history this tab lists, from `authed`. */
	historyAgents: Record<string, string>;
	historySources: Array<{ host: string; agent: string }>;
	hostAgents: Record<string, string[]>;
	defaultAgents: Record<string, string>;
	newSessionAgent?: string;
	query: string;
	agentFilter: string;
	hostFilter: string;
	creating: boolean;
	hostRosterReady: boolean;
	collapsedSections: Set<string>;
	/** Link state per host, for the tunnels panel. Pushed with the roster. */
	hostStatuses: HostStatus[];
	hostStatusesCurrent?: boolean;
	hostClock?: number;
	/** The host a new session would start on. Remembered across reloads. */
	newSessionHost?: string;
	sessions: SessionSummary[];
	recentsDirty?: boolean;
	/** Newest completed-turn cursor this browser has opened, by session. */
	readSessions: Map<string, number>;
	/** Parent rows the user has explicitly expanded; trees start collapsed. */
	expandedSessionTrees: Set<string>;
	current?: string;
	screen: ScreenKind;
	/** Which list is in the list region, independent of what detail shows. */
	section: Section;
	/**
	 * A session named by the URL that has not arrived in the roster yet.
	 *
	 * A reload lands with `#/s/<id>` before the socket has authenticated, so
	 * there is nothing to open. Held here and consumed by the first roster that
	 * contains it.
	 */
	pendingSession?: string;
	/**
	 * The tool call showing in the inspector, if any.
	 *
	 * Held by id rather than by value: a call is often still streaming while it
	 * is on screen, so the panel is re-read from the transcript on every
	 * repaint rather than from a copy taken when it was opened.
	 */
	inspect?: { sessionId: string; toolId: string };
	/**
	 * Which tool cards are open, per session.
	 *
	 * Handed to `TranscriptView` by reference, so it survives leaving the
	 * session and coming back. Keyed by session id because expansion is about
	 * one conversation, and item ids are only unique within one.
	 */
	expandedBySession: Map<string, Set<string>>;
	backTo: "sessions" | "codex";
	historyPages: Map<string, HistoryPageState>;
	historyPreview?: HistoryPreviewState;
	inlineHistory?: HistoryPreviewState;
	/** The bounded hub-log window currently visible for an open session. */
	sessionHistory?: SessionHistoryState;
	/** Lazy historical reasoning reads, correlated back to their placeholder. */
	thinkingRequests: Map<string, { seq: number; index: number }>;
	/** Lazy historical turn-step reads, correlated back to their stable group. */
	stepRequests: Map<string, { from: number; through: number; itemId: string; toolCallId?: string }>;
	/** The equivalent reads for a Codex rollout prefix. */
	codexStepRequests: Map<string, { host: string; threadId: string; from: number; through: number; itemId: string }>;
	historyRequestCounter: number;
	adoptRequestId?: string;
	/** Resume progress survives roster updates and navigation between sessions. */
	resumeAttempts: Map<string, { afterSeq: number; error?: string; recheck?: boolean }>;
	/**
	 * Prompts sent but not yet acknowledged by the hub. Persisted — see
	 * outbox.js for why a suspended phone loses these otherwise.
	 */
	outbox: Outbox;
	historyScrollHeight?: number;
	connection: ConnectionState;
	transcript: Transcript;
	view?: TranscriptView;
	/**
	 * Whether the transcript is still following the newest output.
	 *
	 * Owns the scroll position of the mounted `#transcript`, so it is replaced
	 * whenever that element is — see `FollowBottom` for why this is a mode the
	 * reader leaves and rejoins rather than a distance measured per redraw.
	 */
	follow?: FollowBottom;
	/** Seq the hub is replaying up to; drawing is held until we reach it. */
	replayUntil?: number;
	/** Hub-authoritative turn state, applied only after replay reaches its tail. */
	replayBusy?: boolean;
	/** Pending paint: a rAF handle, the replay hold timer, and a sticky force. */
	frame?: number;
	replayTimer?: number;
	pendingForce: boolean;
	/** The one-second tick that moves the elapsed clock. See `armClock`. */
	clock?: number;
	/** The open session's model picker: what the hub last told us, and its state. */
	models?: ModelInfo;
	modelCache: Map<string, ModelInfo>;
	modelRequestId?: string;
	modelsLoading?: boolean;
	sheet?: "model" | "reasoning";
	/** Highest seq received, shown by the ?debug=1 meter. Diagnostics only. */
	debugSeq?: number;
	/**
	 * The turn in flight, timed on THIS device's clock.
	 *
	 * The hub times its own stages (turn-timings.ts) but cannot see the leg that
	 * matters most here — a phone whose socket died while it was suspended looks
	 * identical, from the hub, to a phone that never sent anything. Timing the
	 * prompt against its own `prompt_accepted` is the only measurement that
	 * covers it, and it has to be taken here because the two clocks differ.
	 *
	 * `ack` is not purely network: the hub answers only once the child has the
	 * prompt, so a cold allocation lands in this number too. `first` is what the
	 * user experiences as the wait.
	 */
	turn?: { sentAt: number; ackMs?: number; firstMs?: number };
	/** The model a switch is in flight for, so a refusal lands in the sheet. */
	modelPending?: string;
	/** The reasoning level being applied through the same picker. */
	reasoningPending?: ReasoningLevel | "default";
}

const root = document.getElementById("app") as HTMLElement;

/**
 * Agent events that put something on the screen. Mirrors VISIBLE_EVENTS in the
 * hub's turn-timings.ts — the two have to agree, or the phone's "first" and the
 * hub's "first" would be measuring different moments and could not be compared.
 */
const VISIBLE_EVENTS = new Set(["message_start", "message_update", "message_end", "tool_execution_start"]);

function isVisibleEvent(event: unknown): boolean {
	const type = (event as { type?: string } | null)?.type;
	return typeof type === "string" && VISIBLE_EVENTS.has(type);
}

/** `1.4s`, `840ms` — matches the hub's formatting so the two can be read together. */
function humanMs(ms: number): string {
	return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`;
}

function readToken(): string | undefined {
	// A QR scan lands here with #token=… — consume it and scrub the URL so the
	// token is not left sitting in history or a screenshot.
	const hash = new URLSearchParams(location.hash.replace(/^#/, ""));
	const fromHash = hash.get("token");
	if (fromHash) {
		localStorage.setItem(TOKEN_KEY, fromHash);
		history.replaceState(null, "", location.pathname + location.search);
		armInstall(fromHash);
		return fromHash;
	}
	const stored = localStorage.getItem(TOKEN_KEY) ?? undefined;
	if (stored) armInstall(stored);
	return stored;
}

/**
 * Make "Add to Home Screen" install an app that is already paired.
 *
 * The token arrives in the fragment, and a manifest's start_url cannot inherit
 * one — so the installed app would open at "/" with no token. Worse, on iOS a
 * home-screen web app has its own storage jar and cannot see the copy this
 * browser just saved. Both together mean the icon lands on the pairing screen
 * every time, and the token is the one thing nobody wants to retype on a phone.
 *
 * Pointing the manifest link at a URL carrying the token makes the hub answer
 * with a start_url that carries it too, so the installed app pairs itself on
 * first launch. Safari re-reads the manifest when the user taps Add to Home
 * Screen, which is why rewriting it now works at all.
 */
function armInstall(token: string): void {
	try {
		const link = document.querySelector<HTMLLinkElement>('link[rel="manifest"]');
		if (!link) return;
		link.href = `/manifest.webmanifest?token=${encodeURIComponent(token)}`;
	} catch {
		// A missing or immutable link element is not worth failing pairing over.
	}
}

function start(): void {
	const token = readToken();
	if (!token) {
		renderPairing();
		return;
	}
	// The same credential the socket uses. `/file` takes it in a header rather
	// than a query string, for the reasons ws-client.ts already argues.
	configureFiles(token);

	const app: App = {
		sshTargets: [],
		sshAgentHosts: [],
		hostSetupEnabled: false,
		newSessionTarget: localStorage.getItem(NEW_SESSION_TARGET_KEY) ?? undefined,
		transport: new Transport(token, {
			onMessage: (msg) => onMessage(app, msg),
			onConnectionState: (state, detail) => onConnectionState(app, state, detail),
			onResume: () => { flushOutbox(app); requestModels(app); },
		}),
		hosts: [],
		historyHosts: [],
		historyAgents: {},
		historySources: [],
		hostAgents: {},
		defaultAgents: {},
		newSessionAgent: localStorage.getItem(NEW_SESSION_AGENT_KEY) ?? undefined,
		query: "",
		agentFilter: "",
		hostFilter: "",
		creating: false,
		hostRosterReady: false,
		collapsedSections: localStorage.getItem(COLLAPSED_SECTIONS_KEY) === null ? new Set(["hosts"]) : storedStringSet(COLLAPSED_SECTIONS_KEY),
		hostStatuses: [],
		newSessionHost: localStorage.getItem(NEW_SESSION_HOST_KEY) ?? undefined,
		sessions: [],
		readSessions: storedNumberMap(READ_SESSIONS_KEY),
		expandedSessionTrees: storedStringSet(EXPANDED_TREES_KEY),
		screen: "sessions",
		section: "sessions",
		expandedBySession: new Map(),
		backTo: "sessions",
		historyPages: new Map(),
		historyRequestCounter: 0,
		resumeAttempts: new Map(),
		thinkingRequests: new Map(),
		stepRequests: new Map(),
		codexStepRequests: new Map(),
		outbox: new Outbox(),
		connection: "connecting",
		modelCache: new Map(),
		transcript: new Transcript(),
		pendingForce: false,
	};

	app.piAccounts = new PiAccountsDialog(app.transport, () => { paintHosts(app); paintComposerControls(app); });
	app.watches = new WatchesDialog(
		app.transport,
		() => app.sessions,
		// A job is asked about over ssh, which a local runner has no part in.
		() => (app.hostStatuses.length ? app.hostStatuses.filter((host) => host.runner !== "local").map((host) => host.name) : app.hosts),
		() => app.current,
		(id) => openSession(app, id),
		() => paintWatchMarkers(app),
	);
	app.hostSetup = new HostSetupDialog(app.transport, alias => {
		const runner = app.sshAgentHosts[0];
		if (!runner) return;
		app.newSessionAgent = runner.agent;
		app.newSessionHost = runner.host;
		app.newSessionTarget = alias;
		rememberNewSession(app);
		renderList(app);
	});
	renderShell(app);
	installCrashReporter(app);
	app.transport.connect();

	// A locked phone suspends the socket without closing it. Reconnect the
	// instant the app is looked at again rather than waiting out a backoff.
	document.addEventListener("visibilitychange", () => {
		paintTunnels(app);
		if (document.visibilityState !== "visible" || app.connection === "unauthorized") return;
		if (app.current) markSessionRead(app, app.current);
		app.transport.reconnectNow();
	});
	window.addEventListener("online", () => {
		if (app.connection !== "unauthorized") app.transport.reconnectNow();
	});

	if ("serviceWorker" in navigator) {
		navigator.serviceWorker.register("/sw.js").catch(() => {
			// Offline shell caching is a nicety; the app works without it.
		});
	}
}

/**
 * Put a JS error on the screen, because on a phone there is nowhere else.
 *
 * A thrown exception in the paint path leaves the app looking hung: the socket
 * is fine, the hub has the answer, and the transcript simply stops growing —
 * which is indistinguishable from a message that never arrived. Debugging that
 * needs a console, and a PWA on a phone has none.
 *
 * The overlay is silent until something actually throws. `?debug=1` also shows
 * the connection state and the highest sequence number received, which is what
 * separates "the app crashed" from "the socket stopped delivering".
 */
function installCrashReporter(app: App): void {
	const show = (title: string, detail: string): void => {
		let box = document.getElementById("crash");
		if (!box) {
			box = document.createElement("div");
			box.id = "crash";
			box.addEventListener("click", () => box?.remove());
			document.body.appendChild(box);
		}
		// Newest last, capped: a crash inside the paint path repeats on every
		// frame, and an unbounded log would push the first (real) one off screen.
		const line = document.createElement("div");
		line.className = "crash-line";
		line.textContent = `${title}: ${detail}`;
		if (box.childElementCount < 6) box.appendChild(line);
	};

	window.addEventListener("error", (ev) => {
		const err = ev.error as Error | undefined;
		// "Script error." with no filename and no Error object is the browser's
		// OPAQUE signature — it is what you get when the engine declines to
		// describe an error at all. iOS raises one while snapshotting the page
		// for "Add to Home Screen", and it reached the user as a red crash bar
		// reading `Error: Script error. @ :0`: alarming, and impossible to act
		// on from either end.
		//
		// Suppressed narrowly, not blanket-ignored. A real same-origin fault
		// always carries a filename or an Error, so anything with either still
		// shows. The console keeps the record for a connected inspector.
		if (!err && !ev.filename && ev.message === "Script error.") {
			console.warn("[crash] opaque cross-origin error suppressed", ev);
			return;
		}
		show("Error", `${ev.message} @ ${ev.filename?.split("/").pop() ?? "?"}:${ev.lineno}\n${err?.stack ?? ""}`.slice(0, 600));
	});
	window.addEventListener("unhandledrejection", (ev) => {
		const reason = ev.reason as Error | undefined;
		show("Unhandled rejection", String(reason?.stack ?? reason ?? "").slice(0, 600));
	});

	if (!new URLSearchParams(location.search).has("debug")) return;
	const meter = document.createElement("div");
	meter.id = "debug-meter";
	document.body.appendChild(meter);
	setInterval(() => {
		const id = app.current;
		const t = app.transport;
		// Every number that distinguishes the remaining causes, in one line:
		// no frames at all (socket), frames but no events (fan-out), events
		// dropped as replay overlap (cursor ahead), or events applied but the
		// screen not following (render).
		meter.textContent = [
			app.connection,
			`rx ${[...t.seen.entries()].map(([k, n]) => `${k.slice(0, 4)}:${n}`).join(" ")}`,
			`drop ${t.dropped}`,
			`cur ${id ? t.cursorFor(id) : "-"}`,
			`att ${t.attachedTo ? t.attachedTo.slice(0, 4) : "none"}${t.attachedTo === id ? "" : "≠view"}`,
			`seq ${app.debugSeq ?? 0}`,
			`items ${app.transcript.items.length}`,
			// Anything here is a prompt the hub has not acknowledged. Nonzero for
			// more than a moment means the socket is not carrying what it claims.
			`out ${app.outbox.size}`,
			// The last turn, on this device's clock: how long the hub took to own
			// the prompt, and how long until anything came back.
			app.turn
				? `turn ack ${app.turn.ackMs === undefined ? "…" : humanMs(app.turn.ackMs)}/first ${
						app.turn.firstMs === undefined ? "…" : humanMs(app.turn.firstMs)
					}`
				: "turn -",
		].join(" · ");
	}, 500);
}

// ── screens ───────────────────────────────────────────────────────────────────

let disposePairing: (() => void) | undefined;

function renderPairing(error = ""): void {
	disposePairing?.();
	disposePairing = showPairing(root, (token) => {
		localStorage.setItem(TOKEN_KEY, token);
		location.reload();
	}, error);
}

function sidebarButton(): string {
	return `<button class="icon sidebar-toggle" type="button" data-toggle-sidebar aria-label="Toggle sidebar" aria-controls="list-region" aria-keyshortcuts="Control+B Meta+B" title="Toggle sidebar (Ctrl+B / ⌘B)">${icon("sidebar")}</button>`;
}

function sectionChevron(): string {
	return '<svg class="section-chevron" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 4 4 4-4 4"/></svg>';
}

function sectionToggle(app: App, key: string, label: string, controls: string): string {
	return `<button class="section-toggle" type="button" data-collapse="${key}" aria-expanded="${!app.collapsedSections.has(key)}" aria-controls="${controls}">${sectionChevron()}<span>${label}</span></button>`;
}

/** Date wrappers keep entire session trees together when a date is collapsed. */
function dateSection(app: App, scope: "recent" | "history", day: string): string {
	const key = `${scope}:${day}`;
	const id = `${scope}-${day.toLowerCase()}-rows`;
	return `<section class="date-group"><h2 class="date-heading">${sectionToggle(app, key, day, id)}</h2><div class="date-rows" id="${id}"${app.collapsedSections.has(key) ? " hidden" : ""}>`;
}

function setSectionCollapsed(app: App, key: string, collapsed: boolean): void {
	if (collapsed) app.collapsedSections.add(key);
	else app.collapsedSections.delete(key);
	storeStringSet(COLLAPSED_SECTIONS_KEY, app.collapsedSections);
	// Toggle existing nodes so focus and the open conversation stay in place.
	for (const button of root.querySelectorAll<HTMLElement>("[data-collapse]")) {
		if (button.dataset.collapse !== key) continue;
		button.setAttribute("aria-expanded", String(!collapsed));
		for (const id of (button.getAttribute("aria-controls") ?? "").split(" ")) {
			const content = document.getElementById(id);
			if (content) content.hidden = collapsed;
		}
	}
	if (key === "recents" && !collapsed && app.recentsDirty) paintList(app);
}

function updateSidebar(app: App): void {
	fitSidebarWidth();
	const visible = WIDE_LAYOUT.matches
		? document.documentElement.dataset.sidebar !== "collapsed"
		: document.documentElement.dataset.drawer === "open";
	const sidebar = document.getElementById("list-region");
	if (sidebar) sidebar.inert = !visible;
	const detail = document.getElementById("detail-region");
	if (detail) detail.inert = !WIDE_LAYOUT.matches && visible;
	const backdrop = document.getElementById("sidebar-backdrop") as HTMLButtonElement | null;
	if (backdrop) backdrop.hidden = WIDE_LAYOUT.matches || !visible;
	for (const button of root.querySelectorAll("[data-toggle-sidebar]")) button.setAttribute("aria-expanded", String(visible));
	if (visible && app.recentsDirty) paintList(app);
}

function toggleSidebar(app: App, force?: boolean, preserveFocus = false): void {
	closeSessionMenu();
	const focused = document.activeElement as HTMLElement | null;
	const doc = document.documentElement;
	if (WIDE_LAYOUT.matches) {
		const open = force ?? doc.dataset.sidebar === "collapsed";
		doc.dataset.sidebar = open ? "expanded" : "collapsed";
		localStorage.setItem(SIDEBAR_KEY, String(!open));
	} else {
		const open = force ?? doc.dataset.drawer !== "open";
		doc.dataset.drawer = open ? "open" : "closed";
	}
	updateSidebar(app);
	if (preserveFocus && focused?.isConnected && !focused.closest("[inert]") && focused.getClientRects().length) {
		focused.focus({ preventScroll: true });
		return;
	}
	const target = document.querySelector<HTMLElement>(
		(!WIDE_LAYOUT.matches && doc.dataset.drawer === "open") || (WIDE_LAYOUT.matches && doc.dataset.sidebar !== "collapsed")
			? "#list-region [data-toggle-sidebar]" : "#detail-region [data-toggle-sidebar]",
	);
	target?.focus({ preventScroll: true });
}

function renderShell(app: App): void {
	document.documentElement.dataset.sidebar = localStorage.getItem(SIDEBAR_KEY) === "true" ? "collapsed" : "expanded";
	root.innerHTML = `
		<div id="clipboard-status" class="clipboard-status" role="status"></div>
		<div class="banner" id="banner" hidden></div>
		<div class="shell" id="shell">
			<button id="sidebar-backdrop" class="sidebar-backdrop" type="button" aria-label="Close sidebar" hidden></button>
			<aside class="region region-list" id="list-region" aria-label="Conversations">
				<header class="sidebar-brand"><span>Agent Remote</span><div class="sidebar-actions"><button class="icon sidebar-search" id="search-chats" type="button" aria-label="Search history" aria-keyshortcuts="Control+K Meta+K" title="Search history (Ctrl+K / ⌘K)">${icon("search")}</button>${sidebarButton()}</div></header>
				<nav class="sidebar-nav" aria-label="Navigation">
					<button class="nav-item" id="new" type="button">${icon("plus")}<span>New chat</span></button>
				</nav>
				<div class="list-controls" id="list-controls">
					<div class="recents-heading">${sectionToggle(app, "recents", "Recents", "recent-filter list")}<button class="filter-pick" id="recent-filter" type="button" aria-haspopup="dialog" aria-label="Filter conversations" title="Filter conversations"${app.collapsedSections.has("recents") ? " hidden" : ""}>${icon("filter")}</button></div>
				</div>
				<div class="list" id="list"${app.collapsedSections.has("recents") ? " hidden" : ""}></div>
				<footer class="sidebar-footer">
					<button class="nav-item" id="hosts-nav" type="button" aria-haspopup="dialog" aria-expanded="false">${icon("hosts")}<span>Hosts</span><span class="hosts-count" id="hosts-count"></span></button>
					<button class="nav-item" id="watches-nav" type="button">${icon("watches")}<span>Watches</span><span id="watch-count" hidden></span></button>
					<button class="nav-item" id="settings" type="button">${icon("settings")}<span>Settings</span></button>
				</footer>
			</aside>
			<div id="sidebar-resize" class="sidebar-resize" role="separator" tabindex="0" aria-label="Resize sidebar" aria-orientation="vertical" aria-controls="list-region" aria-valuemin="220" aria-valuemax="600" aria-valuenow="288" title="Drag to resize sidebar. Double-click to reset."></div>
			<section class="region region-detail" id="detail-region"></section>
			<div id="inspector-resize" class="inspector-resize" role="separator" tabindex="0" aria-label="Resize tool panel" aria-orientation="vertical" aria-controls="inspector-region" aria-valuemin="320" aria-valuemax="900" aria-valuenow="380" title="Drag to resize tool panel. Double-click to reset."></div>
			<aside class="region region-inspector" id="inspector-region" aria-label="Tool call"></aside>
		</div>`;
	installSidebarResize();
	installInspectorResize();
	// Typesetting the initial TeX can grow the newest reply after its paint.
	document.addEventListener("ar-math-ready", () => app.follow?.pin());
	document.getElementById("list")?.addEventListener("click", event => {
		const button = (event.target as HTMLElement).closest<HTMLButtonElement>("button");
		if (!button) return;
		const { id, tree, sessionMenu } = button.dataset;
		if (id) openSession(app, id);
		else if (sessionMenu) openSessionMenu(app, button, sessionMenu);
		else if (tree) {
			if (!app.expandedSessionTrees.delete(tree)) app.expandedSessionTrees.add(tree);
			storeStringSet(EXPANDED_TREES_KEY, app.expandedSessionTrees);
			paintList(app);
		}
	});
	root.addEventListener("click", (event) => {
		const copy = (event.target as HTMLElement).closest<HTMLButtonElement>("button[data-copy]");
		if (copy) {
			const text = contentToCopy(app, copy);
			if (typeof text === "string") void copyContent(copy, text, document.getElementById("clipboard-status")!);
			return;
		}
		const section = (event.target as HTMLElement).closest<HTMLElement>("[data-collapse]");
		if (section?.dataset.collapse) {
			closeSessionMenu();
			setSectionCollapsed(app, section.dataset.collapse, !app.collapsedSections.has(section.dataset.collapse));
		}
		const target = (event.target as HTMLElement).closest<HTMLElement>("[data-toggle-sidebar], #sidebar-backdrop");
		if (target) toggleSidebar(app, target.id === "sidebar-backdrop" ? false : undefined);
	});
	document.getElementById("hosts-nav")?.addEventListener("click", () => openHostsSheet(app));
	document.getElementById("new")?.addEventListener("click", () => renderList(app));
	document.getElementById("watches-nav")?.addEventListener("click", () => app.watches?.open());
	document.getElementById("settings")?.addEventListener("click", (event) => {
		const { menu, close } = openAnchoredMenu(event.currentTarget as HTMLElement, "Settings", `
			<button type="button" role="menuitem" id="notifications-open">${icon("bell")}<span>Notifications</span></button>
			<button type="button" role="menuitem" id="pi-accounts">${icon("account")}<span>Pi accounts</span></button>
			<div class="menu-separator" role="separator"></div>
			<button class="danger" type="button" role="menuitem" id="logout">${icon("sign-out")}<span>Forget pairing token</span></button>`, "start", "settings-menu");
		menu.querySelector("#notifications-open")?.addEventListener("click", () => { close(); (app.notifications ??= new NotificationsDialog()).open(); });
		menu.querySelector("#pi-accounts")?.addEventListener("click", () => { close(); app.piAccounts?.open(); });
		menu.querySelector("#logout")?.addEventListener("click", () => {
			close();
			if (!confirm("Forget the pairing token on this device?")) return;
			localStorage.removeItem(TOKEN_KEY);
			location.reload();
		});
		armMenuDismissal(menu, close);
	});
	document.getElementById("recent-filter")?.addEventListener("click", (event) => openFilterMenu(app, event.currentTarget as HTMLElement));
	const openSearch = (): void => {
		if (app.screen !== "codex") renderCodex(app);
		else setPane(app);
		document.getElementById("history-search")?.focus();
	};
	document.getElementById("search-chats")?.addEventListener("click", openSearch);
	WIDE_LAYOUT.addEventListener("change", () => {
		document.documentElement.dataset.drawer = "closed";
		updateSidebar(app);
	});
	const syncViewport = () => {
		const viewport = window.visualViewport;
		if (viewport && viewport.scale === 1 && PHONE_COMPOSER.matches) {
			document.documentElement.style.setProperty("--conversation-viewport", `${viewport.height}px`);
			document.documentElement.style.setProperty("--conversation-top", `${viewport.offsetTop}px`);
		} else {
			document.documentElement.style.removeProperty("--conversation-viewport");
			document.documentElement.style.removeProperty("--conversation-top");
		}
		const picker = document.getElementById("picker-sheet");
		if (picker && app.sheet) positionSheet(picker, app.sheet);
	};
	syncViewport();
	window.addEventListener("resize", syncViewport);
	PHONE_COMPOSER.addEventListener("change", () => updateControls(app));
	window.visualViewport?.addEventListener("resize", syncViewport);
	window.visualViewport?.addEventListener("scroll", syncViewport);
	window.addEventListener("popstate", () => applyRoute(app, location.hash));
	window.addEventListener("keydown", (ev) => {
		if ((ev.ctrlKey || ev.metaKey) && !ev.altKey && !ev.shiftKey && !ev.isComposing && ev.key.toLowerCase() === "b") {
			ev.preventDefault();
			if (!ev.repeat) toggleSidebar(app, undefined, true);
			return;
		}
		if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === "k") {
			ev.preventDefault();
			openSearch();
		}
		if (ev.key === "Escape" && app.sheet) {
			closeSheet(app);
			return;
		}
		if (ev.key === "Escape" && !closeOpenMenu) {
			if (document.documentElement.dataset.drawer === "open") toggleSidebar(app, false);
			else if (app.inspect) closeInspector(app);
		}
		if (ev.key === "Tab" && !WIDE_LAYOUT.matches && document.documentElement.dataset.drawer === "open") {
			const items = [...document.querySelectorAll<HTMLElement>('#list-region button, #list-region input, #list-region select, #list-region summary')]
				.filter((el) => el.getClientRects().length && !el.matches(":disabled"));
			const first = items[0], last = items.at(-1);
			if (ev.shiftKey && document.activeElement === first) { ev.preventDefault(); last?.focus(); }
			else if (!ev.shiftKey && document.activeElement === last) { ev.preventDefault(); first?.focus(); }
		}
	});
	applyRoute(app, location.hash);
}

/**
 * The sidebar's agent and host filters, as one control.
 *
 * They used to be two `<select>`s on a row of their own under the Recents
 * heading — the width of the column each, permanently occupying a line above
 * the conversations to say "All agents / All hosts", which is the state they
 * are in almost always. The list is the thing the sidebar is for, so the
 * filters became a control on the heading itself and give their line back.
 *
 * The cost of hiding them is that the filter is no longer self-evident, which
 * matters far more when one IS set: a list quietly missing half its
 * conversations is the kind of thing a user debugs for a while. So the button
 * shows it — accented, and captioned with what it is filtered to — and the
 * menu leads with the way back out.
 */
function openFilterMenu(app: App, anchor: HTMLElement): void {
	type Kind = "agent" | "host";
	const { menu, close } = openAnchoredMenu(anchor, "Filter chats", "", "end", "filter-menu", "dialog");
	let choosing: Kind | undefined;
	const apply = (): void => {
		paintSectionList(app);
		if (app.screen === "codex") requestVisibleHistory(app);
	};
	const showFields = (focus: Kind = "agent"): void => {
		choosing = undefined;
		const field = (kind: Kind, value: string): string => `<button class="filter-field" type="button" data-recent-filter="${kind}" aria-label="Filter by ${kind}: ${escapeAttr(value)}"><span class="filter-field-label">${kind === "agent" ? "Agent" : "Host"}</span><span class="filter-field-value">${escapeAttr(value)}</span>${sectionChevron()}</button>`;
		menu.innerHTML = `<div class="filter-menu-heading"><span>Filter chats</span><button type="button" data-reset-filters${!app.agentFilter && !app.hostFilter ? " disabled" : ""}>Reset</button></div>` +
			field("agent", app.agentFilter ? agentLabel(app.agentFilter) : "All agents") + field("host", app.hostFilter || "All hosts");
		for (const button of menu.querySelectorAll<HTMLButtonElement>("[data-recent-filter]")) {
			button.addEventListener("click", () => showOptions(button.dataset.recentFilter as Kind));
		}
		menu.querySelector("[data-reset-filters]")?.addEventListener("click", () => {
			app.agentFilter = app.hostFilter = "";
			apply();
			showFields();
		});
		menu.querySelector<HTMLElement>(`[data-recent-filter="${focus}"]`)?.focus({ preventScroll: true });
	};
	const showOptions = (kind: Kind): void => {
		choosing = kind;
		const values = kind === "agent" ? filterAgents(app) : filterHosts(app);
		const active = kind === "agent" ? app.agentFilter : app.hostFilter;
		const options: Array<readonly [string, string]> = [["", `All ${kind === "agent" ? "agents" : "hosts"}`], ...values.map(value => [value, kind === "agent" ? agentLabel(value) : value] as const)];
		menu.innerHTML = `<button type="button" class="filter-back" aria-label="Back to filters">${sectionChevron()}<span>${kind === "agent" ? "Agent" : "Host"}</span></button><div class="filter-options" role="group" aria-label="${kind === "agent" ? "Agent" : "Host"} options">${options.map(([value, label]) => `<button type="button" class="filter-option" data-filter-value="${escapeAttr(value)}" aria-pressed="${value === active}"><span>${escapeAttr(label)}</span>${value === active ? icon("check") : ""}</button>`).join("")}</div>`;
		menu.querySelector(".filter-back")?.addEventListener("click", () => showFields(kind));
		for (const button of menu.querySelectorAll<HTMLButtonElement>("[data-filter-value]")) {
			button.addEventListener("click", () => {
				if (kind === "agent") app.agentFilter = button.dataset.filterValue ?? "";
				else app.hostFilter = button.dataset.filterValue ?? "";
				apply();
				showFields(kind);
			});
		}
		const selected = menu.querySelector<HTMLElement>('[aria-pressed="true"]');
		selected?.focus({ preventScroll: true });
		selected?.scrollIntoView({ block: "nearest" });
	};
	menu.addEventListener("keydown", (event) => {
		if (!choosing) return;
		if (event.key === "Escape" || event.key === "ArrowLeft") {
			event.preventDefault();
			event.stopPropagation();
			showFields(choosing);
		} else if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
			event.preventDefault();
			const options = [...menu.querySelectorAll<HTMLElement>("[data-filter-value]")];
			const at = options.indexOf(document.activeElement as HTMLElement);
			const next = event.key === "Home" ? 0 : event.key === "End" ? options.length - 1 : (at + (event.key === "ArrowDown" ? 1 : -1) + options.length) % options.length;
			options[next]?.focus({ preventScroll: true });
			options[next]?.scrollIntoView({ block: "nearest" });
		}
	});
	showFields();
	armMenuDismissal(menu, close);
	menu.querySelector<HTMLElement>('[data-recent-filter="agent"]')?.focus({ preventScroll: true });
}

/** Every agent, and every host, this hub has shown us — the filters' vocabulary. */
function filterAgents(app: App): string[] {
	const agents = [...new Set([...Object.values(app.hostAgents).flat(), ...Object.values(app.historyAgents), ...app.historySources.map((source) => source.agent), ...app.sessions.flatMap((session) => session.agent ? [session.agent] : [])])].sort();
	if (app.agentFilter && !agents.includes(app.agentFilter)) agents.push(app.agentFilter);
	return agents;
}

function publicHostOf(app: App, host: string): string {
	return app.sessions.find(session => session.host === host && session.publicHost)?.publicHost ?? app.hostStatuses.find(status => status.name === host)?.publicHost ?? host;
}

function filterHosts(app: App): string[] {
	const known = new Set([...app.hosts, ...app.sshTargets.map(target => target.alias), ...app.historyHosts, ...app.historySources.map((source) => source.host), ...app.sessions.map((session) => session.publicHost ?? session.targetCluster ?? session.host)]);
	const hosts = [...new Set([...known].map(host => publicHostOf(app, host)))].sort();
	if (app.hostFilter && !hosts.includes(app.hostFilter)) hosts.push(app.hostFilter);
	return hosts;
}

function filterControls(prefix: string): string {
	return `<select id="${prefix}-agent" data-filter="agent" aria-label="Filter by agent"><option value="">All agents</option></select>
		<select id="${prefix}-host" data-filter="host" aria-label="Filter by host"><option value="">All hosts</option></select>`;
}

function wireFilters(app: App, region: HTMLElement): void {
	for (const select of region.querySelectorAll<HTMLSelectElement>("[data-filter]")) {
		select.addEventListener("change", () => {
			if (select.dataset.filter === "agent") app.agentFilter = select.value;
			else app.hostFilter = select.value;
			syncFilters(app);
			paintSectionList(app);
			if (app.screen === "codex") requestVisibleHistory(app);
		});
	}
}

function syncFilters(app: App): void {
	for (const select of root.querySelectorAll<HTMLSelectElement>("[data-filter]")) {
		const isAgent = select.dataset.filter === "agent";
		const values = isAgent ? filterAgents(app) : filterHosts(app);
		const value = isAgent ? app.agentFilter : app.hostFilter;
		const html = `<option value="">All ${isAgent ? "agents" : "hosts"}</option>` + values.map((key) => `<option value="${escapeAttr(key)}">${escapeAttr(isAgent ? agentLabel(key) : key)}</option>`).join("");
		if (select.innerHTML !== html) select.innerHTML = html;
		select.value = value;
	}
	// A filter nobody can see is a list that is quietly wrong. The button says
	// which one is on, in words, and stops being a plain icon while it is.
	const trigger = document.getElementById("recent-filter");
	if (trigger) {
		const on = [app.agentFilter ? agentLabel(app.agentFilter) : "", app.hostFilter].filter(Boolean);
		trigger.dataset.on = String(on.length > 0);
		const caption = trigger.querySelector(".filter-pick-value");
		if (on.length) {
			const text = on.join(" · ");
			if (caption) caption.textContent = text;
			else trigger.insertAdjacentHTML("beforeend", `<span class="filter-pick-value">${escapeAttr(text)}</span>`);
		} else caption?.remove();
		const label = on.length ? `Filtered to ${on.join(" and ")}. Change filter` : "Filter conversations";
		trigger.setAttribute("aria-label", label);
		trigger.setAttribute("title", label);
	}
	for (const input of root.querySelectorAll<HTMLInputElement>("#history-search")) {
		if (input.value !== app.query) input.value = app.query;
	}
}

// ── routing ───────────────────────────────────────────────────────────────────

/** The URL this app state should be at. */
function routeOf(app: App): string {
	if (app.screen === "session" && app.current) return `#/s/${app.current}`;
	if (app.screen === "history") return "#/history/preview";
	return app.section === "codex" ? "#/history" : "#/sessions";
}

/**
 * True while a navigation is being driven BY the URL rather than by the user.
 *
 * Restoring `#/s/<id>` for a session that no longer exists falls back to the
 * list. Pushing `#/sessions` on top of the entry that back just arrived at
 * would make back a loop with no way out, so a correction replaces the entry
 * it is correcting instead of stacking on it.
 */
let followingRoute = false;

/**
 * Put the URL where the app now is, without ever fighting the back button.
 *
 * Called at the end of every screen. The equality check is what makes it safe
 * to call unconditionally: when a `popstate` drove the navigation the hash is
 * already correct, so nothing is pushed and no entry is duplicated.
 */
function syncRoute(app: App): void {
	const route = routeOf(app);
	if (location.hash === route) return;
	if (followingRoute) history.replaceState(null, "", route);
	else history.pushState(null, "", route);
}

/**
 * Drive the app from a URL.
 *
 * A session named by a fresh load cannot be opened yet — the roster arrives
 * over the socket, seconds later — so it is remembered and opened by
 * `onMessage` instead. A preview has no addressable state to restore, so it
 * degrades to the list it was opened from, which is where its back button
 * would have gone anyway.
 */
function applyRoute(app: App, hash: string): void {
	followingRoute = true;
	try {
		const session = /^#\/s\/(.+)$/.exec(hash)?.[1];
		if (session) {
			if (app.sessions.some((s) => s.sessionId === session)) openSession(app, session, app.backTo);
			else {
				app.pendingSession = session;
				renderList(app);
			}
			return;
		}
		if (hash.startsWith("#/codex") || hash.startsWith("#/history")) renderCodex(app);
		else renderList(app);
	} finally {
		followingRoute = false;
	}
}

/** Navigation closes the phone drawer and updates shared navigation state. */
function setPane(app: App): void {
	const detail = app.screen !== "sessions";
	document.documentElement.dataset.drawer = "closed";
	updateSidebar(app);
	document.documentElement.dataset.pane = detail ? "detail" : "list";
	document.documentElement.dataset.section = app.section;
}

// ── inspector ─────────────────────────────────────────────────────────────────

/**
 * Wide enough to give a tool call a column of its own.
 *
 * Below this the transcript would be squeezed to pay for the panel, so the
 * card keeps expanding in place — which on a narrow screen is the better
 * interaction anyway, and is what every phone has always done. The threshold
 * leaves room for a 288px sidebar, a 380px inspector and readable prose.
 */
const INSPECTOR = window.matchMedia("(min-width: 1400px)");
const inspectorPaints = new WeakMap<HTMLElement, { key: string; input?: string; output?: string }>();

/**
 * Show a tool call beside the transcript instead of inside it.
 *
 * Answers whether it took the click, because `TranscriptView` asks rather than
 * tells: with no room for a panel this returns false and the card expands in
 * place, which is the behaviour every narrow screen keeps.
 */
function openInspector(app: App, sessionId: string, toolId: string): boolean {
	if (!INSPECTOR.matches) return false;
	// A second tap on the call already showing closes it, the same way tapping
	// an expanded card collapses it.
	if (app.inspect?.toolId === toolId) {
		closeInspector(app);
		return true;
	}
	app.inspect = { sessionId, toolId };
	paintInspector(app);
	return true;
}

function closeInspector(app: App): void {
	if (!app.inspect) return;
	app.inspect = undefined;
	paintInspector(app);
}

/**
 * The tool call an id names, wherever it is being held.
 *
 * A step group carries its own loaded items and those never reach the flat
 * transcript list, so both have to be searched — otherwise inspecting a call
 * inside a loaded history group would find nothing on the next repaint and the
 * panel would blank itself mid-stream.
 */
function findTool(app: App, toolId: string): ToolItem | undefined {
	for (const item of app.transcript.items) {
		if (item.kind === "tool" && item.id === toolId) return item;
		if (item.kind === "steps" && item.items) {
			const found = item.items.find((step) => step.kind === "tool" && step.id === toolId);
			if (found) return found as ToolItem;
		}
	}
	return undefined;
}

function contentToCopy(app: App, button: HTMLButtonElement): string | undefined {
	if (button.dataset.copy === "reply") {
		const id = button.closest<HTMLElement>(".item-assistant[data-id]")?.dataset.id;
		return id ? app.view?.replyText(id) : undefined;
	}
	if (button.dataset.copy === "code") return button.closest(".code-snippet")?.querySelector("pre code")?.textContent ?? undefined;
	const id = button.closest<HTMLElement>(".item-tool[data-id]")?.dataset.id ?? app.inspect?.toolId;
	const tool = id && findTool(app, id);
	if (!tool) return;
	if (button.dataset.copy === "output") return tool.result ?? tool.partial;
	const command = tool.args?.command ?? tool.args?.cmd;
	return typeof command === "string" ? command : undefined;
}

/**
 * Draw the panel from the transcript as it stands right now.
 *
 * Called from `redraw`, so a running tool's output grows in the panel as it
 * arrives rather than being frozen at whatever had landed when it was opened.
 */
function paintInspector(app: App): void {
	const region = document.getElementById("inspector-region");
	if (!region) return;
	const tool = app.inspect && app.inspect.sessionId === app.current ? findTool(app, app.inspect.toolId) : undefined;
	if (!tool) {
		// The call went away — another session was opened, or the transcript was
		// reset under it. Leave nothing rather than a panel about nothing.
		if (app.inspect) app.inspect = undefined;
		document.documentElement.removeAttribute("data-inspect");
		fitSidebarWidth();
		region.textContent = "";
		inspectorPaints.delete(region);
		return;
	}
	document.documentElement.dataset.inspect = "on";
	fitSidebarWidth();

	const running = tool.state === "running";
	const body = tool.result ?? tool.partial ?? "";
	// The same clock the card carries, for the same reason: a call that has been
	// open four minutes is indistinguishable from a finished one without it.
	const elapsed = running
		? `running · ${Math.round((Date.now() - tool.startedAt) / 1000)} s`
		: tool.isError
			? "failed"
			: "done";

	const key = JSON.stringify([app.inspect!.sessionId, tool.id]);
	let previous = inspectorPaints.get(region);
	if (previous?.key !== key) {
		region.innerHTML = `
		<header class="topbar inspector-head">
			<div class="title">
				<div class="session-title"></div>
				<div class="session-subtitle"></div>
			</div>
			<button class="icon" id="inspector-close" title="Close" aria-label="Close">✕</button>
		</header>
		<div class="inspector-body">
			<a class="open-child" href="#" hidden>Open this session ›</a>
			<div class="inspector-input"></div>
			<div class="copy-heading"><h3 class="inspector-label"></h3>${copyButton("output")}</div>
			<pre class="inspector-pre"></pre>
		</div>`;
		previous = { key };
		inspectorPaints.set(region, previous);
		region.querySelector("#inspector-close")?.addEventListener("click", () => closeInspector(app));
		region.querySelector<HTMLElement>(".open-child")?.addEventListener("click", (ev) => {
			ev.preventDefault();
			const child = (ev.currentTarget as HTMLElement).dataset.session;
			if (child) openSession(app, child, app.backTo);
		});
	}

	// Keep the scroll container and unchanged content alive during wheel/touch gestures.
	const setText = (selector: string, text: string): void => {
		const element = region.querySelector(selector)!;
		if (element.textContent !== text) element.textContent = text;
	};
	setText(".session-title", tool.name);
	setText(".session-subtitle", elapsed);
	setText(".inspector-label", tool.isError ? "Error" : "Output");
	region.querySelector<HTMLButtonElement>('[data-copy="output"]')!.hidden = !body;
	const child = region.querySelector<HTMLElement>(".open-child")!;
	child.hidden = !tool.childId;
	child.dataset.session = tool.childId ?? "";
	const input = toolInput(tool);
	if (previous.input !== input) {
		region.querySelector(".inspector-input")!.innerHTML = input;
		previous.input = input;
	}
	const output = body ? escapeAttr(truncateOutput(body)) : `<span class="dim">${running ? "no output yet" : "no output"}</span>`;
	const pre = region.querySelector(".inspector-pre")!;
	pre.classList.toggle("inspector-error", tool.isError);
	if (previous.output !== output) {
		pre.innerHTML = output;
		previous.output = output;
	}
}

/**
 * The panel scrolls, so it holds far more than a card ever could — but not
 * without limit. A build log runs to megabytes, and laying that out in one
 * innerHTML is the freeze this panel exists to avoid.
 */
const INSPECTOR_MAX = 200_000;

function truncateOutput(text: string): string {
	if (text.length <= INSPECTOR_MAX) return text;
	return `… ${text.length - INSPECTOR_MAX} earlier characters not shown\n\n${text.slice(-INSPECTOR_MAX)}`;
}

/** New conversations choose an agent and host before opening their composer. */
function renderDetailPlaceholder(app: App): void {
	const detail = document.getElementById("detail-region");
	if (!detail) return;
	app.view = undefined;
	app.follow?.dispose();
	app.follow = undefined;
	detail.innerHTML = `<header class="topbar welcome-topbar">${sidebarButton()}</header>
		<div class="detail-empty"><div class="welcome">
			<h1>What would you like to work on?</h1>
			<p>Start a conversation with an agent on your host.</p>
			<div class="new-chat-options" id="new-session">
				<button class="host-pick" id="agent-pick" type="button" aria-haspopup="menu"><span class="host-pick-label">Agent</span><span class="host-pick-value" id="agent-value"></span></button>
				<button class="host-pick" id="host-pick" type="button" aria-haspopup="menu"><span class="host-pick-label">Host</span><span class="host-pick-value" id="host-value"></span></button>
			</div>
			<p class="new-chat-error" id="new-chat-error" role="alert" hidden></p>
			<div class="new-chat-signin" id="new-chat-signin" hidden>
				<p>Pi isn't connected to a model provider yet.</p>
				<button class="primary start-chat" id="new-chat-signin-open" type="button">Sign in to Pi</button>
			</div>
			<button class="primary start-chat" id="start-chat" type="button">Start chat</button>
		</div></div>`;
	paintHosts(app);
	document.getElementById("new-chat-signin-open")?.addEventListener("click", () => app.piAccounts?.open());
	document.getElementById("host-pick")?.addEventListener("click", (event) => openHostMenu(app, event.currentTarget as HTMLElement));
	document.getElementById("agent-pick")?.addEventListener("click", (event) => {
		const { menu, close } = openAnchoredMenu(event.currentTarget as HTMLElement, "Choose an agent", allAgents(app).map((agent) =>
			`<button type="button" role="menuitem" data-agent="${escapeAttr(agent)}"${agent === app.newSessionAgent ? ' class="chosen"' : ""}>${escapeAttr(agentLabel(agent))}</button>`,
		).join(""), "start");
		for (const button of menu.querySelectorAll<HTMLButtonElement>("[data-agent]")) {
			button.addEventListener("click", () => {
				close();
				app.newSessionAgent = button.dataset.agent;
				app.newSessionTarget = undefined;
				paintHosts(app);
				rememberNewSession(app);
			});
		}
		armMenuDismissal(menu, close);
	});
	document.getElementById("start-chat")?.addEventListener("click", () => {
		if (!app.newSessionHost || app.creating) return;
		app.creating = true;
		const error = document.getElementById("new-chat-error");
		if (error) error.hidden = true;
		paintHosts(app);
		rememberNewSession(app);
		app.transport.send({ type: "create", host: app.newSessionHost, agent: app.newSessionAgent, ...(app.newSessionTarget ? { targetCluster: app.newSessionTarget } : {}) });
	});
}

function allAgents(app: App): string[] {
	return [...new Set(Object.values(app.hostAgents).flat())].sort();
}

function rememberNewSession(app: App): void {
	if (app.newSessionHost) localStorage.setItem(NEW_SESSION_HOST_KEY, app.newSessionHost);
	if (app.newSessionAgent) localStorage.setItem(NEW_SESSION_AGENT_KEY, app.newSessionAgent);
	if (app.newSessionTarget) localStorage.setItem(NEW_SESSION_TARGET_KEY, app.newSessionTarget);
	else localStorage.removeItem(NEW_SESSION_TARGET_KEY);
}

function newSessionHosts(app: App): Array<{ host: string; target?: string; label: string; pending?: boolean }> {
	const native = app.hosts.filter(host => !app.newSessionAgent || app.hostAgents[host]?.includes(app.newSessionAgent))
		.map(host => ({ host, label: host }));
	const runner = app.sshAgentHosts.find(item => item.agent === app.newSessionAgent && item.host === app.newSessionHost)
		?? app.sshAgentHosts.find(item => item.agent === app.newSessionAgent);
	return runner ? [...native, ...app.sshTargets.map(target => ({ host: runner.host, target: target.alias, label: `${target.alias} · SSH${target.status === "reachable" ? "" : target.status === "error" ? " · Needs attention" : " · Pending"}`, pending: target.status !== "reachable" }))] : native;
}

function renderList(app: App): void {
	app.screen = "sessions";
	app.current = undefined;
	app.inlineHistory = undefined;
	app.historyPreview = undefined;
	app.sessionHistory = undefined;
	app.thinkingRequests.clear();
	app.stepRequests.clear();
	app.codexStepRequests.clear();
	app.transport.detach();
	cancelPaint(app);
	app.replayUntil = undefined;
	app.replayBusy = undefined;
	app.historyScrollHeight = undefined;
	app.pendingForce = false;
	closeSheet(app);
	closeInspector(app);
	// The file panel is a body-level overlay, so leaving the conversation has to
	// take it with you or it sits on top of the list.
	closeFileSheet();
	closeFileViewer();
	app.models = undefined;
	app.modelRequestId = undefined;
	app.modelsLoading = false;
	app.modelPending = undefined;
	app.reasoningPending = undefined;
	app.section = "sessions";
	closeSessionMenu();
	syncFilters(app);
	paintTunnels(app);

	setPane(app);
	renderDetailPlaceholder(app);
	updateSidebar(app);
	paintList(app);
	syncRoute(app);
}

/**
 * Relabel the new-session host picker.
 *
 * Split out of `renderList` because `authed` can land while a session is open,
 * and rebuilding the whole list region to absorb it would tear down the
 * session in the region next to it.
 */
function paintHosts(app: App): void {
	if (app.hostRosterReady && (!app.newSessionHost || !app.hosts.includes(app.newSessionHost))) app.newSessionHost = app.hosts[0];
	const agents = allAgents(app);
	if (app.hostRosterReady && (!app.newSessionAgent || !agents.includes(app.newSessionAgent))) {
		app.newSessionAgent = app.defaultAgents[app.newSessionHost ?? ""] ?? agents[0];
	}
	const choices = newSessionHosts(app);
	if (!app.newSessionTarget && choices.length && !choices.some(choice => choice.host === app.newSessionHost)) app.newSessionHost = choices[0]!.host;
	const selected = choices.find(choice => choice.host === app.newSessionHost && choice.target === app.newSessionTarget);
	const addHost = document.getElementById("add-host");
	if (addHost) addHost.hidden = !app.hostSetupEnabled;
	const value = document.getElementById("host-value");
	if (value) value.textContent = selected?.label ?? app.newSessionTarget ?? app.newSessionHost ?? "No hosts";
	const trigger = document.getElementById("host-pick") as HTMLButtonElement | null;
	if (trigger) {
		trigger.disabled = (choices.length < 2 && !app.hostSetupEnabled) || app.creating;
		trigger.setAttribute("aria-label", `Host: ${selected?.label ?? app.newSessionHost ?? "none configured"}. Choose a host`);
	}
	const agentValue = document.getElementById("agent-value");
	if (agentValue) agentValue.textContent = app.newSessionAgent ? agentLabel(app.newSessionAgent) : "Host default";
	const agentTrigger = document.getElementById("agent-pick") as HTMLButtonElement | null;
	if (agentTrigger) {
		agentTrigger.disabled = agents.length < 2 || app.creating;
		agentTrigger.setAttribute("aria-label", `Agent: ${app.newSessionAgent ? agentLabel(app.newSessionAgent) : "host default"}. Choose an agent`);
	}
	const needsSignIn = piNeedsSignIn(app);
	const signIn = document.getElementById("new-chat-signin");
	if (signIn) signIn.hidden = !needsSignIn;
	const create = document.getElementById("start-chat") as HTMLButtonElement | null;
	if (create) {
		// Signing in takes Start chat's place rather than sitting beside a dead button.
		create.hidden = needsSignIn;
		create.disabled = !app.hostRosterReady || !app.newSessionHost || app.creating || needsSignIn || (!!app.newSessionTarget && (!selected || selected.pending === true));
		create.textContent = app.creating ? "Starting…" : "Start chat";
	}
}

/**
 * Whether the chosen host would start a Pi with no way to answer.
 *
 * Known only for Pi running on the hub itself; Pi on another machine signs in
 * over there. Not knowing yet is not a no: the button stays enabled, and the
 * hub checks again when the chat is created.
 */
function piNeedsSignIn(app: App): boolean {
	const state = app.piAccounts?.snapshot();
	const host = app.newSessionHost;
	if (!state?.available || state.ready !== false || !host) return false;
	const agent = app.newSessionAgent ?? app.defaultAgents[host];
	return state.hosts?.some(pair => pair.host === host && pair.agent === agent) ?? false;
}

/**
 * The tunnels the hub is holding, and what each one is carrying.
 *
 * The panel exists because an allocation is the expensive thing here and it was
 * invisible: a session said "reconnecting" without saying whether the host had
 * a node at all, and a node held for nobody cost real money with nothing on
 * screen to show it. Not connected is a NORMAL state — an idle allocation is
 * deliberately allowed to lapse — so it is drawn as a fact, not as an error.
 */
function paintTunnels(app: App): void {
	const current = app.connection === "online" && app.hostStatusesCurrent === true;
	const expanded = document.getElementById("hosts-sheet") !== null;
	const ticking = expanded && document.visibilityState === "visible" && app.connection !== "unauthorized" && app.hostStatuses.length > 0;
	if (ticking && app.hostClock === undefined) {
		app.hostClock = window.setInterval(() => paintTunnels(app), 30_000);
	} else if (!ticking && app.hostClock !== undefined) {
		window.clearInterval(app.hostClock);
		app.hostClock = undefined;
	}
	const count = document.getElementById("hosts-count");
	if (count) count.textContent = app.hostStatuses.length ? (current ? `${app.hostStatuses.filter((host) => host.connected).length} connected` : "last known status") : "";
	const panel = document.getElementById("tunnels");
	if (!panel) return;
	panel.innerHTML = app.hostStatuses.length ? tunnelRows(app, current) : `<p class="hint">Host status will appear when connected.</p>`;
	// The card hangs from its top edge, and the rows under it come and go.
	const sheet = document.getElementById("hosts-sheet");
	if (sheet) positionSheet(sheet, "hosts-nav");
}

/** A row per host, those holding a node first: they are the ones that cost. */
function tunnelRows(app: App, current: boolean): string {
	const kindOf = (host: HostStatus): "working" | "connected" | "none" =>
		!current || !host.connected || host.allocationState === "released" ? "none" : host.busy ? "working" : "connected";
	const rank = { working: 0, connected: 1, none: 2 };
	return [...app.hostStatuses]
		.sort((a, b) => (a.publicHost ?? a.name).localeCompare(b.publicHost ?? b.name) || rank[kindOf(a)] - rank[kindOf(b)])
		.map((host) => {
			const facts: string[] = [];
			const stale = !current || !host.connected;
			if (host.node) facts.push(host.node);
			if (host.sessions) facts.push(`${host.sessions} session${host.sessions === 1 ? "" : "s"}`);
			if (host.busy) facts.push(`${host.busy} ${stale ? "last seen working" : "working"}`);
			if (host.expiresAt && host.allocationState !== "released") {
				const remaining = host.expiresAt - Date.now();
				facts.push(`${stale ? "last known walltime: " : ""}${remaining <= 0 ? "expired" : `${relativeDuration(remaining)} left`}`);
			}
			if (!current) facts.push("status stale — hub disconnected");
			else if (host.allocationState === "released") facts.push("runner stopped");
			else if (!host.connected) facts.push(host.runner === "slurm" ? "not connected · allocation unknown" : "not connected");
			if (stale && host.lastSeenAt) facts.push(`last seen ${new Date(host.lastSeenAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`);
			const tag = host.name === app.newSessionHost ? '<small class="tunnel-tag">new chats</small>' : "";
			return `<div class="tunnel">
				<span class="status-dot status-${kindOf(host)}" aria-hidden="true"></span>
				<span class="tunnel-copy">
					<span class="tunnel-name">${escapeAttr(host.publicHost ?? host.name)}${host.native ? ` · ${escapeAttr(host.node ?? host.name)} · Codex terminal` : ""}${tag}</span>
					<span class="tunnel-facts" title="${escapeAttr(facts.join(" · "))}">${escapeAttr(facts.join(" · "))}</span>
				</span>
			</div>`;
		})
		.join("");
}

/**
 * The hosts, as a card over the sidebar rather than a section inside it.
 *
 * They used to open in place, and every host listed was height taken from the
 * conversation list for as long as the section stayed open. Floating, they cost
 * nothing until looked at: beside the Hosts row under a mouse, a bottom sheet on
 * a touch screen — the model picker's sheet, both ways.
 */
function openHostsSheet(app: App): void {
	if (document.getElementById("hosts-sheet")) return;
	const backdrop = document.createElement("div");
	backdrop.id = "hosts-sheet";
	backdrop.className = "sheet-backdrop hosts-sheet-backdrop";
	backdrop.innerHTML = `
		<div class="sheet hosts-sheet" role="dialog" aria-modal="true" aria-label="Hosts" tabindex="-1">
			<header><h2>Hosts</h2><button class="icon" id="hosts-sheet-close" type="button" title="Close">✕</button></header>
			<div id="tunnels" class="tunnels"></div>
			<div class="menu-separator" role="separator"></div>
			<button class="nav-item" id="add-host" type="button"${app.hostSetupEnabled ? "" : " hidden"}>${icon("plus")}<span>Add host</span></button>
		</div>`;
	document.body.appendChild(backdrop);
	backdrop.addEventListener("click", (event) => { if (event.target === backdrop) closeHostsSheet(app); });
	backdrop.addEventListener("keydown", (event) => {
		if (event.key === "Escape") { event.stopPropagation(); closeHostsSheet(app); }
	});
	document.getElementById("hosts-sheet-close")?.addEventListener("click", () => closeHostsSheet(app));
	document.getElementById("add-host")?.addEventListener("click", () => { closeHostsSheet(app); app.hostSetup?.open(); });
	document.getElementById("hosts-nav")?.setAttribute("aria-expanded", "true");
	paintTunnels(app);
	// Into the card, so Escape is heard there and not by the drawer behind it.
	backdrop.querySelector<HTMLElement>(".hosts-sheet")?.focus({ preventScroll: true });
}

function closeHostsSheet(app: App): void {
	document.getElementById("hosts-sheet")?.remove();
	const trigger = document.getElementById("hosts-nav");
	trigger?.setAttribute("aria-expanded", "false");
	paintTunnels(app); // Stops the walltime clock along with the card.
	trigger?.focus({ preventScroll: true });
}

/** A chat's count of live watches changed: its row, and its header when it is open. */
function paintWatchMarkers(app: App): void {
	paintSectionList(app);
	paintSessionWatches(app);
}

/** The header's way into this chat's watches, shown while it has any. */
function paintSessionWatches(app: App): void {
	const button = document.getElementById("session-watches");
	if (!button || !app.current) return;
	const count = app.watches?.liveFor(app.current) ?? 0;
	const label = `${count} live watch${count === 1 ? "" : "es"} on this chat`;
	button.hidden = count === 0;
	button.title = label;
	button.setAttribute("aria-label", label);
	button.querySelector("span")!.textContent = String(count);
}

/** "1h 20m", for a walltime that is running out. Negative reads as expired. */
function relativeDuration(ms: number): string {
	if (ms <= 0) return "expired";
	const minutes = Math.floor(ms / 60_000);
	if (minutes < 60) return `${Math.max(1, minutes)}m`;
	const hours = Math.floor(minutes / 60);
	const rest = minutes % 60;
	return rest ? `${hours}h ${rest}m` : `${hours}h`;
}

/**
 * A tag no other page load can mint.
 *
 * The counter alone restarts at zero every time the tab is reloaded, so the
 * first prompt of a session was always `prompt:<id>:1` — the same string the
 * PREVIOUS load had already spent on a different question. The hub remembers an
 * accepted prompt by that name for twenty minutes (ws-client.ts) and would
 * answer the new one with the old one's `seq`: the phone shows "sent", and the
 * agent is never asked. Sessions reached straight from the roster hit this
 * every reload; a Codex session's inline history request happens to bump the
 * counter first, which is why only the other agents appeared to go deaf.
 *
 * `crypto.randomUUID` is not available outside a secure context, and the hub is
 * routinely reached over plain http on a LAN — so this uses `getRandomValues`,
 * which is, with a last-resort fallback for a browser that has neither.
 */
const LOAD_TAG = ((): string => {
	try {
		const bytes = new Uint8Array(6);
		crypto.getRandomValues(bytes);
		return [...bytes].map((b) => b.toString(36).padStart(2, "0")).join("");
	} catch {
		return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
	}
})();

function nextHistoryRequest(app: App, prefix: string): string {
	return `${prefix}:${LOAD_TAG}-${++app.historyRequestCounter}`;
}

function pageFor(app: App, host: string, agent = app.historyAgents[host] ?? "codex"): HistoryPageState {
	const key = `${host}\0${agent}`;
	let page = app.historyPages.get(key);
	if (!page) {
		page = emptyHistoryPage();
		app.historyPages.set(key, page);
	}
	return page;
}

/** Browse saved histories in the main pane, leaving shared Recents in place. */
function renderCodex(app: App): void {
	app.screen = "codex";
	app.current = undefined;
	app.inlineHistory = undefined;
	app.historyPreview = undefined;
	app.sessionHistory = undefined;
	app.thinkingRequests.clear();
	app.stepRequests.clear();
	app.codexStepRequests.clear();
	app.transport.detach();
	cancelPaint(app);
	app.replayUntil = undefined;
	app.replayBusy = undefined;
	closeSheet(app);
	closeInspector(app);
	closeSessionMenu();
	app.models = undefined;
	app.modelRequestId = undefined;
	app.modelsLoading = false;
	app.modelPending = undefined;
	app.reasoningPending = undefined;
	app.view = undefined;
	app.follow?.dispose();
	app.follow = undefined;
	app.section = "codex";
	const screen = document.getElementById("detail-region") as HTMLElement;
	screen.innerHTML = `<header class="topbar">${sidebarButton()}<h1>Browse history</h1></header>
		<div class="history-browser-controls">
			<p>Discover conversations saved by agents on your hosts.</p>
			<label class="search-box">${icon("search")}<input id="history-search" type="search" placeholder="Search loaded history" aria-label="Search loaded history by title or directory" autocomplete="off" /></label>
			<div class="conversation-filters">${filterControls("history")}<button class="quiet-button" id="history-refresh" type="button">Refresh</button></div>
		</div>
		<div class="list history-browser-list" id="history-list"></div>`;
	wireFilters(app, screen);
	document.getElementById("history-search")?.addEventListener("input", (event) => {
		app.query = (event.target as HTMLInputElement).value;
		syncFilters(app);
		paintSectionList(app);
	});
	document.getElementById("history-refresh")?.addEventListener("click", () => {
		for (const { host, agent } of visibleHistorySources(app)) requestHistoryPage(app, false, host, agent);
	});
	syncFilters(app);
	setPane(app);
	paintSectionList(app);
	syncRoute(app);
	requestVisibleHistory(app);
}

function visibleHistorySources(app: App): Array<{ host: string; agent: string }> {
	return app.historySources.filter(({ host, agent }) => (!app.hostFilter || app.hostFilter === publicHostOf(app, host)) &&
		(!app.agentFilter || app.agentFilter === agent));
}

function requestVisibleHistory(app: App): void {
	for (const { host, agent } of visibleHistorySources(app)) {
		const page = pageFor(app, host, agent);
		if (!page.loaded && !page.loading && !page.error) requestHistoryPage(app, false, host, agent);
	}
}

function requestHistoryPage(app: App, append: boolean, host: string, agent = app.historyAgents[host] ?? "codex"): void {
	const page = pageFor(app, host, agent);
	if (page.loading) return;
	const requestId = nextHistoryRequest(app, `history-list:${host}`);
	page.loading = true;
	page.error = undefined;
	page.requestId = requestId;
	if (!append) {
		page.threads = [];
		page.nextCursor = undefined;
		page.hasMore = false;
	}
	paintCodex(app);
	app.transport.send({ type: "codex_history_list", requestId, host, agent, limit: 20, cursor: append ? page.nextCursor : undefined });
}

function paintCodex(app: App): void {
	if (app.screen !== "codex") return;
	const list = document.getElementById("history-list");
	if (!list) return;
	const sources = visibleHistorySources(app);
	const threads = sources.flatMap(({ host, agent }) => pageFor(app, host, agent).threads)
		.filter((thread) => matchesConversation(app.query, thread.name, thread.cwd, thread.host, agentLabel(thread.agent ?? app.historyAgents[thread.host] ?? "codex")))
		.sort((a, b) => b.modified - a.modified);
	let group = "";
	const rows = threads.map((thread) => {
		const active = thread.activeSessionId ? app.sessions.find((session) => session.sessionId === thread.activeSessionId) : undefined;
		const agent = agentLabel(thread.agent ?? app.historyAgents[thread.host] ?? "codex");
		const signal = active ? sessionSignal(app, active) : { kind: "none" as const, label: "Saved history" };
		const title = thread.name || thread.threadId.slice(0, 12);
		const day = dateGroup(thread.modified);
		const heading = day !== group ? `${group ? "</div></section>" : ""}${dateSection(app, "history", day)}` : "";
		group = day;
		return `${heading}<div class="session-entry codex-session-entry${signal.kind === "unread" ? " is-unread" : ""}">
			<button class="session history-row" data-thread="${escapeAttr(thread.threadId)}" data-host="${escapeAttr(thread.host)}" data-agent="${escapeAttr(thread.agent ?? "codex")}" type="button" aria-label="${escapeAttr(title)}, ${escapeAttr(signal.label)}">
				<span class="status-dot status-${signal.kind}" aria-hidden="true"></span>
				<span class="session-copy"><span class="session-title" title="${escapeAttr(title)}">${escapeAttr(title)}</span>
					<span class="session-meta"><span>${escapeAttr(publicHostOf(app, thread.host))}</span><span>${escapeAttr(agent)}</span>${thread.resolution === "conflict" ? "<span>Multiple versions</span>" : ""}<span class="codex-cwd" title="${escapeAttr(thread.cwd)}">${escapeAttr(thread.cwd)}</span><span class="when">${escapeAttr(relativeTime(thread.modified))}</span></span>
				</span>
			</button></div>`;
	}).join("");
	const controls = sources.map(({ host, agent }) => {
		const page = pageFor(app, host, agent);
		const label = `${agentLabel(agent)} on ${publicHostOf(app, host)}`;
		if (page.error) return `<div class="history-error"><p>${escapeAttr(label)}: ${escapeAttr(page.error)}</p><button type="button" data-history-retry="${escapeAttr(host)}" data-history-agent="${escapeAttr(agent)}">Retry ${escapeAttr(label)}</button></div>`;
		if (page.loading) return `<p class="empty compact" role="status">Loading ${escapeAttr(label)} history…</p>`;
		return page.hasMore ? `<button class="show-more" type="button" data-history-more="${escapeAttr(host)}" data-history-agent="${escapeAttr(agent)}">Load more · ${escapeAttr(label)}</button>` : "";
	}).join("");
	const settled = sources.every(({ host, agent }) => { const page = pageFor(app, host, agent); return page.loaded && !page.loading && !page.error; });
	const empty = !sources.length
		? `<p class="empty">${app.historySources.length ? "No saved-history source matches these filters." : "No saved-history sources are configured yet."}</p>`
		: settled && !threads.length ? `<p class="empty">${app.query ? "No matches in loaded history. Load more conversations below or change your search." : "No saved conversations found."}</p>` : "";
	list.innerHTML = rows + (group ? "</div></section>" : "") + empty + controls;
	for (const row of list.querySelectorAll<HTMLButtonElement>(".history-row")) {
		row.addEventListener("click", () => {
			const thread = pageFor(app, row.dataset.host!, row.dataset.agent).threads.find((candidate) => candidate.threadId === row.dataset.thread);
			if (!thread) return;
			if (thread.activeSessionId) openSession(app, thread.activeSessionId, "codex");
			else openHistoryPreview(app, thread);
		});
	}
	for (const button of list.querySelectorAll<HTMLButtonElement>("[data-history-more], [data-history-retry]")) {
		button.addEventListener("click", () => {
			const host = button.dataset.historyMore ?? button.dataset.historyRetry!;
			requestHistoryPage(app, !!button.dataset.historyMore || pageFor(app, host, button.dataset.historyAgent).threads.length > 0, host, button.dataset.historyAgent);
		});
	}
}

function openHistoryPreview(app: App, thread: CodexThread): void {
	app.screen = "history";
	app.current = undefined;
	// A preview has no live session behind it, so nothing here can be inspected
	// — and a panel left standing would describe a call from the session that
	// was on screen a moment ago.
	closeInspector(app);
	app.transport.detach();
	app.transcript.reset();
	cancelPaint(app);
	app.replayUntil = undefined;
	app.replayBusy = undefined;
	app.sessionHistory = undefined;
	app.thinkingRequests.clear();
	app.stepRequests.clear();
	app.codexStepRequests.clear();
	app.historyPreview = {
		host: thread.host,
		agent: thread.agent,
		threadId: thread.threadId,
		source: initialHistorySource(thread),
		resolution: thread.resolution,
		entries: [],
		hasOlder: false,
		loading: false,
	};
	const screen = document.getElementById("detail-region") as HTMLElement;
	screen.innerHTML = `
		<header class="topbar">
			${sidebarButton()}
			<div class="title">
				<div class="session-title">${escapeAttr(thread.name || thread.threadId.slice(0, 12))}</div>
				<div class="session-subtitle">${escapeAttr(agentLabel(thread.agent ?? app.historyAgents[thread.host] ?? "codex"))} · ${escapeAttr(publicHostOf(app, thread.host))} · ${escapeAttr(thread.cwd || "unknown directory")}</div>
			</div>
		</header>
		<button class="history-back quiet-button" id="back" type="button">← Browse history</button>
		${thread.resolution === "conflict" ? `<div class="history-source-picker"><label>Multiple versions — choose the history to open<select id="history-source"><option value="">Choose a source…</option>${(thread.sources ?? []).map(source => `<option value="${escapeAttr(source.sourceId)}">${escapeAttr(source.sourceId)}${source.activityAt ? ` · ${escapeAttr(source.activityAt)}` : ""}</option>`).join("")}</select></label><p>These copies contain different conversation turns. Your choice is used for reading and continuing this conversation.</p></div>` : thread.resolution ? `<p class="history-source-hint">${escapeAttr(thread.resolution === "browse-only" ? "History from the login source is available to browse." : thread.ownerSource ? `Shared terminal history on ${thread.ownerSource}` : "This history has no compute owner yet.")}</p>` : ""}
		<div class="history-prefix"><button id="preview-earlier" type="button" hidden></button></div>
		<div class="transcript" id="transcript"></div>
		<div class="composer history-actions">
			<div class="resume-panel">
				<p class="resume-status">${thread.resolution === "browse-only" ? "The latest version is in login-node storage. Continuing requires an explicit migration to a compute home." : thread.resolution === "conflict" ? "Choose a source above before continuing." : "Open this conversation to pick up where you left off."}</p>
				<button class="primary resume-button" id="continue-codex" type="button">Continue this conversation</button>
			</div>
		</div>`;
	const transcriptElement = document.getElementById("transcript") as HTMLElement;
	// A history preview has no hub session behind it, so there is nothing to
	// bind a path to. The paths still render and still answer a tap — with the
	// reason they cannot be opened. Silence is the failure this whole feature
	// exists to stop, and it does not become acceptable on this screen.
	bindFileSession(undefined);
	app.view = new TranscriptView(transcriptElement, undefined, { onPaint: (el) => hydrateFiles(el), onLoadSteps: (steps) => requestActivitySteps(app, steps) });
	installHistoryPaging(app, transcriptElement);
	transcriptElement.addEventListener("click", (ev) => {
		if (handleFileClick(ev.target as HTMLElement)) {
			ev.preventDefault();
			return;
		}
	});
	transcriptElement.addEventListener("keydown", (ev) => {
		if (ev.key !== "Enter" && ev.key !== " ") return;
		if (!handleFileClick(ev.target as HTMLElement)) return;
		ev.preventDefault();
	});
	document.getElementById("back")?.addEventListener("click", () => renderCodex(app));
	document.getElementById("preview-earlier")?.addEventListener("click", () => {
		if (app.historyPreview?.error) requestPreviewChunk(app, true);
	});
	document.getElementById("continue-codex")?.addEventListener("click", () => {
		if (!app.historyPreview || app.adoptRequestId || !historyCanContinue(thread, app.historyPreview.source)) return;
		const requestId = nextHistoryRequest(app, `adopt:${thread.host}`);
		app.adoptRequestId = requestId;
		paintPreviewControls(app);
		app.transport.send({ type: "adopt_codex", requestId, host: thread.host, agent: thread.agent, threadId: thread.threadId, source: continuationSource(thread, app.historyPreview.source) });
	});
	document.getElementById("history-source")?.addEventListener("change", (event) => {
		const preview = app.historyPreview;
		if (!preview) return;
		preview.source = (event.target as HTMLSelectElement).value || undefined;
		preview.entries = []; preview.through = undefined; preview.olderCursor = undefined;
		preview.hasOlder = false; preview.loading = false; preview.requestId = undefined; preview.error = undefined;
		app.transcript.reset(); app.codexStepRequests.clear();
		app.view?.render(app.transcript.items, false);
		paintPreviewControls(app);
		if (preview.source) requestPreviewChunk(app, false);
	});
	setPane(app);
	syncRoute(app);
	paintPreviewControls(app);
	if (thread.resolution !== "conflict") requestPreviewChunk(app, false);
}

function requestPreviewChunk(app: App, older: boolean): void {
	const preview = app.historyPreview;
	if (!preview || preview.loading || (preview.resolution === "conflict" && !preview.source)) return;
	if (older) {
		const transcript = document.getElementById("transcript");
		app.historyScrollHeight = transcript?.scrollHeight;
	}
	const requestId = nextHistoryRequest(app, `history-read:${preview.host}`);
	preview.loading = true;
	preview.error = undefined;
	preview.requestId = requestId;
	paintPreviewControls(app);
	preview.sent = app.transport.send({
		type: "codex_history_read",
		requestId,
		host: preview.host,
		agent: preview.agent,
		threadId: preview.threadId,
		source: preview.source,
		before: older ? preview.olderCursor : undefined,
		through: older ? preview.through : undefined,
	});
}

function paintPreviewControls(app: App): void {
	const preview = app.historyPreview;
	if (!preview || app.screen !== "history") return;
	paintOlderSlot(app);
	const earlier = document.getElementById("preview-earlier") as HTMLButtonElement | null;
	if (earlier) {
		// Earlier pages are scroll-driven, and their progress is drawn inside the
		// transcript. This control is only the explicit retry if a read fails.
		earlier.hidden = !preview.error;
		earlier.textContent = preview.error ? "History unavailable — retry" : "";
	}
	const resumeStatus = document.querySelector<HTMLElement>(".resume-panel .resume-status");
	if (resumeStatus && preview.resolution === "conflict") resumeStatus.textContent = preview.source ? `Continue using the copy on ${preview.source}. This choice becomes the conversation’s compute owner.` : "Choose a source above before continuing.";
	const adopt = document.getElementById("continue-codex") as HTMLButtonElement | null;
	if (adopt) {
		adopt.disabled = !!app.adoptRequestId || app.connection !== "online" || !historyCanContinue(preview, preview.source);
		adopt.setAttribute("aria-busy", String(!!app.adoptRequestId));
		adopt.textContent = app.adoptRequestId ? "Opening…" : preview.resolution === "browse-only" ? "Browse only" : "Continue this conversation";
	}
	let error = document.getElementById("preview-error");
	if (preview.error) {
		if (!error) {
			error = document.createElement("p");
			error.id = "preview-error";
			error.className = "history-inline-error";
			document.querySelector(".resume-panel")?.append(error);
		}
		error.textContent = preview.error;
	} else error?.remove();
}

const recentRowMarkup = new WeakMap<Element, string>();

/** Keep unchanged controls mounted across pushes, including the open menu's anchor. */
function updateRecentRows(list: HTMLElement, rows: Map<string, string>): void {
	const existing = new Map<string, Element>();
	for (const element of [...list.children]) {
		const id = (element as HTMLElement).dataset.recentId ?? "";
		if (rows.has(id)) existing.set(id, element);
		else element.remove();
	}
	const template = document.createElement("template");
	let previous: Element | undefined;
	for (const [id, html] of rows) {
		let row = existing.get(id);
		if (!row || recentRowMarkup.get(row) !== html) {
			template.innerHTML = html;
			const fresh = template.content.firstElementChild as HTMLElement;
			fresh.dataset.recentId = id;
			row?.replaceWith(fresh);
			row = fresh;
			recentRowMarkup.set(row, html);
		}
		const expected = previous ? previous.nextElementSibling : list.firstElementChild;
		if (row !== expected) list.insertBefore(row, expected);
		previous = row;
	}
	refreshOpenSessionMenu?.();
}

function paintList(app: App): void {
	const list = document.getElementById("list");
	if (!list) return;
	if (list.hidden || document.getElementById("list-region")?.inert) {
		app.recentsDirty = true;
		return;
	}
	app.recentsDirty = false;
	// One chronological forest: disconnected and history-only sessions remain
	// reachable in place, without a separate History heading.
	const filtered = filterSessions(app.sessions, "", app.agentFilter, app.hostFilter);
	if (filtered.length === 0) {
		updateRecentRows(list, new Map([["", `<p class="empty">${app.sessions.length ? "No chats match these filters." : "Your conversations will appear here."}</p>`]]));
		return;
	}
	const rows = visibleForest(filtered, app.expandedSessionTrees);
	const markup = rows
		.map(({ session, depth, childCount, hidden }) => {
			const signal = sessionSignal(app, session);
			const buried = hiddenSignal(app, hidden);
			// Bold is the unread mark, and it is kept separate from the dot so a
			// row can report a failure and still show it has something unread.
			const unread = (session.state !== "archived" && isUnreadSession(app, session)) || buried?.kind === "unread";
			const watching = app.watches?.liveFor(session.sessionId) ?? 0;
			const watchNote = watching ? `${watching} live watch${watching === 1 ? "" : "es"}` : "";
			const current = session.sessionId === app.current;
			const expanded = childCount > 0 && app.expandedSessionTrees.has(session.sessionId);
			const title = session.title ?? session.cwd;
			// `detail` is the only place a queue position or a failure reason is
			// ever written down; a row without it cannot tell dead from dormant.
			const detail = signal.kind === "none" ? undefined : session.detail;
			const disclosureLabel = `${expanded ? "Hide" : "Show"} ${childCount} child session${childCount === 1 ? "" : "s"}${buried ? `, ${buried.label} inside` : ""}`;
			return [session.sessionId, `
				<div class="session-entry${depth ? " child" : ""}${childCount ? " has-children" : ""}${unread ? " is-unread" : ""}${current ? " current" : ""}" style="--depth:${depth}">
					<button class="session session-open${current ? " current" : ""}" data-id="${escapeAttr(session.sessionId)}" type="button"
						aria-label="${escapeAttr([title, signal.label, watchNote].filter(Boolean).join(", "))}" title="${escapeAttr([title, session.publicHost ?? session.targetCluster ?? session.host, session.agent, relativeTime(session.lastActivity), detail, watchNote].filter(Boolean).join(" · "))}"${current ? ' aria-current="true"' : ""}>
						<span class="status-dot status-${signal.kind}" aria-hidden="true"></span>
						<span class="session-copy">
							<span class="session-title${session.title ? "" : " as-path"}" title="${escapeAttr(title)}">${escapeAttr(title)}</span>
							<span class="session-meta">
								<span>${escapeAttr(session.publicHost ?? session.targetCluster ?? session.host)}</span>
								${session.agent ? `<span>${escapeAttr(agentLabel(session.agent))}</span>` : ""}
								${signal.kind === "failed" ? '<span class="session-detail state-dead">Failed</span>' : ""}
								${watching ? `<span class="session-watching">${icon("watches")}${watching}</span>` : ""}
							</span>
						</span>
					</button>
					${childCount ? `<button class="session-disclosure${expanded ? " expanded" : ""}${buried ? ` has-signal signal-${buried.kind}` : ""}" data-tree="${escapeAttr(session.sessionId)}" type="button" aria-expanded="${expanded}" aria-label="${escapeAttr(disclosureLabel)}" title="${escapeAttr(disclosureLabel)}"></button>` : ""}
					<button class="session-menu-trigger" data-session-menu="${escapeAttr(session.sessionId)}" type="button" aria-label="More actions for ${escapeAttr(title)}" aria-haspopup="menu" title="More actions"></button>
				</div>`] as const;
		});
	updateRecentRows(list, new Map(markup));
}

let closeOpenMenu: (() => void) | undefined;
let refreshOpenSessionMenu: (() => void) | undefined;

function closeSessionMenu(): void {
	closeOpenMenu?.();
}

/**
 * A small menu anchored to a control, at the body level.
 *
 * Body level because the lists scroll independently: a menu inside one is
 * clipped by it, and on a phone that means the last row's menu is unreachable.
 * One implementation for every menu in the app, so the host picker and a
 * session's ⋯ behave identically — the same dismissal rules, the same keyboard,
 * the same shape. That is also why the host picker is not a `<select>`: a native
 * one draws OS chrome the rest of the app cannot match.
 */
function openAnchoredMenu(anchor: HTMLElement, ariaLabel: string, items: string, align: "start" | "end" = "end", className = "", role: "menu" | "dialog" = "menu"): { menu: HTMLElement; close: () => void; position: () => void } {
	closeSessionMenu();
	const layer = document.createElement("div");
	layer.className = "session-menu-layer";
	// The class goes in with the markup, not after: the menu is measured below
	// to place it, and a class that changes its width must already apply.
	layer.innerHTML = `<div class="session-context-menu${className ? ` ${className}` : ""}" role="${role}" aria-label="${escapeAttr(ariaLabel)}">${items}</div>`;
	document.body.appendChild(layer);

	const menu = layer.firstElementChild as HTMLElement;
	const position = (): void => {
		const anchorRect = anchor.getBoundingClientRect();
		const menuRect = menu.getBoundingClientRect();
		const margin = 8;
		// Hang from the edge the trigger sits on, so the menu grows into the room
		// there is: a ⋯ at the right of a row opens leftwards, and a host button at
		// the left of the bar opens rightwards. Getting this backwards put the host
		// menu over the rail, pointing away from the thing it belonged to.
		const preferred = align === "start" ? anchorRect.left : anchorRect.right - menuRect.width;
		const left = Math.max(margin, Math.min(preferred, window.innerWidth - menuRect.width - margin));
		let top = anchorRect.bottom + 4;
		if (top + menuRect.height > window.innerHeight - margin) top = Math.max(margin, anchorRect.top - menuRect.height - 4);
		menu.style.left = `${Math.round(left)}px`;
		menu.style.top = `${Math.round(top)}px`;
	};
	position();
	const sizeObserver = new ResizeObserver(position);
	sizeObserver.observe(menu);

	const onKeyDown = (event: KeyboardEvent): void => {
		if (event.key === "Escape") { close(); anchor.focus({ preventScroll: true }); }
		if (role === "dialog") {
			if (event.key === "Tab") {
				const fields = [...menu.querySelectorAll<HTMLElement>("button:not([disabled]), select:not([disabled])")];
				const at = fields.indexOf(document.activeElement as HTMLElement);
				event.preventDefault();
				fields[(at + (event.shiftKey ? -1 : 1) + fields.length) % fields.length]?.focus();
			}
			return;
		}
		if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
			event.preventDefault();
			const items = [...menu.querySelectorAll<HTMLButtonElement>("button:not([disabled])")];
			const at = items.indexOf(document.activeElement as HTMLButtonElement);
			const next = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1 : (at + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
			items[next]?.focus({ preventScroll: true });
		}
	};
	// The menu is positioned once, against a control in an independently
	// scrolling region. Scroll or resize and those coordinates describe
	// something that has moved on, so the menu would sit over a row it is not
	// about — and acting on it would act on the wrong one. Dismissing is the only
	// honest answer; the alternative is re-anchoring to a row that may have left
	// the screen entirely.
	const close = (event?: Event): void => {
		if (event?.type === "scroll" && event.target instanceof Node && menu.contains(event.target)) return;
		sizeObserver.disconnect();
		layer.remove();
		window.removeEventListener("keydown", onKeyDown);
		window.removeEventListener("resize", close);
		window.removeEventListener("scroll", close, true);
		if (closeOpenMenu === close) {
			closeOpenMenu = undefined;
			refreshOpenSessionMenu = undefined;
		}
	};
	closeOpenMenu = close;
	window.addEventListener("keydown", onKeyDown);
	// Close on the completed click, not pointerdown. Removing the layer during
	// pointerdown lets the same touch gesture finish on the trigger underneath,
	// immediately reopening the menu on phones.
	layer.addEventListener("click", (event) => {
		if (event.target === layer) close();
	});
	return { menu, close, position };
}

/** Called once a menu's items are wired, so opening it cannot dismiss itself. */
function armMenuDismissal(menu: HTMLElement, close: () => void): void {
	// `preventScroll`: focusing an item near the edge of a short viewport can
	// scroll the page, which would otherwise be the menu's own opening gesture
	// firing the listener below.
	menu.querySelector<HTMLButtonElement>("button:not([disabled])")?.focus({ preventScroll: true });
	// Opening a row near the edge may first scroll it into view. Let that
	// opening frame finish before treating a scroll as menu dismissal.
	requestAnimationFrame(() => {
		if (!menu.isConnected) return;
		window.addEventListener("resize", close);
		window.addEventListener("scroll", close, true);
	});
}

/** Choose the host a new session starts on. */
function openHostMenu(app: App, anchor: HTMLElement): void {
	const choices = newSessionHosts(app);
	const { menu, close } = openAnchoredMenu(anchor, "Choose a host", choices
		.map(choice => `<button type="button" role="menuitem" data-host="${escapeAttr(choice.host)}" data-target="${escapeAttr(choice.target ?? "")}"${choice.host === app.newSessionHost && choice.target === app.newSessionTarget ? ' aria-checked="true" class="chosen"' : ""}>${escapeAttr(choice.label)}</button>`)
		.join("") + (app.hostSetupEnabled ? '<button type="button" role="menuitem" data-add-host>Add Host…</button>' : ""), "start");
	menu.querySelector("[data-add-host]")?.addEventListener("click", () => { close(); app.hostSetup?.open(); });
	for (const el of menu.querySelectorAll<HTMLButtonElement>("[data-host]")) {
		el.addEventListener("click", () => {
			close();
			app.newSessionHost = el.dataset.host as string;
			app.newSessionTarget = el.dataset.target || undefined;
			rememberNewSession(app);
			paintHosts(app);
			paintTunnels(app);
			if (choices.find(choice => choice.target === app.newSessionTarget && choice.host === app.newSessionHost)?.pending) app.hostSetup?.open();
		});
	}
	armMenuDismissal(menu, close);
}

/** A body-level menu is not clipped by the independently scrolling list. */
function openSessionMenu(app: App, anchor: HTMLButtonElement, sessionId: string): void {
	const session = app.sessions.find((candidate) => candidate.sessionId === sessionId);
	if (!session) return;
	const title = session.title ?? session.cwd;
	// Archive is the reversible half of "stop this": the agent and its share of
	// the allocation go, the transcript stays and Resume brings it back. It is
	// meaningless for a session that is already history, and it must not
	// interrupt a turn — stopping mid-answer is what the composer's Stop is for.
	const historyOnly = isHistorySession(session);
	const archiveHint = session.native ? "Detach from the shared thread; terminal work continues" : session.busy ? "Stop the current answer before archiving" : "Stop the agent, keep the transcript";
	const { menu, close, position } = openAnchoredMenu(anchor, `Actions for ${title}`, `
		<p class="session-menu-info">${escapeAttr([session.publicHost ?? session.targetCluster ?? session.host, agentLabel(session.agent ?? "Agent"), relativeTime(session.lastActivity), session.detail].filter(Boolean).join(" · "))}</p>
		<button type="button" role="menuitem" data-session-action="rename">Rename</button>
		${historyOnly ? "" : `<button type="button" role="menuitem" data-session-action="archive" title="${escapeAttr(archiveHint)}" ${session.busy && !session.native ? "disabled" : ""}>${session.native ? "Archive attachment" : "Archive"}</button>`}
		<button class="danger" type="button" role="menuitem" data-session-action="delete">${session.native ? "Remove from Remote Agent" : "Delete"}</button>`);
	refreshOpenSessionMenu = () => {
		const current = app.sessions.find(candidate => candidate.sessionId === sessionId);
		const list = anchor.closest("#list")?.getBoundingClientRect();
		const button = anchor.getBoundingClientRect();
		if (!list || button.bottom <= list.top || button.top >= list.bottom || !current ||
			!!session.native !== !!current.native || historyOnly !== isHistorySession(current)) close();
		else position();
	};

	menu.querySelector<HTMLButtonElement>('[data-session-action="rename"]')?.addEventListener("click", () => {
		close();
		const raw = window.prompt("Rename session", title);
		if (raw === null) return;
		const next = sessionTitleFrom(raw);
		const current = app.sessions.find(candidate => candidate.sessionId === sessionId);
		if (!current || !next || next === current.title) return;
		current.title = next;
		app.transport.send({ type: "rename", sessionId, title: next });
		paintSectionList(app);
		if (app.current === sessionId) {
			const heading = document.querySelector<HTMLElement>("#detail-region .topbar .session-title");
			if (heading) heading.textContent = next;
		}
	});
	menu.querySelector<HTMLButtonElement>('[data-session-action="archive"]')?.addEventListener("click", () => {
		close();
		if (!confirm(session.native ? `Archive “${title}”?\n\nThe phone detaches. The native Codex thread and any active terminal work continue.` : `Archive \u201c${title}\u201d?\n\nIts agent is stopped, but the transcript stays in this list and can be resumed later.`)) return;
		// Optimistic: the hub has to talk to the host before the roster catches
		// up, and a row that keeps claiming to be running until it does reads as
		// a tap that did nothing.
		const current = app.sessions.find(candidate => candidate.sessionId === sessionId);
		if (!current || isHistorySession(current) || (current.busy && !current.native)) return;
		current.state = "archived";
		current.detail = "history only";
		current.busy = false;
		app.transport.send({ type: "archive", sessionId });
		paintSectionList(app);
	});
	menu.querySelector<HTMLButtonElement>('[data-session-action="delete"]')?.addEventListener("click", () => {
		close();
		const childCount = app.sessions.filter((candidate) => candidate.parentId === sessionId).length;
		const lineage = childCount ? `\n\n${childCount} child session${childCount === 1 ? "" : "s"} will remain.` : "";
		if (!confirm(session.native ? `Remove “${title}” from this phone?\n\nThe shared Codex thread and terminal work continue.${lineage}` : `Delete \u201c${title}\u201d?\n\nIts transcript is erased permanently.${lineage}`)) return;
		app.transport.send({ type: "close", sessionId });
	});
	armMenuDismissal(menu, close);
}

/**
 * The hub's own title rule, applied here so the optimistic row is not a guess.
 *
 * `titleFromPrompt` in the hub's session-registry.ts is the authority, and the
 * roster push overwrites whatever this produces — but a client that trimmed
 * differently made every over-long rename visibly flicker as the correction
 * arrived. Keep the two in step.
 */
const TITLE_MAX = 60;

function sessionTitleFrom(text: string): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > TITLE_MAX ? `${flat.slice(0, TITLE_MAX - 1)}…` : flat;
}

type SessionSignalKind = "working" | "failed" | "unread" | "pending" | "connected" | "none";
type SessionSignal = { kind: SessionSignalKind; label: string };

/**
 * How loud a signal is, for choosing one to stand for a whole collapsed tree.
 *
 * Not the same order as the precedence inside `sessionSignal`: there, a dead
 * session's own row must say "dead" rather than "unread", because the row is
 * already in front of the user. Here the question is which of several hidden
 * sessions is worth interrupting for, and a turn still running outranks one
 * that has already stopped.
 */
const SIGNAL_LOUDNESS: Record<SessionSignalKind, number> = {
	none: 0,
	connected: 1,
	pending: 2,
	unread: 3,
	failed: 4,
	working: 5,
};

/** The signals that justify a badge on a collapsed parent. */
const ATTENTION_SIGNALS: ReadonlySet<SessionSignalKind> = new Set<SessionSignalKind>(["working", "unread", "failed"]);

/**
 * Whether this device has yet opened the newest finished turn.
 *
 * Deliberately independent of lifecycle state. `completedSeq` is durable on the
 * hub and the read mark is durable in this browser, so a finished answer stays
 * unread across a link drop, a walltime handover and a hub restart — all of
 * which put a session into `reconnecting` without anyone having read anything.
 */
function isUnreadSession(app: App, session: SessionSummary): boolean {
	return (session.completedSeq ?? 0) > (app.readSessions.get(session.sessionId) ?? 0);
}

function sessionSignal(app: App, session: SessionSummary): SessionSignal {
	// Busy wins even while Slurm is still queueing the allocation: the user has
	// asked for work and there is an outstanding outcome.
	if (session.busy) return { kind: "working", label: "Working" };
	const ended = session.state === "dead" ? sessionEndStatus(session.detail ?? "") : undefined;
	// Confirmed failures need attention; an ordinary stop can still have an
	// unread answer, which retains its normal unread indicator below.
	if (ended?.tone === "error") return { kind: "failed", label: `Failed${session.detail ? `: ${session.detail}` : ""}` };
	// Archiving is an explicit "I am done with this", so it silences the dot.
	if (session.state !== "archived" && isUnreadSession(app, session)) {
		return { kind: "unread", label: "Finished, unread" };
	}
	if (ended) return { kind: "none", label: ended.label };
	switch (session.state) {
		case "running":
			return { kind: "connected", label: "Connected" };
		case "starting":
		case "queued":
			return { kind: "pending", label: session.detail ? `Starting: ${session.detail}` : "Starting" };
		case "reconnecting":
			return { kind: "pending", label: session.detail ? `Reconnecting: ${session.detail}` : "Reconnecting" };
		default:
			return { kind: "none", label: "History only" };
	}
}

/**
 * The loudest thing a collapsed row is hiding, when it is worth saying.
 *
 * Only the three attention signals get a badge. Rolling up "connected" too
 * would put a mark on almost every parent in the list and mean nothing.
 */
function hiddenSignal(app: App, hidden: readonly SessionSummary[]): SessionSignal | undefined {
	let best: SessionSignal | undefined;
	for (const session of hidden) {
		const signal = sessionSignal(app, session);
		if (!ATTENTION_SIGNALS.has(signal.kind)) continue;
		if (!best || SIGNAL_LOUDNESS[signal.kind] > SIGNAL_LOUDNESS[best.kind]) best = signal;
	}
	return best;
}

function storedNumberMap(key: string): Map<string, number> {
	try {
		const value = JSON.parse(localStorage.getItem(key) ?? "{}") as Record<string, unknown>;
		return new Map(Object.entries(value).filter((entry): entry is [string, number] => Number.isSafeInteger(entry[1])));
	} catch {
		return new Map();
	}
}

function storeNumberMap(key: string, values: ReadonlyMap<string, number>): void {
	localStorage.setItem(key, JSON.stringify(Object.fromEntries(values)));
}

function storedStringSet(key: string): Set<string> {
	try {
		const value = JSON.parse(localStorage.getItem(key) ?? "[]") as unknown;
		return new Set(Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []);
	} catch {
		return new Set();
	}
}

function storeStringSet(key: string, values: ReadonlySet<string>): void {
	localStorage.setItem(key, JSON.stringify([...values]));
}

/** Make a child selected by a deep link or transcript visible in its tree. */
function revealSessionTree(app: App, sessionId: string): void {
	let session = app.sessions.find((candidate) => candidate.sessionId === sessionId);
	let changed = false;
	const seen = new Set<string>();
	while (session?.parentId && !seen.has(session.parentId)) {
		const parentId = session.parentId;
		seen.add(parentId);
		const parent = app.sessions.find((candidate) => candidate.sessionId === parentId);
		// An orphan is promoted to a root by `asForest`, so it is already visible
		// and there is nothing to open. Recording its absent parent would only
		// leave an id in storage that no row can ever clear.
		if (!parent) break;
		if (!app.expandedSessionTrees.has(parentId)) {
			app.expandedSessionTrees.add(parentId);
			changed = true;
		}
		session = parent;
	}
	if (changed) storeStringSet(EXPANDED_TREES_KEY, app.expandedSessionTrees);
}

/**
 * Forget read marks and open trees for sessions the hub no longer has.
 *
 * Both maps are written on every finished turn and every disclosure tap, and
 * nothing else ever removes from them — so without this they grow for the life
 * of the browser profile, long outliving the sessions they describe.
 *
 * Guarded on a non-empty roster: an empty one is indistinguishable here from a
 * hub that came up before its state directory was mounted, and throwing away
 * every read mark on that would mark the whole list unread.
 */
function pruneDeviceState(app: App): void {
	if (app.sessions.length === 0) return;
	const present = new Set(app.sessions.map((session) => session.sessionId));
	for (const sessionId of app.modelCache.keys()) {
		if (!present.has(sessionId)) app.modelCache.delete(sessionId);
	}
	let read = false;
	for (const sessionId of app.readSessions.keys()) {
		if (!present.has(sessionId) && app.readSessions.delete(sessionId)) read = true;
	}
	if (read) storeNumberMap(READ_SESSIONS_KEY, app.readSessions);
	let trees = false;
	for (const sessionId of app.expandedSessionTrees) {
		if (!present.has(sessionId) && app.expandedSessionTrees.delete(sessionId)) trees = true;
	}
	if (trees) storeStringSet(EXPANDED_TREES_KEY, app.expandedSessionTrees);
}

/**
 * Repaint whichever list is currently in the list region.
 *
 * Both lists draw the same dots from the same summaries — a Codex row adopts
 * the signal of the live session behind its thread — so anything that changes a
 * signal has to be able to redraw either one without knowing which is up.
 */
function paintSectionList(app: App): void {
	syncFilters(app);
	paintList(app);
	paintCodex(app);
}

function markSessionRead(app: App, sessionId: string, through?: number, repaint = true): void {
	const completed = through ?? app.sessions.find((session) => session.sessionId === sessionId)?.completedSeq ?? 0;
	if (completed <= (app.readSessions.get(sessionId) ?? 0)) return;
	app.readSessions.set(sessionId, completed);
	storeNumberMap(READ_SESSIONS_KEY, app.readSessions);
	if (repaint) paintSectionList(app);
}

/**
 * Whether this device is driven by a mouse or trackpad rather than a finger.
 * Also used to position compact picker popovers later in this file.
 */
const FINE_POINTER = window.matchMedia("(pointer: fine)");
const PHONE_COMPOSER = window.matchMedia("(max-width: 599px)");

function isHistorySession(session: SessionSummary | undefined): boolean {
	return session?.state === "archived" || session?.state === "dead";
}

function openSession(app: App, sessionId: string, backTo: "sessions" | "codex" = "sessions"): void {
	app.screen = "session";
	app.backTo = backTo;
	app.section = backTo;
	app.current = sessionId;
	localStorage.setItem(LAST_SESSION_KEY, sessionId);
	app.transcript.reset();
	cancelPaint(app);
	app.replayUntil = undefined;
	app.replayBusy = undefined;
	app.historyScrollHeight = undefined;
	app.pendingForce = false;
	closeSheet(app);
	closeInspector(app);
	// Reopening the SAME session leaves `bindFileSession` nothing to notice, so
	// the panel has to be closed here as well: a report opened before a reload
	// should not be the first thing on screen after it.
	closeFileSheet();
	closeFileViewer();
	app.models = app.modelCache.get(sessionId);
	app.modelRequestId = undefined;
	app.modelsLoading = false;
	app.modelPending = undefined;
	app.reasoningPending = undefined;
	app.historyPreview = undefined;
	app.thinkingRequests.clear();
	app.stepRequests.clear();
	app.codexStepRequests.clear();

	const summary = app.sessions.find((s) => s.sessionId === sessionId);
 if (summary?.native?.subagent) app.transcript.hideInheritedNativeTurns(summary.native.threadId, summary.native.inheritedTurnIds);
	revealSessionTree(app, sessionId);
	markSessionRead(app, sessionId, undefined, false);
	// On a wide screen the list remains mounted beside the conversation, so its
	// selected row and newly-cleared unread dot need repainting immediately —
	// including when the row that was opened is a Codex thread.
	paintSectionList(app);
	// RUNNING describes the child process, not whether its transcript is short.
	// Every fresh session view starts from the same bounded tail.
	app.sessionHistory = { hasOlder: false, loading: true };
	app.inlineHistory = summary?.history
		? {
				host: summary.host,
				threadId: summary.history.threadId,
				source: summary.history.source,
				agent: summary.history.agent ?? summary.agent,
				entries: [],
				through: summary.history.through,
				hasOlder: false,
				loading: false,
			}
		: undefined;
	// The parent may have been closed while this child kept running; then there
	// is nothing to link to and the child simply stands on its own.
	const parent = summary?.parentId ? app.sessions.find((s) => s.sessionId === summary.parentId) : undefined;
	const screen = document.getElementById("detail-region") as HTMLElement;
	screen.innerHTML = `
		<header class="topbar session-topbar">
			${sidebarButton()}
			<div class="title">
				<div class="session-heading"><button class="connection-button" id="connection-button" type="button" popovertarget="session-status" aria-label="Connection details" title="Connection details" aria-expanded="false">${cableIcon(false)}</button><div class="session-title">${escapeAttr(summary?.title ?? summary?.cwd ?? "Session")}</div></div>
				<div class="session-subtitle">${escapeAttr(agentLabel(summary?.agent ?? "Agent"))} · ${escapeAttr(summary?.publicHost ?? (summary?.targetCluster ? `${summary.targetCluster} via ${summary.host}` : summary?.host ?? ""))}${summary?.native?.node ? ` · ${escapeAttr(summary.native.node)}` : ""}${summary?.cwd ? ` · ${escapeAttr(summary.cwd)}` : ""}</div>

			</div>
			<button class="top-action session-account" id="pi-account-chip" type="button" aria-label="Choose account" aria-haspopup="dialog" hidden>${icon("account")}<span></span></button>
			<button class="top-action watch-marker" id="session-watches" type="button" hidden>${icon("watches")}<span></span></button>
		</header>
		${parent ? `<button class="lineage" data-session="${escapeAttr(parent.sessionId)}">⟡ spawned by <span>${escapeAttr(parent.title ?? parent.cwd)}</span> ›</button>` : ""}
		<section class="session-status" id="session-status" popover="auto" aria-label="Session connection">
            <div class="connection-popover-heading"><span id="session-status-label" role="status"></span><button class="icon" type="button" popovertarget="session-status" popovertargetaction="hide" aria-label="Close connection details">×</button></div>
            <p class="connection-destination" id="connection-destination"></p>
            <div class="session-status-body">
                <div class="connection-section-label">RECENT CONNECTION EVENTS</div>
                <ol class="connection-events" id="session-connection-events" aria-label="Recent connection events"></ol>
                <details class="connection-technical" id="connection-technical"><summary>Technical details ${sectionChevron()}</summary><div class="native-details" id="native-details" hidden></div></details>
                <div class="session-status-footer">
                    <button class="status-log-button" id="view-session-log" type="button" aria-haspopup="dialog" aria-controls="session-log-dialog">View full log <span aria-hidden="true">↗</span></button>
                    <div class="session-id-row"><code id="session-id" title="${escapeAttr(sessionId)}" aria-label="Session ID: ${escapeAttr(sessionId)}">${escapeAttr(sessionId.slice(0, 8))}…${escapeAttr(sessionId.slice(-4))}</code><button class="icon copy-session-id" id="copy-session-id" type="button" aria-label="Copy session ID" title="Copy session ID">${icon("copy")}</button><span class="copy-feedback" id="session-copy-feedback" role="status"></span></div>
                </div>
            </div>
        </section>
		<dialog class="session-log-dialog" id="session-log-dialog" aria-labelledby="session-log-title" aria-describedby="session-log-hint">
			<header><h2 id="session-log-title">Connection log</h2><button class="icon" id="close-session-log" type="button" aria-label="Close connection log" autofocus>×</button></header>
			<p id="session-log-hint">Connection events from the loaded conversation history.</p>
			<pre id="session-connection-log" tabindex="0" aria-label="Connection events"></pre>
		</dialog>
		<div class="history-prefix" hidden>
			<button id="session-earlier" type="button" hidden></button>
			${summary?.history ? `<button id="inline-earlier" type="button" hidden></button>` : ""}
		</div>
		<div class="conversation-body">
			<div class="transcript" id="transcript" tabindex="-1"><div class="native-panel" id="native-panel" hidden></div><div class="delivery-panel" id="delivery-panel" hidden></div></div>
			<div class="composer" id="session-composer"></div>
		</div>`;
	document.getElementById("session-watches")?.addEventListener("click", () => app.watches?.open(sessionId));
	paintSessionWatches(app);
	// Expansion belongs to the conversation, not to this visit of it. The set is
	// kept on the app and handed over by reference, so a tool card left open is
	// still open after a trip to the list — which, on a desktop where the list
	// never goes away, is a trip the user makes constantly.
	let expanded = app.expandedBySession.get(sessionId);
	if (!expanded) {
		expanded = new Set<string>();
		app.expandedBySession.set(sessionId, expanded);
	}
	const transcriptElement = document.getElementById("transcript") as HTMLElement;
	// Which machine this transcript's paths are on — docs/files.md. The session
	// id is what travels; the host name is carried only so a message can name
	// the machine the reader is waiting on.
	bindFileSession(sessionId, summary?.host);
	app.view = new TranscriptView(transcriptElement, expanded, {
		onInspect: (tool) => openInspector(app, sessionId, tool.id),
		getSession: (id) => app.sessions.find((session) => session.sessionId === id),
		onPaint: (el) => hydrateFiles(el),
		onLoadSteps: (steps) => requestActivitySteps(app, steps),
	});
	// A fresh mount of the transcript starts at the newest output and following
	// it; the previous element is gone, and so are its listeners.
	const footer = document.getElementById("session-composer")!;
	installHistoryPaging(app, transcriptElement, footer);
	footer.addEventListener("focusout", () => requestAnimationFrame(() => {
		const form = footer.querySelector("form[data-editing]");
		// A drag through the transcript should finish before a tap collapses the editor.
		if (!form || !footer.isConnected || footer.contains(document.activeElement) || app.sheet || app.follow?.pointerHeld) return;
		form.removeAttribute("data-editing");
		updateControls(app);
	}));
	// The opening tail is already on its way, and has room for its progress.
	paintOlderSlot(app);
	document.getElementById("copy-session-id")?.addEventListener("click", async (event) => {
		const button = event.currentTarget as HTMLButtonElement;
		const feedback = document.getElementById("session-copy-feedback");
		try {
			await navigator.clipboard.writeText(sessionId);
			button.innerHTML = icon("check");
			if (feedback) feedback.textContent = "Copied";
			window.setTimeout(() => {
				button.innerHTML = icon("copy");
				if (feedback) feedback.textContent = "";
			}, 2000);
		} catch {
			const id = document.getElementById("session-id");
			if (id) {
				id.textContent = sessionId;
				const range = document.createRange();
				range.selectNodeContents(id);
				window.getSelection()?.removeAllRanges();
				window.getSelection()?.addRange(range);
			}
			if (feedback) feedback.textContent = "Select to copy";
		}
	});
 const connectionButton = document.getElementById("connection-button")!;
 const connectionPopover = document.getElementById("session-status")!;

 connectionPopover.addEventListener("toggle", () => {
  const open = connectionPopover.matches(":popover-open");
  connectionButton.setAttribute("aria-expanded", String(open));
  if (open) positionConnectionPopover();
 });

	const logDialog = document.getElementById("session-log-dialog") as HTMLDialogElement;
	document.getElementById("view-session-log")?.addEventListener("click", () => logDialog.showModal());
 logDialog.addEventListener("close", () => {
  if (!connectionPopover.isConnected) return;
  connectionPopover.showPopover();
  positionConnectionPopover();
  document.getElementById("view-session-log")?.focus();
 });
	document.getElementById("close-session-log")?.addEventListener("click", () => logDialog.close());
	logDialog.addEventListener("keydown", (event) => {
		if (event.key !== "Tab") return;
		const controls = [...logDialog.querySelectorAll<HTMLElement>("button, [tabindex='0']")];
		const first = controls[0];
		const last = controls.at(-1);
		if (event.shiftKey && document.activeElement === first) {
			event.preventDefault();
			last?.focus();
		} else if (!event.shiftKey && document.activeElement === last) {
			event.preventDefault();
			first?.focus();
		}
	});
	logDialog.addEventListener("click", (event) => {
		if (event.target !== logDialog) return;
		const bounds = logDialog.getBoundingClientRect();
		if (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom) logDialog.close();
	});
	paintSessionStatus(app);

	document.getElementById("back")?.addEventListener("click", () => (app.backTo === "codex" ? renderCodex(app) : renderList(app)));
	document.getElementById("inline-earlier")?.addEventListener("click", () => requestInlineHistory(app, true));
	// The only thing this control is now: the way back from a failed read, which
	// the scroll gesture deliberately will not spend itself on.
	document.getElementById("session-earlier")?.addEventListener("click", () => requestSessionHistory(app));
	// Jump to the parent, and to a session this one started. Both are ordinary
	// sessions, so both are just openSession — the lineage is navigation, not a
	// different kind of thing.
	document.querySelector<HTMLElement>(".lineage")?.addEventListener("click", (ev) => {
		openSession(app, (ev.currentTarget as HTMLElement).dataset.session as string);
	});
	document.getElementById("transcript")?.addEventListener("click", (ev) => {
		if (PHONE_COMPOSER.matches) {
			const form = document.querySelector("#composer[data-editing]");
			if (form) {
				if (document.activeElement instanceof HTMLElement && form.contains(document.activeElement)) document.activeElement.blur();
				form.removeAttribute("data-editing");
				updateControls(app);
			}
		}
		const action = (ev.target as HTMLElement).closest<HTMLElement>(".related-action");
		if (action) {
			ev.preventDefault();
			const id = action.dataset.relatedTool;
			if (!id) return;
			const from = action.dataset.historyFrom ? Number(action.dataset.historyFrom) : undefined;
			const through = action.dataset.historyThrough ? Number(action.dataset.historyThrough) : undefined;
			if (!app.view?.openRelatedTool({ id, from, through }) && from !== undefined && through !== undefined) {
				requestSessionSteps(app, from, through, id);
			}
			return;
		}
		// A path the agent named. Taken first: a figure sits inside prose, and
		// the card underneath it would otherwise fold away under the tap.
		if (handleFileClick(ev.target as HTMLElement)) {
			ev.preventDefault();
			ev.stopPropagation();
			return;
		}
		const thinking = (ev.target as HTMLElement).closest<HTMLElement>(".deferred-thinking");
		if (thinking) {
			ev.preventDefault();
			requestSessionReasoning(app, thinking);
			return;
		}
		const link = (ev.target as HTMLElement).closest<HTMLElement>(".open-child");
		if (!link) return;
		ev.preventDefault();
		openSession(app, link.dataset.session as string);
	});
	// A path is an <a> with no href — there is no URL to follow — so the
	// keyboard activation a real link would get has to be routed by hand.
	document.getElementById("transcript")?.addEventListener("keydown", (ev) => {
		if (ev.key !== "Enter" && ev.key !== " ") return;
		if (!handleFileClick(ev.target as HTMLElement)) return;
		ev.preventDefault();
	});

	paintSessionComposer(app);

	// A fresh view starts at the tail. Reconnects still use the ordinary cursor
	// path, so this changes history opening without weakening gapless resume.
	app.transport.resetCursor(sessionId);
	app.transport.attach(sessionId, 0, true);
	if (app.inlineHistory) requestInlineHistory(app, false);
	// Which model this session is actually on is a question only the agent can
	// answer, so ask on open rather than showing the pin and hoping. A session
	// that is not up yet answers immediately with what it WOULD start on.
	paintComposerControls(app);
	requestModels(app);
	setPane(app);
	// The list stays mounted beside this session on a wide screen, so whichever
	// one it is has to follow what is open rather than being redrawn only when
	// the list itself is re-entered.
	if (app.section === "codex") paintCodex(app);
	else paintList(app);
	syncRoute(app);
}

/** Only replace the footer when its mode changes; leave the transcript mounted. */
function paintSessionComposer(app: App): void {
	const footer = document.getElementById("session-composer");
	const sessionId = app.current;
	const session = app.sessions.find((candidate) => candidate.sessionId === sessionId);
	if (!footer || !session || !sessionId || app.screen !== "session") return;
	const attempt = app.resumeAttempts.get(sessionId);
	const historyOnly = isHistorySession(session) || !!attempt;
	const readOnly = nativeReadOnlyReason(session.native);
	const mode = readOnly ? historyOnly ? "readonly-history" : "readonly" : historyOnly ? "history" : "live";
	const transcript = document.getElementById("transcript");
	const scrollTop = transcript?.scrollTop ?? 0;
	if (footer.dataset.mode !== mode) {
		if (app.sheet) closeSheet(app, false);
		const draft = footer.querySelector<HTMLTextAreaElement>("#input")?.value ?? footer.dataset.draft ?? "";
		footer.dataset.draft = draft;
		footer.dataset.mode = mode;
		footer.classList.toggle("history-actions", historyOnly);
		footer.innerHTML = readOnly
   ? `<div class="resume-panel"><p role="status" id="subagent-readonly"></p>${historyOnly ? '<button class="primary resume-button" id="resume" type="button">Reconnect view</button><p class="resume-error" id="resume-error" role="alert" hidden></p>' : ''}</div>`
   : historyOnly
			? `<div class="resume-panel">
				<p class="resume-status resume-status-row" id="resume-status" role="status"></p>
				${composerControls()}
				<button class="primary resume-button" id="resume" type="button">Resume session</button>
				<p class="resume-error" id="resume-error" role="alert" hidden></p>
			</div>`
			: `<form class="composer-box" id="composer">
				<textarea id="input" rows="1" aria-label="Message the agent" placeholder="Message the agent" autocapitalize="sentences" enterkeyhint="enter"></textarea>
				<label for="input" class="draft-preview" aria-hidden="true"></label>
				${composerControls()}
				${contextRingMarkup()}
				<button class="primary send" id="send" type="submit" aria-label="Send">↑</button>
			</form>`;
		footer.insertAdjacentHTML("afterbegin", `<button type="button" class="jump-latest" aria-label="Jump to latest" title="Jump to latest" aria-controls="transcript">${icon("arrow-down")}</button>`);
		const jump = footer.querySelector<HTMLButtonElement>(".jump-latest")!;
		jump.addEventListener("pointerdown", (event) => event.preventDefault());
		jump.addEventListener("click", () => {
			if (document.activeElement === jump) {
				const destination = footer.querySelector<HTMLTextAreaElement>("form[data-editing] textarea") ?? transcript;
				destination?.focus({ preventScroll: true });
			}
			app.follow?.jumpToLatest();
		});
		for (const kind of ["model", "reasoning"] as const) {
			document.getElementById(kind)?.addEventListener("click", () => openSheet(app, kind));
		}
		document.getElementById("resume")?.addEventListener("click", () => {
			const pending = app.resumeAttempts.get(sessionId);
			if (app.connection !== "online" || (pending && !pending.error)) return;
			app.resumeAttempts.set(sessionId, { afterSeq: Math.max(session.seq, app.transport.cursorFor(sessionId)) });
			paintSessionComposer(app);
			app.transport.send({ type: "resume", sessionId });
		});
		bindSessionComposer(app, sessionId);
		bindContextRing(footer);
		paintComposerControls(app);
		const input = document.getElementById("input") as HTMLTextAreaElement | null;
		if (input) { input.value = draft; autoGrow(input); }
		if (!historyOnly && usingKeyboard() && !PHONE_COMPOSER.matches) input?.focus({ preventScroll: true });
	}
	if (readOnly) {
  const explanation = document.getElementById("subagent-readonly");
  if (explanation) explanation.textContent = readOnly;
  const reconnect = document.getElementById("resume") as HTMLButtonElement | null;
  if (reconnect) {
   const pending = !!attempt && !attempt.error;
   reconnect.disabled = pending || app.connection !== "online";
   reconnect.setAttribute("aria-busy", String(pending));
   reconnect.textContent = pending ? "Reconnecting view…" : "Reconnect view";
   const error = document.getElementById("resume-error");
   if (error) { error.hidden = !attempt?.error; error.textContent = attempt?.error ?? ""; }
  }
  return;
 }
	paintContextRing(footer, session.contextUsage, app.connection === "online");
	if (historyOnly) {
		const pending = !!attempt && !attempt.error;
		const button = document.getElementById("resume") as HTMLButtonElement;
		button.disabled = pending || app.connection !== "online" || !!app.modelPending || !!app.reasoningPending;
		button.setAttribute("aria-busy", String(pending));
		button.textContent = pending ? "Resuming…" : attempt?.error ? "Retry resume" : "Resume session";
		for (const trigger of footer.querySelectorAll<HTMLButtonElement>(".composer-controls .chip")) {
			trigger.disabled = pending;
		}
		const status = document.getElementById("resume-status")!;
		const ended = sessionEndStatus(session.detail ?? "");
		status.textContent = app.connection !== "online" ? "Waiting for your connection…"
			: pending ? session.state === "queued" ? "Waiting for a machine. Your conversation will open when it is ready." : `Resuming on ${session.host}…`
			: session.state === "archived" ? "Session archived. Resume to continue."
			: ended.tone === "error" ? "Session failed. Resume to try again." : `${ended.label}. Resume to continue.`;
		status.dataset.tone = !pending && session.state !== "archived" ? ended.tone : "neutral";
		const error = document.getElementById("resume-error")!;
		error.hidden = !attempt?.error;
		error.textContent = attempt?.error ?? "";
	}
	// A footer changing height must not move the message the reader is on.
	if (transcript && transcript.scrollTop !== scrollTop) {
		transcript.scrollTop = scrollTop;
		app.follow?.settle();
	}
}

function updateResumeAttempt(app: App, session: SessionSummary, seq: number): void {
	const attempt = app.resumeAttempts.get(session.sessionId);
	if (!attempt || seq <= attempt.afterSeq) return;
	if (session.state === "running") app.resumeAttempts.delete(session.sessionId);
	else if (isHistorySession(session) && !attempt.error) attempt.error = "Could not resume this session. See Details for the reason, then try again.";
}

function bindSessionComposer(app: App, sessionId: string): void {
	document.getElementById("send")?.addEventListener("click", (event) => {
		const button = event.currentTarget as HTMLButtonElement;
		if (nativeReadOnlyReason(app.sessions.find(session => session.sessionId === sessionId)?.native) || button.dataset.mode !== "stop") return;
		event.preventDefault();
		app.transport.send({ type: "abort", sessionId });
		app.transcript.notice("Stopping…", "info");
		app.pendingForce = true;
		paint(app);
	});
	const input = document.getElementById("input") as HTMLTextAreaElement | null;
	const form = document.getElementById("composer") as HTMLFormElement | null;
	if (!input || !form) return;
	form.querySelector(".draft-preview")?.addEventListener("click", (event) => {
		// Focus from the tap itself so the keyboard opens without revealing the
		// collapsed field by scrolling its ancestors.
		event.preventDefault();
		input.focus({ preventScroll: true });
	});
	input.addEventListener("focus", () => {
		form.setAttribute("data-editing", "");
		autoGrow(input);
		updateControls(app);
	});
	form.addEventListener("pointerdown", (event) => {
		const button = (event.target as Element).closest("button");
		if (!button || !form.hasAttribute("data-editing")) return;
		if (document.activeElement === input && (event.pointerType === "touch" || PHONE_COMPOSER.matches)) {
			// Blurring here can close the keyboard and move Send before click.
			// Keep the field focused and let the completed tap activate the button.
			event.preventDefault();
		} else if (PHONE_COMPOSER.matches) {
			// Safari can leave focus outside the footer when tapping between controls.
			button.focus({ preventScroll: true });
		}
	});
	form.addEventListener("submit", (ev) => {
		ev.preventDefault();
		if (app.sessions.find(session => session.sessionId === sessionId)?.native?.handoff || nativeReadOnlyReason(app.sessions.find(session => session.sessionId === sessionId)?.native)) return;
		const message = input.value.trim();
		if (!message) return;
		const requestId = nextHistoryRequest(app, `prompt:${sessionId}`);
		app.outbox.add(requestId, sessionId, message);
		app.turn = { sentAt: Date.now() };
		app.transport.send({ type: "prompt", requestId, sessionId, message });
		input.value = "";
		autoGrow(input);
		// Show it at once. The hub logs the same prompt so it survives replay;
		// echoLocal remembers this one so the echo is not rendered twice.
		app.transcript.echoLocal(message, requestId);
		app.pendingForce = true;
		paint(app);
	});
	input.addEventListener("keydown", (ev) => {
		// On touch devices Return edits the draft. A desktop keyboard keeps
		// Enter to send and Shift+Enter for a newline.
		if (ev.key !== "Enter" || !usingKeyboard() || ev.shiftKey || ev.isComposing || ev.keyCode === 229) return;
		ev.preventDefault();
		form.requestSubmit();
	});
	input.addEventListener("input", () => {
		autoGrow(input);
		updateControls(app);
	});
}

function requestSessionHistory(app: App): void {
	const history = app.sessionHistory;
	if (!history || history.loading || !history.hasOlder || history.before === undefined || !app.current) return;
	const transcript = document.getElementById("transcript");
	app.historyScrollHeight = transcript?.scrollHeight;
	const requestId = nextHistoryRequest(app, `session-history:${app.current}`);
	history.loading = true;
	history.error = undefined;
	history.requestId = requestId;
	paintSessionHistoryControl(app);
	history.sent = app.transport.send({ type: "session_history_read", requestId, sessionId: app.current, before: history.before });
}

/**
 * Ask again for history whose answer went down with the socket.
 *
 * A read the hub received is answered on that socket or not at all, and a
 * history left `loading` never asks again: the view waited for good, and
 * upward paging refused to start because a page was apparently still coming.
 * So when the socket goes, each read written to it is asked for again — into
 * the queue, which the next socket flushes. A read that was only ever queued
 * is still in there, and asking again would fetch it twice.
 *
 * The session's opening tail is not one of these. It rides on the attach, and
 * the transport asks for it again when it re-attaches.
 */
function reissueLostHistoryReads(app: App): void {
	if (app.screen === "history") {
		const preview = app.historyPreview;
		// Its first page if that is what was lost, and otherwise an older one.
		if (preview?.loading && preview.sent) {
			preview.loading = false;
			requestPreviewChunk(app, preview.entries.length > 0);
		}
		return;
	}
	if (app.screen !== "session") return;
	const session = app.sessionHistory;
	if (session?.loading && session.sent) {
		session.loading = false;
		requestSessionHistory(app);
	}
	const inline = app.inlineHistory;
	if (inline?.loading && inline.sent) {
		inline.loading = false;
		requestInlineHistory(app, inline.entries.length > 0);
	}
}

/**
 * The way back from a failed read, and nothing else.
 *
 * Not progress: that is drawn inside the transcript, and `paintOlderSlot` says
 * why it cannot live in this row. Nor a "load earlier messages" control:
 * reading back through a conversation is scrolling up, and a button the reader
 * has to find and press instead is a worse answer than the gesture they were
 * already making. See `installHistoryPaging`, which is what makes the gesture
 * enough on its own.
 *
 * A failed read is the exception, and stays a button. One retry costs a remote
 * `codex` subprocess or a bounded-but-real hub read, so it must not be spent
 * by a flick — the automatic path refuses while `error` is set, and this is
 * the way back.
 */
function paintSessionHistoryControl(app: App): void {
	paintOlderSlot(app);
	const history = app.sessionHistory;
	const control = document.getElementById("session-earlier") as HTMLButtonElement | null;
	if (!history || !control) return;
	control.hidden = !history.error;
	control.textContent = history.error ? "Earlier messages are temporarily unavailable — tap to retry" : "";
	paintHistoryPrefix(control.parentElement);
}

/**
 * Room at the top of the transcript for older pages, and the progress drawn in it.
 *
 * Inside the scroll area, never above it. Progress used to be a row over the
 * transcript, so showing it shrank the scroller by its own height and the
 * lines under the reader's finger dropped by that much — then rose again when
 * the page landed, in the same frame the page was prepended. Two jolts a page,
 * on the gesture that asked for it.
 *
 * So the room is kept for as long as there may be anything older, and a load
 * changes only what is drawn in it (`aria-busy`), never its size. It goes when
 * the last page arrives: the paint that removes it runs before the page is
 * measured, so the height it gives back is inside the anchor's difference.
 */
function paintOlderSlot(app: App): void {
	const transcript = document.getElementById("transcript");
	if (!transcript) return;
	const histories = app.screen === "history" ? [app.historyPreview] : [app.sessionHistory, app.inlineHistory];
	const loading = histories.some((history) => history?.loading);
	transcript.toggleAttribute("data-older", loading || histories.some((history) => history?.hasOlder));
	transcript.setAttribute("aria-busy", String(loading));
}

function paintHistoryPrefix(prefix: HTMLElement | null): void {
	if (!prefix) return;
	prefix.hidden = [...prefix.children].every((child) => (child as HTMLElement).hidden);
}

/** Begin fetching before the viewport actually reaches the first loaded row. */
const SESSION_HISTORY_PREFETCH_PX = 640;

/**
 * Earlier pages, pulled in by scrolling up.
 *
 * What buys a page is an upward GESTURE, never a scroll position. That
 * distinction is the whole of this: every page costs a bounded but real read
 * on the hub, and a chain keyed on "the reader is near the top" feeds itself,
 * because each page it prepends leaves the reader near the top again. A real
 * session paged in one collapsed step group at a time — ~40 px of transcript
 * per read, over and over, with the phone pinned at the top and nobody
 * touching it. That is what the old three-page ceiling was for; it also meant
 * a long conversation could only be read back to its beginning by scrolling
 * down and up again, dozens of times, with nothing on screen to say so.
 *
 * Tying it to the gesture removes the runaway without a ceiling. Keep
 * scrolling up and pages keep arriving; stop, and nothing is asked for.
 *
 * Three signals, because at the edge one is not enough. Normally a page hands
 * the reader its own height back as headroom to scroll into, so `scroll` alone
 * would do — but a page can legitimately draw nothing (statuses with no row, a
 * snapshot of an answer a later page already drew in full), and then the
 * reader is pinned at `scrollTop` 0 with nothing left for a scroll event to
 * report. The wheel and the finger still say which way they meant to go.
 */
function installHistoryPaging(app: App, transcript: HTMLElement, composer?: HTMLElement): void {
	let lastTouch: number | undefined;
	const pull = (): void => maybeRequestOpenHistory(app, transcript);
	// Pins and page-anchor restores update FollowBottom synchronously. A
	// separate scroll listener can miss them when the browser coalesces the
	// opening jump and the reader's first upward scroll into one event.
	app.follow?.dispose();
	app.follow = new FollowBottom(transcript, composer, pull);
	transcript.addEventListener("wheel", (event) => {
		if (event.deltaY < 0) pull();
	}, { passive: true });
	transcript.addEventListener("touchstart", (event) => {
		lastTouch = event.touches[0]?.clientY;
	}, { passive: true });
	transcript.addEventListener("touchmove", (event) => {
		const y = event.touches[0]?.clientY;
		if (y === undefined) return;
		// A finger travelling DOWN the screen drags the transcript up.
		if (lastTouch !== undefined && y > lastTouch) pull();
		lastTouch = y;
	}, { passive: true });
}

function maybeRequestOpenHistory(app: App, element?: HTMLElement): void {
	const transcript = element ?? document.getElementById("transcript");
	if (!transcript || transcript.scrollTop > SESSION_HISTORY_PREFETCH_PX) return;
	if (app.screen === "history") {
		if (openable(app.historyPreview)) requestPreviewChunk(app, true);
		return;
	}
	if (app.screen !== "session" || app.replayUntil !== undefined) return;
	// A session page in flight owns the top of the transcript; the adopted
	// Codex prefix above it is only reachable once that has settled.
	if (app.sessionHistory?.loading) return;
	if (openable(app.sessionHistory)) {
		requestSessionHistory(app);
		return;
	}
	if (openable(app.inlineHistory)) requestInlineHistory(app, true);
}

/**
 * Is there an older page worth asking for unprompted?
 *
 * A failed read is not retried by the gesture that failed. One retry costs a
 * remote `codex` subprocess or a bounded-but-real hub read, and a flick is
 * many events: the way back from an error is the explicit control, which is
 * all that control is for now.
 */
function openable(history: { hasOlder: boolean; loading: boolean; error?: string } | undefined): boolean {
	return !!history && history.hasOlder && !history.loading && !history.error;
}

/**
 * Fill the viewport when there is nothing to scroll.
 *
 * Paging is a gesture, and a transcript shorter than its own viewport offers
 * no gesture to make — a session whose bounded tail is two lines long would
 * simply sit there. This is the one case where the chain may feed itself, and
 * it stops the moment there is something to scroll.
 */
function scheduleSessionHistoryPrefetch(app: App): void {
	window.requestAnimationFrame(() => {
		const transcript = document.getElementById("transcript");
		if (!transcript || transcript.scrollHeight > transcript.clientHeight) return;
		maybeRequestOpenHistory(app, transcript);
	});
}

/** The first row still on screen, how far below the top it sits, and the content height. */
interface ReaderPlace {
	row?: Element;
	offset: number;
	height: number;
}

/**
 * Where the reader is, taken just before a page is prepended.
 *
 * Holding their place means putting this row back where it was, which is not
 * the same as adding the page's height. Chrome and Firefox anchor the scroll
 * themselves when rows go in above the view, so adding the height on top of
 * that threw the reader a second page further down; a browser that does not
 * anchor needs all of it. The row's own movement is right whichever happened.
 */
function readerPlace(container: HTMLElement): ReaderPlace {
	const edge = container.getBoundingClientRect().top;
	for (const row of container.children) {
		const box = row.getBoundingClientRect();
		if (box.bottom > edge) return { row, offset: box.top - edge, height: container.scrollHeight };
	}
	return { offset: 0, height: container.scrollHeight };
}

function holdReaderPlace(container: HTMLElement, place: ReaderPlace): void {
	// A row the page merged into is rebuilt rather than moved: fall back to the
	// height, which is right at least where the browser does not anchor.
	container.scrollTop += place.row?.isConnected
		? place.row.getBoundingClientRect().top - container.getBoundingClientRect().top - place.offset
		: container.scrollHeight - place.height;
}

function requestSessionReasoning(app: App, button: HTMLElement): void {
	if (!app.current) return;
	const seq = Number(button.dataset.historySeq);
	const index = Number(button.dataset.historyBlock);
	if (!Number.isSafeInteger(seq) || !Number.isSafeInteger(index)) return;
	const requestId = nextHistoryRequest(app, `session-reasoning:${app.current}`);
	if (!app.transcript.setThinkingLoading(seq, index)) return;
	app.thinkingRequests.set(requestId, { seq, index });
	scheduleRedraw(app, false);
	app.transport.send({ type: "session_reasoning_read", requestId, sessionId: app.current, seq });
}

function requestActivitySteps(app: App, steps: StepsItem): void {
	if (steps.source === "codex") requestCodexSteps(app, steps.from, steps.through);
	else requestSessionSteps(app, steps.from, steps.through);
}

function requestSessionSteps(app: App, from: number, through: number, toolCallId?: string): void {
	if (!app.current) return;
	if (!Number.isSafeInteger(from) || !Number.isSafeInteger(through)) return;
	const itemId = app.transcript.setStepsLoading(from, through);
	if (!itemId) return;
	const requestId = nextHistoryRequest(app, `session-steps:${app.current}`);
	app.stepRequests.set(requestId, { from, through, itemId, toolCallId });
	scheduleRedraw(app, false);
	app.transport.send({ type: "session_steps_read", requestId, sessionId: app.current, from, through });
}

function requestCodexSteps(app: App, from: number, through: number): void {
	const history = app.screen === "history" ? app.historyPreview : app.inlineHistory;
	if (!history) return;
	if (!Number.isSafeInteger(from) || !Number.isSafeInteger(through)) return;
	const itemId = app.transcript.setStepsLoading(from, through, "codex");
	if (!itemId) return;
	const requestId = nextHistoryRequest(app, `codex-steps:${history.host}`);
	app.codexStepRequests.set(requestId, { host: history.host, threadId: history.threadId, from, through, itemId });
	scheduleRedraw(app, false);
	app.transport.send({
		type: "codex_history_steps_read",
		requestId,
		host: history.host,
		agent: history.agent,
		threadId: history.threadId,
		source: history.source,
		from,
		through,
		sessionId: app.screen === "session" ? app.current : undefined,
	});
}

function requestInlineHistory(app: App, older: boolean): void {
	const history = app.inlineHistory;
	if (!history || history.loading) return;
	if (older) {
		const transcript = document.getElementById("transcript");
		app.historyScrollHeight = transcript?.scrollHeight;
	}
	const requestId = nextHistoryRequest(app, `inline-history:${history.host}`);
	history.loading = true;
	history.error = undefined;
	history.requestId = requestId;
	paintInlineHistoryControl(app);
	history.sent = app.transport.send({
		type: "codex_history_read",
		requestId,
		host: history.host,
		agent: history.agent,
		threadId: history.threadId,
		source: history.source,
		before: older ? history.olderCursor : undefined,
		through: history.through,
		sessionId: app.current,
	});
}

function paintInlineHistoryControl(app: App): void {
	paintOlderSlot(app);
	const history = app.inlineHistory;
	const button = document.getElementById("inline-earlier") as HTMLButtonElement | null;
	if (!history || !button) return;
	button.hidden = !history.error;
	button.textContent = history.error ? "History unavailable — tap to retry" : "";
	paintHistoryPrefix(button.parentElement);
}

// ── message handling ──────────────────────────────────────────────────────────

function onMessage(app: App, msg: ServerMessage): void {
	if (app.watches?.receive(msg)) return;
	if (app.piAccounts?.receive(msg)) return;
	if (app.hostSetup?.receive(msg)) return;
	switch (msg.type) {
		case "ssh_hosts":
			app.sshTargets = msg.targets;
			if (app.newSessionTarget && !msg.targets.some(target => target.alias === app.newSessionTarget)) {
				app.newSessionTarget = undefined;
				rememberNewSession(app);
			}
			app.sshAgentHosts = msg.sshAgentHosts;
			app.hostSetupEnabled = true;
			paintHosts(app);
			syncFilters(app);
			return;
		case "authed":
			app.sshTargets = msg.sshTargets ?? [];
			app.sshAgentHosts = msg.sshAgentHosts ?? [];
			app.hostSetupEnabled = msg.hostSetup === true;
			app.hostRosterReady = true;
			app.hosts = msg.hosts;
			app.historyHosts = msg.historyHosts;
			app.historyAgents = msg.historyAgents ?? {};
			app.historySources = msg.historySources ?? app.historyHosts.map((host) => ({ host, agent: app.historyAgents[host] ?? "codex" }));
			app.hostAgents = msg.hostAgents ?? {};
			app.defaultAgents = msg.defaultAgents ?? {};
			// An interrupted page request will not receive a response on the new
			// socket. Reset it so opening history or reconnecting can fetch again.
			for (const page of app.historyPages.values()) {
				if (page.loading) { page.loading = false; page.loaded = false; page.requestId = undefined; }
			}
			paintHosts(app);
			paintTunnels(app);
			paintSectionList(app);
			if (app.screen === "codex") requestVisibleHistory(app);
			return;

		case "host_status":
			app.hostStatuses = msg.hosts;
			app.hostStatusesCurrent = true;
			paintTunnels(app);
			return;

		case "sessions": {
            const oldAccountSession = app.sessions.find(s => s.sessionId === app.current);
            const newAccountSession = msg.sessions.find(s => s.sessionId === app.current);
            const accountChanged = oldAccountSession && newAccountSession && !newAccountSession.piAccountSwitch &&
                (oldAccountSession.piAccountSwitch || JSON.stringify(oldAccountSession.piAccounts) !== JSON.stringify(newAccountSession.piAccounts));
            if (accountChanged && app.current) { app.modelCache.delete(app.current); app.models = undefined; }
			app.sessions = msg.sessions;
   if (newAccountSession?.native?.subagent && app.transcript.hideInheritedNativeTurns(newAccountSession.native.threadId, newAccountSession.native.inheritedTurnIds)) scheduleRedraw(app, false);
            if (accountChanged) requestModels(app);
			for (const session of msg.sessions) {
				const attempt = app.resumeAttempts.get(session.sessionId);
				if (attempt?.recheck) {
					attempt.recheck = false;
					if (isHistorySession(session)) attempt.error = "The session is still stopped. Try resuming again.";
				}
				updateResumeAttempt(app, session, session.seq);
			}
			pruneDeviceState(app);
			// A completed turn that arrives while its conversation is visibly open
			// has already been read on this device. Hidden/background tabs retain the
			// green dot until the user comes back.
			if (app.current && document.visibilityState === "visible") {
				markSessionRead(app, app.current, undefined, false);
			}
			reconcileActiveHistory(app);
			// A URL named a session before the roster carrying it had arrived.
			// One shot: if it is still not here, the deep link is stale and the
			// list the user is already looking at is the right answer.
			if (app.pendingSession) {
				const wanted = app.pendingSession;
				app.pendingSession = undefined;
				if (msg.sessions.some((s) => s.sessionId === wanted)) {
					openSession(app, wanted);
					return;
				}
			}
			// The session we are looking at was closed (here or from another
			// device) — do not leave a dead screen up.
			if (app.current && !msg.sessions.some((s) => s.sessionId === app.current)) {
				app.backTo === "codex" ? renderCodex(app) : renderList(app);
				return;
			}
			// Both regions are mounted now, so the list is repainted whatever the
			// detail region happens to be showing — on a wide screen it is in
			// view the entire time a session is open.
			paintSectionList(app);
			if (app.screen === "session") {
				// Renames and pins both travel on the summary, so changes made from
				// another device reach an already-open conversation as well as its row.
				const current = msg.sessions.find((session) => session.sessionId === app.current);
				const heading = document.querySelector<HTMLElement>("#detail-region .topbar .session-title");
				if (current && heading) heading.textContent = current.title ?? current.cwd;
				const selection = selectedModel(app, app.current);
				paintCacheNotice(current?.contextUsage, selection && splitModelSelection(selection).model, app.connection === "online");
				paintSessionComposer(app);
				paintComposerControls(app);
				paintSessionStatus(app);
				scheduleRedraw(app, false);
			}
			return;
		}

		case "created":
			{
				app.creating = false;
				const backTo = app.screen === "codex" || app.screen === "history" ? "codex" : "sessions";
				const optimistic: SessionSummary = {
					sessionId: msg.sessionId,
					host: msg.host,
					targetCluster: msg.targetCluster,
					cwd: msg.cwd,
					title: msg.title,
					state: "starting",
					createdAt: Date.now(),
					lastActivity: Date.now(),
					seq: 0,
					agent: msg.agent,
					history: msg.history,
					codexThreadId: msg.history?.threadId,
				};
				const found = app.sessions.findIndex((session) => session.sessionId === msg.sessionId);
				if (found >= 0) app.sessions[found] = { ...app.sessions[found], ...optimistic };
				else app.sessions = [optimistic, ...app.sessions];
				app.adoptRequestId = undefined;
				openSession(app, msg.sessionId, backTo);
				return;
			}

		case "codex_history_page": {
			const page = pageFor(app, msg.host, msg.agent);
			if (!isCurrentRequest(page.requestId, msg.requestId)) return;
			page.threads = mergeHistoryThreads(page.threads, msg.threads.map((thread) => ({ ...thread, agent: thread.agent ?? msg.agent ?? app.historyAgents[msg.host] ?? "codex" })));
			page.nextCursor = msg.nextCursor;
			page.hasMore = msg.hasMore;
			page.loading = false;
			page.loaded = true;
			page.error = undefined;
			page.requestId = undefined;
			paintCodex(app);
			return;
		}

		case "codex_history_chunk": {
			const target =
				app.historyPreview && isCurrentRequest(app.historyPreview.requestId, msg.requestId)
					? app.historyPreview
					: app.inlineHistory && isCurrentRequest(app.inlineHistory.requestId, msg.requestId)
					? app.inlineHistory
					: undefined;
			if (!target || target.host !== msg.host || target.threadId !== msg.threadId) return;
			target.entries = prependHistoryEntries(target.entries, msg.entries);
			target.through = msg.through;
			target.olderCursor = msg.olderCursor;
			target.hasOlder = msg.hasOlder;
			target.loading = false;
			target.error = undefined;
			target.requestId = undefined;
			app.transcript.setHistory(target.entries);
			const container = document.getElementById("transcript");
			// An older page holds the reader's place; a first one opens at the end.
			const place = container && app.historyScrollHeight !== undefined ? readerPlace(container) : undefined;
			app.historyScrollHeight = undefined;
			app.view?.render(app.transcript.items, app.transcript.busy);
			// Repaint the controls before measuring. When the last page arrives, the
			// room kept above the rows for older pages goes with it, and the row
			// must be measured where that leaves it.
			paintPreviewControls(app);
			paintInlineHistoryControl(app);
			if (container) {
				if (place) holdReaderPlace(container, place);
				else container.scrollTop = container.scrollHeight;
				// Holding the reader's place across a page is not them leaving the bottom.
				app.follow?.settle();
			}
			scheduleSessionHistoryPrefetch(app);
			return;
		}

		case "codex_history_steps": {
			const pending = app.codexStepRequests.get(msg.requestId);
			if (
				!pending ||
				pending.host !== msg.host ||
				pending.threadId !== msg.threadId ||
				pending.from !== msg.from ||
				pending.through !== msg.through
			) return;
			app.codexStepRequests.delete(msg.requestId);
			const itemId = app.transcript.resolveCodexSteps(msg.from, msg.through, msg.entries);
			if (itemId !== pending.itemId) return;
			app.view?.refreshSteps(itemId);
			scheduleRedraw(app, false);
			return;
		}

		case "session_history_chunk": {
			const history = app.sessionHistory;
			if (
				!history ||
				msg.sessionId !== app.current ||
				!isCurrentRequest(history.requestId, msg.requestId)
			) return;
			history.before = msg.before;
			history.hasOlder = msg.hasOlder;
			history.loading = false;
			history.error = undefined;
			history.requestId = undefined;
			app.transcript.prependHistory(msg.entries);
			if (!msg.hasOlder && msg.trimmed) app.transcript.markStartTrimmed();
			paintSessionStatus(app);
			const container = document.getElementById("transcript");
			const place = container && app.historyScrollHeight !== undefined ? readerPlace(container) : undefined;
			app.historyScrollHeight = undefined;
			app.view?.render(app.transcript.items, app.transcript.busy);
			paintSessionHistoryControl(app);
			if (container && place) {
				holdReaderPlace(container, place);
				app.follow?.settle();
			}
			scheduleSessionHistoryPrefetch(app);
			return;
		}

		case "session_reasoning": {
			const pending = app.thinkingRequests.get(msg.requestId);
			if (!pending || msg.sessionId !== app.current || pending.seq !== msg.seq) return;
			app.thinkingRequests.delete(msg.requestId);
			if (app.transcript.resolveThinking(msg.seq, msg.blocks)) scheduleRedraw(app, false);
			return;
		}

		case "session_steps": {
			const pending = app.stepRequests.get(msg.requestId);
			if (
				!pending ||
				msg.sessionId !== app.current ||
				pending.from !== msg.from ||
				pending.through !== msg.through
			) return;
			app.stepRequests.delete(msg.requestId);
			const itemId = app.transcript.resolveSteps(msg.from, msg.through, msg.entries, msg.omitted);
			if (itemId !== pending.itemId) return;
			app.view?.refreshSteps(itemId);
			if (pending.toolCallId) app.view?.openRelatedTool({ id: pending.toolCallId, from: msg.from, through: msg.through });
			scheduleRedraw(app, false);
			return;
		}

		case "history_steps":
			if (msg.sessionId !== app.current) return;
			if (app.transcript.applyHistoricalSteps(msg)) scheduleRedraw(app, false);
			noteReplayProgress(app, msg.seq);
			return;

		case "attached": {
			if (msg.sessionId !== app.current) return;
			if (msg.hasOlder !== undefined && app.sessionHistory) {
				app.sessionHistory.before = msg.before;
				app.sessionHistory.hasOlder = msg.hasOlder;
				app.sessionHistory.loading = false;
				app.sessionHistory.error = undefined;
				if (!msg.hasOlder && msg.trimmed) app.transcript.markStartTrimmed();
				paintSessionHistoryControl(app);
			}
			// Deliberately not the runner's wording (see `sessionEndStatus`): this
			// one means the hub's own log no longer reaches back to the cursor,
			// which is rotation rather than anything the connection did.
			if (msg.gap) app.transcript.notice("Output from while you were away is no longer kept on the hub.", "warn");
			// `attached` arrives ahead of the entries it announces, so its seq is
			// the mark to reach before the transcript is worth drawing at all.
			app.replayBusy = msg.busy;
			app.replayUntil = msg.seq > msg.since ? msg.seq : undefined;
			if (app.replayUntil === undefined) reconcileReplayActivity(app);
			// Force: a fresh attach should land at the bottom of the transcript.
			scheduleRedraw(app, true);
			if (app.replayUntil === undefined) scheduleSessionHistoryPrefetch(app);
			return;
		}

		case "prompt_accepted": {
			if (msg.requestId) app.outbox.settle(msg.requestId);
			// Native acceptance precedes the transcript echo. Keep its local
			// presentation slot until reconciliation can replace it atomically.
			paintNative(app);
			if (app.turn && app.turn.ackMs === undefined) app.turn.ackMs = Date.now() - app.turn.sentAt;
			if (msg.sessionId !== app.current) return;
			// Sending is also a subscription operation on the hub. Reassert the
			// cursor once it acknowledges the prompt so an adoption/reconnect race
			// cannot leave the answer only in the on-disk session log.
			app.transport.attach(msg.sessionId);
			return;
		}

		case "event": {
			app.debugSeq = Math.max(app.debugSeq ?? 0, msg.seq);
			const eventType = (msg.event as { type?: unknown } | undefined)?.type;
			const summary = app.sessions.find((session) => session.sessionId === msg.sessionId);
			if (summary && typeof eventType === "string" && eventType.startsWith("native_")) {
				summary.native = applyNativeEvent(summary.native, msg.event);
    if (msg.sessionId === app.current && summary.native?.subagent && app.transcript.hideInheritedNativeTurns(summary.native.threadId, summary.native.inheritedTurnIds)) scheduleRedraw(app, false);
				if (msg.sessionId === app.current) { paintSessionComposer(app); paintNative(app); }
			}
			// Lifecycle events replay when a conversation opens. They describe the
			// past, while the roster/`attached.busy` describe now, so only live-edge
			// events may change the Recents indicator.
			const liveLifecycle = app.replayUntil === undefined || msg.seq > app.replayUntil;
			if (summary && liveLifecycle && eventType === "agent_start") {
				summary.busy = true;
				paintSectionList(app);
			} else if (summary && liveLifecycle && eventType === "agent_end") {
				summary.busy = false;
				summary.completedSeq = Math.max(summary.completedSeq ?? 0, msg.seq);
				if (msg.sessionId === app.current && document.visibilityState === "visible") {
					markSessionRead(app, msg.sessionId, msg.seq, false);
				}
				paintSectionList(app);
			}
			// The hub echoes our own prompt back as a `user_message`; counting that
			// as the answer arriving would report every turn as instant.
			if (app.turn && app.turn.firstMs === undefined && isVisibleEvent(msg.event)) {
				app.turn.firstMs = Date.now() - app.turn.sentAt;
			}
			if (msg.sessionId !== app.current) return;
			// `msg.ts` is when the hub logged it, which on a replay is minutes
			// before now — the transcript needs that, not the arrival time, to
			// date a turn that has been running since before we reconnected.
			if (app.transcript.apply(msg.event, msg.ts, msg.seq)) scheduleRedraw(app, false);
			noteReplayProgress(app, msg.seq);
			return;
		}

		case "status": {
			const session = app.sessions.find((s) => s.sessionId === msg.sessionId);
			// A replayed startup event must not replace the roster's current state.
			if (session && msg.seq >= session.seq) {
				session.state = msg.state;
				session.detail = msg.detail;
				updateResumeAttempt(app, session, msg.seq);
				// Status traffic includes replay and the reconnect transitions emitted
				// by every hub deploy. The roster's event timestamp is authoritative;
				// treating connection state as activity made all restored rows say now.
			}
			if (msg.sessionId === app.current) {
				app.transcript.recordStatus(msg);
				if (session && isHistorySession(session)) app.transcript.finishActivity();
				if (msg.state === "dead") {
					const ended = sessionEndStatus(msg.detail ?? "");
					app.transcript.notice(ended.label, ended.tone === "error" ? "error" : "info");
					scheduleRedraw(app, false);
				}
				paintSessionComposer(app);
				noteReplayProgress(app, msg.seq);
				setBanner(app);
				paintSessionStatus(app);
			} else if (app.section === "sessions") {
				paintList(app);
			}
			return;
		}

		case "models": {
			if (msg.sessionId !== app.current) return;
			if (app.modelRequestId && msg.requestId !== app.modelRequestId) return;
			app.modelsLoading = !!msg.refreshing;
			app.modelCache.set(msg.sessionId, msg);
			const appliedModel = app.modelPending;
			const appliedReasoning = app.reasoningPending;
			app.models = msg;
			app.modelPending = undefined;
			app.reasoningPending = undefined;
			// A switch that landed: say so in the transcript, because the reason
			// the next answer reads differently should be on the record next to
			// the answers themselves, not only in a sheet that has been closed.
			if (appliedModel || appliedReasoning) {
				const notice = appliedModel
					? `Model → ${modelLabel(app, msg.current ?? msg.pinned ?? appliedModel)}`
					: `Reasoning → ${msg.reasoning ?? appliedReasoning}`;
				app.transcript.notice(`${notice}${msg.appliesNextTurn ? " (applies next turn)" : ""}`, "info");
				scheduleRedraw(app, false);
				closeSheet(app);
			}
			paintComposerControls(app);
			paintSessionComposer(app);
			renderSheet(app);
			return;
		}

		case "error":
			const failedSession = msg.sessionId === app.current ? app.sessions.find(session => session.sessionId === app.current) : undefined;
			if (msg.requestId && failedSession?.native?.requests?.some(request => String(request.id) === msg.requestId)) {
				failedSession.native = { ...failedSession.native, requests: failedSession.native.requests.map(request =>
					String(request.id) === msg.requestId ? { ...request, responded: false, responseError: msg.message } : request) };
				const panel = document.getElementById("native-panel");
				if (panel) delete panel.dataset.signature;
				paintNative(app);
			}
			if (app.creating && !msg.sessionId && !msg.requestId) {
				app.creating = false;
				paintHosts(app);
				const error = document.getElementById("new-chat-error");
				if (error) { error.hidden = false; error.textContent = msg.message; }
				return;
			}
			if (msg.requestId) {
				if (msg.code === "delivery_unconfirmed") {
					const uncertain = app.outbox.markUnconfirmed(msg.requestId);
					if (uncertain && uncertain.sessionId === app.current && app.sessions.find(session => session.sessionId === uncertain.sessionId)?.native) {
						app.transcript.rejectLocal(msg.requestId);
						scheduleRedraw(app, false);
					}
					paintNative(app);
					return;
				}
				const retained = app.outbox.get(msg.requestId);
				if (retained && app.sessions.find(session => session.sessionId === retained.sessionId)?.native) {
					app.outbox.markRejected(msg.requestId, msg.message);
					if (retained.sessionId === app.current) { app.transcript.rejectLocal(msg.requestId); scheduleRedraw(app, false); }
					paintNative(app);
					return;
				}
				// Refused, not lost. Take it out of the outbox: re-sending something
				// the hub has explicitly rejected would just be rejected again.
				const prompt = app.outbox.settle(msg.requestId);
				if (prompt) {
					if (prompt.sessionId === app.current) {
						app.transcript.rejectLocal(prompt.requestId);
						const input = document.getElementById("input") as HTMLTextAreaElement | null;
						if (input && !input.value) {
							input.value = prompt.message;
							autoGrow(input);
						}
						app.transcript.notice(`Message not sent: ${msg.message}`, "error");
						scheduleRedraw(app, true);
					}
					return;
				}
				for (const page of app.historyPages.values()) {
					if (!isCurrentRequest(page.requestId, msg.requestId)) continue;
					page.loading = false;
					page.error = msg.message;
					page.requestId = undefined;
					paintCodex(app);
					return;
				}
				for (const target of [app.historyPreview, app.inlineHistory]) {
					if (!target || !isCurrentRequest(target.requestId, msg.requestId)) continue;
					target.loading = false;
					target.error = msg.message;
					target.requestId = undefined;
					// The page that anchor belonged to never arrived; leaving it set
					// would shift the next successful page by a stale height.
					app.historyScrollHeight = undefined;
					paintPreviewControls(app);
					paintInlineHistoryControl(app);
					return;
				}
				if (app.sessionHistory && isCurrentRequest(app.sessionHistory.requestId, msg.requestId)) {
					app.sessionHistory.loading = false;
					app.sessionHistory.error = msg.message;
					app.sessionHistory.requestId = undefined;
					app.historyScrollHeight = undefined;
					paintSessionHistoryControl(app);
					return;
				}
				const thinking = app.thinkingRequests.get(msg.requestId);
				if (thinking) {
					app.thinkingRequests.delete(msg.requestId);
					if (app.transcript.failThinking(thinking.seq, thinking.index, msg.message)) scheduleRedraw(app, false);
					return;
				}
				const steps = app.stepRequests.get(msg.requestId);
				if (steps) {
					app.stepRequests.delete(msg.requestId);
					if (app.transcript.failSteps(steps.from, steps.through, msg.message)) scheduleRedraw(app, false);
					return;
				}
				const codexSteps = app.codexStepRequests.get(msg.requestId);
				if (codexSteps) {
					app.codexStepRequests.delete(msg.requestId);
					if (app.transcript.failSteps(codexSteps.from, codexSteps.through, msg.message, "codex")) scheduleRedraw(app, false);
					return;
				}
				if (app.adoptRequestId === msg.requestId) {
					app.adoptRequestId = undefined;
					if (app.historyPreview) app.historyPreview.error = msg.message;
					paintPreviewControls(app);
					return;
				}
			}
			if (msg.sessionId) {
				const attempt = app.resumeAttempts.get(msg.sessionId);
				if (attempt && !attempt.error && !msg.requestId) {
					attempt.error = `Could not resume: ${msg.message}`;
					paintSessionComposer(app);
					return;
				}
			}
			if (msg.sessionId === app.current && msg.requestId && msg.requestId === app.modelRequestId) {
				app.modelsLoading = false;
				const switchFailed = !!app.modelPending || !!app.reasoningPending;
				app.modelPending = undefined;
				app.reasoningPending = undefined;
				paintComposerControls(app);
				if (app.sheet) renderSheet(app, msg.message);
				else if (switchFailed) {
					app.transcript.notice(msg.message, "error");
					scheduleRedraw(app, false);
				}
				return;
			}
			if (!msg.sessionId || msg.sessionId === app.current) {
				app.transcript.notice(msg.message, "error");
				scheduleRedraw(app, false);
			}
			return;

		default:
			return;
	}
}

function reconcileActiveHistory(app: App): void {
	for (const page of app.historyPages.values()) {
		for (const thread of page.threads) {
			thread.activeSessionId = app.sessions.find(
				(session) =>
					!isHistorySession(session) &&
					session.host === thread.host &&
					session.codexThreadId === thread.threadId,
			)?.sessionId;
		}
	}
}

/**
 * Re-send every prompt the hub has not acknowledged.
 *
 * Runs on each successful reconnect. Safe to run when nothing was actually
 * lost: the hub deduplicates on `requestId` and text (ws-client.ts) and answers
 * a repeat with the original `seq` rather than running the prompt twice.
 *
 * A prompt too old to re-send is not silently dropped. The user wrote it, the
 * transcript already shows it, and leaving that standing with no answer and no
 * explanation is the exact failure this whole path exists to remove — so it is
 * handed back to the composer wherever possible, and said out loud regardless.
 */
function flushOutbox(app: App): void {
	const { resend, expired } = app.outbox.takeForResend();
	for (const entry of resend) {
		app.transport.send({ type: "prompt", requestId: entry.requestId, sessionId: entry.sessionId, message: entry.message });
	}
	for (const entry of expired) {
		if (entry.sessionId !== app.current) continue;
		app.transcript.rejectLocal(entry.requestId);
		const input = document.getElementById("input") as HTMLTextAreaElement | null;
		if (input && !input.value) {
			input.value = entry.message;
			autoGrow(input);
		}
		app.transcript.notice("Message not sent: no reply from the hub. It is back in the composer.", "error");
		scheduleRedraw(app, true);
	}
	// Only speak about the transcript being looked at: `notice` writes into the
	// open session's view, so counting other sessions' prompts here would put a
	// message about work happening elsewhere into this conversation.
	const mine = resend.filter((e) => e.sessionId === app.current).length;
	if (mine) {
		app.transcript.notice(`Resending ${mine} unsent message${mine === 1 ? "" : "s"}…`, "info");
		scheduleRedraw(app, false);
	}
}

function onConnectionState(app: App, state: ConnectionState, detail?: string): void {
	app.hostSetup?.connection(state);
	app.piAccounts?.connection(state);
	app.watches?.connection(state);
	app.connection = state;
	if (state !== "online") app.hostStatusesCurrent = false;
	if (state === "offline") app.modelsLoading = false;
	paintTunnels(app);
	if (state === "offline") {
		for (const attempt of app.resumeAttempts.values()) if (!attempt.error) attempt.recheck = true;
		reissueLostHistoryReads(app);
	}
	if (state === "unauthorized") {
		localStorage.removeItem(TOKEN_KEY);
		app.transport.close();
		renderPairing("Your pairing token was not accepted. Paste a current link or token to reconnect.");
		return;
	}
	paintSessionComposer(app);
	renderSheet(app);
	paintPreviewControls(app);
	setBanner(app, detail);
	paintSessionStatus(app);
}

function setBanner(app: App, detail?: string): void {
	const banner = document.getElementById("banner");
	if (!banner) return;
	let text = "";
	if (app.connection === "offline") text = "Offline — reconnecting…";
	else if (app.connection === "connecting") text = "Connecting…";

	banner.textContent = detail && !text ? detail : text;
	banner.hidden = !banner.textContent;
	banner.className = `banner${app.connection === "offline" ? " bad" : ""}`;
}

function positionConnectionPopover(): void {
 const popover = document.getElementById("session-status");
 const button = document.getElementById("connection-button");
 if (!popover?.matches(":popover-open") || !button) return;
 const anchor = button.getBoundingClientRect();
 const bottom = Math.max(anchor.bottom, button.closest("header")?.getBoundingClientRect().bottom ?? anchor.bottom);
 const viewport = window.visualViewport;
 const left = viewport?.offsetLeft ?? 0, top = viewport?.offsetTop ?? 0;
 const width = viewport?.width ?? window.innerWidth, height = viewport?.height ?? window.innerHeight;
 popover.style.left = `${Math.max(left + 12, Math.min(anchor.left, left + width - popover.offsetWidth - 12))}px`;
 popover.style.top = `${bottom + 6}px`;
 popover.style.maxHeight = `${Math.max(80, Math.min(height * .4, top + height - bottom - 18))}px`;
}
window.addEventListener("resize", positionConnectionPopover);
window.visualViewport?.addEventListener("resize", positionConnectionPopover);
window.visualViewport?.addEventListener("scroll", positionConnectionPopover);

function paintSessionStatus(app: App): void {
	const status = document.getElementById("session-status");
	const label = document.getElementById("session-status-label");
	const log = document.getElementById("session-connection-log");
	const events = document.getElementById("session-connection-events");
	if (!status || !label || !log || !events) return;
	const session = app.sessions.find((candidate) => candidate.sessionId === app.current);
	const current = connectionStatus(session, app.connection);
	if (label.textContent !== current.label) label.textContent = current.label;
	status.dataset.state = session?.state ?? "starting";
	status.dataset.tone = current.tone;
 const indicator = connectionIndicator(session, app.connection);
 const button = document.getElementById("connection-button");
 if (button) {
  button.dataset.connection = indicator;
  const svg = cableIcon(indicator === "connected");
  if (button.innerHTML !== svg) button.innerHTML = svg;
  button.setAttribute("aria-label", `${current.label}. Connection details`);
  button.title = `${current.label} · Connection details`;
 }
 status.dataset.connection = indicator;
 const destination = document.getElementById("connection-destination");
 if (destination) destination.textContent = [session?.publicHost ?? session?.host, session?.native?.node].filter(Boolean).join(" · ");
 const technical = document.getElementById("connection-technical");
 if (technical) technical.hidden = !session?.native;

	const details = app.transcript.connectionDetails;
	const contents = details.length ? details.join("\n") : session?.detail || "No connection events in the loaded history.";
	if (log.textContent !== contents) log.textContent = contents;
	const recent = recentConnectionEvents(details.length ? details : session ? [`${session.state}: ${session.detail ?? ""}`] : []);
	const html = recent.length ? recent.map((event) => `<li data-tone="${event.tone}"><span>${escapeAttr(event.label)}</span>${event.count > 1 ? `<span class="connection-event-count">${event.count} updates</span>` : ""}</li>`).join("")
		: '<li>No connection events yet</li>';
	if (events.innerHTML !== html) events.innerHTML = html;
}

/**
 * How long a replay may withhold the screen before it paints what has arrived.
 *
 * Long enough that a normal reload paints exactly once; short enough that a
 * slow link shows progress instead of looking hung.
 */
const REPLAY_HOLD_MS = 250;

/**
 * Coalesce redraws instead of drawing once per message.
 *
 * A reload replays the whole transcript, and the hub sends it as one WebSocket
 * message per logged entry. Drawing each of them separately is what made the
 * history crawl in piece by piece: every message walked the full item list and
 * then read `scrollHeight` to re-pin the bottom, forcing a synchronous layout —
 * O(n²) work spread across as many paints. The transcript model holds no DOM,
 * so the whole burst can be applied first and drawn once.
 */
function scheduleRedraw(app: App, force: boolean): void {
	if (force) app.pendingForce = true;

	// Mid-replay: hold the frame until the log has been caught up. The timer is
	// the escape hatch for a replay slow enough that a blank screen would read
	// as a hang, and for a `replayUntil` that never arrives (an evicted seq).
	if (app.replayUntil !== undefined) {
		if (app.replayTimer === undefined) {
			app.replayTimer = window.setTimeout(() => {
				app.replayTimer = undefined;
				// Paint partial progress without forgetting the target. Forgetting it
				// here meant a slow replay could never reconcile a historical
				// agent_start with the hub's current idle state.
				paint(app);
			}, REPLAY_HOLD_MS);
		}
		return;
	}

	if (app.frame !== undefined) return;
	app.frame = window.requestAnimationFrame(() => {
		app.frame = undefined;
		paint(app);
	});
}

/** The replayed entries have caught up to what `attached` promised. */
function noteReplayProgress(app: App, seq: number): void {
	if (app.replayUntil === undefined || seq < app.replayUntil) return;
	app.replayUntil = undefined;
	reconcileReplayActivity(app);
	paint(app);
	scheduleSessionHistoryPrefetch(app);
}

function reconcileReplayActivity(app: App): void {
	if (app.replayBusy === undefined) return;
	const busy = app.replayBusy;
	app.replayBusy = undefined;
	app.transcript.syncActivity(busy);
	if (!busy) stopClock(app);
}

function paint(app: App): void {
	cancelPaint(app);
	const force = app.pendingForce;
	app.pendingForce = false;
	redraw(app, force);
}

function cancelPaint(app: App): void {
	if (app.frame !== undefined) {
		window.cancelAnimationFrame(app.frame);
		app.frame = undefined;
	}
	if (app.replayTimer !== undefined) {
		window.clearTimeout(app.replayTimer);
		app.replayTimer = undefined;
	}
}


function paintNative(app: App): void {
 const session = app.sessions.find(candidate => candidate.sessionId === app.current);
 const metadata = document.getElementById("native-details");
 const handoff = (action: 'move' | 'retry' | 'cancel') => {
  if (!session || nativeReadOnlyReason(session.native)) return;
  app.transport.send({ type: "native_handoff", sessionId: session.sessionId, requestId: crypto.randomUUID(), action });
 };
 if (metadata) renderNativeDetails(metadata, session?.native, { busy: !!session?.busy || app.transcript.busy, handoff });
 const root = document.getElementById("native-panel");
 if (root) renderNativePanel(root, session?.native, {
  handoff,
  reply: (request, result) => { if (nativeReadOnlyReason(session?.native)) return; app.transport.send({ type: "native_reply", sessionId: session!.sessionId, requestId: request.id, generation: request.generation, turnId: request.turnId, result }); },
  action: (action, event) => {
   if (nativeReadOnlyReason(session?.native)) return;
   if (action === "continue") {
    const requestId = crypto.randomUUID();
    app.outbox.add(requestId, session!.sessionId, "Continue.");
    app.transport.send({type:"prompt",sessionId:session!.sessionId,requestId,message:"Continue."});
    app.transcript.echoLocal("Continue.",requestId);
    scheduleRedraw(app,true);
    return;
   }
   app.transport.send({ type: "native_action", sessionId: session!.sessionId, action, requestId: crypto.randomUUID(), ...(event === undefined ? {} : {event}) });
  },
 });
 const delivery = document.getElementById("delivery-panel");
 if (!delivery || !app.current) return;
 const entries = app.outbox.forSession(app.current).filter(entry => entry.deliveryUnconfirmed || entry.rejectionReason);
 const signature = JSON.stringify([entries, !!nativeReadOnlyReason(session?.native)]);
 if (delivery.dataset.signature === signature) return;
 delivery.dataset.signature = signature;
 delivery.hidden = entries.length === 0;
 delivery.replaceChildren();
 for (const entry of entries) {
  const card = document.createElement("section"); card.className = "native-request delivery-unconfirmed";
  const title = document.createElement("h3"); title.textContent = entry.deliveryUnconfirmed ? "Delivery unconfirmed" : "Message not sent";
  const warning = document.createElement("p"); warning.textContent = entry.deliveryUnconfirmed ? "Codex may have received this message. It will not be sent again automatically. Check the conversation before retrying." : `${entry.rejectionReason}. Your text is kept here until you retry or dismiss it.`;
  const text = document.createElement("pre"); text.textContent = entry.message;
  const retry = document.createElement("button"); retry.type = "button"; retry.textContent = entry.deliveryUnconfirmed ? "Retry as a new message…" : "Retry message";
  retry.disabled = !!nativeReadOnlyReason(session?.native);
  retry.addEventListener("click", () => {
   if (nativeReadOnlyReason(session?.native)) return;
   if (entry.deliveryUnconfirmed && !confirm("Send this message again? Codex may already have received the earlier copy.")) return;
   app.outbox.settle(entry.requestId);
   const requestId = nextHistoryRequest(app, `prompt:${entry.sessionId}`);
   app.outbox.add(requestId, entry.sessionId, entry.message);
   app.transport.send({ type: "prompt", requestId, sessionId: entry.sessionId, message: entry.message });
   app.transcript.echoLocal(entry.message, requestId);
   paintNative(app); scheduleRedraw(app, true);
  });
  const dismiss = document.createElement("button"); dismiss.type = "button"; dismiss.textContent = "Dismiss";
  dismiss.addEventListener("click", () => { app.outbox.settle(entry.requestId); paintNative(app); });
  card.append(title, warning, text, retry, dismiss); delivery.append(card);
 }
}

/** Redraw, keeping the view pinned to the bottom unless the user scrolled up. */
function redraw(app: App, force: boolean): void {
	updateControls(app);
	if (!app.view) return;
	app.view.render(app.transcript.items, app.transcript.busy);
	paintNative(app);
	// Whether this lands at the bottom is `follow`'s business, not a distance
	// re-measured here every frame. Measuring it here is what made an upward
	// drag impossible to finish while output was streaming.
	app.follow?.pin(force);
	// The panel is showing a call that may still be producing output, so it is
	// redrawn with the transcript rather than only when it is opened.
	paintInspector(app);
	armClock(app);
}

/**
 * Keep a one-second tick running for exactly as long as something is working.
 *
 * Everything else on this screen redraws because an event arrived, but the
 * elapsed clock has to move on its own — a turn can sit inside a single tool
 * call for minutes, and a card reading "working" with a frozen number beside
 * it is what a dead socket looks like too. The tick stops itself the moment
 * the work ends or the user leaves the session, so an idle phone is idle.
 */
function armClock(app: App): void {
	if (app.clock !== undefined) return;
	if (app.screen !== "session" || !hasLiveWork(app.transcript.items)) return;
	app.clock = window.setInterval(() => {
		if (app.screen !== "session" || !hasLiveWork(app.transcript.items)) {
			stopClock(app);
			// One last paint: the card that just stopped running still has a
			// spinner and a clock on it until something redraws it.
			if (app.screen === "session") paint(app);
			return;
		}
		paint(app);
	}, 1000);
}

function stopClock(app: App): void {
	if (app.clock === undefined) return;
	window.clearInterval(app.clock);
	app.clock = undefined;
}

/** Keep the session controls honest about what they can currently do. */
function updateControls(app: App): void {
 const moving = !!app.sessions.find(session => session.sessionId === app.current)?.native?.handoff;
	const send = document.getElementById("send") as HTMLButtonElement | null;
	const input = document.getElementById("input") as HTMLTextAreaElement | null;
	if (send) {
  send.disabled = moving || !!nativeReadOnlyReason(app.sessions.find(session => session.sessionId === app.current)?.native);
		// A saved draft stays in the reading pill when Stop interrupts a turn.
		// Once editing, the action follows the agent's usual send/stop rules.
		const reading = PHONE_COMPOSER.matches && !input?.form?.hasAttribute("data-editing");
		const stopping = app.transcript.busy && (reading || !input?.value.trim());
		send.dataset.mode = stopping ? "stop" : "send";
		send.classList.toggle("stopping", stopping);
		// `type` is what keeps the two jobs apart: as a submit button the form's
		// own handler sends, and only as a plain button does the click listener
		// in `renderSession` get to abort without also submitting.
		send.type = stopping ? "button" : "submit";
		send.textContent = stopping ? "■" : "↑";
		send.setAttribute("aria-label", stopping ? "Stop" : "Send");
		send.title = stopping ? "Stop the current answer" : "";
	}
}

// ── model and reasoning pickers ───────────────────────────────────────────────

function composerControls(): string {
	return `<div class="composer-controls">
		<button class="chip" id="model" type="button" aria-label="Select model" aria-haspopup="dialog"
			aria-expanded="false" aria-controls="picker-sheet">
			<span class="chip-value" id="model-value">…</span>
		</button>
		<button class="chip" id="reasoning" type="button" aria-label="Select reasoning effort" aria-haspopup="dialog"
			aria-expanded="false" aria-controls="picker-sheet" hidden>
			<span class="chip-value" id="reasoning-value"></span>
		</button>
	</div>`;
}

/**
 * The short form of a model id, for a chip that must not push the send button
 * off the row.
 *
 * Prefers the agent's own display name when the list is loaded, and otherwise
 * drops the provider — `openai/gpt-5.5` reads as `gpt-5.5` and loses nothing,
 * whereas dropping the model would lose everything.
 */
function modelLabel(app: App, id: string | undefined): string {
	if (!id) return "default";
	const model = splitModelSelection(id).model;
	const known = app.models?.models.find((m) => m.id === model);
	if (known) return known.name;
	const slash = model.indexOf("/");
	const bare = slash > 0 ? model.slice(slash + 1) : model;
	return bare.replace(/^gpt-(\d+(?:\.\d+)?)(?:-|\s+)?/i, (_, version: string) => `GPT-${version} `)
		.replace(/\b(astra|sol|terra|luna)\b/gi, (word) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase()).trim();
}

const REASONING_LEVELS = new Set<ReasoningLevel>(["off", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]);

/** Separate the restart-safe `provider/id:level` pin for display. */
function splitModelSelection(value: string): { model: string; reasoning?: ReasoningLevel } {
	const colon = value.lastIndexOf(":");
	if (colon < 0) return { model: value };
	const suffix = value.slice(colon + 1) as ReasoningLevel;
	return REASONING_LEVELS.has(suffix) ? { model: value.slice(0, colon), reasoning: suffix } : { model: value };
}

/**
 * What this session is on, in the order we would rather be able to say it.
 *
 * `current` is the live child's own answer and wins when we have it. Below that
 * is the session's pin: a choice just made for an agent that is not running is
 * what it will resume on, and showing the old model instead reads as a switch
 * that failed. Then what a child said the last time one was up, which is truer
 * than a host default it may never have used, and last what a child spawned now
 * would start on.
 */
function selectedModel(app: App, sessionId: string | undefined): string | undefined {
	const info = app.models;
	const summary = app.sessions.find((s) => s.sessionId === sessionId);
	return info?.current ?? info?.pinned ?? summary?.model ?? summary?.observedModel ?? info?.resolved;
}

/** The level the reasoning chip shows, and the sheet ticks. */
function selectedReasoning(app: App, sessionId: string | undefined): ReasoningLevel | undefined {
	const model = selectedModel(app, sessionId);
	return app.models?.reasoning ?? (model ? splitModelSelection(model).reasoning : undefined);
}

/** Both chips, from whatever is currently known. */
function paintComposerControls(app: App): void {
    const accountChip = document.getElementById("pi-account-chip") as HTMLButtonElement | null;
    const summary = app.sessions.find(s => s.sessionId === app.current);
    const accountState = app.piAccounts?.snapshot();
    const managed = accountState?.hosts?.some(p => p.host === summary?.host && p.agent === summary?.agent);
    if (accountChip) {
        accountChip.hidden = !managed;
        const provider = selectedModel(app, app.current)?.split("/")[0];
        const accountId = provider ? summary?.piAccounts?.[provider] : undefined;
        const account = accountState?.accounts?.find(a => a.id === accountId);
        const accountLabel = account?.label ?? (accountId?.startsWith("external:") ? "Externally managed" : "Choose account");
        accountChip.querySelector("span")!.textContent = accountLabel;
        accountChip.title = `Change account: ${accountLabel}`;
        accountChip.setAttribute("aria-label", `Change account: ${accountLabel}`);
        accountChip.disabled = app.connection !== "online" || !provider;
        accountChip.onclick = () => {
            if (!app.current || !provider) return;
            const sessionId = app.current;
            app.piAccounts?.choose({ provider, accountId, models: app.models?.models ?? [], onSelect: (id, model) => {
                app.transport.sendEphemeral({ type: "pi_account_select", requestId: `pi-accounts-${crypto.randomUUID()}`, sessionId, accountId: id, model });
            } });
        };
        let banner = document.getElementById("pi-account-state");
        if (!banner) { banner = document.createElement("div"); banner.id = "pi-account-state"; banner.className = "pi-account-state"; banner.setAttribute("role", "status"); accountChip.parentElement?.after(banner); }
        const pending = summary?.piAccountSwitch;
        banner.replaceChildren(); banner.hidden = !pending && !summary?.piAccountError;
        if (pending) {
            const target = accountState?.accounts?.find(a => a.id === pending.accountId)?.label ?? "selected account";
            banner.append(document.createTextNode(pending.phase === "switching" ? "Switching account…" : `Switch to ${target} after this response`));
            if (pending.phase === "pending") { const cancel = document.createElement("button"); cancel.type = "button"; cancel.textContent = "Cancel switch";
                cancel.onclick = () => app.transport.sendEphemeral({ type: "pi_account_cancel", requestId: `pi-accounts-${crypto.randomUUID()}`, sessionId: summary!.sessionId }); banner.append(cancel); }
        } else if (summary?.piAccountError) {
            banner.textContent = summary.piAccountError;
            const keep = document.createElement("button"); keep.type = "button"; keep.textContent = "Keep current account";
            keep.onclick = () => app.transport.sendEphemeral({ type: "pi_account_cancel", requestId: `pi-accounts-${crypto.randomUUID()}`, sessionId: summary.sessionId }); banner.append(keep);
        }
    }
	const value = document.getElementById("model-value");
	if (!value) return;
	const trigger = document.getElementById("model") as HTMLButtonElement;
	const effortTrigger = document.getElementById("reasoning") as HTMLButtonElement;
	const attempt = app.current ? app.resumeAttempts.get(app.current) : undefined;
	for (const button of [trigger, effortTrigger]) {
		button.disabled = (!!attempt && !attempt.error) || !!app.modelPending || !!app.reasoningPending;
	}
	const shown = selectedModel(app, app.current);
	value.textContent = app.modelPending ? `${modelLabel(app, app.modelPending)}…` : modelLabel(app, shown);
	// A session with no pin follows its host default, and will move when that
	// moves. Saying so is the difference between "this is your model" and "this
	// is what you happen to be getting".
	value.classList.toggle("dim", !shown);

	const level = document.getElementById("reasoning-value");
	if (!level) return;
	const reasoning = app.reasoningPending ?? selectedReasoning(app, app.current);
	// The roster can already carry a saved effort while model discovery is
	// still pending. Show that value immediately instead of hiding the chip.
	const levels = app.models?.reasoningLevels ?? [];
	const loading = !!app.modelsLoading && !app.models?.reasoningLevels.length;
	effortTrigger.hidden = levels.length === 0 && !reasoning && !loading;
	const label = loading && !reasoning ? "Loading…" : reasoningLabel(reasoning);
	level.textContent = `${label}${app.reasoningPending ? "…" : ""}`;
	level.classList.toggle("dim", !reasoning);
	trigger.setAttribute("aria-label", `Select model, ${value.textContent}`);
	effortTrigger.setAttribute("aria-label", `Select reasoning effort, ${label}`);
	trigger.title = `Model: ${value.textContent}`;
	effortTrigger.title = `Reasoning effort: ${label}`;
}

function openSheet(app: App, kind: "model" | "reasoning"): void {
	const session = app.sessions.find(s => s.sessionId === app.current);
	if (!app.current || nativeReadOnlyReason(session?.native)) return;
	const opening = !app.sheet;
	if (!opening) closeSheet(app, false);
	app.sheet = kind;
	document.getElementById(kind)?.setAttribute("aria-expanded", "true");
	renderSheet(app);
	if (opening) requestModels(app);
	const sheet = document.getElementById("picker-sheet");
	const initial = sheet?.querySelector<HTMLElement>(".option.selected:not(:disabled), .option[aria-checked=true]");
	(initial ?? sheet?.querySelector<HTMLElement>(".sheet"))?.focus({ preventScroll: true });
	initial?.scrollIntoView({ block: "nearest" });
}

function closeSheet(app: App, restoreFocus = true): void {
	const trigger = app.sheet && document.getElementById(app.sheet);
	trigger?.setAttribute("aria-expanded", "false");
	app.sheet = undefined;
	document.getElementById("picker-sheet")?.remove();
	// Back to where the caret was. A chip is a detour on the way to sending
	// something, and it should hand the keyboard back when it is done with it.
	if (restoreFocus && usingKeyboard()) (document.getElementById("input") ?? trigger)?.focus({ preventScroll: true });
	else if (restoreFocus && PHONE_COMPOSER.matches) trigger?.focus({ preventScroll: true });
}

/** Keep the agent’s order and distinguish identically named models across providers. */
function modelRows(app: App, selected: string | undefined, busy: boolean, query: string, provider: string): string {
	const catalog = app.models?.models ?? [];
	const names = new Set<string>();
	const duplicates = new Set<string>();
	for (const model of catalog) {
		if (names.has(model.name)) duplicates.add(model.name);
		names.add(model.name);
	}
	const term = query.trim().toLowerCase();
	const matches = catalog.filter(m => (!provider || provider === m.provider) && `${m.name} ${m.id}`.toLowerCase().includes(term));
	// Pi returns its ChatGPT catalog oldest first. Keep each generation's
	// provider order while bringing newer generations into the first screen.
	const generation = /^openai-codex\/gpt-(\d+(?:\.\d+)?)(?:-|$)/;
	if (matches.every(m => generation.test(m.id))) {
		matches.sort((a, b) => generation.exec(b.id)![1]!.localeCompare(generation.exec(a.id)![1]!, "en", { numeric: true }));
	}
	return matches.map(m => {
			const active = m.id === selected;
			const suffix = term || duplicates.has(m.name) ? m.provider : "";
			const hint = m.description || [m.provider, m.contextWindow && `${Math.round(m.contextWindow / 1000)}k context`].filter(Boolean).join(" · ");
			return `<button type="button" class="option${active ? " selected" : ""}" data-model="${escapeAttr(m.id)}"
				data-hint="${escapeAttr(hint)}" aria-description="${escapeAttr(hint)}" aria-label="${escapeAttr(m.name + (suffix ? ", " + suffix : ""))}" role="radio" aria-checked="${active}" ${busy ? "disabled" : ""}>
				<span class="name">${escapeAttr(m.name)}</span>${suffix ? `<span class="sub">${escapeAttr(suffix)}</span>` : ""}
				<span class="option-check" aria-hidden="true">${active ? icon("check") : ""}</span></button>`;
		}).join("");
}

/** One row per level the current model and agent actually accept. */
function reasoningRows(app: App, selected: ReasoningLevel | undefined, busy: boolean): string {
	const recommended = app.models?.defaultReasoning;
	return (recommended ? `<button class="option" data-reasoning="default" ${busy ? "disabled" : ""}>
		<span class="name">Model default</span><span class="sub">${reasoningLabel(recommended)}</span></button>` : "") + (app.models?.reasoningLevels ?? [])
		.map(
			(level) => `
			<button class="option${level === selected ? " selected" : ""}" data-reasoning="${level}" ${busy ? "disabled" : ""}>
				<span class="name">${reasoningLabel(level)}</span>
				<span class="sub">${escapeAttr(app.models?.reasoningDescriptions?.[level] || REASONING_HINTS[level] || "")}</span>
				<span class="option-check" aria-hidden="true">${level === selected ? "✓" : ""}</span>
			</button>`,
		)
		.join("");
}

/** What each level costs, in the only currency a phone user cares about. */
const REASONING_HINTS: Record<string, string> = {
	off: "No reasoning effort",
	minimal: "Minimum reasoning effort",
	low: "Faster responses with lighter reasoning",
	medium: "Balance speed and reasoning depth",
	high: "More reasoning for complex tasks",
	xhigh: "Extra reasoning for difficult tasks",
	max: "Maximum reasoning depth",
	ultra: "Maximum reasoning with automatic delegation",
};

function reasoningLabel(level: ReasoningLevel | "default" | undefined): string {
	if (!level || level === "default") return "Model default";
	return level === "xhigh" ? "Extra high" : level.charAt(0).toUpperCase() + level.slice(1);
}

function requestModels(app: App, refresh = false): void {
	if (!app.current || app.connection !== "online" || app.modelPending || app.reasoningPending || app.modelsLoading) return;
	app.modelRequestId = `models:${crypto.randomUUID()}`;
	app.modelsLoading = true;
	app.transport.send({ type: "models", sessionId: app.current, refresh, requestId: app.modelRequestId });
	paintComposerControls(app);
	renderSheet(app);
}

/**
 * Draw the open picker over the transcript.
 *
 * One sheet function for both chips: they differ in their rows and in which
 * command a tap sends, and everything else — the host-default checkbox, the
 * busy state, where a refusal lands — is the same decision made twice. One tap
 * on a row applies it; a phone is a bad place for select-then-confirm, and the
 * choice is reversible by tapping another row.
 *
 * The text field is for what the list cannot hold: an agent that cannot
 * enumerate its models at all (codex), or one configured with a model the list
 * has not caught up with.
 */
function renderSheet(app: App, error?: string): void {
	const kind = app.sheet;
	if (!kind || !app.current) return;
	const sessionId = app.current;
	const info = app.models;
	const summary = app.sessions.find((s) => s.sessionId === sessionId);
	const host = summary?.host ?? "this host";
	const selection = selectedModel(app, sessionId);
	const selected = selection ? splitModelSelection(selection).model : undefined;
	const level = selectedReasoning(app, sessionId);
	let sheet = document.getElementById("picker-sheet");
	if (!sheet) {
		sheet = document.createElement("div");
		sheet.id = "picker-sheet";
		sheet.className = "sheet-backdrop";
		document.body.appendChild(sheet);
		sheet.addEventListener("pointerdown", (event) => {
			if (PHONE_COMPOSER.matches && document.activeElement?.matches("#model-search, #model-custom")
				&& (event.target as Element).closest("button")) event.preventDefault();
		});
		sheet.addEventListener("click", (ev) => { if (ev.target === sheet) closeSheet(app); });
		sheet.addEventListener("keydown", pickerKeydown);
		sheet.addEventListener("pointerover", showModelHint);
		sheet.addEventListener("focusin", showModelHint);
		for (const event of ["pointerout", "focusout", "scroll"]) {
			sheet.addEventListener(event, () => sheet?.querySelector(".model-tooltip")?.remove(), true);
		}
	}
	const focused = sheet.contains(document.activeElement) ? document.activeElement as HTMLInputElement : undefined;
	const focusId = focused?.id;
	const focusedRow = focused?.closest<HTMLButtonElement>(".option");
	const optionsScroll = sheet.querySelector(".options")?.scrollTop ?? 0;
	const caret = focused?.selectionStart;
	const typed = (document.getElementById("model-custom") as HTMLInputElement | null)?.value ?? "";
	const query = (document.getElementById("model-search") as HTMLInputElement | null)?.value ?? "";
	const customOpen = (document.getElementById("model-custom-details") as HTMLDetailsElement | null)?.open ?? false;
	const settingsOpen = document.getElementById("picker-settings-toggle")?.getAttribute("aria-expanded") === "true";
	const asDefault = (document.getElementById("model-default") as HTMLInputElement | null)?.checked ?? false;
	const busy = app.modelPending !== undefined || app.reasoningPending !== undefined;
	const managedAccounts = !!summary?.piAccounts;
    const providerFilter = managedAccounts ? (document.getElementById("model-provider") as HTMLSelectElement | null)?.value ?? "" : "";
    const providerOptions = [...new Set([...(selected ? [selected.split("/")[0]!] : []), ...(info?.models ?? []).map(m => m.provider)])];
    const rows = kind === "model" ? modelRows(app, selected, busy, query, providerFilter) : reasoningRows(app, level, busy);
	const catalog = info?.catalog;
	const updated = catalog?.fetchedAt ? `Updated ${new Date(catalog.fetchedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}` : "";
	let freshness = updated || "Agent model list";
	if (catalog?.stale) freshness = updated ? `Saved list · ${updated}` : "Saved list";
	if (catalog?.source === "configured") freshness = "Configured models";
	if (catalog?.source === "unavailable") freshness = "Live list unavailable";
	if (app.modelsLoading) freshness = "Refreshing models…";
	const term = query.trim();
	let empty = kind === "reasoning" ? "No reasoning levels reported." : "No models reported.";
	if (app.modelsLoading) empty = "Checking the agent’s model list…";
	else if (providerFilter) empty = "No matches for this provider. Choose All providers to search the entire list.";
	else if (kind === "model" && catalog?.source === "unavailable" && app.connection === "online") empty = "The live model list is unavailable. Refresh to try again.";
	else if (kind === "model") {
		const match = term ? ` matching “${term}”` : "";
		if (app.connection !== "online" || catalog?.source === "configured" || catalog?.stale) {
			const action = app.connection !== "online" ? "Reconnect to check for more models." :
				summary && isHistorySession(summary) ? "Resume the session to check its live list." : "Refresh to check the agent’s list.";
			empty = `No models${match} in the saved list. ${action}`;
		} else if (term) empty = `This session’s agent didn’t report a model${match}.`;
	}
	const nextTurn = info?.appliesNextTurn ? `Changes apply next turn.${info.activeCurrent ? ` Current turn: ${modelLabel(app, info.activeCurrent)}${info.activeReasoning ? ` · ${reasoningLabel(info.activeReasoning)}` : ""}.` : ""}` : "";
	const defaultId = info?.hostDefault ? splitModelSelection(info.hostDefault).model : info?.models.find(model => model.isDefault)?.id;
	const defaultRow = kind === "model" && defaultId && !term && !providerFilter
		? `<button class="option picker-default" type="button" id="use-default-model" ${busy ? "disabled" : ""}>
			<span>Default<small>${info?.hostDefault ? "Host default" : "Agent default"} · ${escapeAttr(modelLabel(app, defaultId))}</small></span></button>` : "";
	sheet.innerHTML = `
		<div class="sheet ${kind === "model" ? "model-sheet" : "reasoning-sheet"}" role="dialog" tabindex="-1" aria-modal="true" aria-label="${kind === "model" ? "Select model" : "Reasoning effort"}">
			<header class="picker-heading">
				${kind === "model" ? `<input id="model-search" type="search" placeholder="Select model" aria-label="Search models" autocomplete="off" value="${escapeAttr(query)}">` :
					`<h2>Reasoning effort</h2>`}
				<button type="button" class="picker-more" id="picker-settings-toggle" aria-label="${kind === "model" ? "Model options" : "Reasoning options"}" title="${kind === "model" ? "Model options" : "Reasoning options"}" aria-expanded="${settingsOpen}" aria-controls="picker-settings">•••</button>
			</header>
			<div id="picker-settings" class="picker-settings" ${settingsOpen ? "" : "hidden"}>
				<div class="picker-catalog"><span role="status">${escapeAttr(freshness)}</span><button id="model-refresh" type="button" ${busy || app.modelsLoading || app.connection !== "online" ? "disabled" : ""}>Refresh</button></div>
				${kind === "model" && managedAccounts ? `<label class="model-provider-control"><span>Provider</span><select id="model-provider" aria-label="Model provider"><option value="">All providers</option>${providerOptions.map(p => `<option value="${escapeAttr(p)}" ${p === providerFilter ? "selected" : ""}>${escapeAttr(app.piAccounts?.snapshot()?.providers.find(provider => provider.id === p)?.name ?? p)}</option>`).join("")}</select></label>` : ""}
				${summary?.native ? "" : `<label class="check"><input type="checkbox" id="model-default" ${asDefault ? "checked" : ""} ${busy ? "disabled" : ""}>
					<span>Default for new ${escapeAttr(agentLabel(summary?.agent ?? app.defaultAgents[host] ?? "agent"))} sessions on ${escapeAttr(host)}</span></label>`}
				${kind === "model" ? `<details id="model-custom-details" ${customOpen ? "open" : ""}><summary>Custom model…</summary><div class="custom">
					<input id="model-custom" aria-label="Custom provider and model ID" placeholder="provider/model-id" value="${escapeAttr(typed)}" autocapitalize="none" spellcheck="false" ${busy ? "disabled" : ""}>
					<button class="primary" id="model-use" ${busy ? "disabled" : ""}>Use</button></div></details>` : ""}
			</div>
			${error ? `<p class="sheet-error" role="alert">${escapeAttr(error)}</p>` : ""}
			${summary?.native ? `<p class="hint">Conversation settings — also affect mcodex</p>` : ""}
			${info?.detail ? `<p class="hint">${escapeAttr(info.detail)}</p>` : ""}
			${kind === "model" ? '<p class="hint" id="model-cache-notice" hidden></p>' : ""}
			${nextTurn ? `<p class="hint">${escapeAttr(nextTurn)}</p>` : ""}
			<div class="options">
				${defaultRow}
				<div role="${kind === "model" ? "radiogroup" : "group"}" aria-label="${kind === "model" ? "Available models" : "Reasoning levels"}">${rows || `<p class="hint" role="status">${escapeAttr(empty)}</p>`}</div>
			</div>
			${app.modelPending ? `<p class="hint" role="status">Switching to ${escapeAttr(modelLabel(app, app.modelPending))}…</p>` : ""}
			${app.reasoningPending ? `<p class="hint" role="status">Setting reasoning to ${reasoningLabel(app.reasoningPending)}…</p>` : ""}
		</div>`;
	paintCacheNotice(summary?.contextUsage, selected, app.connection === "online");
	positionSheet(sheet, kind);
	document.getElementById("picker-settings-toggle")?.addEventListener("click", event => {
		(event.currentTarget as HTMLElement).setAttribute("aria-expanded", String(!settingsOpen));
		renderSheet(app);
	});
	if (defaultId) document.getElementById("use-default-model")?.addEventListener("click", () => applyModel(app, sessionId, defaultId));
	document.getElementById("model-custom-details")?.addEventListener("toggle", () => positionSheet(sheet, kind));
	document.getElementById("model-refresh")?.addEventListener("click", () => requestModels(app, true));
	document.getElementById("model-provider")?.addEventListener("change", () => renderSheet(app));
	document.getElementById("model-search")?.addEventListener("input", () => {
		sheet.querySelector(".options")!.scrollTop = 0;
		renderSheet(app);
	});
	for (const el of sheet.querySelectorAll<HTMLElement>(".option[data-model]")) {
		el.addEventListener("click", () => applyModel(app, sessionId, el.dataset.model as string));
	}
	for (const el of sheet.querySelectorAll<HTMLElement>(".option[data-reasoning]")) {
		el.addEventListener("click", () => applyReasoning(app, sessionId, el.dataset.reasoning as ReasoningLevel | "default"));
	}
	const custom = document.getElementById("model-custom") as HTMLInputElement | null;
	const use = () => { if (custom?.value.trim()) applyModel(app, sessionId, custom.value.trim()); };
	document.getElementById("model-use")?.addEventListener("click", use);
	custom?.addEventListener("keydown", (ev) => { if (ev.key === "Enter") use(); });
	const options = sheet.querySelector<HTMLElement>(".options")!;
	options.scrollTop = optionsScroll;
	const restored = focusId ? document.getElementById(focusId) : focusedRow ?
		[...options.querySelectorAll<HTMLElement>(".option")].find(row => row.dataset.model === focusedRow.dataset.model && row.dataset.reasoning === focusedRow.dataset.reasoning) : undefined;
	if (restored) {
		restored.focus({ preventScroll: true });
		if (caret != null && restored instanceof HTMLInputElement) restored.setSelectionRange(caret, caret);
	} else if (focused) sheet.querySelector<HTMLElement>(".sheet")?.focus({ preventScroll: true });
}

function pickerKeydown(event: KeyboardEvent): void {
	const sheet = event.currentTarget as HTMLElement;
	const target = event.target as HTMLElement;
	const rows = [...sheet.querySelectorAll<HTMLButtonElement>(".option:not(:disabled)")];
	if (event.key === "Tab") {
		const stops = [...sheet.querySelectorAll<HTMLElement>("button:not(:disabled), input:not(:disabled), select, summary")]
			.filter(el => el.getClientRects().length);
		const end = event.shiftKey ? stops[0] : stops.at(-1);
		if (end === target) {
			event.preventDefault();
			(event.shiftKey ? stops.at(-1) : stops[0])?.focus();
		}
		return;
	}
	if (target.closest(".picker-settings") || event.ctrlKey || event.metaKey || event.altKey || event.isComposing) return;
	const search = sheet.querySelector<HTMLInputElement>("#model-search");
	const index = rows.indexOf(target.closest(".option") as HTMLButtonElement);
	if (event.key === "ArrowDown" || event.key === "ArrowUp") {
		event.preventDefault();
		const direction = event.key === "ArrowDown" ? 1 : -1;
		const next = index < 0 ? (direction > 0 ? 0 : rows.length - 1) : (index + direction + rows.length) % rows.length;
		rows[next]?.focus();
	} else if (search && target === search && event.key === "Enter") {
		event.preventDefault();
		rows[0]?.click();
	} else if (search && target !== search && event.key.length === 1 && event.key !== " ") {
		event.preventDefault();
		search.focus();
		search.value += event.key;
		search.dispatchEvent(new Event("input"));
	}
}

function showModelHint(event: Event): void {
	const sheet = event.currentTarget as HTMLElement;
	const row = (event.target as HTMLElement).closest<HTMLElement>("[data-hint]");
	sheet.querySelector(".model-tooltip")?.remove();
	if (!row?.dataset.hint || !FINE_POINTER.matches) return;
	if (event.type === "focusin" && !row.matches(":focus-visible")) return;
	const tip = document.createElement("div");
	tip.className = "model-tooltip";
	tip.setAttribute("role", "tooltip");
	tip.textContent = row.dataset.hint;
	sheet.append(tip);
	const rect = sheet.querySelector(".sheet")!.getBoundingClientRect();
	const box = tip.getBoundingClientRect();
	const left = rect.left - box.width - 8;
	const x = left >= 8 ? left : rect.right + 8;
	if (x + box.width > innerWidth - 8) { tip.remove(); return; }
	tip.style.left = `${x}px`;
	tip.style.top = `${Math.max(8, Math.min(innerHeight - box.height - 8, row.getBoundingClientRect().top))}px`;
}

function positionSheet(backdrop: HTMLElement, anchorId: string): void {
	const picker = backdrop.id === "picker-sheet";
	if (!picker && !FINE_POINTER.matches) return;
	const anchor = document.getElementById(anchorId);
	const dialog = backdrop.querySelector<HTMLElement>(".sheet");
	if (!anchor || !dialog) return;
	const edge = 8;
	const gap = 6;
	const viewport = window.visualViewport;
	const topEdge = (viewport?.offsetTop ?? 0) + edge;
	const bottomEdge = topEdge + (viewport?.height ?? innerHeight) - edge * 2;
	const anchorBox = anchor.getBoundingClientRect();
	const above = anchorBox.top - gap - topEdge;
	const below = bottomEdge - anchorBox.bottom - gap;
	if (picker) {
		const room = Math.min(bottomEdge - topEdge, Math.max(above, below));
		dialog.style.maxHeight = `${Math.max(100, FINE_POINTER.matches ? Math.min(520, room) : room)}px`;
	}
	const box = dialog.getBoundingClientRect();
	const top = above >= box.height || above >= below ? anchorBox.top - gap - box.height : anchorBox.bottom + gap;
	dialog.style.top = `${Math.max(topEdge, Math.min(bottomEdge - box.height, top))}px`;
	const left = anchorBox.left;
	dialog.style.left = `${Math.min(innerWidth - box.width - edge, Math.max(edge, left))}px`;
}

function applyModel(app: App, sessionId: string, model: string): void {
 if (nativeReadOnlyReason(app.sessions.find(session => session.sessionId === sessionId)?.native)) return;
	const forNewSessions = !app.sessions.find(session => session.sessionId === sessionId)?.native && ((document.getElementById("model-default") as HTMLInputElement | null)?.checked ?? false);
	app.modelPending = model;
	app.modelRequestId = `model:${crypto.randomUUID()}`;
	app.transport.send({ type: "set_model", sessionId, model, forNewSessions, requestId: app.modelRequestId });
	paintComposerControls(app);
	renderSheet(app);
}

function applyReasoning(app: App, sessionId: string, level: ReasoningLevel | "default"): void {
 if (nativeReadOnlyReason(app.sessions.find(session => session.sessionId === sessionId)?.native)) return;
	const forNewSessions = !app.sessions.find(session => session.sessionId === sessionId)?.native && ((document.getElementById("model-default") as HTMLInputElement | null)?.checked ?? false);
	app.reasoningPending = level;
	app.modelRequestId = `reasoning:${crypto.randomUUID()}`;
	app.transport.send({ type: "set_reasoning", sessionId, level, forNewSessions, requestId: app.modelRequestId });
	paintComposerControls(app);
	renderSheet(app);
}

// ── helpers ───────────────────────────────────────────────────────────────────

/**
 * The box fits the text.
 *
 * Measured from `auto` first, because `scrollHeight` only ever reports growth:
 * without the reset a box that had held a long draft could never shrink back
 * after it was sent. The ceiling is `max-height` in CSS rather than a number
 * here — it is a layout question, and a phone and a desktop answer it
 * differently.
 */
/**
 * Whether this device is driven with a pointer and a keyboard.
 *
 * The same question `styles.css` asks to set `--tap`, and asked the same way
 * so the two cannot disagree: focus behaviour and tap-target size are both
 * consequences of what is doing the pointing, not of how wide the window is.
 */
function usingKeyboard(): boolean {
	return window.matchMedia("(pointer: fine)").matches;
}

function autoGrow(el: HTMLTextAreaElement): void {
	const preview = el.form?.querySelector(".draft-preview");
	if (preview) preview.textContent = el.value || el.placeholder;
	el.style.height = "auto";
	el.style.height = `${el.scrollHeight}px`;
}

function relativeTime(ts: number): string {
	const seconds = Math.max(0, Math.round((Date.now() - ts) / 1000));
	if (seconds < 60) return "just now";
	const minutes = Math.round(seconds / 60);
	if (minutes < 60) return `${minutes}m ago`;
	const hours = Math.round(minutes / 60);
	if (hours < 24) return `${hours}h ago`;
	return `${Math.round(hours / 24)}d ago`;
}

function escapeAttr(text: string): string {
	return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

start();
