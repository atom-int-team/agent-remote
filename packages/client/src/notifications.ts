/**
 * Turning on Web Push for this device — phase 3 of docs/notifications.md.
 *
 * The hub has known how to decide *whether* to notify since phase 1. This is
 * the small amount of work that has to happen on the device before there is
 * anywhere to send one: ask for permission, subscribe to the browser's push
 * service, and hand the resulting endpoint to the hub.
 *
 * Three constraints shape all of it, and each one is a silent failure rather
 * than an error, which is why the dialog reports state so verbosely:
 *
 *  - **Permission needs a user gesture.** Asking on load is both refused by
 *    browsers and the fastest way to be denied permanently, so this lives
 *    behind a button in Settings.
 *  - **On iOS, only an installed PWA can subscribe at all.** A Safari tab has
 *    no `PushManager`, and says nothing about why. `installedStandalone()`
 *    tells the two apart so the dialog can give the real instruction —
 *    "Add to Home Screen first" — instead of a generic failure.
 *  - **A subscription can expire without anyone being told.** The hub prunes
 *    on 404/410, so re-subscribing is always safe and is what the button does
 *    when the state looks stale.
 */

const TOKEN_KEY = "agent-remote.token";

/** iOS gates `PushManager` on the app having been added to the home screen. */
export function installedStandalone(): boolean {
	return window.matchMedia("(display-mode: standalone)").matches || (navigator as { standalone?: boolean }).standalone === true;
}

/** Everything that has to be true before a device can even ask. */
export function pushSupported(): boolean {
	return "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
}

/** The hub sends the key base64url; `applicationServerKey` wants raw bytes. */
function decodeKey(base64url: string): Uint8Array {
	const padded = base64url.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(base64url.length / 4) * 4, "=");
	const raw = atob(padded);
	return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}

/**
 * `navigator.serviceWorker.ready` resolves when a worker takes control and
 * **never rejects** — so if registration failed (main.ts swallows that), every
 * await on it hangs for the life of the page. The dialog would sit on "Working…"
 * with nothing to explain it, which is the one outcome this screen exists to
 * prevent. Ten seconds is far longer than a real activation and still an answer.
 */
async function readyWorker(): Promise<ServiceWorkerRegistration> {
	return Promise.race([
		navigator.serviceWorker.ready,
		new Promise<never>((_, reject) => setTimeout(() => reject(new Error("The service worker never started, so this device cannot receive notifications. Reload the app and try again.")), 10_000)),
	]);
}

async function hub(path: string, init: RequestInit = {}): Promise<Response> {
	const token = localStorage.getItem(TOKEN_KEY) ?? "";
	return fetch(path, { ...init, headers: { ...init.headers, authorization: `Bearer ${token}` } });
}

async function readPushResponse(res: Response): Promise<{ publicKey: string; devices: number }> {
	if (res.status === 401) throw new Error("This device is no longer paired with the hub.");
	if (!res.headers.get("content-type")?.includes("application/json")) {
		throw new Error("The hub returned a page instead of notification settings. Update the hub and check that notifications are enabled.");
	}
	const body = await res.json();
	if (!res.ok) throw new Error(body.error ?? `Notification request failed (HTTP ${res.status}).`);
	return body;
}

export type PushState =
	| { kind: "unsupported"; reason: string }
	| { kind: "needs-install" }
	| { kind: "denied" }
	| { kind: "off" }
	| { kind: "on"; devices: number };

export async function currentState(): Promise<PushState> {
	if (!pushSupported()) {
		// The distinction matters: one of these is fixable by the user in ten
		// seconds and the other is not.
		return installedStandalone()
			? { kind: "unsupported", reason: "This browser does not support Web Push." }
			: { kind: "needs-install" };
	}
	if (Notification.permission === "denied") return { kind: "denied" };
	const registration = await readyWorker();
	const subscription = await registration.pushManager.getSubscription();
	if (!subscription || Notification.permission !== "granted") return { kind: "off" };
	// Ask the hub rather than trusting the browser: a subscription the hub has
	// pruned still looks live from here, and that is precisely the state where
	// the user believes they are covered and is not.
	const res = await hub("/push/key");
	const { devices } = await readPushResponse(res);
	return { kind: "on", devices };
}

/** Subscribe this device. Must be called from a user gesture. */
export async function enablePush(): Promise<PushState> {
	if (!pushSupported()) return currentState();

	const permission = await Notification.requestPermission();
	if (permission !== "granted") return permission === "denied" ? { kind: "denied" } : { kind: "off" };

	const registration = await readyWorker();
	const keyRes = await hub("/push/key");
	const { publicKey } = await readPushResponse(keyRes);

	// Re-subscribing under a different VAPID key throws, so an existing
	// subscription from an older key has to go first. This is the upgrade path
	// for anyone who subscribed before the hub's keys were regenerated.
	const existing = await registration.pushManager.getSubscription();
	if (existing) await existing.unsubscribe().catch(() => undefined);

	const subscription = await registration.pushManager.subscribe({
		// Required by every browser: a push that shows no notification is not
		// allowed, which is also exactly what this feature wants.
		userVisibleOnly: true,
		applicationServerKey: decodeKey(publicKey) as unknown as BufferSource,
	});

	const res = await hub("/push/subscribe", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(subscription.toJSON()),
	});
	const { devices } = await readPushResponse(res);
	return { kind: "on", devices };
}

/** Unsubscribe, on both ends. Leaving either half behind is what creates ghosts. */
export async function disablePush(): Promise<PushState> {
	const registration = await readyWorker();
	const subscription = await registration.pushManager.getSubscription();
	if (subscription) {
		await hub("/push/unsubscribe", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ endpoint: subscription.endpoint }),
		}).catch(() => undefined);
		await subscription.unsubscribe().catch(() => undefined);
	}
	return { kind: "off" };
}

export class NotificationsDialog {
	private dialog?: HTMLDialogElement;
	private state: PushState = { kind: "off" };
	private busy = false;
	private error = "";

	open(): void {
		if (this.dialog?.open) return;
		const dialog = document.createElement("dialog");
		this.dialog = dialog;
		dialog.className = "notifications-dialog";
		dialog.setAttribute("aria-labelledby", "notifications-title");
		dialog.innerHTML = `<header><h2 id="notifications-title">Notifications</h2><button type="button" class="icon" data-close aria-label="Close notifications">×</button></header>
			<p class="dim">Get a notification on this device when an agent finishes a turn, when a session dies, and when a watched job completes.</p>
			<p data-status role="status" aria-live="polite"></p><p data-error role="alert" hidden></p>
			<footer><button type="button" data-toggle></button></footer>`;
		document.body.append(dialog);
		dialog.querySelector("[data-close]")!.addEventListener("click", () => dialog.close());
		dialog.addEventListener("close", () => {
			dialog.remove();
			this.dialog = undefined;
		});
		dialog.querySelector("[data-toggle]")!.addEventListener("click", () => void this.toggle());
		dialog.showModal();
		this.paint();
		void this.refresh();
	}

	private async refresh(): Promise<void> {
		try {
			this.state = await currentState();
		} catch (err) {
			this.error = (err as Error).message;
		}
		this.paint();
	}

	private async toggle(): Promise<void> {
		if (this.busy) return;
		this.busy = true;
		this.error = "";
		this.paint();
		try {
			this.state = this.state.kind === "on" ? await disablePush() : await enablePush();
		} catch (err) {
			this.error = (err as Error).message;
		} finally {
			this.busy = false;
			this.paint();
		}
	}

	private paint(): void {
		const dialog = this.dialog;
		if (!dialog) return;
		const status = dialog.querySelector<HTMLElement>("[data-status]")!;
		const error = dialog.querySelector<HTMLElement>("[data-error]")!;
		const toggle = dialog.querySelector<HTMLButtonElement>("[data-toggle]")!;

		const text: Record<PushState["kind"], string> = {
			// Named exactly, because "notifications are off" would send someone
			// hunting through hub config for a problem that is on the phone.
			"needs-install": "Add this app to your home screen first — iOS only delivers notifications to an installed app, not to a Safari tab. Share → Add to Home Screen, then open it from the icon.",
			unsupported: this.state.kind === "unsupported" ? this.state.reason : "",
			denied: "Notifications are blocked for this site in your browser settings. Allow them there, then come back.",
			off: "Notifications are off on this device.",
			on: this.state.kind === "on" ? `Notifications are on. The hub is delivering to ${this.state.devices} device${this.state.devices === 1 ? "" : "s"}.` : "",
		};
		status.textContent = this.busy ? "Working…" : text[this.state.kind];
		error.hidden = !this.error;
		error.textContent = this.error;

		const actionable = this.state.kind === "on" || this.state.kind === "off";
		toggle.hidden = !actionable;
		toggle.disabled = this.busy;
		toggle.textContent = this.state.kind === "on" ? "Turn off on this device" : "Turn on for this device";
	}
}
