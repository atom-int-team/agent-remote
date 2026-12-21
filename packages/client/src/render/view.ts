/**
 * Incremental DOM rendering for the transcript.
 *
 * Streaming means the last item changes many times a second. Rebuilding the
 * list each time would jank on a phone and destroy any expanded tool card the
 * user was reading, so elements are keyed by item id and only redrawn when
 * their content signature actually changes.
 *
 * A long turn produces dozens of thinking blocks and tool calls for one
 * sentence of answer, which on a phone screen buries the part worth reading.
 * A turn's work — its tool calls and the thinking between them — is folded
 * into one collapsed group, so scrolling back through a session costs a line
 * per turn rather than a line per step. The group narrates itself while it
 * runs, its head line naming the step in flight and being replaced by the
 * next, and opens on a tap to the whole of what it folded away.
 *
 * While work is in flight the card also has to prove it: a spinner that turns,
 * and a clock counting the seconds. A phone screen that has said "working" for
 * a while with nothing moving is indistinguishable from one whose socket died
 * three minutes ago, and that ambiguity costs the user a pointless reload of a
 * session that was fine. `main.ts` drives the clock with a one-second tick —
 * see `hasLiveWork`.
 */

import { escapeHtml, formatText } from "./markdown.js";
import { copyButton } from "../clipboard.js";
import type { AssistantItem, Item, StepsItem, TextBlock, ToolItem, ToolReference } from "./transcript.js";
import type { SessionSummary } from "../transport.js";
import { activityLabel, isCommand, toolLabel } from "./activity.js";
import { agentLabel } from "../navigation.js";

interface Row {
	kind: "row";
	id: string;
	items: Item[];
	/**
	 * This row is the turn in flight.
	 *
	 * Not inferable from the items: between a thought that has ended and the
	 * tool it leads to, nothing inside the row is running, and the row spent
	 * those seconds reporting itself finished before going back to work. The
	 * session knows better, so it says.
	 */
	live?: boolean;
	caption?: ActivityCaption;
}

interface ActivityCaption {
	label: string;
	live: boolean;
	holdUntil: number;
	outgoing?: string;
	fadeAt: number;
}

interface PresentedAssistant extends AssistantItem {
	/** For split messages, only the last answer segment owns the copy action. */
	replySource?: AssistantItem | null;
}

const replyTimeFormat = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
const replyDateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "long", timeStyle: "short" });

function replyTime(timestamp?: number): string {
	if (timestamp === undefined || timestamp <= 0) return "";
	const date = new Date(timestamp);
	if (!Number.isFinite(date.getTime())) return "";
	return `<time datetime="${date.toISOString()}" title="${escapeHtml(replyDateFormat.format(date))}">${escapeHtml(replyTimeFormat.format(date))}</time>`;
}

type Node = Exclude<Item, AssistantItem> | PresentedAssistant | Row;

interface Rendered {
	el: HTMLElement;
	node: Node;
	signature: string;
	/**
	 * The clock strings, deliberately NOT part of `signature`.
	 *
	 * A second turning over must not rebuild the card. Rebuilding replaces
	 * every element inside it, and a CSS animation on a brand-new element
	 * starts from the beginning — which is why the spinner ticked round once a
	 * second like a clock hand instead of spinning. It also threw away the
	 * scroll position inside any tool output the user had open, once a second,
	 * for as long as the agent worked.
	 */
	clocks: string;
}

type SessionLookup = (id: string) => SessionSummary | undefined;

/**
 * The turning ring that stands where ✓ and ✗ stand once the work is over.
 *
 * An element rather than a glyph, because the motion is CSS: a phone throttles
 * timers in a backgrounded tab and drops frames under load, and neither should
 * be able to freeze the one thing on screen that says the session is alive.
 *
 * A CSS animation begins when its element does, so every repaint would restart
 * the spin — and a card streaming output repaints many times a second, which
 * reads as a spinner that judders in place rather than turns. The negative
 * delay hands the new element the phase the old one had reached, so the ring
 * continues from where it was however often the card is rebuilt.
 */
const SPIN_MS = 700;
const PULSE_MS = 1200;
const SWEEP_MS = 1800;
const COMMAND_HOLD_MS = 750;
const CAPTION_FADE_MS = 180;
const GROUP_CHEVRON = '<svg class="group-chevron" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 4 4 4-4 4"/></svg>';

function spinner(now: number): string {
	return `<span class="spinner" aria-hidden="true" style="animation-delay:-${now % SPIN_MS}ms"></span>`;
}

function sweepAttributes(now: number): string {
	return ` data-sweep style="--sweep-duration:${SWEEP_MS}ms;--phase:-${now % SWEEP_MS}ms"`;
}

/** Keep only the displayed label through a quick handoff. Events, output and controls update immediately. */
function nextCaption(info: GroupInfo, previous: ActivityCaption | undefined, now: number): ActivityCaption | undefined {
	if (!info.running && !previous) return;
	if (previous?.label === info.label && previous.live === info.running) {
		return info.running || now < previous.fadeAt + CAPTION_FADE_MS ? previous : undefined;
	}
	// While a command is being held, coalesce intermediate statuses into the
	// latest destination, keeping the original deadline even if the turn ends.
	const redirect = previous?.outgoing !== undefined && previous.holdUntil === 0 && now < previous.fadeAt + CAPTION_FADE_MS;
	const fadeAt = redirect ? previous.fadeAt : Math.max(now, previous?.holdUntil ?? 0);
	const outgoing = redirect ? previous.outgoing : previous?.label;
	return {
		label: info.label, live: info.running,
		outgoing: outgoing === info.label ? undefined : outgoing,
		fadeAt,
		holdUntil: info.command ? fadeAt + COMMAND_HOLD_MS : 0,
	};
}

export class TranscriptView {
	private rendered = new Map<string, Rendered>();
	private nodes: Node[] = [];
	/**
	 * "Now" for this pass.
	 *
	 * Read once and shared, so two running cards never disagree by a second,
	 * and so the signature a node is compared on is the one it was drawn with.
	 */
	private now = Date.now();
	/** Expansion is user state — it must survive re-renders and reconnects. */
	private expanded: Set<string>;
	/**
	 * Whether a work row is already showing this turn's spinner and clock.
	 *
	 * A live assistant row carries its own, because a thinking block renders
	 * bare — no bubble — and would otherwise read as finished. But the moment
	 * the model calls a tool, the group beside it says the same thing and says
	 * it better, naming the step in flight: the screen then held two turning
	 * rings and two copies of the same elapsed time on adjacent lines, which
	 * reads as two things happening rather than one. The group wins, and the
	 * assistant row goes quiet until the work stops.
	 */
	private turnNarrated = false;

	/**
	 * `expanded` is adopted, not copied.
	 *
	 * The caller keeps one set per session and hands the same object back when
	 * that session is reopened, so a tool card the user opened is still open
	 * after they visit the list and come back. Sharing the object rather than
	 * seeding a copy means there is no save step to forget — the view mutates
	 * the caller's set directly, which is the only version that can go stale.
	 */
	/**
	 * Where a tool card goes when there is somewhere better to put it.
	 *
	 * Returns whether it took the click. On a wide screen main.ts answers true
	 * and shows the call in the inspector; everywhere else it answers false and
	 * the card expands inline exactly as it always has. Deliberately a question
	 * rather than a command: whether an inspector exists is a fact about the
	 * viewport, which is main.ts's business and not this file's.
	 *
	 * Only TOOL cards are offered. Step groups are left alone — their first tap
	 * is a network read, not an expansion — and so are thinking blocks and the
	 * group heads, which have nothing to inspect.
	 */
	private onInspect?: (tool: ToolItem) => boolean;
	private getSession?: SessionLookup;
	/**
	 * Called with every element this view has just written HTML into.
	 *
	 * The one thing the renderer cannot produce as a string: a figure whose
	 * bytes have to be fetched with a bearer token an `<img src>` cannot carry
	 * (docs/files.md). Since the markup is rebuilt whenever a card's content
	 * changes, this fires on every repaint and the hook is expected to be cheap
	 * and idempotent — `hydrateFiles` paints a cached image in the same frame.
	 */
	private onPaint?: (el: HTMLElement) => void;
	private onLoadSteps?: (steps: StepsItem) => void;

	constructor(
		private container: HTMLElement,
		expanded: Set<string> = new Set(),
		opts: {
			onInspect?: (tool: ToolItem) => boolean;
			getSession?: SessionLookup;
			onPaint?: (el: HTMLElement) => void;
			onLoadSteps?: (steps: StepsItem) => void;
		} = {},
	) {
		this.expanded = expanded;
		this.onInspect = opts.onInspect;
		this.getSession = opts.getSession;
		this.onPaint = opts.onPaint;
		this.onLoadSteps = opts.onLoadSteps;
	}

	clear(): void {
		this.container.textContent = "";
		this.rendered.clear();
		this.nodes = [];
		this.expanded.clear();
	}

	replyText(id: string): string | undefined {
		const node = this.rendered.get(id)?.node;
		if (node?.kind !== "assistant" || !node.done || node.replySource === null) return;
		return (node.replySource ?? node).blocks.filter(block => block.type === "text").map(block => block.text).join("\n\n");
	}

	/** Open a group whose body arrived asynchronously after its first tap. */
	expand(id: string): void {
		this.expanded.add(id);
		const entry = this.rendered.get(id);
		if (!entry) return;
		this.paint(entry.el, entry.node);
		entry.signature = this.signatureOf(entry.node);
		entry.clocks = serialiseClocks(clocksOf(entry.node, this.now, this.expanded, this.turnNarrated));
		if (entry.node.kind === "row") this.loadSteps(entry.node);
	}

	/** A completed fetch refreshes its owner without reopening a collapsed group. */
	refreshSteps(id: string): void {
		const entry = [...this.rendered.values()].find(({ node }) => node.kind === "row" && node.items.some(item => item.id === id));
		if (!entry) return;
		this.paint(entry.el, entry.node);
		entry.signature = this.signatureOf(entry.node);
	}

	private loadSteps(row: Row, retry = false): void {
		for (const item of row.items) {
			if (item.kind === "steps" && !item.items && !item.loading && (!item.error || retry)) this.onLoadSteps?.(item);
		}
	}

	/** `busy`: the session says a turn is in flight. See `Row.live`. */
	render(items: Item[], busy = false): void {
		this.now = Date.now();
		const nodes = group(items, busy);
		const previousLive = this.nodes.findLast(node => node.kind === "row" && node.live);
		const transfer = previousLive?.kind === "row" && !nodes.some(node => node.id === previousLive.id) ? previousLive : undefined;
		this.nodes = nodes;
		// Only one turn is ever in flight, so a running work row anywhere in the
		// list belongs to the same turn as any live assistant row beside it.
		this.turnNarrated = nodes.some((node) => node.kind === "row" && describe(node).running);
		const seen = new Set<string>();
		let previous: HTMLElement | undefined;

		for (const node of nodes) {
			seen.add(node.id);
			if (node.kind === "row") {
				const prior = this.rendered.get(node.id)?.node;
				// The first tool can replace the thinking placeholder with a new row id.
				const previous = prior?.kind === "row" ? prior.caption
					: node.live && transfer && startOf(node) === startOf(transfer) ? transfer.caption : undefined;
				if (node.live || previous) node.caption = nextCaption(describe(node), previous, this.now);
			}
			const signature = this.signatureOf(node);
			const clocks = clocksOf(node, this.now, this.expanded, this.turnNarrated);
			let entry = this.rendered.get(node.id);

			if (!entry) {
				entry = { el: this.build(node), node, signature, clocks: serialiseClocks(clocks) };
				this.rendered.set(node.id, entry);
			} else {
				entry.node = node;
				if (entry.signature !== signature) {
					this.paint(entry.el, node);
					entry.signature = signature;
					entry.clocks = serialiseClocks(clocks);
				} else {
					// Structurally identical: only the seconds moved. Write them
					// into the spans that already exist rather than rebuilding a
					// card whose spinner is mid-turn and whose tool output the
					// user may be scrolled into.
					const serialised = serialiseClocks(clocks);
					if (entry.clocks !== serialised) {
						tickClocks(entry.el, clocks);
						entry.clocks = serialised;
					}
				}
			}

			// Position EVERY node, not just new ones, and anchor on where it
			// belongs rather than on where the last one happened to be.
			//
			// The old code appended when `previous` had no nextSibling, which for
			// the very first node — `previous` still undefined — meant appending
			// to the END of a container that already had children. Prepending is
			// exactly what `setHistory` does when the inline Codex history lands
			// after live events are already on screen, so the whole history prefix
			// was hung below the conversation. Scroll-to-bottom then landed on the
			// last line of the PREFIX, and the live answer sat above the fold:
			// indistinguishable, on a phone, from an answer that never came.
			//
			// Existing entries were never repositioned either, so once the order
			// drifted it stayed drifted until the session was reopened.
			const expected = previous ? previous.nextSibling : this.container.firstChild;
			// insertBefore(el, null) appends, which is the correct final position.
			if (entry.el !== expected) this.container.insertBefore(entry.el, expected);
			previous = entry.el;
		}

		for (const [id, entry] of this.rendered) {
			if (seen.has(id)) continue;
			entry.el.remove();
			this.rendered.delete(id);
		}
		for (const node of nodes) if (node.kind === "row" && this.expanded.has(node.id)) this.loadSteps(node);
	}

	/** Open the actual recorded call, wherever commentary placed it in the view. */
	openRelatedTool(reference: Pick<ToolReference, "id" | "from" | "through">): boolean {
		const target = this.referencedTool(reference);
		if (!target) return false;
		if (!target.tool) {
			if (!target.steps?.items) return false;
			// A bounded historical read may have omitted this earlier call. Open
			// its group so the existing omission notice explains the missing detail.
			this.expand(target.node.id);
			this.rendered.get(target.node.id)?.el.scrollIntoView({ block: "nearest" });
			return true;
		}
		if (this.onInspect?.(target.tool)) return true;
		this.expanded.add(target.node.id);
		this.expanded.add(target.tool.id);
		this.expand(target.node.id);
		const entry = this.rendered.get(target.node.id);
		for (const button of entry?.el.querySelectorAll<HTMLElement>(".tool-head") ?? []) {
			if (button.dataset.disclosureId !== target.tool.id) continue;
			button.focus({ preventScroll: true });
			button.scrollIntoView({ block: "nearest" });
		}
		return true;
	}

	private referencedTool(reference: Pick<ToolReference, "id" | "from" | "through">): { node: Node; steps?: StepsItem; tool?: ToolItem } | undefined {
		for (const node of this.nodes) {
			const items = node.kind === "row" ? node.items : [node];
			if (reference.from !== undefined && reference.through !== undefined) {
				const steps = items.find((item): item is StepsItem => item.kind === "steps" && item.source === "session" && item.from === reference.from && item.through === reference.through);
				if (!steps) continue;
				return { node, steps, tool: steps.items?.find((item): item is ToolItem => item.kind === "tool" && item.id === `${steps.id}:${reference.id}`) };
			}
			const tools = workItems(items);
			const tool = tools.find((item): item is ToolItem => item.kind === "tool" && item.id === reference.id);
			if (tool) return { node, tool };
		}
		return undefined;
	}

	private relatedActions(node: Node, ownerId = node.id): string {
		const items = node.kind === "row" ? node.items : node.kind === "assistant" ? [node] : [];
		const seen = new Set<string>();
		const links: string[] = [];
		for (const item of items) {
			if (item.kind !== "assistant" || !item.blocks.some(b => b.type === "thinking")) continue;
			for (const reference of item.toolReferences ?? []) {
				if (seen.has(reference.id)) continue;
				seen.add(reference.id);
				const target = this.referencedTool(reference);
				// A tool already inside this group is directly available there.
				if (!target || target.node.id === ownerId) continue;
				const waiting = target.steps?.loading;
				const range = reference.from !== undefined && reference.through !== undefined
					? ` data-history-from="${reference.from}" data-history-through="${reference.through}"` : "";
				const name = reference.name.split(".").pop() ?? reference.name;
				const preview = /^(read|read_file|write|write_file|edit)$/.test(name)
					? reference.preview.split(/[\\/]/).pop() ?? reference.preview : reference.preview.replace(/\s+/g, " ");
				const action = isCommand(reference) ? "Run command" : name.replace(/[_-]+/g, " ");
				const label = action.charAt(0).toUpperCase() + action.slice(1);
				links.push(`<button class="related-action" type="button" data-related-tool="${escapeHtml(reference.id)}"${range}${waiting ? ' disabled aria-busy="true"' : ""} aria-label="View action: ${escapeHtml(`${label} ${preview}`)}" title="${escapeHtml(`${name} ${reference.preview}`.trim())}">
					<span class="tool-icon" aria-hidden="true">${waiting ? spinner(this.now) : toolGlyph(reference)}</span>
					<span class="tool-copy"><span class="tool-name">${waiting ? "Loading…" : escapeHtml(label)}</span>${preview ? `<span class="tool-summary">${escapeHtml(truncate(preview, 100))}</span>` : ""}</span>
					<span class="tool-chevron" aria-hidden="true">›</span>
				</button>`);
			}
		}
		return links.length ? `<div class="related-actions">${links.join("")}</div>` : "";
	}

	private build(node: Node): HTMLElement {
		const el = document.createElement("div");
		el.dataset.id = node.id;
		el.addEventListener("toggle", (event) => {
			const details = event.target as HTMLDetailsElement;
			const id = details.dataset.disclosure;
			if (!id || !el.contains(details)) return;
			if (details.open) this.expanded.add(id);
			else this.expanded.delete(id);
		}, true);
		if (node.kind === "tool" || node.kind === "row" || node.kind === "steps" || node.kind === "wake") {
			// Capture the id, never the node: a group is a fresh object on every
			// render and the one alive at build time holds a single item.
			const owner = node.id;
			el.addEventListener("click", (ev) => {
				const target = ev.target as HTMLElement;
				const retry = target.closest<HTMLElement>("[data-load-steps]");
				if (retry) {
					const node = this.rendered.get(owner)?.node;
					const steps = node?.kind === "row" ? node.items.find(item => item.id === retry.dataset.loadSteps) : undefined;
					if (steps?.kind === "steps" && !steps.loading) this.onLoadSteps?.(steps);
					return;
				}
				// Let the user select text inside something already open, let a
				// thinking block's own <details> handle its summary tap, and let a
				// link be a link rather than also folding the card away.
				if (target.closest(".tool-body, .thinking, a")) return;
				if (!target.closest(".tool-head, .group-head")) return;
				const current = this.rendered.get(owner)?.node;
				// An unloaded step summary belongs to main.ts: its first tap is a
				// network read, not an expansion of an empty body.
				if (current?.kind === "steps" && !current.items) return;
				// Inside a group, the tapped card decides — otherwise the row itself.
				const card = target.closest("[data-id]") as HTMLElement | null;
				const tapped = card?.dataset.id ?? owner;
				// A tool call has somewhere better to be shown, where there is
				// room for it. Offered, not assumed — see `onInspect`.
				const tool = this.toolAt(owner, tapped);
				if (tool && this.onInspect?.(tool)) return;
				this.toggle(owner, tapped);
			});
		}
		this.paint(el, node);
		return el;
	}

	/**
	 * The tool call an id refers to, if it is one.
	 *
	 * Looks inside the owning node rather than in the flat item list, because a
	 * step group carries its own loaded items and those never appear there.
	 */
	private toolAt(owner: string, id: string): ToolItem | undefined {
		const node = this.rendered.get(owner)?.node;
		if (!node) return undefined;
		if (node.kind === "tool") return node.id === id ? node : undefined;
		if (node.kind === "row") return workItems(node.items).find((item) => item.kind === "tool" && item.id === id) as ToolItem | undefined;
		if (node.kind === "steps") return node.items?.find((item) => item.kind === "tool" && item.id === id) as ToolItem | undefined;
		return undefined;
	}

	/** Flip one id's expansion and repaint the top-level element that owns it. */
	private toggle(owner: string, id: string): void {
		const entry = this.rendered.get(owner);
		if (!entry) return;
		if (this.expanded.has(id)) this.expanded.delete(id);
		else this.expanded.add(id);
		this.paint(entry.el, entry.node);
		entry.signature = this.signatureOf(entry.node);
		entry.clocks = serialiseClocks(clocksOf(entry.node, this.now, this.expanded, this.turnNarrated));
		if (entry.node.kind === "row" && this.expanded.has(owner)) this.loadSteps(entry.node, true);
	}

	private paint(el: HTMLElement, node: Node): void {
		const focused = el.ownerDocument?.activeElement as HTMLElement | null;
		const focusId = focused && el.contains(focused) ? focused.dataset.disclosureId : undefined;
		el.className = classOf(node);
		if (node.kind === "steps") {
			el.dataset.historyFrom = String(node.from);
			el.dataset.historyThrough = String(node.through);
			el.dataset.historySource = node.source;
		} else {
			delete el.dataset.historyFrom;
			delete el.dataset.historyThrough;
			delete el.dataset.historySource;
		}
		const scrolls = new Map<string, [number, number]>();
		for (const body of el.querySelectorAll<HTMLElement>(".tool-body")) {
			const id = body.closest<HTMLElement>("[data-id]")?.dataset.id;
			if (id) scrolls.set(id, [body.scrollTop, body.scrollLeft]);
		}
		el.innerHTML = this.htmlOf(node);
		for (const body of el.querySelectorAll<HTMLElement>(".tool-body")) {
			const id = body.closest<HTMLElement>("[data-id]")?.dataset.id;
			const scroll = id ? scrolls.get(id) : undefined;
			if (scroll) [body.scrollTop, body.scrollLeft] = scroll;
		}
		this.onPaint?.(el);
		if (focusId) {
			for (const button of el.querySelectorAll<HTMLElement>("[data-disclosure-id]")) {
				if (button.dataset.disclosureId === focusId) button.focus({ preventScroll: true });
			}
		}
	}

	private htmlOf(node: Node): string {
		if (node.kind === "steps") return stepsBody(node, this.expanded, this.now, this.getSession);
		if (node.kind !== "row") {
			const footer = node.kind === "assistant" && node.done && node.replySource !== null && node.blocks.some(block => block.type === "text" && block.text.trim())
				? `<div class="reply-actions">${copyButton("reply")}${replyTime(node.replyAt)}</div>` : "";
			return bodyOf(node, this.expanded, this.now, this.getSession, { liveMarker: !this.turnNarrated }) + this.relatedActions(node) + footer;
		}
		const open = this.expanded.has(node.id);
		const info = describe(node);
		const icon = !info.running && info.failed ? "!" : "";
		const caption = node.caption;
		const now = Date.now(); // A user can expand this row long after the last render tick.
		const outgoing = caption && now < caption.fadeAt + CAPTION_FADE_MS ? caption.outgoing : undefined;
		const transition = outgoing && caption ? ` data-changing style="--fade-delay:${caption.fadeAt - now}ms;--fade-duration:${CAPTION_FADE_MS}ms"` : "";
		const children = open
			? node.items
					.map(
						(item) =>
							item.kind === "steps" ? inlineStepsBody(item, this.expanded, this.now, this.getSession) : `<div class="${classOf(item)}" data-id="${escapeHtml(item.id)}">${bodyOf(item, this.expanded, this.now, this.getSession, { showChild: false, liveMarker: false })}${this.relatedActions(item, node.id)}</div>`,
					)
					.join("")
			: "";
		// The seconds sit beside the word they qualify — "working (12 s)" — and
		// nowhere else, because a duration frozen on a card that has stopped
		// working is just another thing to misread as live. They share a line box
		// with it too: see `.group-copy`.
		const clock = info.running
			? `<span class="elapsed" data-clock="${escapeHtml(node.id)}">(${elapsedText(this.now - startOf(node))})</span>`
			: "";
		return `
			<button class="group-head" type="button" data-disclosure-id="${escapeHtml(node.id)}" aria-expanded="${open}"${transition}>
				${icon ? `<span class="group-icon" aria-hidden="true">${icon}</span>` : ""}
				<span class="group-copy"${info.running ? sweepAttributes(now) : ""}><span class="group-label">${escapeHtml(info.label)}</span>${clock}</span>
				${outgoing ? `<span class="activity-outgoing" aria-hidden="true"><span${sweepAttributes(now)}>${escapeHtml(outgoing)}</span></span>` : ""}
				<span class="group-summary">${escapeHtml(info.summary)}</span>
				${GROUP_CHEVRON}
			</button>
			${childLinks(workItems(node.items), this.getSession)}
			${open ? `<div class="group-body">${children}</div>` : ""}
		`;
	}

	private signatureOf(node: Node): string {
		if (node.kind === "steps") {
			const head = stepsHead(node, this.expanded.has(node.id)) + childLinks(node.items ?? [], this.getSession);
			// Collapsed, the loaded body changes nothing on screen — and walking
			// it here re-serialised every argument of a several-hundred-step
			// group on every frame of the live turn below it.
			if (!node.items || !this.expanded.has(node.id)) return head;
			return `${head}|${node.items.map((item) => signatureOfItem(item, this.expanded.has(item.id))).join("|")}`;
		}
		if (node.kind === "tool") return signatureOfItem(node, this.expanded.has(node.id)) + childLinks([node], this.getSession);
		// The live marker is decided from the row's NEIGHBOURS, so it can change
		// while the row itself has not: a group finishing hands the spinner back.
		if (node.kind === "assistant") {
			const liveMarker = !this.turnNarrated && assistantNarrates(node);
			return `${signatureOfItem(node, this.expanded.has(node.id))}:live${liveMarker}:${this.relatedActions(node)}`;
		}
		if (node.kind !== "row") return signatureOfItem(node, this.expanded.has(node.id));
		const info = describe(node);
		const items = workItems(node.items);
		const head = `g:${this.expanded.has(node.id)}:${node.items.length}:${info.running}:${info.errors}:${info.failed}:${info.label}:${info.summary}:${node.caption?.fadeAt ?? ""}:${childLinks(items, this.getSession)}:${this.relatedActions(node)}`;
		// While collapsed, streaming output inside the group changes nothing on
		// screen — leaving it out of the signature keeps the card from redrawing.
		if (!this.expanded.has(node.id)) return head;
		return `${head}|${items.map((item) => signatureOfItem(item, this.expanded.has(item.id))).join("|")}`;
	}
}

/**
 * Every clock on one node, keyed by the element that shows it.
 *
 * A row shows the turn's clock, and each running tool card inside it — once
 * the row is open — shows its own. Nothing else on the card changes once a
 * second, which is what makes updating these in place worthwhile.
 */
function clocksOf(node: Node, now: number, expanded: Set<string>, narrated: boolean): Array<[string, string]> {
	const clocks: Array<[string, string]> = [];
	if (node.kind === "row") {
		if (describe(node).running) clocks.push([node.id, `(${elapsedText(now - startOf(node))})`]);
		if (expanded.has(node.id)) {
			for (const item of workItems(node.items)) {
				if (item.kind === "tool" && item.state === "running") {
					clocks.push([item.id, elapsedText(now - item.startedAt)]);
				}
			}
		}
	} else if (node.kind === "tool" && node.state === "running") {
		clocks.push([node.id, elapsedText(now - node.startedAt)]);
	} else if (!narrated && node.kind === "assistant" && assistantNarrates(node)) {
		clocks.push([node.id, `(${elapsedText(now - node.turnStartedAt)})`]);
	}
	return clocks;
}

function serialiseClocks(clocks: Array<[string, string]>): string {
	return clocks.map(([id, text]) => `${id}=${text}`).join("|");
}

/**
 * Move the seconds on without touching anything else.
 *
 * Matching on the element's own key rather than building a selector out of a
 * tool call id — those come from the agent and are not ours to trust inside a
 * selector.
 */
function tickClocks(el: HTMLElement, clocks: Array<[string, string]>): void {
	if (clocks.length === 0) return;
	const wanted = new Map(clocks);
	for (const span of el.querySelectorAll<HTMLElement>(".elapsed")) {
		const text = wanted.get(span.dataset.clock ?? "");
		if (text !== undefined && span.textContent !== text) span.textContent = text;
	}
}

/** Keep range metadata for counts/signatures while exposing its loaded entries. */
function workItems(items: Item[]): Item[] {
	return items.flatMap<Item>(item => item.kind === "steps" ? [item, ...(item.items ?? [])] : [item]);
}

/** Fold notes and actions together until prose or another event interrupts them. */
function group(items: Item[], busy = false): Node[] {
	const nodes: Node[] = [];
	let run: Item[] = [];

	const emit = (live: boolean) => {
		const steps = run;
		const first = steps[0];
		run = [];
		if (!first) return;
		// An isolated note can show its preview directly. Longer sequences get
		// one activity disclosure; the live sequence always owns a status row.
		if (!live && !steps.some(item => item.kind === "assistant" && item.nativeActivity) && steps.every(isSettledThinking) && countThoughts(steps) < 2) nodes.push(...steps);
		else nodes.push({ kind: "row", id: first.kind === "steps" ? first.id : `g${first.id}`, items: steps, live });
	};

	/**
	 * An answer is being written outside the runs.
	 *
	 * A message can carry on past the tool it called, so a turn can be streaming
	 * prose into a bubble ABOVE its own last work row. The bubble is where the
	 * words are landing, so the bubble narrates and the row reports what it did
	 * — otherwise the screen holds two spinners for one turn.
	 */
	let streamingAnswer = false;

	for (const item of presentationItems(items)) {
		if (isHidden(item)) continue;
		if (isWork(item)) run.push(item);
		else {
			emit(false);
			if (item.kind === "assistant" && !item.done) streamingAnswer = true;
			nodes.push(item);
		}
	}
	// Only a run that reaches the end of the list can be the live one: anything
	// else has already been followed by something the turn went on to produce.
	const runningTool = run.some(item => item.kind === "tool" && item.state === "running");
	emit(runningTool || (!streamingAnswer && (busy || run.some(item => item.kind === "assistant" && !item.done))));
	return nodes;
}

/**
 * Present mixed messages in the same order as separately delivered notes and
 * prose. The first segment retains its id as text begins streaming after it;
 * deferred blocks retain their source references and one-shot open state.
 */
function* presentationItems(items: Item[]): Generator<Item> {
	for (const item of items) {
		if (item.kind !== "assistant" || !item.blocks.some((b) => b.type === "thinking") || !item.blocks.some((b) => b.type === "text")) {
			yield item;
			continue;
		}
		const lastText = item.blocks.findLastIndex(block => block.type === "text" && block.text.trim());
		for (let at = 0; at < item.blocks.length;) {
			let end = at + 1;
			while (item.blocks[end]?.type === item.blocks[at]?.type) end++;
			const segment: PresentedAssistant & { narrating: boolean } = {
				...item,
				id: at === 0 ? item.id : `${item.id}:part:${at}`,
				blocks: item.blocks.slice(at, end),
				done: item.done || end < item.blocks.length,
				narrating: !item.done && end === item.blocks.length,
				replySource: item.done && at <= lastText && lastText < end ? item : null,
			};
			yield segment;
			at = end;
		}
	}
}

function assistantNarrates(item: AssistantItem): boolean {
	return !item.done && (item.blocks.some((b) => b.type === "thinking") || ("narrating" in item && item.narrating === true));
}

/**
 * A finished message with no blocks said nothing — its whole content was a tool
 * call, which is already on screen as the tool's own card. Rendering it anyway
 * leaves an empty bubble floating in the transcript.
 */
function isHidden(item: Item): boolean {
	return item.kind === "assistant" && item.done && item.blocks.length === 0;
}

/**
 * A step of the turn's work, as opposed to something the reader came for.
 *
 * Thinking counts. A turn alternates thinking and tool calls — a dozen of each
 * for one paragraph of answer — and while thinking stayed outside the fold it
 * cut every run into single-tool rows: scrolling back through a session meant
 * scrolling past one line per step, which on a phone is a whole screen spent
 * on a turn with one line worth reading. Folded in, a turn is one row that
 * names the step it is on. Nothing is dropped and nothing stops being logged;
 * the text moves inside the group, a tap away.
 *
 * An empty live placeholder joins the row too, until actual text arrives.
 */
function isWork(item: Item): boolean {
	if (item.kind === "tool" || item.kind === "steps") return true;
	if (item.kind !== "assistant") return false;
	// Still streaming with nothing to show yet: the live edge of the turn, which
	// belongs in the group so it reads as "working" rather than an empty bubble.
	if (item.blocks.length === 0) return !item.done;
	return item.blocks.every((block) => block.type === "thinking");
}

/**
 * Thinking that has finished, with nothing beside it to fold it into.
 *
 * Everything in a run has already passed `isWork`, so an assistant item with
 * blocks is a thinking-only one by construction.
 */
function isSettledThinking(item: Item): boolean {
	return item.kind === "assistant" && item.done && item.blocks.length > 0;
}

/**
 * Thinking BLOCKS, not the messages carrying them.
 *
 * One message can hold several and each draws its own line, so this is the
 * length a run costs on screen — which is what decides whether it is worth a
 * row at all, and what the row's own label counts.
 */
function countThoughts(items: Item[]): number {
	let count = 0;
	for (const item of items) {
		if (item.kind !== "assistant") continue;
		for (const block of item.blocks) if (block.type === "thinking") count++;
	}
	return count;
}

interface GroupInfo {
	label: string;
	command: boolean;
	summary: string;
	running: boolean;
	errors: number;
	/**
	 * Whether the run ENDED badly, as opposed to having hit a bad step on the
	 * way. An agent that greps a wrong path, reads the error and greps the right
	 * one has not failed at anything — but a card counting errors alone goes red
	 * for it and stays red, which is how a working session comes to look broken.
	 * The colour follows this; the count still appears in the summary, where it
	 * is history rather than an alarm.
	 */
	failed: boolean;
}

function describe(row: Row): GroupInfo {
	const items = workItems(row.items);
	let running = row.live === true;
	let errors = 0;

	for (const item of items) {
		if (item.kind === "tool") {
			if (row.live === undefined && item.state === "running") running = true;
			if (item.isError) errors++;
		} else if (item.kind === "assistant") {
			if (row.live === undefined && !item.done) running = true;
		}
	}

	// The last TOOL, not the last item: a group can trail off in a thinking block,
	// and thinking says nothing about whether the work succeeded.
	let failed = false;
	for (let i = items.length - 1; i >= 0; i--) {
		const item = items[i];
		if (item?.kind !== "tool") continue;
		failed = item.isError === true;
		break;
	}

	const parts: string[] = [];
	if (row.items.some(item => item.kind === "steps" && item.loading)) parts.push("Loading…");
	// A ✓ next to a bare "1 error" reads as a contradiction; the word that
	// resolves it is the whole point of separating `failed` from `errors`.
	if (errors) {
		const count = errors === 1 ? "1 error" : `${errors} errors`;
		parts.push(failed || running ? count : `${count} (recovered)`);
	}

	const tool = running ? items.findLast((item): item is ToolItem => item.kind === "tool" && item.state === "running") : undefined;
	const label = running ? (tool ? toolLabel(tool) : thinkingStep(items)) : activityLabel(row.items);
	return {
		label: label ?? "Thinking",
		command: tool !== undefined && isCommand(tool),
		summary: parts.filter(Boolean).join(" · "),
		running,
		errors,
		failed,
	};
}

/**
 * The step this row is on, for a head line that rewrites itself in place.
 *
 * "Working…" is true of every second of every turn and so tells the reader
 * nothing; what they want from a row that has been spinning for two minutes is
 * which of its twenty steps it is on. One line, replaced as the turn moves,
 * rather than twenty lines accumulating down the screen — the row says where
 * the work is and the fold keeps the transcript the length of the conversation
 * rather than the length of the work.
 *
 * Scanned from the newest end: the step in flight is the only one worth naming.
 * An absent headline leaves the live row showing its thinking indicator.
 */
function thinkingStep(items: Item[]): string | undefined {
	for (let i = items.length - 1; i >= 0; i--) {
		const item = items[i];
		if (item?.kind === "tool") continue;
		if (item?.kind !== "assistant") continue;
		const thinking = item.blocks.findLast((block) => block.type === "thinking" && block.text.trim().length > 0);
		if (thinking) return thinkingHeadline(thinking.text, item.done) || undefined;
	}
}

const HEAD_MAX = 72;

/** Use a complete heading or short first line; never stream token fragments as status. */
function thinkingHeadline(text: string, done: boolean): string {
	if (!done && !text.includes("\n")) return "";
	const { head } = splitThought(text);
	const first = text.trim().split("\n")[0] ?? "";
	return truncate(head || (first.length <= 120 ? cleanHeading(first) : ""), HEAD_MAX);
}

function cleanHeading(text: string): string {
	return text.replace(/^#{1,6}\s+/, "").replace(/\*+|__|`/g, "").trim();
}

/** Only a heading or a separate short introductory line becomes a title. */
function splitThought(text: string): { head: string; rest: string } {
	const trimmed = text.trim();
	const line = trimmed.indexOf("\n");
	const first = line < 0 ? trimmed : trimmed.slice(0, line).trim();
	const heading = /^(?:#{1,6}\s+|\*\*[^*]+\*\*$|__[^_]+__$)/.test(first);
	const introductory = line >= 0 && first.length <= 120 && !/[.!?:]$/.test(first);
	return heading || introductory
		? { head: cleanHeading(first), rest: line < 0 ? "" : trimmed.slice(line).trim() }
		: { head: "", rest: trimmed };
}

/** An excerpt, not a generated summary. The complete source stays in the disclosure. */
function notePreview(text: string): string {
	if (text.length <= 360) return text;
	const boundary = text.lastIndexOf(" ", 360);
	return `${text.slice(0, boundary > 240 ? boundary : 360).trimEnd()}…`;
}

/** Heading-only notes are peer entries, even when several share a source block. */
function noteHeadings(text: string): string[] | undefined {
	const lines = text.trim().split(/\n+/).map(line => line.trim()).filter(Boolean);
	if (!lines.length) return undefined;
	const headings: string[] = [];
	for (const line of lines) {
		const { head } = splitThought(line);
		if (head) headings.push(head);
		else if (line.length <= 120 && !/[.!?:]$/.test(line) && !/[`*_\[\]<>|]/.test(line) && !/^(?:[-+#]|\d+[.)])\s/.test(line)) headings.push(line);
		else return undefined;
	}
	return headings;
}

function thinkingNote(block: TextBlock, id: string, index: number, expanded: Set<string>): string {
	const disclosure = `thinking:${id}:${index}`;
	const { head, rest } = splitThought(block.text);
	const title = head ? `<div class="thinking-heading">${escapeHtml(head)}</div>` : "";
	if (block.open) {
		expanded.add(disclosure);
		block.open = false;
	}
	const headings = block.deferred ? undefined : noteHeadings(block.text);
	if (headings) return `<section class="thinking thinking-note thinking-headings">${headings.map(heading => `<div class="thinking-heading">${escapeHtml(heading)}</div>`).join("")}</section>`;
	const long = rest.length > 180 || rest.split("\n").length > 3;
	if (block.deferred) {
		const state = block.deferred.loading ? "Loading…" : block.deferred.error ? "Retry" : "Show more";
		return `<section class="thinking thinking-note"><div class="thinking-preview prose">${title}${formatText(notePreview(rest))}</div>
			<button class="deferred-thinking note-more" type="button" data-disclosure-id="${escapeHtml(disclosure)}"
				data-history-seq="${block.deferred.seq}" data-history-block="${block.deferred.index}"${block.deferred.loading ? " disabled" : ""}>${state}</button></section>`;
	}
	if (!long) return `<section class="thinking thinking-note">${title}<div class="thinking-text prose">${formatText(rest)}</div></section>`;
	return `<section class="thinking thinking-note">${title}<div class="thinking-preview prose">${formatText(notePreview(rest))}</div>
		<details class="thinking-more" data-disclosure="${escapeHtml(disclosure)}"${expanded.has(disclosure) ? " open" : ""}>
			<summary class="note-more" data-disclosure-id="${escapeHtml(disclosure)}"><span class="note-show-more">Show more</span><span class="note-show-less">Show less</span></summary>
			<div class="prose">${formatText(rest)}</div>
		</details></section>`;
}

function classOf(node: Node): string {
	if (node.kind === "row") {
		const info = describe(node);
		return `item item-group${info.failed ? " group-error" : ""}${info.running ? " group-running" : ""}`;
	}
	if (node.kind === "tool") {
		return `item item-tool${node.isError ? " tool-error" : ""}${node.state === "running" ? " tool-running" : ""}`;
	}
	if (node.kind === "steps") {
		const failed = node.error || (node.items && describe({ kind: "row", id: node.id, items: node.items }).failed);
		return `item item-group${node.items ? "" : " deferred-steps"}${failed ? " group-error" : ""}`;
	}
	if (node.kind === "notice") return `item item-notice notice-${node.level}`;
	if (node.kind === "wake") return "item item-wake";
	if (node.kind === "assistant" && node.blocks.length && node.blocks.every((block) => block.type === "thinking")) {
		return "item item-assistant item-thinking";
	}
	return `item item-${node.kind}`;
}

/**
 * `showChild` — whether a `session_start` card may draw its child link here;
 * a group draws them all at its head instead. `liveMarker` — whether this row
 * is the one narrating that the turn is still going. See `turnNarrated`.
 */
function bodyOf(
	item: Item,
	expanded: Set<string>,
	now: number,
	getSession?: SessionLookup,
	{ showChild = true, liveMarker = true }: { showChild?: boolean; liveMarker?: boolean } = {},
): string {
	switch (item.kind) {
		case "user":
			return `<div class="bubble user"><div class="prose">${formatText(item.text)}</div></div>`;

		case "assistant": {
			const parts = item.blocks.map((block, index) => block.type === "thinking"
				? thinkingNote(block, item.id, index, expanded)
				: `<div class="prose">${formatText(block.text, { copyCode: true })}</div>`);
			// Three pulsing dots, not the character "…": this bubble exists for the
			// gap between the turn starting and the first token, which is exactly
			// when the user is deciding whether anything is happening at all.
			if (!item.done && parts.length === 0) {
				// Same phase trick as the spinner — see `spinner`. The three dots
				// stagger themselves off this one offset in CSS.
				parts.push(
					`<div class="working-dots" aria-label="working" style="--phase:-${now % PULSE_MS}ms"><span></span><span></span><span></span></div>`,
				);
			}
			// Thinking on its own is not an answer, and a bubble around it is a card
			// inside a card whose whole content is the word "thinking". Let the
			// block stand as its own row, beside the tool rows it sits among.
			if (liveMarker && assistantNarrates(item)) {
				parts.push(`<div class="thinking-live">${spinner(now)}<span class="elapsed" data-clock="${escapeHtml(item.id)}">(${elapsedText(now - item.turnStartedAt)})</span></div>`);
			}
			if (item.blocks.length && item.blocks.every((block) => block.type === "thinking")) return parts.join("");
			return `<div class="bubble assistant${item.done ? "" : " streaming"}">${parts.join("")}</div>`;
		}

		case "tool": {
			const open = expanded.has(item.id);
			const body = item.result ?? item.partial ?? "";
			const running = item.state === "running";
			const icon = item.isError ? "!" : toolGlyph(item);
			// A tool call is where a turn spends its minutes — a slow grep, a build,
			// a delegated session — so the card carries its own clock rather than
			// making the user infer it from the group's.
			const clock = running
				? `<span class="elapsed" data-clock="${escapeHtml(item.id)}">${elapsedText(now - item.startedAt)}</span>`
				: "";
			// An <a>, deliberately: the card's own click handler ignores anchors,
			// so opening the child does not also fold the card shut under the
			// user's finger. main.ts delegates the actual navigation.
			return `
				<button class="tool-head" type="button" data-disclosure-id="${escapeHtml(item.id)}" aria-expanded="${open}">
					${icon ? `<span class="tool-icon" aria-hidden="true">${icon}</span>` : ""}
					<span class="tool-copy"${running ? sweepAttributes(now) : ""}><span class="tool-name">${escapeHtml(toolLabel(item))}</span>
					${summariseArgs(item) ? `<span class="tool-summary">${escapeHtml(summariseArgs(item))}</span>` : ""}</span>
					${clock}
					<span class="tool-chevron" aria-hidden="true">${open ? "⌄" : "›"}</span>
				</button>
				${showChild ? childLinks([item], getSession) : ""}
				${open ? `<div class="tool-body">${toolInput(item)}<div class="tool-detail-label copy-heading">Output${body ? copyButton("output") : ""}</div><pre>${escapeHtml(truncate(body, 20000)) || '<span class="dim">no output</span>'}</pre></div>` : ""}
			`;
		}

		case "steps":
			return stepsBody(item, expanded, now, getSession);

		case "wake": {
			// Keep the cause of this turn visible, with its full payload behind
			// the same disclosure used for command groups.
			const open = expanded.has(item.id);
			const label = item.source === "recovery" ? "Automatic continuation" : "Resumed by watch";
			return `<button class="group-head wake-head" type="button" data-disclosure-id="${escapeHtml(item.id)}" aria-expanded="${open}"><span class="group-label">${label}</span>${GROUP_CHEVRON}</button>${open ? `<div class="wake-body prose">${formatText(item.text)}</div>` : ""}`;
		}

		case "notice":
			// A rejected API key comes back masked to its full length: a prefix
			// and some 200 asterisks. Four say the same thing.
			return escapeHtml(item.text.replace(/\*{6,}/g, "****"));
	}
}

/** Code and shell input should be readable as executed, including real newlines. */
export function toolInput(item: ToolItem): string {
	const args = item.args ?? {};
	const command = args.command ?? args.cmd;
	if (isCommand(item) && typeof command === "string") {
		const { command: _command, cmd: _cmd, ...options } = args;
		return `<div class="tool-detail-label copy-heading">${escapeHtml(item.name)} · Command${command ? copyButton("command") : ""}</div><pre class="tool-command"><code>${escapeHtml(command)}</code></pre>${Object.keys(options).length ? `<div class="tool-detail-label">Options</div><pre>${escapeHtml(JSON.stringify(options, null, 2))}</pre>` : ""}`;
	}
	if (typeof args.content === "string" && typeof (args.path ?? args.file_path) === "string") {
		return `<div class="tool-detail-label">${escapeHtml(item.name)} · ${escapeHtml(String(args.path ?? args.file_path))}</div><pre class="tool-source"><code>${escapeHtml(args.content)}</code></pre>`;
	}
	return `<div class="tool-detail-label">${escapeHtml(item.name)} · Input</div><pre>${escapeHtml(truncate(JSON.stringify(args, null, 2), 20000))}</pre>`;
}

// Transcript updates replace tool argument objects; text and result strings are
// immutable. Compare those references/scalars once per item without serializing
// all historical payloads on every animation frame. Capture block scalars too:
// deferred thinking and streaming blocks can be updated in place.
const itemSignatures = new WeakMap<Item | TextBlock, { fields: unknown[]; revision: number }>();
let itemRevision = 0;
function signatureOfItem(item: Exclude<Node, Row>, expanded: boolean): string {
	let key: Item | TextBlock = item;
	let fields: unknown[];
	switch (item.kind) {
		case "assistant":
			// A mixed message gets new segment wrappers on every render. Each
			// segment's first source block survives paints of unrelated messages.
			if (item.replySource !== undefined) key = item.blocks[0] ?? item;
			fields = [item.done, item.replyAt, item.replySource !== null, ...item.blocks.flatMap(block =>
				[block.type, block.text, block.open, block.deferred?.seq, block.deferred?.index, block.deferred?.loading, block.deferred?.error])];
			break;
		case "user": fields = [item.text]; break;
		case "tool": fields = [expanded, item.state, item.isError, item.name, item.childId, item.childAgent, item.args, item.result ?? item.partial ?? ""]; break;
		case "steps": return stepsHead(item, expanded);
		case "wake": fields = [expanded, item.text]; break;
		case "notice": fields = [item.text]; break;
	}
	const previous = itemSignatures.get(key);
	if (previous && previous.fields.length === fields.length && fields.every((value, index) => value === previous.fields[index])) return String(previous.revision);
	const revision = ++itemRevision;
	itemSignatures.set(key, { fields, revision });
	return String(revision);
}

function stepsHead(item: Extract<Item, { kind: "steps" }>, expanded: boolean): string {
	return `s:${expanded}:${item.loading}:${item.error ?? ""}:${item.count}:${item.commandCount}:${item.thoughts ?? 0}:${item.omitted ?? 0}:${item.items?.length ?? -1}`;
}

/** Deferred ranges load inside the activity list, without a second disclosure. */
function inlineStepsBody(item: StepsItem, expanded: Set<string>, now: number, getSession?: SessionLookup): string {
	if (!item.items) {
		if (item.error) return `<div class="item activity-loading"><button class="note-more" type="button" data-load-steps="${escapeHtml(item.id)}" data-disclosure-id="retry:${escapeHtml(item.id)}">Retry loading activity</button></div>`;
		return '<div class="item activity-loading" role="status">Loading activity…</div>';
	}
	const omitted = item.omitted
		? `<div class="item item-notice notice-info">${item.omitted === 1 ? "1 earlier step is not shown" : `${item.omitted} earlier steps are not shown`}</div>` : "";
	return omitted + item.items.map(child => `<div class="${classOf(child)}" data-id="${escapeHtml(child.id)}">${bodyOf(child, expanded, now, getSession, { showChild: false, liveMarker: false })}</div>`).join("");
}

function stepsBody(item: Extract<Item, { kind: "steps" }>, expanded: Set<string>, now: number, getSession?: SessionLookup): string {
	const open = item.items !== undefined && expanded.has(item.id);
	const loaded = item.items !== undefined;
	const row: Row = { kind: "row", id: item.id, items: item.items ?? [] };
	const info = loaded ? describe(row) : undefined;
	const label = activityLabel([item]);
	const summary = item.loading ? "Loading…" : item.error ? "Retry" : loaded ? info?.summary ?? "" : "";
	const icon = item.loading ? spinner(now) : item.error || info?.failed ? "!" : "";
	// The hub keeps the newest steps of an over-long group. Say so, rather than
	// letting the header promise more steps than the body can ever hold.
	const trimmed = open && item.omitted
		? `<div class="item item-notice notice-info">${escapeHtml(
				item.omitted === 1 ? "1 earlier step is not shown" : `${item.omitted} earlier steps are not shown`,
			)}</div>`
		: "";
	const children = open
		? trimmed + (item.items?.map((child) => `<div class="${classOf(child)}" data-id="${escapeHtml(child.id)}">${bodyOf(child, expanded, now, getSession, { showChild: false, liveMarker: false })}</div>`).join("") ?? "")
		: "";
	return `
		<button class="group-head" type="button" data-disclosure-id="${escapeHtml(item.id)}" aria-expanded="${open}" aria-busy="${item.loading}" aria-disabled="${item.loading}">
			${icon ? `<span class="group-icon" aria-hidden="true">${icon}</span>` : ""}
			<span class="group-label">${escapeHtml(label)}</span>
			<span class="group-summary">${escapeHtml(summary)}</span>
			${GROUP_CHEVRON}
		</button>
		${childLinks(item.items ?? [], getSession)}
		${open ? `<div class="group-body">${children}</div>` : ""}
	`;
}

function toolGlyph(item: Pick<ToolItem, "name">): string {
	const name = item.name.split(".").pop() ?? "";
	const path = isCommand(item)
		? '<path d="m3 4 4 4-4 4m6 0h4"/>'
		: name === "watch_list"
			? '<path d="M6 4h7M6 8h7M6 12h7"/><circle cx="3" cy="4" r=".65" fill="currentColor" stroke="none"/><circle cx="3" cy="8" r=".65" fill="currentColor" stroke="none"/><circle cx="3" cy="12" r=".65" fill="currentColor" stroke="none"/>'
		: /^(read|read_file|write|write_file|edit|multi_edit|apply_patch)$/.test(name)
			? '<path d="M4 2h5l3 3v9H4zM9 2v4h3M6 9h4M6 11h4"/>'
			: '<path d="M9.5 2a3.5 3.5 0 0 0-4.3 4.5L2 9.7a2.1 2.1 0 0 0 3 3l3.2-3.2A3.5 3.5 0 0 0 12.7 5l-2.5 2.5-2-2z"/>';
	return `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.25" aria-hidden="true">${path}</svg>`;
}

/** One line the user can scan without expanding the card. */
function summariseArgs(item: ToolItem): string {
	const args = item.args ?? {};
	const command = args.command ?? args.cmd;
	if (command !== undefined) return truncate(String(command).replace(/\s+/g, " "), 100);
	const path = args.path ?? args.file_path;
	if (typeof path === "string") return path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || path;
	const first = args.pattern ?? args.query ?? "";
	return truncate(String(first).replace(/\s+/g, " "), 100);
}

/** Child navigation is useful even with the activity disclosure closed. */
function childLinks(items: Item[], getSession?: SessionLookup): string {
	const seen = new Set<string>();
	return items.flatMap((tool) => {
		if (tool.kind !== "tool" || !tool.childId || seen.has(tool.childId)) return [];
		seen.add(tool.childId);
		const session = getSession?.(tool.childId);
		const title = session?.title || String(tool.args.title || tool.args.task || "New session");
		// The roster first, then what the hub answered the call with, and only
		// then what was asked for: a `session_start` that names no agent still
		// starts one, and the host's default is what it started.
		const agent = session?.agent || tool.childAgent || String(tool.args.agent || "Agent");
		const status = session ? sessionStateLabel(session) : "Session created";
		return [`<a class="open-child child-session" href="#/s/${encodeURIComponent(tool.childId)}" data-session="${escapeHtml(tool.childId)}">
			<span class="child-copy"><span class="child-title">${escapeHtml(truncate(title, 120))}</span><span class="child-meta">${escapeHtml(agentLabel(agent))} · <span class="child-state">${escapeHtml(status)}</span></span></span>
			<span class="child-action">Open <span aria-hidden="true">↗</span></span></a>`];
	}).join("");
}

export function sessionStateLabel(session: SessionSummary): string {
	if (session.task) return { queued: "Waiting for capacity", running: "Working…", waiting: "Waiting for dependencies", completed: "Task complete", partial: "Partial result", failed: "Task failed", cancelled: "Task cancelled" }[session.task.status];
	const labels = { starting: "Starting…", queued: "Waiting in queue…", reconnecting: "Reconnecting…", archived: "Archived", dead: "Session ended", running: session.busy ? "Working…" : "Ready" };
	return labels[session.state];
}

/**
 * When the work this card is showing began.
 *
 * The turn's stamp, not the card's own first step: the steps inside a turn
 * hand off to each other constantly — placeholder to message, message to tool
 * — and each hand-off can start a card with a new id. Counting from the card
 * would restart the clock at every one of them, which on screen is a turn that
 * keeps beginning again.
 */
function startOf(node: Node): number {
	const items = workItems(node.kind === "row" ? node.items : [node]);
	let start = Number.POSITIVE_INFINITY;
	for (const item of items) {
		if (item.kind === "tool" || item.kind === "assistant") start = Math.min(start, item.turnStartedAt);
	}
	return Number.isFinite(start) ? start : Date.now();
}

/**
 * A clock that stays one line wide as it grows.
 *
 * Seconds while the number is small, because "working (7 s)" is the reading
 * the user actually wants; m:ss and then h:mm:ss beyond that, so a long
 * allocation-bound turn stays legible rather than counting to 4000.
 */
function elapsedText(ms: number): string {
	// A stamp from a hub whose clock runs slightly ahead of the phone's would
	// otherwise count backwards from zero.
	const total = Math.max(0, Math.round(ms / 1000));
	if (total < 60) return `${total} s`;
	const seconds = String(total % 60).padStart(2, "0");
	const minutes = Math.floor(total / 60);
	if (minutes < 60) return `${minutes}:${seconds}`;
	return `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, "0")}:${seconds}`;
}

/**
 * Is anything on screen still moving?
 *
 * The transcript redraws when an event lands, and a turn can spend a minute
 * inside one tool call. `main.ts` asks this to decide whether to keep a
 * one-second tick running — and, just as importantly, when to stop it.
 */
export function hasLiveWork(items: Item[]): boolean {
	return items.some(
		(item) =>
			(item.kind === "tool" && item.state === "running") || (item.kind === "assistant" && !item.done),
	);
}

function truncate(text: string, max: number): string {
	if (text.length <= max) return text;
	return `${text.slice(0, max)}…`;
}
