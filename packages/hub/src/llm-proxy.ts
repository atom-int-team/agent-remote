/**
 * LLM proxy.
 *
 * The agent runs on the cluster; the API key never goes there. The agent on the
 * compute node is pointed at http://127.0.0.1:<proxy_port>, which is an
 * `ssh -R` forward back to this server, which injects the real key from the
 * hub's environment and forwards upstream.
 *
 * Two consequences worth stating plainly:
 *  - `grep -r <key prefix> $HOME` on the cluster finds nothing. The cluster only
 *    ever holds the placeholder from hosts/host.ts.
 *  - Compute nodes without outbound internet still work. (On `lab` egress
 *    happens to be open, which changes nothing — the key is the point.)
 *
 * Streaming is piped, never buffered. Buffering here silently converts token
 * streaming into one big response at the end, which looks like "the model is
 * slow" rather than like a bug.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { request as httpsRequest } from "node:https";
import { request as httpRequest } from "node:http";
import { URL } from "node:url";

export interface LlmProxyOptions {
	port: number;
	upstream: string;
	apiKeyEnv: string;
	log: (msg: string) => void;
}

/** Hop-by-hop headers, plus anything carrying the cluster's placeholder key. */
const STRIPPED = new Set([
	"host",
	"connection",
	"keep-alive",
	"proxy-authenticate",
	"proxy-authorization",
	"te",
	"trailer",
	"transfer-encoding",
	"upgrade",
	"x-api-key",
	"authorization",
	"content-length",
]);

export class LlmProxy {
	private server: Server | undefined;
	private apiKey: string | undefined;

	constructor(private opts: LlmProxyOptions) {}

	/**
	 * The key is read once at startup so a missing one is a loud startup failure
	 * rather than a confusing 401 twenty minutes into a session.
	 */
	get configured(): boolean {
		return !!this.apiKey;
	}

	async start(): Promise<void> {
		this.apiKey = process.env[this.opts.apiKeyEnv];
		if (!this.apiKey) {
			this.opts.log(
				`[llm-proxy] $${this.opts.apiKeyEnv} is not set — the proxy will forward without a key.\n` +
					`            If the agent has its own credentials on the cluster, set "proxy = false"\n` +
					`            under [llm] and the hub will stay out of the way entirely.`,
			);
		}

		const upstream = new URL(this.opts.upstream);
		const doRequest = upstream.protocol === "http:" ? httpRequest : httpsRequest;

		this.server = createServer((req, res) => this.handle(req, res, upstream, doRequest));
		this.server.on("clientError", (err, socket) => {
			this.opts.log(`[llm-proxy] client error: ${err.message}`);
			socket.destroy();
		});

		await new Promise<void>((resolve, reject) => {
			this.server?.once("error", reject);
			// Loopback only. Reachable from the cluster solely through `ssh -R`.
			this.server?.listen(this.opts.port, "127.0.0.1", () => resolve());
		});
		this.opts.log(`[llm-proxy] 127.0.0.1:${this.opts.port} → ${this.opts.upstream}`);
	}

	private handle(
		req: IncomingMessage,
		res: ServerResponse,
		upstream: URL,
		doRequest: typeof httpsRequest,
	): void {
		const headers: Record<string, string | string[]> = {};
		for (const [key, value] of Object.entries(req.headers)) {
			if (value === undefined) continue;
			if (STRIPPED.has(key.toLowerCase())) continue;
			headers[key] = value;
		}
		headers.host = upstream.host;
		if (this.apiKey) {
			headers["x-api-key"] = this.apiKey;
			// Some deployments front Anthropic with a Bearer-style gateway.
			if (upstream.hostname !== "api.anthropic.com") headers.authorization = `Bearer ${this.apiKey}`;
		}
		if (!headers["anthropic-version"]) headers["anthropic-version"] = "2023-06-01";

		const target = new URL(req.url ?? "/", upstream);
		// Preserve any path prefix on the upstream (e.g. a gateway mount point).
		if (upstream.pathname && upstream.pathname !== "/") {
			target.pathname = `${upstream.pathname.replace(/\/$/, "")}${target.pathname}`;
		}

		const proxied = doRequest(
			{
				protocol: upstream.protocol,
				hostname: upstream.hostname,
				port: upstream.port || (upstream.protocol === "http:" ? 80 : 443),
				method: req.method,
				path: `${target.pathname}${target.search}`,
				headers,
			},
			(upstreamRes) => {
				res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
				// Straight pipe: SSE chunks reach the cluster as they arrive.
				upstreamRes.pipe(res);
			},
		);

		proxied.on("error", (err) => {
			this.opts.log(`[llm-proxy] upstream error: ${err.message}`);
			if (!res.headersSent) res.writeHead(502, { "content-type": "application/json" });
			res.end(JSON.stringify({ type: "error", error: { type: "api_error", message: `proxy: ${err.message}` } }));
		});
		req.on("aborted", () => proxied.destroy());
		req.pipe(proxied);
	}

	async stop(): Promise<void> {
		const server = this.server;
		if (!server) return;
		await new Promise<void>((resolve) => server.close(() => resolve()));
		this.server = undefined;
	}
}
