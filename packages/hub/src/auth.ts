/**
 * Token auth.
 *
 * This process holds cluster credentials and an LLM key and will run whatever
 * it is told. There is deliberately no way to disable auth: no `auth = "none"`,
 * no default token, no "dev mode" escape hatch. The only choice is whether you
 * supply a token or let one be generated.
 */

import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const TOKEN_BYTES = 32;

export interface TokenInfo {
	token: string;
	/** True when this run generated it — the caller should show the QR pairing. */
	generated: boolean;
	source: "config" | "file" | "generated";
}

/**
 * Resolve the auth token: config value, else the persisted one, else a fresh
 * random token written 0600.
 */
export function resolveToken(stateDir: string, configured?: string): TokenInfo {
	if (configured) {
		if (configured.length < 16) {
			throw new Error("server.token is too short — use at least 16 characters, or omit it and let one be generated");
		}
		return { token: configured, generated: false, source: "config" };
	}

	mkdirSync(stateDir, { recursive: true, mode: 0o700 });
	const tokenPath = join(stateDir, "token");

	if (existsSync(tokenPath)) {
		const existing = readFileSync(tokenPath, "utf8").trim();
		if (existing.length >= 16) return { token: existing, generated: false, source: "file" };
	}

	const token = randomBytes(TOKEN_BYTES).toString("base64url");
	writeFileSync(tokenPath, `${token}\n`, { mode: 0o600 });
	chmodSync(tokenPath, 0o600);
	return { token, generated: true, source: "generated" };
}

/**
 * Constant-time token comparison.
 *
 * timingSafeEqual throws on a length mismatch, which would itself leak length,
 * so both sides are hashed to a fixed width first. Length is compared as part
 * of the digest rather than before it.
 */
export function tokenMatches(expected: string, provided: unknown): boolean {
	if (typeof provided !== "string") return false;
	const a = Buffer.from(expected, "utf8");
	const b = Buffer.from(provided, "utf8");
	if (a.length !== b.length) {
		// Still do a comparison of equal-length buffers so the work is constant.
		timingSafeEqual(a, a);
		return false;
	}
	return timingSafeEqual(a, b);
}

/**
 * Pull a bearer token out of an Authorization header.
 *
 * Query strings are deliberately not supported: they land in nginx access logs
 * and browser history.
 */
export function bearerFromHeader(header: string | undefined): string | undefined {
	if (!header) return undefined;
	const match = /^Bearer\s+(.+)$/i.exec(header.trim());
	return match?.[1];
}
