/**
 * Service worker.
 *
 * Its only job is to make the app installable and to open instantly from the
 * home screen with no network. It deliberately does NOT cache anything from the
 * hub's API — session state lives on the hub and is resumed by sequence number,
 * and a stale cached transcript would be worse than an empty one.
 *
 * Two strategies, split on whether a URL can ever change meaning:
 *
 *   /assets/<name>-<hash>.<ext>  cache-first. The hash IS the version, so a
 *                                cached copy can never be stale — a new build
 *                                is a new URL. Going to the network for these
 *                                bought nothing and cost a round trip each on
 *                                every open.
 *   everything else              network-first, as before. The shell must be
 *                                allowed to change under a URL that does not.
 */

/// <reference lib="webworker" />
declare const self: ServiceWorkerGlobalScope;

const CACHE = "agent-remote-shell-v2";
const SHELL = ["/", "/index.html", "/manifest.webmanifest?v=2", "/icon-v2-180.png", "/icon-v2-512.png"];

self.addEventListener("install", (event) => {
	event.waitUntil(
		caches
			.open(CACHE)
			.then((cache) => cache.addAll(SHELL))
			// A missing optional asset must not block installation.
			.catch(() => undefined)
			.then(() => self.skipWaiting()),
	);
});

self.addEventListener("activate", (event) => {
	event.waitUntil(
		caches
			.keys()
			.then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
			.then(() => self.clients.claim()),
	);
});

/**
 * A notification from the hub — phase 3 of docs/notifications.md.
 *
 * The policy that decides whether this fires at all lives on the hub
 * (`notify.ts`): debounced, coalesced, quiet-houred, and never sent for a
 * session already on screen. By the time a push arrives here it has earned the
 * buzz, so this handler does not second-guess it — it only draws it.
 *
 * `tag` is the session id, which makes the OS do the coalescing the hub also
 * does: a second notification about the same session replaces the first on the
 * lock screen instead of stacking under it. That matters most in exactly the
 * case the hub cannot help with — several turns finishing while the phone is
 * in a pocket.
 */
self.addEventListener("push", (event) => {
	// A push with no payload is still worth showing: the alternative is silence,
	// and "something finished" beats nothing when the body failed to decode.
	let payload: { title?: string; body?: string; sessionId?: string; event?: string } = {};
	try {
		payload = event.data?.json() ?? {};
	} catch {
		payload = { body: event.data?.text() };
	}

	event.waitUntil(
		self.registration.showNotification(payload.title ?? "agent-remote", {
			body: payload.body ?? "",
			icon: "/icon-v2-180.png",
			badge: "/icon-v2-180.png",
			tag: payload.sessionId ?? payload.event ?? "agent-remote",
			// A session that died is the one case worth interrupting for: it is
			// the notification the user cannot infer from silence.
			requireInteraction: payload.event === "session_dead",
			data: { sessionId: payload.sessionId },
		}),
	);
});

/**
 * Tapping it lands on the session, not on the session list.
 *
 * "Every notification carries its sessionId so the tap lands somewhere useful"
 * is a rule from the notifications doc, and this is the half of it that lives
 * on the device. An already-open app is focused and navigated rather than
 * duplicated — on iOS a second window would be a second copy of the PWA.
 */
self.addEventListener("notificationclick", (event) => {
	event.notification.close();
	const sessionId = (event.notification.data as { sessionId?: string } | undefined)?.sessionId;
	const target = sessionId ? `/#/s/${sessionId}` : "/";

	event.waitUntil(
		self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(async (windows) => {
			for (const client of windows) {
				if (!("focus" in client)) continue;
				// Same origin by construction, so the hash can simply be steered.
				await client.focus();
				if ("navigate" in client && sessionId) await client.navigate(target).catch(() => undefined);
				return;
			}
			await self.clients.openWindow(target);
		}),
	);
});

self.addEventListener("fetch", (event) => {
	const request = event.request;
	if (request.method !== "GET") return;

	const url = new URL(request.url);
	// Never touch the hub's API or the socket.
	if (url.origin !== self.location.origin) return;
	// `/file` is in here for two reasons, and either alone would be enough: the
	// network-first branch below caches every ok/basic GET, so left alone it
	// would pack the shell cache with figures a phone will never open twice —
	// and it would keep a copy of someone's report in a cache the hub told it
	// (`private, no-store`) not to keep. See docs/files.md.
	if (url.pathname.startsWith("/ws") || url.pathname.startsWith("/healthz") || url.pathname.startsWith("/file")) return;

	// A fingerprinted asset is immutable by construction: cache-first, and only
	// reach the network the first time this exact URL is seen. The hub sends
	// these with `immutable` too, so on a warm HTTP cache this costs nothing
	// either way — but a home-screen app opened in a tunnel has no warm HTTP
	// cache and this is the difference between opening and not.
	if (url.pathname.startsWith("/assets/")) {
		event.respondWith(
			caches.match(request).then(
				(cached) =>
					cached ??
					fetch(request).then((response) => {
						if (response.ok && response.type === "basic") {
							const copy = response.clone();
							void caches.open(CACHE).then((cache) => cache.put(request, copy));
						}
						return response;
					}),
			),
		);
		return;
	}

	// Network-first, falling back to the cached shell. The app should always
	// prefer fresh code; the cache exists for the tunnel, not for speed.
	event.respondWith(
		fetch(request)
			.then((response) => {
				if (response.ok && response.type === "basic") {
					const copy = response.clone();
					void caches.open(CACHE).then((cache) => cache.put(request, copy));
				}
				return response;
			})
			.catch(async () => {
				const cached = await caches.match(request);
				if (cached) return cached;
				// A navigation with nothing cached still gets the shell.
				if (request.mode === "navigate") {
					const shell = await caches.match("/index.html");
					if (shell) return shell;
				}
				return new Response("offline", { status: 503, headers: { "content-type": "text/plain" } });
			}),
	);
});

export {};
