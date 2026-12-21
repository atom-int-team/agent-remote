/**
 * Static PWA serving.
 *
 * The app shell is served unauthenticated — it is inert HTML/JS that can do
 * nothing without a token, and requiring auth to fetch it would break the
 * install-to-home-screen flow. Every operation that touches a cluster goes over
 * the WebSocket and is gated in ws-client.ts.
 */

import { createReadStream, existsSync, readFileSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createTlsServer } from "node:https";
import { extname, join, normalize, relative, resolve, sep } from "node:path";

const MIME: Record<string, string> = {
	".html": "text/html; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".mjs": "text/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".json": "application/json; charset=utf-8",
	".webmanifest": "application/manifest+json; charset=utf-8",
	".svg": "image/svg+xml",
	".png": "image/png",
	".ico": "image/x-icon",
	".woff2": "font/woff2",
	".txt": "text/plain; charset=utf-8",
};

export interface HttpOptions {
	root: string;
	log: (msg: string) => void;
	/** When present the hub terminates TLS itself instead of relying on nginx. */
	tls?: { cert: string; key: string };
	/**
	 * Authenticated routes, tried before the static tree — currently `/file`.
	 *
	 * Passed in rather than imported so this module keeps knowing nothing about
	 * sessions or hosts, and so a hub built without one still serves the shell.
	 * Each returns whether it took the request; the first that does wins.
	 */
	routes?: Route[];
}

/** See `routes`. A route that returns false has not touched the response. */
export type Route = (req: IncomingMessage, res: ServerResponse, url: URL) => boolean;

export function createHttpServer(opts: HttpOptions): Server {
	const handler = (req: IncomingMessage, res: ServerResponse) => {
		const url = new URL(req.url ?? "/", "http://localhost");
		// Before the static tree, and before the SPA fallback in particular: an
		// unmatched path is answered with index.html, so a dynamic route reached
		// after it would return the app shell with status 200 instead of a file.
		//
		// Also before the method check, which used to come first and thereby made
		// every route GET-only by construction. `POST /push/subscribe` is what
		// needed that changed: a device registering for Web Push sends a body, and
		// a 405 raised before any route was consulted is indistinguishable, from
		// the phone, from a hub too old to have the route at all.
		for (const route of opts.routes ?? []) {
			if (route(req, res, url)) return;
		}

		const filePath = resolveStatic(opts.root, url.pathname);
		if (!filePath) {
			send(res, 400, "text/plain", "bad path");
			return;
		}
		const namespace = relative(opts.root, filePath).split(sep, 1)[0];
		if (namespace === "api") {
			send(res, 404, "application/json", JSON.stringify({ error: "not found" }));
			return;
		}

		// The static tree below is read-only. Routes above may accept other verbs;
		// nothing after this point may.
		if (req.method !== "GET" && req.method !== "HEAD") {
			send(res, 405, "text/plain", "method not allowed");
			return;
		}

		if (url.pathname === "/healthz") {
			send(res, 200, "application/json", JSON.stringify({ ok: true }));
			return;
		}

		if (!existsSync(opts.root)) {
			send(
				res,
				503,
				"text/plain",
				"The PWA has not been built yet.\n\n  npm install\n  npm run build\n",
			);
			return;
		}

		// A manifest carrying the pairing token, so that "Add to Home Screen"
		// installs an app that is already paired.
		//
		// This exists because of two behaviours that combine badly. The token
		// arrives in the URL fragment, which a manifest's start_url cannot
		// inherit — the installed app would open at "/" with no token. And on
		// iOS a home-screen web app gets its own storage jar, so the copy the
		// browser saved in localStorage during pairing is not visible to it
		// either. The result is an icon that always lands on the pairing screen
		// and a token nobody wants to retype on a phone.
		//
		// The token is echoed rather than checked. Checking it here would turn
		// an unauthenticated endpoint into an oracle for guessing tokens, and
		// buys nothing: a wrong one produces an app that simply asks to pair.
		if (url.pathname === "/manifest.webmanifest" && url.searchParams.has("token")) {
			const token = url.searchParams.get("token") ?? "";
			const manifestPath = join(opts.root, "manifest.webmanifest");
			if (/^[A-Za-z0-9._~-]{1,256}$/.test(token) && isFile(manifestPath)) {
				try {
					const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
					manifest.start_url = `/#token=${encodeURIComponent(token)}`;
					send(res, 200, MIME[".webmanifest"] ?? "application/manifest+json", JSON.stringify(manifest), {
						// Never cached: it is one person's pairing secret, and a
						// shared cache holding it would be exactly wrong.
						"cache-control": "no-store",
					});
					return;
				} catch {
					// Fall through and serve the file as it is.
				}
			}
		}

		let target = filePath;
		if (!isFile(target)) {
			if (namespace === "assets") {
				send(res, 404, "text/plain", "not found");
				return;
			}
			// SPA fallback — deep links and a reloaded home-screen app both land here.
			target = join(opts.root, "index.html");
			if (!isFile(target)) {
				send(res, 404, "text/plain", "not found");
				return;
			}
		}

		const type = MIME[extname(target).toLowerCase()] ?? "application/octet-stream";
		const headers: Record<string, string> = { "content-type": type };
		// The shell must never be cached stale; fingerprinted assets can be.
		headers["cache-control"] = isFingerprinted(opts.root, target)
			? "public, max-age=31536000, immutable"
			: "no-cache";
		// A remote shell has no business being framed or sniffed.
		headers["x-content-type-options"] = "nosniff";
		headers["x-frame-options"] = "DENY";
		headers["referrer-policy"] = "no-referrer";

		// Hand over the .br/.gz the build already wrote, when the client takes
		// one. Compressing here instead would put the same work on the CPU for
		// every phone that opens the app, on a box that may be running several
		// other people's hubs — see packages/client/scripts/precompress.mjs.
		const variant = negotiate(target, req.headers["accept-encoding"]);
		if (variant) headers["content-encoding"] = variant.encoding;
		// Both branches, not just the compressed one: without it a shared cache
		// is free to replay a brotli body to a client that never asked for one,
		// or an identity body to one that would have taken the small version.
		if (isCompressible(target)) headers["vary"] = "accept-encoding";

		res.writeHead(200, headers);
		if (req.method === "HEAD") {
			res.end();
			return;
		}
		createReadStream(variant?.path ?? target)
			.on("error", () => {
				if (!res.headersSent) res.writeHead(500);
				res.end();
			})
			.pipe(res);
	};

	if (!opts.tls) return createServer(handler);

	// Read once at startup: a missing or unreadable key must fail loudly here,
	// not on the first request from a phone.
	return createTlsServer(
		{ cert: readFileSync(opts.tls.cert), key: readFileSync(opts.tls.key) },
		handler,
	) as unknown as Server;
}

/**
 * Whether this file's name carries a content hash, and may therefore be cached
 * for a year.
 *
 * vite.config.ts writes every hashed artifact as `assets/<name>-<hash><ext>`,
 * so the hash follows a DASH and is base64url — `main-DBbFCo26.js`. The test
 * this replaces looked for `.<8+ hex chars>.`, which matches neither the
 * separator nor the alphabet, so it matched nothing any build has ever
 * produced: every asset was served `no-cache` alongside the shell and
 * revalidated on every open, including the 128 kB scanner chunk.
 *
 * Both halves are required. The `assets/` prefix alone would mark anything
 * dropped in that directory immutable for a year, and a phone that has cached
 * such a file cannot be told otherwise.
 */
const FINGERPRINTED = /^assets\/.+-[A-Za-z0-9_-]{8,}\.[a-z0-9]+$/i;

function isFingerprinted(root: string, target: string): boolean {
	return FINGERPRINTED.test(relative(root, target).split(sep).join("/"));
}

/** What the build precompresses. Mirrors COMPRESSIBLE in precompress.mjs. */
const COMPRESSIBLE = new Set([".js", ".mjs", ".css", ".html", ".json", ".webmanifest", ".svg", ".txt", ".map"]);

function isCompressible(target: string): boolean {
	return COMPRESSIBLE.has(extname(target).toLowerCase());
}

/**
 * The best precompressed variant this client will take, or nothing.
 *
 * Existence on disk is the whole test. The build writes a variant only when it
 * came out smaller than its source, and a dist tree built before precompress
 * existed has none at all — so both cases fall through to the raw file rather
 * than failing. That also preserves live static rebuilds: files are
 * still resolved per request, so rebuilding the client on the VPS is live
 * without restarting the hub.
 *
 * Brotli is offered first because it is meaningfully smaller than gzip on this
 * bundle and is universally supported over TLS.
 */
function negotiate(
	target: string,
	accept: string | string[] | undefined,
): { path: string; encoding: string } | undefined {
	if (!isCompressible(target)) return undefined;
	const header = (Array.isArray(accept) ? accept.join(",") : (accept ?? "")).toLowerCase();
	if (!header) return undefined;
	for (const [encoding, suffix] of [
		["br", ".br"],
		["gzip", ".gz"],
	] as const) {
		if (!accepts(header, encoding)) continue;
		const path = `${target}${suffix}`;
		if (isFile(path)) return { path, encoding };
	}
	return undefined;
}

/**
 * Whether an Accept-Encoding header actually takes a coding.
 *
 * `q=0` is a refusal, not a preference — a client that sends `br;q=0` cannot
 * read brotli, and sending it anyway is the one way to hand somebody bytes
 * they have no way to decode.
 */
function accepts(header: string, encoding: string): boolean {
	for (const part of header.split(",")) {
		const [name, ...params] = part.trim().split(";");
		if (name !== encoding && name !== "*") continue;
		const q = params.map((p) => p.trim()).find((p) => p.startsWith("q="));
		return q ? Number(q.slice(2)) > 0 : true;
	}
	return false;
}

/** Resolve a URL path inside the root, refusing anything that escapes it. */
function resolveStatic(root: string, pathname: string): string | undefined {
	let decoded: string;
	try {
		decoded = decodeURIComponent(pathname);
	} catch {
		return undefined;
	}
	if (decoded.includes("\0")) return undefined;
	const candidate = resolve(join(root, normalize(decoded)));
	const rootResolved = resolve(root);
	if (candidate !== rootResolved && !candidate.startsWith(rootResolved + sep)) return undefined;
	return candidate;
}

function isFile(path: string): boolean {
	try {
		return statSync(path).isFile();
	} catch {
		return false;
	}
}

function send(
	res: ServerResponse,
	status: number,
	type: string,
	body: string,
	extra: Record<string, string> = {},
): void {
	res.writeHead(status, { "content-type": type, "x-content-type-options": "nosniff", ...extra });
	res.end(body);
}

export type { IncomingMessage };
