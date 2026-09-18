import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";

/**
 * A Pi the hub runs itself, found through the manifest its installer wrote.
 *
 * One kind of installation, in one of two places. `system` is installed once
 * for every account on the machine (scripts/install-pi-shared.sh, as root);
 * `personal` lives in this account's state directory (scripts/install.sh,
 * scripts/install-pi.sh). The hub treats both the same way: it offers a host
 * for that Pi, checks it is signed in before starting a chat, and signs it in
 * from Settings → Pi accounts. Credentials belong to the Unix user either way.
 */
export interface HubPi {
	version: string;
	node: string;
	launcher: string;
	packageRoot: string;
	scope: "system" | "personal";
}

export const SYSTEM_PI_MANIFEST = "/opt/agent-remote/pi/installation.json";

export function personalPiManifest(stateDir: string): string {
	return join(existsSync(stateDir) ? realpathSync(stateDir) : stateDir, "pi", "installation.json");
}

/**
 * This hub's Pi, if it has one.
 *
 * A system-wide install wins over a personal one: on a machine with both, the
 * administrator's pinned release is the one everybody is supported on. Throws
 * when a manifest is present but cannot be trusted.
 */
export function discoverHubPi(stateDir: string): HubPi | undefined {
	const custom = process.env.AGENT_REMOTE_SHARED_PI;
	if (custom) {
		if (!existsSync(custom)) throw new Error("AGENT_REMOTE_SHARED_PI does not name an installed Pi manifest.");
		return readPiManifest(custom, "system");
	}
	if (existsSync(SYSTEM_PI_MANIFEST)) return readPiManifest(SYSTEM_PI_MANIFEST, "system");
	const personal = personalPiManifest(stateDir);
	return existsSync(personal) ? readPiManifest(personal, "personal") : undefined;
}

/** This manifest selects executable code, so reject writable or redirected paths. */
export function readPiManifest(path: string, scope: HubPi["scope"]): HubPi {
	// The default system manifest must be root's. One named explicitly, or a
	// personal one, may also be this user's, and nobody else's.
	const owner = path === SYSTEM_PI_MANIFEST ? 0 : lstatSync(path).uid;
	if (owner !== 0 && owner !== process.getuid?.()) throw new Error("This Pi installation belongs to another user.");
	const check = (target: string): void => {
		if (!isAbsolute(target) || realpathSync(target) !== target) throw new Error("Pi installation paths must be absolute and cannot contain symlinks.");
		for (let current = target; ; current = dirname(current)) {
			const info = lstatSync(current);
			// /tmp may contain a private test/deployment tree protected by its sticky bit.
			const stickyRoot = info.isDirectory() && info.uid === 0 && Boolean(info.mode & 0o1000);
			if (info.uid !== owner && info.uid !== 0) throw new Error(`${current} belongs to another user, so this Pi installation is not trusted.`);
			if (info.mode & 0o022 && !stickyRoot) throw new Error(`${current} is writable by other users, so this Pi installation is not trusted.`);
			if (dirname(current) === current) break;
		}
	};
	check(path);
	const raw = JSON.parse(readFileSync(path, "utf8")) as HubPi;
	if (typeof raw.version !== "string" || !/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(raw.version)) throw new Error("Invalid Pi version in its installation manifest.");
	for (const target of [raw.node, raw.launcher, raw.packageRoot]) {
		if (typeof target !== "string") throw new Error("Invalid Pi installation manifest.");
		check(target);
	}
	const pkg = JSON.parse(readFileSync(join(raw.packageRoot, "package.json"), "utf8"));
	if (pkg.name !== "@earendil-works/pi-coding-agent" || pkg.version !== raw.version) throw new Error("The Pi package does not match its manifest.");
	return { version: raw.version, node: raw.node, launcher: raw.launcher, packageRoot: raw.packageRoot, scope };
}
