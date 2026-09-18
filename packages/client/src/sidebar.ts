/** Resize the desktop sidebar without rebuilding either scrolling region. */
export const WIDE_LAYOUT = window.matchMedia("(min-width: 1000px)");
const WIDTH_KEY = "agent-remote.sidebarWidth";
const DEFAULT_WIDTH = 288;
const MIN_WIDTH = 220;
const MAX_WIDTH = 600;
const storedWidth = Number(localStorage.getItem(WIDTH_KEY));
let preferredWidth = Number.isFinite(storedWidth) && storedWidth >= MIN_WIDTH
	? Math.min(storedWidth, MAX_WIDTH) : DEFAULT_WIDTH;

function maximumWidth(): number {
	const inspector = document.getElementById("inspector-region")?.getBoundingClientRect().width ?? 0;
	return Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, window.innerWidth - inspector - 480));
}

export function fitSidebarWidth(): void {
	if (!WIDE_LAYOUT.matches) return;
	const max = maximumWidth();
	const width = Math.round(Math.max(MIN_WIDTH, Math.min(preferredWidth, max)));
	document.documentElement.style.setProperty("--sidebar-width", `${width}px`);
	const handle = document.getElementById("sidebar-resize");
	handle?.setAttribute("aria-valuenow", String(width));
	handle?.setAttribute("aria-valuemax", String(max));
	// Viewport changes constrain the visible width, preserving the user's
	// preferred width for when the window has room again.
}

export function installSidebarResize(): void {
	const handle = document.getElementById("sidebar-resize");
	const sidebar = document.getElementById("list-region");
	if (!handle || !sidebar) return;
	let drag: { pointerId: number; x: number; width: number; previous: number } | undefined;
	const setWidth = (width: number): void => {
		preferredWidth = Math.max(MIN_WIDTH, Math.min(width, maximumWidth()));
		fitSidebarWidth();
	};
	const finish = (cancel: boolean): void => {
		if (!drag) return;
		const previous = drag;
		drag = undefined;
		delete document.documentElement.dataset.resizingSidebar;
		if (cancel) preferredWidth = previous.previous;
		else localStorage.setItem(WIDTH_KEY, String(Math.round(preferredWidth)));
		fitSidebarWidth();
		if (handle.hasPointerCapture(previous.pointerId)) handle.releasePointerCapture(previous.pointerId);
	};
	handle.addEventListener("pointerdown", (event) => {
		if (event.button !== 0 || !WIDE_LAYOUT.matches || drag) return;
		event.preventDefault();
		drag = { pointerId: event.pointerId, x: event.clientX, width: sidebar.getBoundingClientRect().width, previous: preferredWidth };
		document.documentElement.dataset.resizingSidebar = "true";
		handle.setPointerCapture(event.pointerId);
	});
	handle.addEventListener("pointermove", (event) => {
		if (drag?.pointerId === event.pointerId) setWidth(drag.width + event.clientX - drag.x);
	});
	handle.addEventListener("pointerup", (event) => {
		if (drag?.pointerId === event.pointerId) finish(false);
	});
	handle.addEventListener("pointercancel", () => finish(true));
	handle.addEventListener("lostpointercapture", () => finish(true));
	handle.addEventListener("dblclick", () => {
		setWidth(DEFAULT_WIDTH);
		localStorage.setItem(WIDTH_KEY, String(DEFAULT_WIDTH));
	});
	handle.addEventListener("keydown", (event) => {
		if (!WIDE_LAYOUT.matches || !["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
		event.preventDefault();
		const width = sidebar.getBoundingClientRect().width;
		setWidth(event.key === "Home" ? MIN_WIDTH : event.key === "End" ? maximumWidth()
			: width + (event.key === "ArrowLeft" ? -1 : 1) * (event.shiftKey ? 40 : 10));
		localStorage.setItem(WIDTH_KEY, String(Math.round(preferredWidth)));
	});
	window.addEventListener("keydown", (event) => {
		if (drag && event.key === "Escape") {
			event.preventDefault();
			event.stopImmediatePropagation();
			finish(true);
		}
	}, true);
	window.addEventListener("blur", () => finish(true));
	window.addEventListener("resize", () => {
		finish(true);
		fitSidebarWidth();
	});
	fitSidebarWidth();
}
