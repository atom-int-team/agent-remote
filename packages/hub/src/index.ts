#!/usr/bin/env node
/**
 * agent-remote hub — entry point.
 *
 * Startup order matters: config, then auth, then the LLM proxy, then the
 * session registry, then the socket. Anything that can refuse to start does so
 * before a port is open.
 */

import { readFileSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { DEFAULT_CONFIG_PATH, type Config, ConfigError, isLoopback, loadConfig } from "./config.js";
import { resolveToken } from "./auth.js";
import { startAutoArchive } from "./auto-archive.js";
import { createControlServer } from "./control.js";
import { createFileRoute } from "./files.js";
import { createHttpServer } from "./http.js";
import { createOpsRoute } from "./ops.js";
import { LlmProxy } from "./llm-proxy.js";
import { Notifier } from "./notify.js";
import { clientDist } from "./paths.js";
import { Presence } from "./presence.js";
import { PushStore, createPushRoute } from "./push.js";
import { printQr } from "./qr.js";
import { SessionRegistry } from "./session-registry.js";
import { SshHosts } from "./ssh-hosts.js";
import { WatchRegistry } from "./watches.js";
import { attachWebSocket } from "./ws-client.js";
import { PiAccounts } from "./pi-accounts.js";

const VERSION = "0.1.0";

interface Args {
	configPath: string;
	unsafeBind: boolean;
	printToken: boolean;
	help: boolean;
}

function parseArgs(argv: string[]): Args {
	const args: Args = { configPath: DEFAULT_CONFIG_PATH, unsafeBind: false, printToken: false, help: false };
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--config" && argv[i + 1]) args.configPath = argv[++i] as string;
		else if (arg === "--unsafe-bind") args.unsafeBind = true;
		else if (arg === "--print-token") args.printToken = true;
		else if (arg === "--help" || arg === "-h") args.help = true;
		else if (arg === "--version" || arg === "-v") {
			process.stdout.write(`${VERSION}\n`);
			process.exit(0);
		} else {
			process.stderr.write(`unknown argument: ${arg}\n`);
			process.exit(2);
		}
	}
	return args;
}

const HELP = `agent-remote hub ${VERSION}

  agent-remote-hub [options]

  --config <path>   config file (default: ${DEFAULT_CONFIG_PATH})
  --unsafe-bind     permit binding a non-loopback address
  --print-token     print the pairing token and QR code, then exit
  --version         print the version
  --help            this

The recommended exposure is Tailscale or WireGuard, not a public port.
See README.md.
`;

const log = (msg: string) => process.stdout.write(`${msg}\n`);

async function main(): Promise<void> {
	const args = parseArgs(process.argv.slice(2));
	if (args.help) {
		process.stdout.write(HELP);
		return;
	}

	let config: Config;
	try {
		config = loadConfig(args.configPath);
	} catch (err) {
		if (err instanceof ConfigError) {
			process.stderr.write(`\nconfig error:\n\n${err.message}\n\n`);
			process.exit(2);
		}
		throw err;
	}

	// Refusing to start is the only safe default. This process has cluster
	// credentials and an LLM key attached to a shell.
	if (!isLoopback(config.server.bind) && !args.unsafeBind) {
		process.stderr.write(
			`\nrefusing to bind ${config.server.bind}.\n\n` +
				`Binding a non-loopback address exposes a remote shell with your cluster\n` +
				`credentials. The recommended setup is Tailscale/WireGuard, or nginx with TLS\n` +
				`on loopback. If you have read that and still mean it:\n\n` +
				`  agent-remote-hub --unsafe-bind\n\n`,
		);
		process.exit(2);
	}

	const tokenInfo = resolveToken(config.stateDir, config.server.token);

	if (args.printToken) {
		printPairing(config, tokenInfo.token);
		return;
	}

	const proxy = config.llm.proxy
		? new LlmProxy({
				port: config.llm.proxyPort,
				upstream: config.llm.upstream,
				apiKeyEnv: config.llm.apiKeyEnv,
				log,
			})
		: undefined;
	await proxy?.start();

	const sshHosts = new SshHosts(config.stateDir, undefined, Object.values(config.hosts).filter(host => host.runner !== "local").map(host => host.sshAlias));
	const registry = new SessionRegistry(config, log, sshHosts);

	// Who is looking at what. Read by the notifier and by nothing else: a session
	// open on the user's screen has already shown them the answer, and buzzing
	// about it is how a notification system earns being muted.
	const presence = new Presence();

	// Web Push, when it is on. A `phone` sink prefers a subscribed device and
	// falls back to the webhook, so this changes where a notification lands and
	// never whether one happens. The VAPID `sub` defaults to the hub's own public
	// URL: a push service needs a way to reach whoever runs the server, and RFC
	// 8292 accepts exactly `mailto:` and `https:`.
	const vapidSubject =
		config.notify.vapidSubject ??
		(config.server.publicUrl?.startsWith("https:") ? config.server.publicUrl : undefined) ??
		"mailto:agent-remote@localhost";
	const push = config.notify.enabled && config.notify.webPush ? new PushStore({ stateDir: config.stateDir, subject: vapidSubject, log }) : undefined;

	const notifier = new Notifier({ config: config.notify, registry, presence, push, log, stateDir: config.stateDir });
	if (config.notify.enabled) notifier.start();

	// Constructed before the control server, which refuses the watch verbs with a
	// readable line when this is absent rather than 404ing a verb that exists.
	const watches = config.watches.enabled ? new WatchRegistry({ config, registry, notifier, log }) : undefined;
	watches?.start();
	const stopAutoArchive = startAutoArchive({ registry, watches, notifier, hours: config.supervision.autoArchiveHours, log });

	// Started before the public port: a control plane that cannot bind must fail
	// here, not on the first tool call from a compute node an hour later.
	const control = config.agentControl.enabled ? createControlServer({ config, registry, watches, notifier, log }) : undefined;
	if (control) {
		try {
			await control.start();
		} catch (err) {
			process.stderr.write(`\n[agent_control] ${(err as Error).message}\n\n`);
			process.exit(2);
		}
	}

	const tls = config.server.tlsCert && config.server.tlsKey
		? { cert: config.server.tlsCert, key: config.server.tlsKey }
		: undefined;
	// docs/files.md — opening a file the agent named by path. Authorised with the
	// pairing token, so it is exactly as reachable as the transcript that names
	// the path, and refuses `runner = "local"` hosts outright.
	const files = createFileRoute({ config, registry, token: tokenInfo.token, log });
	const pushRoute = createPushRoute({ store: push, token: tokenInfo.token, log });
	const opsRoute = createOpsRoute({ stateDir: config.stateDir, phoneToken: tokenInfo.token, registry, watches, log });
	const server = createHttpServer({ root: clientDist(), log, tls, routes: [files, pushRoute, opsRoute] });
	const piAccounts = new PiAccounts(config.hubPi, config.hubPiEnabled, config.stateDir, config.hubPiHosts);
	registry.startCheck = (host, agent) => piAccounts.startRefusal(host, agent);
	registry.setPiAccounts(piAccounts);
	piAccounts.start();
	const wss = attachWebSocket({ server, registry, presence, token: tokenInfo.token, version: VERSION, log, piAccounts, watches });

	try {
		await new Promise<void>((resolve, reject) => {
			// The ws server attaches its own listener; without this its error
			// re-throws as an unhandled 'error' event and a port clash prints a
			// stack trace instead of the one sentence that explains it.
			const onError = (err: NodeJS.ErrnoException) => reject(err);
			wss.once("error", onError);
			server.once("error", onError);
			server.listen(config.server.port, config.server.bind, () => {
				wss.off("error", onError);
				server.off("error", onError);
				resolve();
			});
		});
	} catch (err) {
		const e = err as NodeJS.ErrnoException;
		if (e.code === "EADDRINUSE") {
			process.stderr.write(
				`\n${config.server.bind}:${config.server.port} is already in use.\n\n` +
					`Another agent-remote hub is probably still running. Find it with:\n` +
					`  ss -lptn 'sport = :${config.server.port}'\n\n` +
					`Then stop it, or set a different port under [server] in ${config.configPath}.\n\n`,
			);
			process.exit(2);
		}
		throw err;
	}

	log(`\nagent-remote hub ${VERSION}`);
	log(`  listening   ${tls ? "https" : "http"}://${config.server.bind}:${config.server.port}`);
	if (config.server.publicUrl) log(`  public      ${config.server.publicUrl}`);
	log(`  hosts       ${Object.keys(config.hosts).join(", ")}`);
	if (config.hubPi) {
		log(`  pi          ${config.hubPi.version} (${config.hubPi.scope}), checked on ${config.hubPiHosts?.map(pair => pair.host).join(", ") || "no host with its own credentials"}`);
	} else if (config.hubPiError) {
		log(`  pi          not used — ${config.hubPiError}`);
	}
	if (proxy) {
		log(`  llm proxy   127.0.0.1:${config.llm.proxyPort} → ${config.llm.upstream}`);
		log(`  api key     ${proxy.configured ? `from $${config.llm.apiKeyEnv}` : `MISSING ($${config.llm.apiKeyEnv} is not set)`}`);
	} else {
		log(`  llm         direct — the agent uses its own credentials on each host`);
	}
	if (control) {
		log(`  control     127.0.0.1:${control.port}  (agent control plane, depth ≤ ${config.agentControl.maxDepth})`);
	}
	if (config.notify.enabled) {
		// Naming the missing URL rather than staying quiet: notifications are the
		// one feature whose failure mode is indistinguishable from working.
		// Naming what is missing rather than staying quiet: notifications are the
		// one feature whose failure mode is indistinguishable from working. A hub
		// with push enabled but nothing subscribed says so, because that is the
		// state that looks healthy and delivers nothing.
		const sinks = [
			push ? `web push (${push.count} device${push.count === 1 ? "" : "s"})` : undefined,
			notifier.webhookConfigured ? config.notify.webhookUrl : undefined,
		].filter(Boolean);
		log(
			`  notify      ${notifier.canReachUser ? sinks.join(" · ") : `session sinks only — ${push ? "no device subscribed" : "web push off"} and no [notify] webhook_url`}` +
				`  (debounce ${config.notify.debounceSeconds}s)`,
		);
	}
	if (watches) {
		log(`  watches     ${watches.list().length} live, polled every ${config.watches.defaultIntervalSeconds}s by default`);
	}
	log(`  state       ${config.stateDir}`);

	if (tokenInfo.generated) {
		log(`\nA new pairing token was generated and saved to ${config.stateDir}/token.`);
		printPairing(config, tokenInfo.token);
	} else {
		log(`\n  token       ${tokenInfo.source === "config" ? "from config" : `${config.stateDir}/token`}  (agent-remote-hub --print-token to pair)`);
	}

	const shutdown = async (signal: string) => {
		stopAutoArchive();
		piAccounts.shutdown();
		sshHosts.cancel();
		log(`\n${signal} — shutting down. Cluster allocations and agents are left running.`);
		await registry.shutdown();
		watches?.stop();
		notifier.stop();
		await control?.stop();
		await proxy?.stop();
		server.close();
		process.exit(0);
	};
	process.on("SIGINT", () => void shutdown("SIGINT"));
	process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

/** Print the pairing URL and a QR code for it. */
function printPairing(config: Config, token: string): void {
	// public_url short-circuits the whole guess. Behind a terminating proxy the
	// listener says nothing useful about what a phone should open: the scheme is
	// http, the bind is loopback, and the port is private.
	if (config.server.publicUrl) {
		const url = `${config.server.publicUrl}/#token=${encodeURIComponent(token)}`;
		log("");
		printQr(url, log);
		log(`  ${url}\n`);
		log(`  Token: ${token}`);
		log(`  Point your phone's camera at the code, then Add to Home Screen.`);
		return;
	}

	const reachable = reachableAddress();
	const host = isLoopback(config.server.bind) ? (reachable.address ?? "127.0.0.1") : config.server.bind;
	const scheme = config.server.tlsCert ? "https" : "http";
	const url = `${scheme}://${host}:${config.server.port}/#token=${encodeURIComponent(token)}`;

	// Printing a QR code for an address the phone provably cannot reach is worse
	// than printing none: it looks like the app is broken rather than the
	// network. Say so instead.
	if (reachable.unreachable) {
		log("");
		log(`  Not printing a QR code: ${reachable.address ?? "this host"} is not reachable from a phone.`);
		log(`  ${reachable.unreachable}`);
		log("");
		log(`  Token: ${token}`);
		return;
	}

	log("");
	printQr(url, log);
	log(`  ${url}\n`);
	log(`  Token: ${token}`);
	log(`  Point your phone's camera at the code, then Add to Home Screen.`);
	if (isLoopback(config.server.bind)) {
		log(`  (Bound to loopback — the phone must reach this host, e.g. over Tailscale.)`);
	}
}

interface Reachability {
	address?: string;
	/** Set when the best address found cannot work from another device. */
	unreachable?: string;
}

/**
 * Best guess at an address a phone could actually open.
 *
 * The interesting case is WSL2 in its default NAT mode: it has a 172.x address
 * on a virtual switch that exists only inside the VM. It looks like a perfectly
 * ordinary LAN address and is completely unreachable from the network, so it
 * gets diagnosed rather than advertised.
 */
function reachableAddress(): Reachability {
	const candidates: Array<{ name: string; address: string }> = [];
	for (const [name, addrs] of Object.entries(networkInterfaces())) {
		for (const addr of addrs ?? []) {
			if (addr.family !== "IPv4" || addr.internal) continue;
			// Tailscale's 100.64.0.0/10 is the recommended exposure and always works.
			if (name.startsWith("tailscale") || addr.address.startsWith("100.")) return { address: addr.address };
			candidates.push({ name, address: addr.address });
		}
	}

	const first = candidates[0];
	if (!first) return {};

	if (isWsl()) {
		return {
			address: first.address,
			unreachable: [
				"This is WSL2 with NAT networking — that address is on a virtual switch inside",
				"  the VM, invisible to everything else on your network. Options, easiest first:",
				"    1. Mirrored networking: add `networkingMode=mirrored` under [wsl2] in",
				"       %USERPROFILE%\\.wslconfig, run `wsl --shutdown`, then start the hub with",
				"       --unsafe-bind and open the WINDOWS machine's LAN address from the phone.",
				"    2. Install Tailscale inside WSL and use its 100.x address — no --unsafe-bind,",
				"       and it keeps working when you are not at home.",
			].join("\n"),
		};
	}
	return { address: first.address };
}

function isWsl(): boolean {
	try {
		return /microsoft/i.test(readFileSync("/proc/version", "utf8"));
	} catch {
		return false;
	}
}

main().catch((err) => {
	process.stderr.write(`\nfatal: ${(err as Error).stack ?? String(err)}\n`);
	process.exit(1);
});
