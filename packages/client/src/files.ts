/**
 * Opening a file the agent named by path — docs/files.md.
 *
 * The agent finishes a job and says where it put the results. Those paths are
 * on a cluster's shared filesystem, and on a phone there is no second window to
 * reach them from. The hub's `/file` route serves the bytes; this is the half
 * that draws them.
 *
 * Two things shape everything here.
 *
 * **The token cannot travel in a URL.** It goes in an `Authorization` header,
 * which an `<img src>` has no way to carry — so every image is fetched into a
 * blob and the tag is pointed at the blob URL. That indirection is why figures
 * are placeholders in the markup and are filled in afterwards by
 * `hydrateFiles`, rather than being `<img>` tags the renderer could emit
 * directly.
 *
 * **A repaint must not re-fetch.** The transcript redraws a card whenever its
 * content changes, which during a live turn is several times a second, and the
 * markup it produces is a fresh string each time. So results — successes AND
 * failures — are cached by path, and hydration paints a known image
 * synchronously. Without the failure half of that, a figure pointing at a
 * deleted file would ssh to a login node on every frame.
 */

import { escapeHtml, formatText, isImagePath } from "./render/markdown.js";
import { mountHtmlPreview, type HtmlPreview } from "./html-preview.js";

interface Loaded {
	kind: "image" | "markdown" | "text" | "binary";
	name: string;
	host: string;
	/** What the file measured on the cluster, which is not what arrived if truncated. */
	size: number;
	truncated: boolean;
	blob: Blob;
	/** Made on first use and revoked when this entry is evicted. */
	objectUrl?: string;
	/** Decoded up front for text and markdown; the viewers are synchronous. */
	text?: string;
}

/** Roughly one large figure plus a few reports. Oldest out first. */
const CACHE_BYTES = 24 * 1024 * 1024;
/** A login node under load is slow; a login node that is gone is silent. */
const TIMEOUT_MS = 90_000;

let token: string | undefined;
let sessionId: string | undefined;
let hostLabel = "the cluster";

const cache = new Map<string, Loaded>();
const inflight = new Map<string, Promise<Loaded>>();
const failures = new Map<string, string>();

/** Called once, at pairing: the same bearer token the WebSocket authenticates with. */
export function configureFiles(value: string): void {
	token = value;
}

/**
 * Bind the transcript now on screen to the session that owns its paths.
 *
 * The client sends a session id and never a host name: the hub resolves the
 * machine itself, so nothing the agent wrote decides which one is read. The
 * host is carried here only to name it in a message while the reader waits.
 */
export function bindFileSession(id: string | undefined, host?: string): void {
	if (id !== sessionId) {
		closeFileSheet();
		closeFileViewer();
	}
	sessionId = id;
	hostLabel = host || "the cluster";
}

/* ── fetching ────────────────────────────────────────────────────────────── */

function keyOf(path: string): string {
	return `${sessionId ?? ""}\u0000${path}`;
}

function evict(): void {
	let total = 0;
	for (const entry of cache.values()) total += entry.blob.size;
	for (const [key, entry] of cache) {
		if (total <= CACHE_BYTES) break;
		total -= entry.blob.size;
		if (entry.objectUrl) URL.revokeObjectURL(entry.objectUrl);
		cache.delete(key);
	}
}

async function fetchFile(path: string): Promise<Loaded> {
	if (!token) throw new Error("this device is not paired with the hub");
	if (!sessionId) {
		throw new Error("this transcript is not attached to a session, so nothing can say which machine that path is on");
	}
	const controller = new AbortController();
	const timer = window.setTimeout(() => controller.abort(), TIMEOUT_MS);
	let res: Response;
	try {
		res = await fetch(`/file?session=${encodeURIComponent(sessionId)}&path=${encodeURIComponent(path)}`, {
			headers: { authorization: `Bearer ${token}` },
			cache: "no-store",
			signal: controller.signal,
		});
	} catch (err) {
		// An abort and a dropped connection read identically to the user, and
		// neither is worth a stack trace — but which machine was being waited on
		// is the one piece of information that makes the message actionable.
		throw new Error(
			(err as Error).name === "AbortError"
				? `${hostLabel} did not answer within ${Math.round(TIMEOUT_MS / 1000)}s`
				: `could not reach the hub: ${(err as Error).message}`,
		);
	} finally {
		window.clearTimeout(timer);
	}

	if (!res.ok) {
		let message = `the hub answered ${res.status}`;
		try {
			const body = (await res.json()) as { error?: string };
			if (body?.error) message = body.error;
		} catch {
			// A non-JSON error body says nothing the status has not already said.
		}
		throw new Error(message);
	}

	const blob = await res.blob();
	const kind = (res.headers.get("x-file-kind") as Loaded["kind"] | null) ?? "binary";
	const header = res.headers.get("x-file-name");
	const loaded: Loaded = {
		kind,
		name: (header ? safeDecode(header) : "") || path.split("/").pop() || path,
		host: res.headers.get("x-file-host") ?? hostLabel,
		size: Number(res.headers.get("x-file-size") ?? blob.size),
		truncated: res.headers.get("x-file-truncated") === "1",
		blob,
	};
	if (kind === "markdown" || kind === "text") loaded.text = await blob.text();
	if (kind === "image") loaded.objectUrl = URL.createObjectURL(blob);
	return loaded;
}

function safeDecode(value: string): string {
	try {
		return decodeURIComponent(value);
	} catch {
		return value;
	}
}

/** Fetch once per path, and remember both answers. */
function ensure(path: string): Promise<Loaded> {
	const key = keyOf(path);
	const hit = cache.get(key);
	if (hit) return Promise.resolve(hit);
	const failure = failures.get(key);
	if (failure) return Promise.reject(new Error(failure));
	const running = inflight.get(key);
	if (running) return running;

	const promise = fetchFile(path)
		.then((loaded) => {
			cache.set(key, loaded);
			evict();
			return loaded;
		})
		.catch((err: Error) => {
			failures.set(key, err.message);
			throw err;
		})
		.finally(() => inflight.delete(key));
	inflight.set(key, promise);
	return promise;
}

/** Forget one failure, so a tap can try again after a link came back up. */
function retry(path: string): void {
	failures.delete(keyOf(path));
}

function objectUrlFor(loaded: Loaded): string {
	if (!loaded.objectUrl) loaded.objectUrl = URL.createObjectURL(loaded.blob);
	return loaded.objectUrl;
}

/* ── figures in the flow ─────────────────────────────────────────────────── */

/**
 * Fill in every figure placeholder under `root`.
 *
 * Safe to call after every repaint, and it is: an image already in the cache is
 * painted in the same frame, so a card that redraws while the agent is still
 * typing does not blink its figures.
 */
export function hydrateFiles(root: ParentNode): void {
	for (const figure of root.querySelectorAll<HTMLElement>(".file-figure[data-path]")) {
		const path = figure.dataset.path;
		if (!path) continue;
		const key = keyOf(path);
		const hit = cache.get(key);
		if (hit) {
			paintFigure(figure, hit);
			continue;
		}
		const failure = failures.get(key);
		if (failure) {
			paintFigureError(figure, failure);
			continue;
		}
		figure.dataset.state = "loading";
		void ensure(path)
			.then((loaded) => {
				// The card may have been redrawn or scrolled out of existence while
				// this was in flight; the next hydration pass will paint it instead.
				if (figure.isConnected) paintFigure(figure, loaded);
			})
			.catch((err: Error) => {
				if (figure.isConnected) paintFigureError(figure, err.message);
			});
	}
}

function paintFigure(figure: HTMLElement, loaded: Loaded): void {
	if (figure.dataset.state === "ready") return;
	figure.dataset.state = "ready";
	const frame = figure.querySelector<HTMLElement>(".file-figure-frame");
	if (!frame) return;
	const img = document.createElement("img");
	img.src = objectUrlFor(loaded);
	img.alt = figure.dataset.alt || loaded.name;
	img.loading = "lazy";
	img.decoding = "async";
	frame.replaceChildren(img);
	frame.removeAttribute("aria-hidden");
}

function paintFigureError(figure: HTMLElement, message: string): void {
	if (figure.dataset.state === "error") return;
	figure.dataset.state = "error";
	const frame = figure.querySelector<HTMLElement>(".file-figure-frame");
	if (frame) frame.replaceChildren();
	const caption = figure.querySelector<HTMLElement>(".file-figure-caption");
	if (!caption) return;
	// The path stays visible beside the reason: without it "not found" is a
	// sentence about nothing.
	const note = document.createElement("span");
	note.className = "file-note";
	note.textContent = message;
	caption.append(note);
}

/* ── click routing ───────────────────────────────────────────────────────── */

/**
 * Handle a tap on a path or a figure. Answers whether it took the event.
 *
 * A question rather than a command, in the same spirit as `onInspect` in
 * view.ts: whether a tap belongs to a file is this module's business, and what
 * else the transcript does with a click is not.
 */
export function handleFileClick(target: HTMLElement): boolean {
	// Keyboard too: a path renders as an <a> with no href, which is deliberate
	// — there is no URL to follow — but it means Enter has to be routed here by
	// hand rather than by the browser's default link behaviour.
	const figure = target.closest<HTMLElement>(".file-figure[data-path]");
	if (figure?.dataset.path) {
		if (figure.dataset.state === "error") retry(figure.dataset.path);
		openFile(figure.dataset.path);
		return true;
	}
	const link = target.closest<HTMLElement>(".file-link[data-path]");
	if (link?.dataset.path) {
		if (!stack.length) sheetOpener = link;
		openFile(link.dataset.path);
		return true;
	}
	return false;
}

/** Open a path in whichever viewer suits it. */
export function openFile(path: string, push = false): void {
	if (isImagePath(path)) {
		if (htmlPreview) closeFileSheet();
		openImage(path);
		return;
	}
	if (!stack.length && !sheetOpener) sheetOpener = document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
	disposeHtmlPreview();
	if (push) stack.push(path);
	else stack = [path];
	renderSheet();
	load(path);
}

function load(path: string): void {
	if (isHtmlPath(path)) return;
	void ensure(path)
		.then(() => {
			if (stack.at(-1) === path) renderSheet();
		})
		.catch(() => {
			if (stack.at(-1) === path) renderSheet();
		});
}

/* ── the sheet: markdown, text, everything else ──────────────────────────── */

let stack: string[] = [];
let sheetOpener: HTMLElement | undefined;
let htmlPreview: HtmlPreview | undefined;
let htmlPreviewPath: string | undefined;

function isHtmlPath(path: string): boolean {
	return /\.html?$/i.test(path);
}

function disposeHtmlPreview(): void {
	htmlPreview?.dispose();
	htmlPreview = undefined;
	htmlPreviewPath = undefined;
}

export function closeFileSheet(): void {
	disposeHtmlPreview();
	stack = [];
	document.getElementById("file-sheet")?.remove();
	if (sheetOpener?.isConnected) sheetOpener.focus({ preventScroll: true });
	sheetOpener = undefined;
}

function renderSheet(): void {
	const path = stack.at(-1);
	if (!path) return;
	// Transcript repaint and earlier file requests must not reset a running plot.
	if (htmlPreview && htmlPreviewPath === path) return;
	let backdrop = document.getElementById("file-sheet");
	const fresh = !backdrop;
	if (!backdrop) {
		backdrop = document.createElement("div");
		backdrop.id = "file-sheet";
		backdrop.className = "sheet-backdrop";
		// Focusable so the Escape below reaches it: the panel opens from a tap on
		// prose, and nothing inside it would otherwise hold focus.
		backdrop.tabIndex = -1;
		document.body.appendChild(backdrop);
		backdrop.addEventListener("click", (ev) => {
			if (ev.target === backdrop) closeFileSheet();
		});
		backdrop.addEventListener("keydown", (ev) => {
			if (ev.key === "Escape") {
				ev.stopPropagation();
				closeFileSheet();
			}
			if (ev.key === "Tab") {
				const items = Array.from(backdrop?.querySelectorAll<HTMLElement>("button:not(:disabled), a[tabindex], iframe") ?? []);
				const first = items[0];
				const last = items.at(-1);
				if (ev.shiftKey && (document.activeElement === first || document.activeElement === backdrop)) {
					ev.preventDefault();
					last?.focus();
				} else if (!ev.shiftKey && document.activeElement === last) {
					ev.preventDefault();
					first?.focus();
				}
			}
		});
	}

	if (isHtmlPath(path)) {
		renderHtmlSheet(backdrop, path);
		if (fresh) document.getElementById("file-close")?.focus({ preventScroll: true });
		return;
	}

	const key = keyOf(path);
	const loaded = cache.get(key);
	const failure = failures.get(key);
	const name = loaded?.name ?? path.split("/").pop() ?? path;

	backdrop.innerHTML = `
		<div class="sheet file-sheet" role="dialog" aria-modal="true" aria-label="${escapeHtml(name)}">
			<header>
				${stack.length > 1 ? `<button class="icon" id="file-back" title="Back" aria-label="Back">‹</button>` : ""}
				<h2>${escapeHtml(name)}</h2>
				<button class="icon" id="file-close" title="Close" aria-label="Close">✕</button>
			</header>
			<p class="file-path"><code>${escapeHtml(path)}</code></p>
			${sheetBody(path, loaded, failure)}
		</div>`;
	if (fresh) backdrop.focus({ preventScroll: true });
	document.getElementById("file-close")?.addEventListener("click", () => closeFileSheet());
	document.getElementById("file-back")?.addEventListener("click", () => {
		disposeHtmlPreview();
		stack.pop();
		const previous = stack.at(-1);
		renderSheet();
		if (previous) load(previous);
	});
	document.getElementById("file-retry")?.addEventListener("click", () => {
		retry(path);
		renderSheet();
		load(path);
	});
	document.getElementById("file-download")?.addEventListener("click", () => {
		const entry = cache.get(keyOf(path));
		if (!entry) return;
		const anchor = document.createElement("a");
		anchor.href = objectUrlFor(entry);
		anchor.download = entry.name;
		anchor.click();
	});
	// A path inside a fetched document opens in the same sheet, one level
	// deeper. This is what makes a README linking to cnh/report.md work — the
	// shape the agent already writes.
	for (const link of backdrop.querySelectorAll<HTMLElement>(".file-link[data-path]")) {
		const open = (ev: Event) => {
			ev.preventDefault();
			const next = link.dataset.path;
			if (next) openFile(next, true);
		};
		link.addEventListener("click", open);
		link.addEventListener("keydown", (ev) => {
			if (ev.key === "Enter" || ev.key === " ") open(ev);
		});
	}
	hydrateFiles(backdrop);
}

function renderHtmlSheet(backdrop: HTMLElement, path: string): void {
	const name = path.split("/").pop() || path;
	backdrop.innerHTML = `
		<div class="sheet file-sheet html-sheet" role="dialog" aria-modal="true" aria-label="${escapeHtml(name)}">
			<header>
				${stack.length > 1 ? `<button class="icon" id="file-back" title="Back" aria-label="Back">‹</button>` : ""}
				<h2>${escapeHtml(name)}</h2>
				<button class="icon" id="file-close" title="Close" aria-label="Close">✕</button>
			</header>
			<p class="file-path"><code>${escapeHtml(path)}</code></p>
			<div class="file-actions html-preview-actions">
				<button id="file-expand" type="button" aria-pressed="false">Expand</button>
				<button id="file-reload" type="button">Reload</button>
				<button id="file-download" type="button" disabled>Download</button>
			</div>
			<div class="html-preview" id="html-preview"></div>
			<span tabindex="0" class="html-preview-focus-end"></span>
		</div>`;
	htmlPreviewPath = path;
	htmlPreview = mountHtmlPreview(backdrop.querySelector<HTMLElement>("#html-preview")!, {
		token, sessionId, path, host: hostLabel, onEscape: closeFileSheet,
	});
	backdrop.querySelector("#file-close")?.addEventListener("click", closeFileSheet);
	backdrop.querySelector("#file-back")?.addEventListener("click", () => {
		disposeHtmlPreview();
		stack.pop();
		const previous = stack.at(-1);
		renderSheet();
		backdrop.focus({ preventScroll: true });
		if (previous) load(previous);
	});
	backdrop.querySelector("#file-reload")?.addEventListener("click", () => htmlPreview?.reload());
	backdrop.querySelector("#file-download")?.addEventListener("click", () => htmlPreview?.download());
	// Tab out of an opaque iframe does not bubble through the parent dialog.
	backdrop.querySelector(".html-preview-focus-end")?.addEventListener("focus", () => {
		backdrop.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus();
	});
	const expand = backdrop.querySelector<HTMLButtonElement>("#file-expand");
	expand?.addEventListener("click", () => {
		const expanded = backdrop.querySelector(".html-sheet")?.classList.toggle("expanded") ?? false;
		expand.textContent = expanded ? "Restore" : "Expand";
		expand.setAttribute("aria-pressed", String(expanded));
	});
}

function sheetBody(path: string, loaded: Loaded | undefined, failure: string | undefined): string {
	if (failure) {
		return `<p class="sheet-error" role="alert">${escapeHtml(failure)}</p>
			<div class="file-actions"><button id="file-retry" type="button">Try again</button></div>`;
	}
	if (!loaded) {
		// A spinner from the first frame, deliberately: every open is an ssh round
		// trip to a login node that may be loaded, and a blank panel for four
		// seconds is indistinguishable from one that has broken.
		return `<div class="file-loading" role="status"><span class="spinner" aria-hidden="true"></span>
			<span>Reading from ${escapeHtml(hostLabel)}…</span></div>`;
	}

	const meta = [
		loaded.host,
		humanBytes(loaded.size),
		loaded.truncated ? `showing the first ${humanBytes(loaded.blob.size)}` : "",
	]
		.filter(Boolean)
		.join(" · ");
	const head = `<p class="file-meta">${escapeHtml(meta)}</p>`;

	if (loaded.kind === "markdown") {
		return `${head}<div class="file-body prose">${formatText(resolveRelativeLinks(loaded.text ?? "", path))}</div>`;
	}
	if (loaded.kind === "text") {
		return `${head}<pre class="file-body file-text">${escapeHtml(loaded.text ?? "")}</pre>`;
	}
	// Nothing this app knows how to draw. Name it, size it, and offer it.
	return `${head}<p class="hint">This is not a kind the app can render.</p>
		<div class="file-actions"><button class="primary" id="file-download" type="button">Download</button></div>`;
}

/* ── relative links inside a document ────────────────────────────────────── */

/** The directory a path lives in, with the trailing slash removed. */
function dirname(path: string): string {
	const cut = path.lastIndexOf("/");
	return cut <= 0 ? "/" : path.slice(0, cut);
}

/**
 * Rewrite a document's relative link targets against where the document came
 * from, so `README.md` linking to `cnh/report.md` opens the right file.
 *
 * Done on the source text rather than after rendering, because the renderer's
 * whole rule for a path is "absolute or nothing" — and it should stay that way.
 * A target that is already a URL, an in-document anchor or an absolute path is
 * left exactly as it is.
 */
export function resolveRelativeLinks(markdown: string, filePath: string): string {
	return absolutise(markdown, dirname(filePath));
}

function absolutise(markdown: string, dir: string): string {
	return markdown.replace(/(!?\[[^\]\n]*\]\()([ \t]*)([^\s)]+)/g, (whole, head: string, space: string, target: string) => {
		if (/^[a-z][a-z0-9+.-]*:/i.test(target)) return whole;
		if (target.startsWith("#") || target.startsWith("/") || target.startsWith("~")) return whole;
		return `${head}${space}${joinPath(dir, target)}`;
	});
}

/** POSIX join with `.` and `..` folded away. The remote side never sees a `..`. */
function joinPath(dir: string, relative: string): string {
	const parts = `${dir}/${relative}`.split("/");
	const out: string[] = [];
	for (const part of parts) {
		if (!part || part === ".") continue;
		if (part === "..") out.pop();
		else out.push(part);
	}
	return `/${out.join("/")}`;
}

/* ── the image viewer ────────────────────────────────────────────────────── */

let viewerPath: string | undefined;

function openImage(path: string): void {
	retryIfStale(path);
	viewerPath = path;
	renderViewer();
	void ensure(path)
		.then(() => {
			if (viewerPath === path) renderViewer();
		})
		.catch(() => {
			if (viewerPath === path) renderViewer();
		});
}

/** A tap is an explicit ask; a cached refusal should not silently answer it. */
function retryIfStale(path: string): void {
	if (failures.has(keyOf(path))) retry(path);
}

export function closeFileViewer(): void {
	viewerPath = undefined;
	document.getElementById("file-viewer")?.remove();
}

function renderViewer(): void {
	const path = viewerPath;
	if (!path) return;
	let el = document.getElementById("file-viewer");
	let fresh = false;
	if (!el) {
		el = document.createElement("div");
		el.id = "file-viewer";
		el.className = "file-viewer";
		el.tabIndex = -1;
		document.body.appendChild(el);
		fresh = true;
		el.addEventListener("keydown", (ev) => {
			if (ev.key === "Escape") {
				ev.stopPropagation();
				closeFileViewer();
			}
		});
	}

	const key = keyOf(path);
	const loaded = cache.get(key);
	const failure = failures.get(key);
	const name = loaded?.name ?? path.split("/").pop() ?? path;

	el.innerHTML = `
		<header class="file-viewer-head">
			<span class="file-viewer-name">${escapeHtml(name)}</span>
			<button class="icon" id="file-viewer-close" title="Close" aria-label="Close">✕</button>
		</header>
		<div class="file-viewer-stage" id="file-viewer-stage">
			${
				failure
					? `<p class="sheet-error" role="alert">${escapeHtml(failure)}</p>`
					: loaded
						? `<img id="file-viewer-image" src="${escapeHtml(objectUrlFor(loaded))}" alt="${escapeHtml(name)}">`
						: `<div class="file-loading" role="status"><span class="spinner" aria-hidden="true"></span><span>Reading from ${escapeHtml(hostLabel)}…</span></div>`
			}
		</div>
		${loaded ? `<p class="file-viewer-meta">${escapeHtml(`${loaded.host} · ${humanBytes(loaded.size)}`)}</p>` : ""}`;
	if (fresh) el.focus({ preventScroll: true });
	document.getElementById("file-viewer-close")?.addEventListener("click", () => closeFileViewer());
	const image = document.getElementById("file-viewer-image") as HTMLImageElement | null;
	const stage = document.getElementById("file-viewer-stage");
	if (image && stage) installZoom(stage, image);
}

/**
 * Pinch, drag and double-tap on the open figure.
 *
 * Hand-rolled rather than left to the browser: the app sets a fixed viewport so
 * the page itself does not zoom, which is right for a chat and wrong for the
 * one screen whose entire content is a plot. Fifty lines here buys the gesture
 * back for exactly that screen.
 */
function installZoom(stage: HTMLElement, image: HTMLImageElement): void {
	let scale = 1;
	let x = 0;
	let y = 0;
	let startDistance = 0;
	let startScale = 1;
	let last: { x: number; y: number } | undefined;
	let lastTap = 0;

	const apply = () => {
		image.style.transform = `translate(${x}px, ${y}px) scale(${scale})`;
		stage.classList.toggle("zoomed", scale > 1.01);
	};
	const clamp = () => {
		if (scale <= 1) {
			scale = 1;
			x = 0;
			y = 0;
			return;
		}
		// Keep at least a third of the image inside the stage, so a hard drag
		// cannot flick the picture off screen and leave a black rectangle.
		const limitX = (image.clientWidth * scale) / 2;
		const limitY = (image.clientHeight * scale) / 2;
		x = Math.max(-limitX, Math.min(limitX, x));
		y = Math.max(-limitY, Math.min(limitY, y));
	};

	const centre = (touches: TouchList) => ({
		x: (touches[0]!.clientX + touches[1]!.clientX) / 2,
		y: (touches[0]!.clientY + touches[1]!.clientY) / 2,
	});
	const spread = (touches: TouchList) =>
		Math.hypot(touches[0]!.clientX - touches[1]!.clientX, touches[0]!.clientY - touches[1]!.clientY);

	stage.addEventListener(
		"touchstart",
		(ev) => {
			if (ev.touches.length === 2) {
				startDistance = spread(ev.touches);
				startScale = scale;
				last = centre(ev.touches);
			} else if (ev.touches.length === 1) {
				const now = Date.now();
				if (now - lastTap < 300) {
					scale = scale > 1.01 ? 1 : 2.5;
					x = 0;
					y = 0;
					clamp();
					apply();
				}
				lastTap = now;
				last = { x: ev.touches[0]!.clientX, y: ev.touches[0]!.clientY };
			}
		},
		{ passive: true },
	);

	stage.addEventListener(
		"touchmove",
		(ev) => {
			if (ev.touches.length === 2 && startDistance > 0) {
				ev.preventDefault();
				scale = Math.max(1, Math.min(8, (startScale * spread(ev.touches)) / startDistance));
				const now = centre(ev.touches);
				if (last) {
					x += now.x - last.x;
					y += now.y - last.y;
				}
				last = now;
				clamp();
				apply();
			} else if (ev.touches.length === 1 && scale > 1.01 && last) {
				ev.preventDefault();
				const touch = ev.touches[0]!;
				x += touch.clientX - last.x;
				y += touch.clientY - last.y;
				last = { x: touch.clientX, y: touch.clientY };
				clamp();
				apply();
			}
		},
		{ passive: false },
	);

	stage.addEventListener("touchend", (ev) => {
		if (ev.touches.length === 0) {
			last = undefined;
			startDistance = 0;
		}
	});

	// A trackpad pinch arrives as a ctrl-wheel; a plain wheel scrolls the page
	// and is left alone.
	stage.addEventListener(
		"wheel",
		(ev) => {
			if (!ev.ctrlKey) return;
			ev.preventDefault();
			scale = Math.max(1, Math.min(8, scale * (1 - ev.deltaY / 300)));
			clamp();
			apply();
		},
		{ passive: false },
	);

	stage.addEventListener("dblclick", () => {
		scale = scale > 1.01 ? 1 : 2.5;
		x = 0;
		y = 0;
		clamp();
		apply();
	});
}

/* ── shared ──────────────────────────────────────────────────────────────── */

function humanBytes(bytes: number): string {
	if (!Number.isFinite(bytes)) return "";
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} kB`;
	if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
	return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}
