import type { ContextUsage } from "./transport.js";

export function contextRingMarkup(): string {
	return `<div class="context-meter">
		<div class="context-trigger">
		<button id="context-ring" class="context-ring" type="button" aria-label="Waiting for context usage" aria-expanded="false" aria-controls="context-details" aria-describedby="context-tooltip">
			<svg width="18" height="18" viewBox="0 0 20 20" aria-hidden="true">
				<circle class="context-track" cx="10" cy="10" r="8"/>
				<circle class="context-fill" cx="10" cy="10" r="8" pathLength="100" transform="rotate(-90 10 10)"/>
			</svg>
		</button>
		<div id="context-tooltip" class="context-tooltip" role="tooltip" hidden></div>
		</div>
		<div id="context-details" class="context-details" role="region" aria-label="Context usage details" hidden>
			<div class="context-heading"><strong>Context usage</strong><span id="context-percent"></span></div>
			<div id="context-summary" class="context-tokens"></div>
			<div class="context-progress" aria-hidden="true"><div id="context-progress-fill"></div></div>
			<div id="context-remaining" class="context-remaining"><span>Remaining</span><span id="context-remaining-value"></span></div>
			<section id="request-usage" class="cache-section" hidden>
				<div class="context-heading"><strong>Last request</strong><span id="request-input"></span></div>
				<div class="cache-meter" aria-hidden="true"><span id="request-cache-fill"></span></div>
				<div class="cache-row"><span>From cache</span><span id="request-cached"></span></div>
				<div class="cache-row"><span>Processed fresh</span><span id="request-fresh"></span></div>
				<div class="cache-row"><span>Output</span><span id="request-output"></span></div>
			</section>
			<div id="session-cache" class="cache-section" hidden></div>
			<div id="context-note" class="context-note" hidden></div>
		</div>
	</div>`;
}

let binding: AbortController | undefined;

/** Rebind only when the composer changes mode, never when a reading arrives. */
export function bindContextRing(root: HTMLElement): void {
	binding?.abort();
	binding = new AbortController();
	const signal = binding.signal;
	const button = root.querySelector<HTMLButtonElement>("#context-ring");
	const popup = root.querySelector<HTMLElement>("#context-details");
	const tooltip = root.querySelector<HTMLElement>("#context-tooltip");
	if (!button || !popup || !tooltip) return;
	let pinned = false;
	const show = (open: boolean) => {
		tooltip.hidden = true;
		popup.hidden = !open;
		button.setAttribute("aria-expanded", String(open));
	};
	const preview = () => { if (!pinned) tooltip.hidden = false; };
	const dismiss = () => { pinned = false; show(false); };
	button.addEventListener("pointerenter", (event) => { if (event.pointerType === "mouse") preview(); }, { signal });
	button.addEventListener("pointerleave", () => { if (!button.matches(":focus-visible")) tooltip.hidden = true; }, { signal });
	button.addEventListener("focus", preview, { signal });
	button.addEventListener("blur", dismiss, { signal });
	button.addEventListener("click", () => { pinned = !pinned; show(pinned); }, { signal });
	document.addEventListener("keydown", (event) => { if (event.key === "Escape") dismiss(); }, { signal });
	document.addEventListener("pointerdown", (event) => {
		if (event.target instanceof Node && !button.contains(event.target) && !popup.contains(event.target)) dismiss();
	}, { signal });
}

const formatTokens = (value: number) => value >= 1000
	? `${new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 }).format(value / 1000)}k`
	: new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 }).format(value);

// Show the inline notice for a sizeable prefix without interrupting one-tap selection.
const MODEL_SWITCH_NOTICE_TOKENS = 10_000;

export function paintCacheNotice(usage: ContextUsage | undefined, model: string | undefined, online: boolean): void {
	const notice = document.getElementById("model-cache-notice");
	if (!notice) return;
	const cached = usage?.lastRequest?.cachedInputTokens ?? 0;
	notice.hidden = !online || !model || usage?.model !== model || usage.state === "stale"
		|| usage.state === "compacting" || cached < MODEL_SWITCH_NOTICE_TOKENS;
	notice.textContent = notice.hidden ? "" : `Your last request reused ${formatTokens(cached)} input tokens. A different model may need to process that input again on the next request.`;
}

export function paintContextRing(root: HTMLElement, usage: ContextUsage | undefined, online: boolean): void {
	const button = root.querySelector<HTMLButtonElement>("#context-ring");
	if (!button) return;
	const known = usage?.tokens != null && Number.isFinite(usage.tokens) && usage.tokens >= 0
		&& usage.contextWindow != null && Number.isFinite(usage.contextWindow) && usage.contextWindow > 0
		&& (usage.state === "ready" || usage.state === "stale");
	const stale = known && (!online || usage.state === "stale");
	const percent = known ? usage.tokens! / usage.contextWindow! * 100 : 0;
	// Avoid displaying 100% for a reading that is still just below capacity.
	const displayed = percent > 0 && percent < 1 ? "<1" : String(Math.floor(percent));
	let summary: string;
	if (known) {
		summary = `${usage.approximate ? "Approximately " : ""}${displayed}% context used · ${formatTokens(usage.tokens!)} / ${formatTokens(usage.contextWindow!)} tokens`;
	} else {
		summary = usage?.state === "unavailable" ? "Usage unavailable"
			: usage?.state === "compacting" ? "Updating after compaction" : "Waiting for context usage";
	}
	button.dataset.state = known ? stale ? "stale" : "ready" : "unknown";
	button.dataset.tone = !known || stale ? "muted" : percent >= 95 ? "danger" : percent >= 80 ? "warning" : "muted";
	button.setAttribute("aria-label", `${summary}${stale ? ". Last known reading; waiting for an update." : ""}`);
	const fill = button.querySelector<SVGCircleElement>(".context-fill")!;
	const filled = Math.max(0, Math.min(100, percent));
	fill.style.strokeDasharray = `${filled} ${100 - filled}`;
	root.querySelector<HTMLElement>("#context-percent")!.textContent = known ? `${displayed}% full` : "";
	const prefix = usage?.approximate ? "~" : "";
	root.querySelector<HTMLElement>("#context-tooltip")!.textContent = known
		? `${prefix}${formatTokens(usage.tokens!)} / ${formatTokens(usage.contextWindow!)} tokens · ${displayed}%${stale ? " · stale" : ""}` : summary;
	const exact = new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 });
	root.querySelector<HTMLElement>("#context-summary")!.textContent = known
		? `${prefix}${exact.format(usage.tokens!)} / ${exact.format(usage.contextWindow!)} tokens` : summary;
	root.querySelector<HTMLElement>("#context-remaining")!.hidden = !known;
	root.querySelector<HTMLElement>("#context-remaining-value")!.textContent = known
		? `${prefix}${exact.format(Math.max(0, usage.contextWindow! - usage.tokens!))} tokens` : "";
	const progress = root.querySelector<HTMLElement>(".context-progress")!;
	progress.hidden = !known;
	progress.dataset.stale = String(stale);
	root.querySelector<HTMLElement>("#context-progress-fill")!.style.width = `${filled}%`;
	const last = usage?.lastRequest;
	root.querySelector<HTMLElement>("#request-usage")!.hidden = !last;
	if (last) {
		root.querySelector<HTMLElement>("#request-input")!.textContent = `${exact.format(last.inputTokens)} input`;
		root.querySelector<HTMLElement>("#request-cached")!.textContent = exact.format(last.cachedInputTokens);
		root.querySelector<HTMLElement>("#request-fresh")!.textContent = exact.format(last.inputTokens - last.cachedInputTokens);
		root.querySelector<HTMLElement>("#request-output")!.textContent = exact.format(last.outputTokens);
		root.querySelector<HTMLElement>("#request-cache-fill")!.style.width = `${last.inputTokens ? 100 * last.cachedInputTokens / last.inputTokens : 0}%`;
	}
	const session = usage?.sessionUsage;
	const share = root.querySelector<HTMLElement>("#session-cache")!;
	share.hidden = !session || !session.inputTokens;
	if (session && session.inputTokens) {
		const percent = new Intl.NumberFormat(undefined, { style: "percent", maximumFractionDigits: 1 });
		share.textContent = `Session · ${percent.format(session.cachedInputTokens / session.inputTokens)} of ${formatTokens(session.inputTokens)} input tokens from cache`;
	}
	const note = root.querySelector<HTMLElement>("#context-note")!;
	note.textContent = stale ? "Last known usage" : !online ? "Offline" : "";
	note.hidden = !note.textContent;
}
