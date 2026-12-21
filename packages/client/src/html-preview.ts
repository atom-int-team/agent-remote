/** An HTML file runs only in an opaque sandbox; its bytes never enter the app DOM. */
const MAX_BYTES = 32 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 90_000;
const READY_TIMEOUT_MS = 15_000;
const MESSAGE_KIND = "agent-remote-html-preview";
const POLICY = "default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval'; style-src 'unsafe-inline'; img-src data: blob:; font-src data: blob:; connect-src 'none'; frame-src 'none'; worker-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'";

/** The trusted prefix precedes even a file's doctype, scripts, base and CSP tags. */
export function htmlPreviewSource(html: string): string {
	return `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${POLICY}"><meta name="referrer" content="no-referrer"><script>
(() => {
 const send = (type, detail = '') => parent.postMessage({kind: '${MESSAGE_KIND}', type, detail: String(detail).slice(0, 240)}, '*');
 addEventListener('DOMContentLoaded', () => send('ready'), {once: true});
 addEventListener('error', event => { if (event.message) send('error', event.message); });
 addEventListener('unhandledrejection', () => send('rejection', 'An asynchronous script failed.'));
 addEventListener('securitypolicyviolation', event => send('blocked', event.effectiveDirective));
 addEventListener('keydown', event => { if (event.key === 'Escape') { event.preventDefault(); send('escape'); } });
})();
</script>${html}`;
}

export interface HtmlPreviewOptions {
	token?: string;
	sessionId?: string;
	path: string;
	host: string;
	onEscape: () => void;
}

export interface HtmlPreview {
	reload(): void;
	download(): void;
	dispose(): void;
}

/** Own exactly one active document, independent of the ordinary file cache. */
export function mountHtmlPreview(container: HTMLElement, options: HtmlPreviewOptions): HtmlPreview {
	const status = document.createElement("p");
	status.id = "html-preview-status";
	status.className = "file-meta";
	status.setAttribute("role", "status");
	const note = document.createElement("p");
	note.className = "html-preview-note";
	note.textContent = "Self-contained HTML preview. External resources are blocked.";
	const meta = document.createElement("p");
	meta.className = "file-meta";
	meta.id = "html-preview-meta";
	const stage = document.createElement("div");
	stage.className = "html-preview-stage";
	container.replaceChildren(meta, status, note, stage);
	const downloadButton = container.closest(".file-sheet")?.querySelector<HTMLButtonElement>("#file-download");
	let generation = 0;
	let disposed = false;
	let controller: AbortController | undefined;
	let fetchTimer: number | undefined;
	let readyTimer: number | undefined;
	let frame: HTMLIFrameElement | undefined;
	let blob: Blob | undefined;
	let objectUrl: string | undefined;
	let filename = options.path.split("/").pop() || "report.html";
	let ready = false;
	let scriptFailure = false;
	const blocked = new Set<string>();

	const clearReadyTimer = () => {
		window.clearTimeout(readyTimer);
		readyTimer = undefined;
	};
	const clear = () => {
		controller?.abort();
		controller = undefined;
		window.clearTimeout(fetchTimer);
		fetchTimer = undefined;
		clearReadyTimer();
		frame?.remove();
		frame = undefined;
		blob = undefined;
		if (objectUrl) URL.revokeObjectURL(objectUrl);
		objectUrl = undefined;
		if (downloadButton) downloadButton.disabled = true;
	};
	const failure = (message: string) => {
		status.textContent = `${message} Use Reload to try again${blob ? ", or Download to open the original file elsewhere" : ""}.`;
		status.className = "sheet-error";
		status.setAttribute("role", "alert");
	};
	const onMessage = (event: MessageEvent) => {
		if (disposed || !frame || event.source !== frame.contentWindow || event.origin !== "null") return;
		const data: unknown = event.data;
		if (!data || typeof data !== "object") return;
		const report = data as Record<string, unknown>;
		if (report.kind !== MESSAGE_KIND || typeof report.type !== "string" || typeof report.detail !== "string" || report.detail.length > 240) return;
		if (report.type === "escape") {
			options.onEscape();
		} else if (report.type === "ready") {
			ready = true;
			clearReadyTimer();
			if (!scriptFailure) {
				status.textContent = "Document ready.";
				status.className = "file-meta";
				status.setAttribute("role", "status");
			}
		} else if (report.type === "error" || report.type === "rejection") {
			if (scriptFailure) return;
			scriptFailure = true;
			clearReadyTimer();
			failure(`Preview script failed${report.detail ? `: ${report.detail}` : "."}`);
		} else if (report.type === "blocked" && /^[a-z-]{1,40}$/.test(report.detail)) {
			if (blocked.size >= 4 || !["script-src-elem", "script-src", "connect-src", "img-src", "style-src-elem", "style-src", "font-src", "frame-src", "worker-src", "object-src", "base-uri", "form-action"].includes(report.detail)) return;
			blocked.add(report.detail);
			note.textContent = `Resources were blocked (${[...blocked].join(", ")}). This preview needs scripts, styles and data embedded in the HTML; remote and sibling files cannot load.`;
		}
	};
	window.addEventListener("message", onMessage);

	const reload = () => {
		if (disposed) return;
		const current = ++generation;
		clear();
		ready = false;
		scriptFailure = false;
		blocked.clear();
		note.textContent = "Self-contained HTML preview. External resources are blocked.";
		meta.textContent = options.host;
		status.className = "file-meta";
		status.setAttribute("role", "status");
		status.textContent = `Reading from ${options.host}…`;
		stage.replaceChildren();
		const requestController = new AbortController();
		controller = requestController;
		let timedOut = false;
		fetchTimer = window.setTimeout(() => {
			timedOut = true;
			requestController.abort();
		}, FETCH_TIMEOUT_MS);
		const isCurrent = () => !disposed && current === generation;
		void (async () => {
			if (!options.token) throw new Error("This device is not paired with the hub");
			if (!options.sessionId) throw new Error("This transcript is not attached to a session");
			const response = await fetch(`/file?session=${encodeURIComponent(options.sessionId)}&path=${encodeURIComponent(options.path)}&preview=html`, {
				headers: { authorization: `Bearer ${options.token}` },
				cache: "no-store",
				signal: requestController.signal,
			});
			if (!response.ok) {
				let message = `The hub answered ${response.status}`;
				try {
					const body = await response.json() as { error?: unknown };
					if (typeof body.error === "string") message = body.error.slice(0, 1000);
				} catch { /* A non-JSON refusal is described by its status. */ }
				throw new Error(message);
			}
			const sizeHeader = response.headers.get("x-file-size");
			const expected = sizeHeader && /^\d+$/.test(sizeHeader) ? Number(sizeHeader) : NaN;
			if (response.headers.get("x-file-kind") !== "html" || response.headers.get("x-file-truncated") === "1") throw new Error("The hub did not provide a complete HTML preview");
			if (!Number.isSafeInteger(expected) || expected < 0) throw new Error("The hub did not provide the HTML file size");
			if (expected > MAX_BYTES) throw new Error("HTML previews are limited to 32 MiB");
			if (!response.body) throw new Error("The HTML response has no body");
			const reader = response.body.getReader();
			const chunks: BlobPart[] = [];
			let received = 0;
			try {
				for (;;) {
					const { done, value } = await reader.read();
					if (done) break;
					received += value.byteLength;
					if (received > MAX_BYTES) throw new Error("HTML previews are limited to 32 MiB");
					if (received > expected) throw new Error("The HTML file changed during transfer; received more bytes than expected");
					chunks.push(value);
				}
			} catch (error) {
				await reader.cancel().catch(() => {});
				throw error;
			} finally {
				reader.releaseLock();
			}
			if (received !== expected) throw new Error("The HTML transfer was incomplete; the preview was not opened");
			const complete = new Blob(chunks, { type: "application/octet-stream" });
			const source = await complete.text();
			if (!isCurrent()) return;
			if (requestController.signal.aborted) throw new Error("The HTML preview request was cancelled");
			window.clearTimeout(fetchTimer);
			fetchTimer = undefined;
			blob = complete;
			meta.textContent = `${response.headers.get("x-file-host") || options.host} · ${(received / (1024 * 1024)).toFixed(1)} MiB`;
			const nameHeader = response.headers.get("x-file-name");
			if (nameHeader) {
				try { filename = decodeURIComponent(nameHeader); } catch { /* Use the path basename. */ }
			}
			if (downloadButton) downloadButton.disabled = false;
			status.textContent = "Opening document…";
			frame = document.createElement("iframe");
			frame.id = "html-preview-frame";
			frame.title = `HTML preview: ${filename}`;
			frame.setAttribute("sandbox", "allow-scripts");
			frame.referrerPolicy = "no-referrer";
			frame.setAttribute("allow", "camera 'none'; microphone 'none'; geolocation 'none'; clipboard-read 'none'; clipboard-write 'none'");
			frame.srcdoc = htmlPreviewSource(source);
			readyTimer = window.setTimeout(() => {
				if (isCurrent() && !ready) failure("The preview did not become ready within 15s");
			}, READY_TIMEOUT_MS);
			stage.replaceChildren(frame);
		})().catch((error: Error) => {
			if (!isCurrent()) return;
			requestController.abort();
			failure(timedOut ? `${options.host} did not finish sending the HTML file within 90s` : error.message);
		}).finally(() => {
			if (isCurrent()) {
				window.clearTimeout(fetchTimer);
				fetchTimer = undefined;
			}
		});
	};

	reload();
	return {
		reload,
		download() {
			if (disposed || !blob) return;
			if (!objectUrl) objectUrl = URL.createObjectURL(blob);
			const anchor = document.createElement("a");
			anchor.href = objectUrl;
			anchor.download = filename;
			anchor.click();
		},
		dispose() {
			disposed = true;
			generation++;
			clear();
			window.removeEventListener("message", onMessage);
			container.replaceChildren();
		},
	};
}
