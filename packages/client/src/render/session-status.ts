import type { ConnectionState, SessionSummary } from "../transport.js";

type Tone = "neutral" | "good" | "warn" | "error";
interface ConnectionEvent {
	label: string;
	tone: Tone;
	key: string;
	count: number;
}

/** Keep process diagnostics in Details while giving the conversation a clear end state. */
export function sessionEndStatus(detail: string): { label: string; tone: Tone } {
	const match = detail.match(/\bcode\s+(-?\d+)\b/i);
	const code = match ? Number(match[1]) : undefined;
	const error = /\b(failed|error|refused|denied|unable to|could not|out of memory|oom)\b/i.test(detail);
	// HUP, INT, KILL and TERM identify termination, not its cause. The runner
	// reports negative signal numbers; shell wrappers use 128 + signal.
	const stopped = code !== undefined && [-1, -2, -9, -15, 129, 130, 137, 143].includes(code);
	if (error || (code !== undefined && code !== 0 && !stopped)) return { label: "Session failed", tone: "error" };
	return { label: stopped ? "Session stopped" : "Session ended", tone: "neutral" };
}

function describe(state: string, detail: string): ConnectionEvent {
	const event = (label: string, tone: Tone = "neutral", key = label): ConnectionEvent => ({ label, tone, key, count: 1 });
	if (state === "archived") return event("Session archived");
	const ended = sessionEndStatus(detail);
	if (state === "dead") return event(ended.label, ended.tone, detail || ended.label);
	if (ended.tone === "error") return event("Connection error", "error", detail);
	if (/some output was lost/i.test(detail)) return event("Some output was lost while disconnected", "warn");
	if (/released.*\(idle\)/i.test(detail)) return event("Paused while idle", "neutral", "paused");
	if (/allocation was released.*next message/i.test(detail)) return event("Paused until your next message", "neutral", "paused");
	if (/released.*\(walltime\)/i.test(detail)) return event("Machine time limit reached", "warn");
	if (state === "queued") return event("Waiting in queue");
	const host = detail.match(/^(?:preparing|resuming on|tunnell?ing to) (.+)$/i);
	if (state === "starting" && host) return event(`Connecting to ${host[1]}`);
	if (/^checking the queue/i.test(detail)) return event("Checking machine availability");
	if (/^allocation \d+ running/i.test(detail)) return event("Machine ready", "good");
	if (/preparing a fresh allocation/i.test(detail)) return event("Preparing a new machine");
	if (state === "running" && /^(agent started|resumed|reattached)?$/i.test(detail)) return event("Connected", "good");
	if (state === "reconnecting") return event("Reconnecting", "neutral", "reconnecting");
	if (!detail && state === "starting") return event("Connecting");
	const text = detail || state;
	return event(text ? text.charAt(0).toUpperCase() + text.slice(1) : "No connection events yet");
}

/** Collapse adjacent updates about the same event, preserving chronology. */
export function recentConnectionEvents(lines: string[]): ConnectionEvent[] {
	const events: ConnectionEvent[] = [];
	for (const line of lines) {
		const match = line.match(/^(starting|queued|running|reconnecting|dead|archived)(?::\s*(.*))?$/s);
		const next = match ? describe(match[1] ?? "", match[2] ?? "") : describe("", line);
		const last = events.at(-1);
		if (last?.key === next.key) last.count++;
		else events.push(next);
	}
	return events.slice(-3);
}

export function connectionStatus(session: SessionSummary | undefined, connection: ConnectionState): { label: string; tone: Tone } {
	if (connection === "offline") return { label: "Connection lost", tone: "warn" };
	if (connection !== "online" || !session) return { label: "Connecting…", tone: "neutral" };
	if (session.state === "dead") {
		const ended = sessionEndStatus(session.detail ?? "");
		if (ended.tone === "error") return ended;
		return { label: ended.label === "Session stopped" ? "Stopped" : "Ended", tone: "neutral" };
	}
	if (session.state === "reconnecting" && /released.*\(idle\)|allocation was released.*next message/i.test(session.detail ?? "")) {
		return { label: "Paused", tone: "neutral" };
	}
	const labels = { running: "Connected", starting: "Starting…", queued: "Waiting in queue…", reconnecting: "Reconnecting…", archived: "Archived" };
	return { label: labels[session.state], tone: "neutral" };
}

/** Connection health is independent of an interrupted model response. */
export function connectionIndicator(session: SessionSummary | undefined, connection: ConnectionState): "connected" | "connecting" | "error" | "disconnected" {
 if (session?.state === "archived") return "disconnected";
 if (connection === "offline") return "error";
 if (connection !== "online" || !session) return "connecting";
 if (session.state === "dead") return sessionEndStatus(session.detail ?? "").tone === "error" ? "error" : "disconnected";
 if (connectionStatus(session, connection).label === "Paused") return "disconnected";
 if (session.state === "running") return "connected";
 return "connecting";
}

/** Two cable ends; a visible gap distinguishes disconnected states without color. */
export function cableIcon(connected: boolean): string {
 return `<svg class="cable-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><g transform="rotate(-40 12 12)"><path d="M2 12h${connected ? '4' : '2'}m0-3v6h3a3 3 0 0 0 3-3 3 3 0 0 0-3-3Z"/><path d="M22 12h-${connected ? '4' : '2'}m0-3v6h-3a3 3 0 0 1-3-3 3 3 0 0 1 3-3Z"/>${connected ? '' : '<path d="M9 10h2m-2 4h2"/>'}</g></svg>`;
}
