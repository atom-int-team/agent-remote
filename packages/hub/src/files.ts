/**
 * `GET /file` — opening a file the agent named by path. See docs/files.md.
 *
 * The agent finishes a job and says where it put the results. Those paths are
 * on a login node's shared filesystem, and on a phone there is no second window
 * to reach them from; before this route the client turned them into links to
 * ITSELF, which 404ed. This serves the bytes instead.
 *
 * Three properties make that defensible, and they are the reason each rule
 * below exists rather than being a matter of taste:
 *
 *  - **No new authority.** Whoever holds the hub token can already drive an
 *    agent on that host and have it `cat` anything into the transcript. This is
 *    a shortcut through a door that is already open, to the same files, as the
 *    same unix user. Hence the same token, and hence no path confinement:
 *    `../..` reaches only what that user could already read.
 *  - **The path decides nothing but the file.** The machine comes from the
 *    SESSION, never from the request — see `resolve()`. Nothing the agent wrote
 *    picks a host, a user or an authentication.
 *  - **Read-only, always.** `stat` and `cat`, no write route, no execute, and
 *    the path never re-enters a shell as text.
 *
 * The exception, which is sharp, is `runner = "local"` hosts: there the agent
 * runs as the hub's own user on the hub's own filesystem, where the pairing
 * token and the TLS key are ordinary readable files, and every argument above
 * fails. Those are refused outright.
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import { basename, extname } from "node:path";
import { bearerFromHeader, tokenMatches } from "./auth.js";
import type { Config } from "./config.js";
import type { Route } from "./http.js";
import type { SessionRegistry } from "./session-registry.js";
import { shellQuote, sshSpawn } from "./ssh.js";

export const FILE_ROUTE = "/file";

/**
 * Caps, per docs/files.md.
 *
 * An image is refused above its cap rather than truncated — half a PNG is a
 * grey box, and "too big to open here, 41 MB" is a usable answer where a
 * spinner is not. HTML previews likewise require a complete document and
 * are refused above 32 MiB. Text IS truncated, because the first 2 MB of a
 * report is still a report. Ordinary downloads are not capped: they are
 * streamed, so neither the login node nor the hub holds it.
 */
const IMAGE_LIMIT = 8 * 1024 * 1024;
const TEXT_LIMIT = 2 * 1024 * 1024;
const HTML_LIMIT = 32 * 1024 * 1024;

/** How long a login node gets to answer `stat` before we give up on it. */
const STAT_TIMEOUT_MS = 25_000;
/** How long a stream may go without producing a byte. */
const STALL_TIMEOUT_MS = 60_000;

export type FileKind = "image" | "markdown" | "text" | "binary" | "html";

/**
 * The extension allowlist — the ONLY thing that decides a Content-Type.
 *
 * Sniffing is off (`nosniff`), so an unknown extension is served as
 * `application/octet-stream` and offered as a download rather than guessed at.
 *
 * `.svg` and `.html` are deliberately absent from the renderable sets. This
 * route serves from the hub's own origin, where the pairing token lives in
 * localStorage; a scriptable document served inline there would be a
 * same-origin XSS reachable through a link an agent wrote after reading
 * something hostile. Both fall through to `binary` and are downloaded, never
 * rendered. Explicit HTML previews keep those same inert download headers;
 * the client loads their bytes into an isolated preview document.
 */
const IMAGE_TYPES: Record<string, string> = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".webp": "image/webp",
	".avif": "image/avif",
	".bmp": "image/bmp",
};

const MARKDOWN_EXTENSIONS = new Set([".md", ".markdown"]);

/**
 * Text this hub is willing to call text.
 *
 * Every one of these is served `text/plain; charset=utf-8` regardless of what
 * it is — a `.json` served as `application/json` is no more useful to a reader
 * on a phone, and `text/plain` cannot be talked into being a document.
 */
const TEXT_EXTENSIONS = new Set([
	".txt", ".log", ".out", ".err", ".csv", ".tsv", ".json", ".yaml", ".yml",
	".toml", ".ini", ".cfg", ".conf", ".xyz", ".dat", ".inp", ".in", ".diff",
	".patch", ".py", ".sh", ".bash", ".slurm", ".sbatch", ".c", ".h", ".cpp",
	".hpp", ".f90", ".jl", ".r", ".rs", ".go", ".ts", ".js", ".tex", ".gnu",
]);

export function fileKind(path: string): FileKind {
	const ext = extname(path).toLowerCase();
	if (IMAGE_TYPES[ext]) return "image";
	if (MARKDOWN_EXTENSIONS.has(ext)) return "markdown";
	if (TEXT_EXTENSIONS.has(ext)) return "text";
	return "binary";
}

function contentType(path: string, kind: FileKind): string {
	if (kind === "image") return IMAGE_TYPES[extname(path).toLowerCase()] ?? "application/octet-stream";
	if (kind === "markdown") return "text/markdown; charset=utf-8";
	if (kind === "text") return "text/plain; charset=utf-8";
	return "application/octet-stream";
}

/**
 * How many bytes this kind may put on the wire.
 *
 * An image is refused above its cap before it gets here, so its limit only
 * matters as a second line: a file that GREW between the stat and the cat must
 * not turn a bounded read into an unbounded one. A download is uncapped — it
 * is streamed, so neither the login node nor the hub holds it.
 */
function limitFor(kind: FileKind): number {
	if (kind === "image") return IMAGE_LIMIT;
	if (kind === "html") return HTML_LIMIT;
	if (kind === "markdown" || kind === "text") return TEXT_LIMIT;
	return Number.POSITIVE_INFINITY;
}

export interface FileRouteOptions {
	config: Config;
	registry: SessionRegistry;
	/** The pairing token. This is a person's request, not an agent's. */
	token: string;
	log: (msg: string) => void;
}

export function createFileRoute(opts: FileRouteOptions): Route {
	return (req, res, url) => {
		if (url.pathname !== FILE_ROUTE) return false;
		void serve(opts, req, res, url).catch((err) => {
			opts.log(`[file] ${(err as Error).message}`);
			fail(res, 500, "the hub failed while serving that file");
		});
		return true;
	};
}

/* ── the remote side ─────────────────────────────────────────────────────── */

/**
 * Bind `$p` to the requested path with `~` expanded, and nothing else expanded.
 *
 * `remoteQuote` in ssh.ts exists for the same problem and cannot be used here:
 * it keeps the path inside DOUBLE quotes so `$HOME` still expands, which is
 * right for a path out of the config file and wrong for one an agent wrote —
 * `$(id)` inside double quotes is a command substitution. So the path arrives
 * single-quoted, where nothing at all expands, and the tilde is then replaced
 * by the shell's own prefix operator on the variable rather than by re-parsing
 * the text. Everything downstream uses `"$p"`, so the file name is never a word
 * the shell splits, a glob it expands, or an option `cat` reads.
 */
const EXPAND_TILDE = 'case "$p" in "~") p=$HOME;; "~/"*) p=$HOME/${p#"~/"};; esac;';

/** Exported so a test can run the real script through a real shell. */
export function fileScript(path: string, body: string): string {
	return `p=${shellQuote(path)}; ${EXPAND_TILDE} ${body}`;
}

/**
 * One line describing the file, or why there is no file.
 *
 * A directory, a missing file and an unreadable one are three different answers
 * and the reader needs to be told which — "nothing happened" is what this whole
 * document exists to stop. Non-regular files are refused too: `cat /dev/zero`
 * over a login node would stream until something gave up.
 */
const STAT_BODY = [
	'if [ -d "$p" ]; then echo dir;',
	'elif [ ! -e "$p" ]; then echo missing;',
	'elif [ ! -f "$p" ]; then echo special;',
	'elif [ ! -r "$p" ]; then echo denied;',
	// GNU first, BSD second: the clusters this runs on are Linux, but a
	// workstation host reached over ssh may not be.
	'else stat -Lc "size %s" -- "$p" 2>/dev/null || stat -Lf "size %z" "$p" 2>/dev/null || echo unknown; fi',
].join(" ");

export function statScript(path: string): string {
	return fileScript(path, STAT_BODY);
}

export function catScript(path: string): string {
	return fileScript(path, 'exec cat -- "$p"');
}

interface StatResult {
	kind: "size" | "dir" | "missing" | "special" | "denied" | "unknown";
	size: number;
}

/**
 * `stat` before `cat`, always — the refusal has to arrive before the bytes do.
 *
 * Deliberately two ssh calls rather than one clever script. The size decides
 * the status line, the Content-Type and whether there is a body at all, and
 * none of that can be decided halfway through a response that has already
 * started.
 */
async function statRemote(alias: string, path: string): Promise<StatResult> {
	const out = await run(alias, statScript(path), STAT_TIMEOUT_MS);
	const line = out.trim().split("\n").pop()?.trim() ?? "";
	const size = /^size (\d+)$/.exec(line);
	if (size) return { kind: "size", size: Number(size[1]) };
	if (line === "dir" || line === "missing" || line === "special" || line === "denied") {
		return { kind: line, size: 0 };
	}
	return { kind: "unknown", size: 0 };
}

/** ssh, collecting stdout, failing loudly with the host named. */
function run(alias: string, command: string, timeoutMs: number): Promise<string> {
	return new Promise((resolve, reject) => {
		const child = sshSpawn(alias, command);
		let stdout = "";
		let stderr = "";
		let settled = false;
		const timer = setTimeout(() => {
			if (settled) return;
			settled = true;
			child.kill("SIGKILL");
			reject(new SshError(`${alias} did not answer within ${Math.round(timeoutMs / 1000)}s`, 504));
		}, timeoutMs);
		const done = (err: Error | undefined) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			if (err) reject(err);
			else resolve(stdout);
		};
		child.stdout?.on("data", (chunk) => {
			stdout += chunk;
		});
		child.stderr?.on("data", (chunk) => {
			stderr = (stderr + chunk).slice(-2048);
		});
		child.on("error", (err) => done(new SshError(`cannot reach ${alias}: ${err.message}`, 502)));
		child.on("close", (code) => {
			if (code === 0) done(undefined);
			else done(new SshError(`ssh to ${alias} exited ${code}${stderr.trim() ? `: ${stderr.trim()}` : ""}`, 502));
		});
	});
}

class SshError extends Error {
	constructor(
		message: string,
		readonly status: number,
	) {
		super(message);
	}
}

/* ── the request ─────────────────────────────────────────────────────────── */

interface Target {
	alias: string;
	host: string;
	path: string;
}

/**
 * Which machine, decided by the SESSION and never by the request.
 *
 * A path alone is not addressable: `/home/common/...` exists on one cluster,
 * means nothing on another, and means something different and dangerous on the
 * hub. The transcript knows which session it is drawing and the session's meta
 * carries its host, so the client sends a session id and the hub does the rest.
 * A session whose record has been removed simply stops resolving — the binding
 * is gone, and guessing a host would be inventing one.
 */
function resolve(opts: FileRouteOptions, sessionId: string, path: string): Target {
	if (!sessionId) throw new HttpError(400, "no session was given, so there is nothing to say which machine this path is on");
	const session = opts.registry.get(sessionId);
	if (!session) {
		throw new HttpError(404, "that session's record is gone, so the hub can no longer tell which machine this path is on");
	}
	const host = session.meta.host;
	const config = opts.config.hosts[host];
	if (!config) throw new HttpError(409, `that session ran on host "${host}", which this hub no longer has configured`);
	if (config.runner === "local") {
		// The one refusal in here that is not an inconvenience but the point.
		throw new HttpError(
			403,
			`"${host}" runs the agent as the hub's own user on the hub's own filesystem, ` +
				`where the pairing token and the TLS key are ordinary readable files. ` +
				`The hub will not serve files from a local host — see docs/files.md.`,
		);
	}
	return { alias: config.sshAlias, host, path };
}

/**
 * Is this a path this route can even try?
 *
 * Absolute, or `~`-relative to the cluster user's home. A relative path is
 * relative to nothing the hub knows — the session's cwd is where the AGENT
 * started, not where it was standing when it wrote the message — so it is
 * refused rather than resolved against a guess.
 */
/**
 * Paths that live on a compute node's own disk and nowhere else.
 *
 * Out of scope by design — the hub reads through the login node, where these
 * are either absent or, worse, a DIFFERENT directory of the same name. Saying
 * so beats a bare "not found", which reads as the link being broken rather
 * than as the file having been somewhere the hub cannot follow.
 */
function isNodeLocal(path: string): boolean {
	return /^\/(tmp|var\/tmp|dev\/shm|scratch|localscratch|local)(\/|$)/.test(path);
}

function checkPath(path: string): string {
	if (!path) throw new HttpError(400, "no path was given");
	if (path.length > 4096) throw new HttpError(400, "that path is too long to be a path");
	// eslint-disable-next-line no-control-regex
	if (/[ -]/.test(path)) throw new HttpError(400, "that path contains control characters");
	if (!path.startsWith("/") && path !== "~" && !path.startsWith("~/")) {
		throw new HttpError(400, `"${path}" is relative — only absolute paths and ~/… can be opened`);
	}
	return path;
}

async function serve(opts: FileRouteOptions, req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
	// The same token the WebSocket takes, out of the same header. Never out of
	// the query string: that lands in nginx access logs and browser history,
	// which is why an <img src> cannot be pointed here directly and the client
	// fetches into a blob instead.
	const provided = bearerFromHeader(req.headers.authorization);
	if (!provided || !tokenMatches(opts.token, provided)) {
		res.setHeader("www-authenticate", 'Bearer realm="agent-remote"');
		fail(res, 401, "not paired with this hub");
		return;
	}

	let target: Target;
	let htmlPreview = false;
	try {
		const path = checkPath(url.searchParams.get("path") ?? "");
		const previews = url.searchParams.getAll("preview");
		if (previews.length > 0) {
			if (previews.length !== 1 || previews[0] !== "html" || !/\.html?$/i.test(path)) {
				throw new HttpError(400, "only preview=html for an .html or .htm file is supported");
			}
			htmlPreview = true;
		}
		target = resolve(opts, url.searchParams.get("session") ?? "", path);
	} catch (err) {
		if (err instanceof HttpError) fail(res, err.status, err.message);
		else fail(res, 400, (err as Error).message);
		return;
	}

	const name = basename(target.path) || target.path;
	const kind: FileKind = htmlPreview ? "html" : fileKind(target.path);

	let stat: StatResult;
	try {
		stat = await statRemote(target.alias, target.path);
	} catch (err) {
		const status = err instanceof SshError ? err.status : 502;
		fail(res, status, (err as Error).message);
		return;
	}
	if (res.destroyed) return;

	switch (stat.kind) {
		case "missing":
			// Worth naming the machine: a path that is simply on a different
			// cluster is the most likely reason, and "not found" alone reads as a
			// broken link rather than as the wrong host.
			fail(
				res,
				404,
				`${name} is not on ${target.host} at that path` +
					(isNodeLocal(target.path)
						? ` — and ${target.path} looks node-local. This route reads through the login node, ` +
							`which cannot see a compute node's own disk; reaching that needs a live allocation.`
						: ""),
			);
			return;
		case "dir":
			fail(res, 400, `${target.path} is a directory`);
			return;
		case "special":
			fail(res, 400, `${name} is not a regular file on ${target.host}`);
			return;
		case "denied":
			fail(res, 403, `${name} is not readable by the cluster user on ${target.host}`);
			return;
		case "unknown":
			fail(res, 502, `could not stat ${name} on ${target.host}`);
			return;
	}

	// A figure is the answer, so half of one is not a partial answer but a grey
	// box — refuse, and name the size, because "too big to open here, 41 MB" is
	// something the reader can act on.
	if (kind === "image" && stat.size > IMAGE_LIMIT) {
		fail(res, 413, `${name} is ${humanBytes(stat.size)} — too big to open here (images are capped at ${humanBytes(IMAGE_LIMIT)})`);
		return;
	}
	if (kind === "html" && stat.size > HTML_LIMIT) {
		fail(res, 413, `${name} is ${humanBytes(stat.size)} — too big to preview here (HTML previews are capped at 32 MiB)`);
		return;
	}

	const limit = limitFor(kind);
	const truncated = stat.size > limit;
	const headers: Record<string, string> = {
		"content-type": contentType(target.path, kind),
		// A person's file, fetched with their token. No cache anywhere may keep it,
		// and the service worker is told to skip this route as well (sw.ts).
		"cache-control": "private, no-store",
		"x-content-type-options": "nosniff",
		"x-frame-options": "DENY",
		"referrer-policy": "no-referrer",
		// What the client needs to choose a viewer without re-deriving the table.
		"x-file-kind": kind,
		"x-file-size": String(stat.size),
		"x-file-name": encodeURIComponent(name),
		"x-file-host": target.host,
		// Inline only for what the allowlist actually knows how to render.
		"content-disposition": `${kind === "binary" || kind === "html" ? "attachment" : "inline"}; filename*=UTF-8''${encodeURIComponent(name)}`,
	};
	if (truncated) headers["x-file-truncated"] = "1";

	// No content-length: a log a job is still writing can grow between the stat
	// and the cat, and a length Node then cannot honour destroys the socket
	// mid-file. The body is capped locally instead, and `x-file-size` says what
	// the file measured when it was looked at.
	res.writeHead(200, headers);
	if (req.method === "HEAD") {
		res.end();
		return;
	}

	await stream(opts, res, target, Number.isFinite(limit) ? limit : Number.MAX_SAFE_INTEGER, kind === "html" ? stat.size : undefined);
}

/**
 * Pipe `cat` straight through to the socket.
 *
 * The cap is enforced HERE as well as by the stat above, so a file that grows
 * under us cannot turn a 2 MB read into an unbounded one.
 */
function stream(opts: FileRouteOptions, res: ServerResponse, target: Target, limit: number, expectedSize?: number): Promise<void> {
	return new Promise((done) => {
		const child = sshSpawn(target.alias, catScript(target.path));
		let sent = 0;
		let finished = false;
		let stderr = "";
		let eof = false;
		const strict = expectedSize !== undefined;

		const stall = () => setTimeout(() => finish("stalled"), STALL_TIMEOUT_MS);
		let timer = stall();

		// One log line per served file, whichever way it ended. A read that was
		// capped, stalled or abandoned looks exactly like a complete one from the
		// phone's side, so the reason belongs somewhere it can be read later.
		const finish = (why: string, complete = false) => {
			if (finished) return;
			finished = true;
			clearTimeout(timer);
			child.kill("SIGKILL");
			opts.log(`[file] ${target.host}:${target.path} ${sent} B (${why})${stderr.trim() ? ` ${stderr.trim()}` : ""}`);
			// A partial HTML document can still execute and look plausible. Only
			// EOF, a successful ssh exit and the exact stat size permit rendering.
			if (strict && !complete) {
				if (res.headersSent) res.destroy();
				else if (!res.destroyed) fail(res, 502, `HTML preview transfer failed: ${why}`);
			} else res.end();
			done();
		};

		child.stdout?.on("data", (chunk: Buffer) => {
			if (finished) return;
			clearTimeout(timer);
			timer = stall();
			if (strict && (sent + chunk.length > limit || sent + chunk.length > expectedSize!)) {
				finish("file grew during HTML preview transfer");
				return;
			}
			const room = limit - sent;
			const slice = chunk.length <= room ? chunk : chunk.subarray(0, room);
			sent += slice.length;
			if (slice.length > 0 && !res.write(slice)) child.stdout?.pause();
			if (!strict && sent >= limit) finish("capped");
		});
		child.stdout?.on("end", () => { eof = true; });
		res.on("drain", () => child.stdout?.resume());
		child.stderr?.on("data", (chunk) => {
			stderr = (stderr + chunk).slice(-2048);
		});
		child.on("error", (err) => finish(`ssh failed: ${err.message}`));
		// A non-zero exit after the headers are out has no status left to carry
		// it. HTML must break the response so fetch cannot accept a partial page.
		child.on("close", (code) => {
			if (strict && code === 0 && (!eof || sent !== expectedSize)) {
				finish(`incomplete HTML preview (${sent} of ${expectedSize} B)`);
				return;
			}
			finish(code === 0 ? "complete" : `cat exited ${code}`, code === 0);
		});
		// The reader closed the tab, or the phone went into a tunnel. Nothing is
		// waiting for these bytes, and `cat` on a login node should stop.
		res.on("close", () => finish("client gone"));
	});
}

class HttpError extends Error {
	constructor(
		readonly status: number,
		message: string,
	) {
		super(message);
	}
}

function fail(res: ServerResponse, status: number, message: string): void {
	if (res.headersSent) {
		res.end();
		return;
	}
	res.writeHead(status, {
		"content-type": "application/json; charset=utf-8",
		"cache-control": "private, no-store",
		"x-content-type-options": "nosniff",
	});
	res.end(JSON.stringify({ error: message }));
}

export function humanBytes(bytes: number): string {
	if (!Number.isFinite(bytes)) return "unlimited";
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} kB`;
	if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
	return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}
