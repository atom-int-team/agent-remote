/** Pairing stays on screen until the hub accepts the supplied credential. */
export function tokenFromInput(raw: string): string {
	const value = raw.trim();
	const marker = value.indexOf("#token=");
	if (marker === -1) return value;
	return new URLSearchParams(value.slice(marker + 1)).get("token")?.trim() ?? "";
}

export function showPairing(root: HTMLElement, onPaired: (token: string) => void, initialError = ""): () => void {
	root.innerHTML = `
		<main class="pairing-screen">
			<section class="pairing" aria-labelledby="pairing-title">
				<div class="pairing-brand"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="4"/><path d="m7 9 3 3-3 3m6 0h4"/></svg>agent-remote</div>
				<header class="pairing-heading"><h1 id="pairing-title">Connect to your hub</h1><p>Scan a QR code or paste a pairing link or token.</p></header>
				<div class="pairing-methods" id="pairing-methods">
					<details class="pairing-manual" id="pairing-manual">
						<summary><span>Paste link or token</span><svg class="pairing-chevron" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m4 6 4 4 4-4"/></svg></summary>
						<form id="pairing-form">
							<label for="token">Pairing link or token</label>
							<input id="token" type="password" inputmode="text" autocomplete="off" autocapitalize="none" spellcheck="false" enterkeyhint="go" placeholder="Paste your link or token" aria-describedby="pairing-error" />
							<p class="pairing-error" id="pairing-error" role="alert" hidden></p>
							<button id="save" class="primary pairing-connect" type="submit" disabled>Connect</button>
						</form>
					</details>
					<div class="pairing-scan" id="pairing-scan" hidden>
						<button id="scan" class="pairing-scan-button" type="button"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path d="M8 3H3v5m13-5h5v5M3 16v5h5m13-5v5h-5"/><rect x="7" y="7" width="3" height="3"/><rect x="14" y="7" width="3" height="3"/><rect x="7" y="14" width="3" height="3"/><path d="M14 14h3v3h-3z"/></svg>Scan QR code</button>
						<div id="scanner" hidden>
							<video id="video" playsinline muted></video>
							<p class="hint" id="scan-status" role="status">Point the camera at the QR code in your terminal.</p>
							<button class="pairing-secondary" id="scan-cancel" type="button">Cancel scan</button>
						</div>
					</div>
				</div>
				<p class="pairing-progress" id="pairing-progress" role="status" hidden>Connecting to your hub…</p>
			</section>
		</main>`;
	const get = <T extends HTMLElement>(id: string) => root.querySelector<T>(`#${id}`)!;
	const panel = root.querySelector<HTMLElement>(".pairing")!;
	const methods = get("pairing-methods");
	const manual = get<HTMLDetailsElement>("pairing-manual");
	const form = get<HTMLFormElement>("pairing-form");
	const input = get<HTMLInputElement>("token");
	const connectButton = get<HTMLButtonElement>("save");
	const error = get("pairing-error");
	const progress = get("pairing-progress");
	const scanGroup = get("pairing-scan");
	const scanButton = get<HTMLButtonElement>("scan");
	const scanner = get("scanner");
	const video = get<HTMLVideoElement>("video");
	const scanStatus = get("scan-status");
	const wide = window.matchMedia("(min-width: 600px)");
	const canScan = !!navigator.mediaDevices?.getUserMedia;
	panel.dataset.camera = String(canScan);
	scanGroup.hidden = !canScan;
	let busy = false;
	let disposed = false;
	let socket: WebSocket | undefined;
	let timeout: number | undefined;
	let stream: MediaStream | undefined;
	let frame = 0;
	let scanAttempt = 0;
	const listeners = new AbortController();

	const layout = () => {
		// Keep tab order aligned with the visible order when the viewport changes.
		const first = wide.matches || !canScan ? manual : scanGroup;
		if (methods.firstElementChild !== first) methods.prepend(first);
		manual.open = wide.matches || !canScan || !!input.value || !error.hidden;
	};
	wide.addEventListener("change", layout, { signal: listeners.signal });
	layout();

	const update = () => {
		connectButton.disabled = busy || !tokenFromInput(input.value);
		connectButton.textContent = busy ? "Connecting…" : "Connect";
		input.disabled = busy;
		scanButton.disabled = busy;
		form.setAttribute("aria-busy", String(busy));
		progress.hidden = !busy;
	};
	const showError = (message: string, invalid = false) => {
		error.textContent = message;
		error.hidden = false;
		input.setAttribute("aria-invalid", String(invalid));
		manual.open = true;
	};
	const stopScanner = () => {
		scanAttempt++;
		cancelAnimationFrame(frame);
		for (const track of stream?.getTracks() ?? []) track.stop();
		stream = undefined;
		video.srcObject = null;
		scanner.hidden = true;
		scanButton.hidden = false;
	};
	const closeSocket = () => {
		clearTimeout(timeout);
		if (socket) {
			socket.onopen = socket.onmessage = socket.onclose = socket.onerror = null;
			socket.close();
			socket = undefined;
		}
	};
	const connect = (token: string) => {
		if (!token || busy || disposed) return;
		stopScanner();
		input.value = token;
		error.hidden = true;
		input.removeAttribute("aria-invalid");
		busy = true;
		update();
		const fail = (message: string, invalid = false) => {
			closeSocket();
			busy = false;
			update();
			showError(message, invalid);
		};
		try {
			socket = new WebSocket(`${location.protocol === "https:" ? "wss:" : "ws:"}//${location.host}/ws`);
			socket.onopen = () => socket?.send(JSON.stringify({ type: "auth", token }));
			socket.onmessage = (event) => {
				let message: { type?: string };
				try { message = JSON.parse(event.data); } catch { return; }
				if (message?.type !== "authed") return;
				closeSocket();
				onPaired(token);
			};
			socket.onclose = (event) => fail(event.code === 4401
				? "This pairing link or token was not accepted. Check it and try again."
				: "Could not reach your hub. Check your connection and try again.", event.code === 4401);
			socket.onerror = () => fail("Could not reach your hub. Check your connection and try again.");
			timeout = window.setTimeout(() => fail("Your hub did not respond. Check that it is running and try again."), 12_000);
		} catch {
			fail("Could not connect to your hub. Please try again.");
		}
	};
	form.addEventListener("submit", (event) => {
		event.preventDefault();
		connect(tokenFromInput(input.value));
	});
	input.addEventListener("input", () => {
		error.hidden = true;
		input.removeAttribute("aria-invalid");
		update();
	});
	get("scan-cancel").addEventListener("click", () => {
		stopScanner();
		scanButton.focus({ preventScroll: true });
	});
	scanButton.addEventListener("click", async () => {
		if (busy) return;
		stopScanner();
		const attempt = scanAttempt;
		scanButton.hidden = true;
		scanner.hidden = false;
		error.hidden = true;
		scanStatus.textContent = "Point the camera at the QR code in your terminal.";
		try {
			const acquired = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: "environment" } }, audio: false });
			if (attempt !== scanAttempt || disposed) {
				for (const track of acquired.getTracks()) track.stop();
				return;
			}
			stream = acquired;
			video.srcObject = stream;
			await video.play();
			const { default: jsQR } = await import("jsqr");
			if (attempt !== scanAttempt || disposed) return;
			const canvas = document.createElement("canvas");
			const context = canvas.getContext("2d", { willReadFrequently: true });
			if (!context) throw new Error("Camera preview unavailable");
			const tick = () => {
				if (attempt !== scanAttempt || !stream) return;
				if (video.readyState >= video.HAVE_ENOUGH_DATA) {
					canvas.width = video.videoWidth;
					canvas.height = video.videoHeight;
					context.drawImage(video, 0, 0, canvas.width, canvas.height);
					const pixels = context.getImageData(0, 0, canvas.width, canvas.height);
					const found = jsQR(pixels.data, pixels.width, pixels.height, { inversionAttempts: "attemptBoth" });
					if (found?.data) {
						const token = found.data.includes("#token=") ? tokenFromInput(found.data) : "";
						if (token) { connect(token); return; }
						scanStatus.textContent = "That QR code is not a pairing link. Try the code from your hub.";
					}
				}
				frame = requestAnimationFrame(tick);
			};
			frame = requestAnimationFrame(tick);
		} catch (err) {
			if (attempt !== scanAttempt || disposed) return;
			stopScanner();
			showError((err as Error).name === "NotAllowedError"
				? "Camera access was denied. Allow camera access to scan, or paste your pairing link or token."
				: "Camera unavailable. Paste your pairing link or token instead.");
		}
	});
	if (initialError) showError(initialError, true);
	if (wide.matches && window.matchMedia("(pointer: fine)").matches) input.focus({ preventScroll: true });
	const dispose = () => {
		disposed = true;
		stopScanner();
		closeSocket();
		listeners.abort();
	};
	window.addEventListener("pagehide", () => {
		stopScanner();
		closeSocket();
		busy = false;
		update();
	}, { signal: listeners.signal });
	return dispose;
}
