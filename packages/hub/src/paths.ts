/**
 * Locating the repo's own non-JS assets (cluster/runner.py, the job template,
 * the built PWA) from wherever the hub happens to be executing.
 */

import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

let cachedRoot: string | undefined;

/** Walk up from this module until the marker files appear. */
export function repoRoot(): string {
	if (cachedRoot) return cachedRoot;
	let dir = dirname(fileURLToPath(import.meta.url));
	for (let i = 0; i < 8; i++) {
		if (existsSync(join(dir, "cluster", "runner.py")) && existsSync(join(dir, "packages"))) {
			cachedRoot = dir;
			return dir;
		}
		const parent = resolve(dir, "..");
		if (parent === dir) break;
		dir = parent;
	}
	throw new Error("cannot locate the agent-remote repo root (expected cluster/runner.py above the hub build)");
}

export const clusterAsset = (name: string): string => join(repoRoot(), "cluster", name);
export const clientDist = (): string => join(repoRoot(), "packages", "client", "dist");
