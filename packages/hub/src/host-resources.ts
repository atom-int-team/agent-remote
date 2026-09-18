import { totalmem } from "node:os";
import type { HostConfig } from "./config.js";

/**
 * Below this, the hub's machine is small enough that one careless command
 * decides whether the phone still has a hub. Above it, the warning is noise and
 * costs every session tokens, so it is not sent.
 */
const SMALL_HOST_BYTES = 4 * 1024 * 1024 * 1024;

/**
 * What an agent on the hub cannot see and keeps rediscovering the hard way.
 *
 * A session running with `runner = "local"` shares one machine with the hub
 * process, every other person's session on a multi-user VPS, and any child it
 * starts. The instinct it corrects is the ordinary developer one — build it,
 * see if it works, retry when it dies — which on a 1 GB VPS with no swap ends
 * as SIGKILL. Worse, systemd's default OOMPolicy stops the whole unit when any
 * process in its cgroup is OOM-killed, so a child's build can restart the hub
 * and drop every live session with it (deploy/vps/agent-remote@.service sets
 * `continue` for exactly this reason).
 */
export function hostResourcesPrompt(config: HostConfig, totalBytes: number = totalmem()): string {
	if (config.runner !== "local" || totalBytes >= SMALL_HOST_BYTES) return "";
	const gb = (totalBytes / 1024 ** 3).toFixed(1).replace(/\.0$/, "");
	return [
		`This hub runs on a machine with ${gb} GB of RAM, shared by the hub process, every other session and anything you start.`,
		"Do not build, compile or install software on it — npm ci, npm run build, tsc, vite, cargo, large pip installs —",
		"and check free -m before starting anything large.",
		'A kernel OOM kill (exit 137, "Killed") is not a flake: the same command retried unchanged fails the same way,',
		"and it can take the hub and every other session down with it.",
		"Heavy work belongs where there is memory: start a session on a cluster host, or run it there over ssh.",
		"If a task genuinely needs a build, say so and name the machine for it rather than attempting it here.",
	].join(" ");
}
