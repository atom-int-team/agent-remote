/**
 * Web Push — the `phone` sink, delivered to a device rather than a URL.
 *
 * This is phase 3 of docs/notifications.md, and it is deliberately the *only*
 * file that knows what a push service is. `notify.ts` owns policy and calls
 * `send()`; nothing above it learns that RFC 8291 exists. That split is the
 * same one the `Sink` union was written for: `phone` and `webhook` have been
 * separate names since phase 1 precisely so that this day needed no migration
 * of stored watch records.
 *
 * Three specifications meet here, and it is worth knowing which does what,
 * because their failure modes are not alike:
 *
 *   RFC 8291  payload encryption. End-to-end: the push service relays bytes it
 *             cannot read. **This is the dangerous one.** Get the key
 *             derivation wrong and the push service still answers `201
 *             Created` — it has no way to tell — and the device silently drops
 *             the message when it cannot decrypt. A wrong implementation looks
 *             exactly like a working one from the server's side, which is the
 *             same shape as the silent-failure risk docs/notifications.md
 *             flags for watches.
 *   RFC 8292  VAPID. Identifies this hub to Apple/Google with an ES256 JWT.
 *             Fails loudly — 401/403 with a readable body.
 *   RFC 8188  the aes128gcm content encoding that frames the record.
 *
 * Because RFC 8291 fails silently and closed, `test/push.mjs` checks this
 * implementation against the published test vector in RFC 8291 §5 rather than
 * against itself. A round-trip test would only prove the code agrees with its
 * own mistakes.
 *
 * No dependency. Node has ECDH, HKDF, AES-128-GCM and raw-format ES256 signing
 * natively, and the hub runs on three dependencies; adding a tree to reach
 * primitives already in the runtime would be a poor trade. The reason that is
 * safe to say here — and would not have been without it — is the test vector.
 */

import { createCipheriv, createECDH, createPrivateKey, createPublicKey, hkdfSync, randomBytes, sign as signRaw } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { bearerFromHeader, tokenMatches } from "./auth.js";
import type { Route } from "./http.js";

/** Exactly what `PushSubscription.toJSON()` produces in the browser. */
export interface PushSubscription {
	endpoint: string;
	keys: { p256dh: string; auth: string };
}

/** A P-256 pair in the raw form both the browser and the wire want. */
export interface VapidKeys {
	/** Uncompressed point, 65 bytes — what the client passes as applicationServerKey. */
	publicKey: string;
	/** Scalar, 32 bytes. */
	privateKey: string;
	/** `mailto:` or `https:`, per RFC 8292 §2.1. Push services reject a bare string. */
	subject: string;
}

const b64 = (buf: Buffer | ArrayBuffer): string => (Buffer.isBuffer(buf) ? buf : Buffer.from(new Uint8Array(buf))).toString("base64url");
const unb64 = (s: string): Buffer => Buffer.from(s, "base64url");

/** RFC 8188 §2: one record, so the padding delimiter is 0x02 and there is no padding. */
const LAST_RECORD = 0x02;
/** RFC 8188 record size. 4096 is what every push service accepts. */
const RECORD_SIZE = 4096;
/**
 * A push service may refuse anything larger, and Apple is the strictest.
 * 3993 = 4096 − 16 (tag) − 86 (header) − 1 (delimiter); staying under it is
 * why `notify.ts` caps a body at 400 characters long before we get here.
 */
export const MAX_PAYLOAD = 3993;

/** Rebuild a signing key from raw scalar + point, which is how VAPID keys are stored. */
function privateKeyFromRaw(privateKey: Buffer, publicKey: Buffer) {
	// The uncompressed point is 0x04 || X || Y, so X and Y are fixed 32-byte slices.
	return createPrivateKey({
		key: { kty: "EC", crv: "P-256", d: b64(privateKey), x: b64(publicKey.subarray(1, 33)), y: b64(publicKey.subarray(33, 65)) },
		format: "jwk",
	});
}

/**
 * Encrypt one payload for one subscription (RFC 8291 §3).
 *
 * `salt` and `serverKeys` are injectable for one reason only: the RFC 8291 §5
 * test vector fixes both, and a test that cannot fix them cannot check this
 * against anything but itself. Production callers pass neither.
 */
export function encryptPayload(
	payload: string,
	subscription: Pick<PushSubscription, "keys">,
	options: { salt?: Buffer; serverPrivateKey?: Buffer } = {},
): Buffer {
	const uaPublic = unb64(subscription.keys.p256dh);
	const authSecret = unb64(subscription.keys.auth);
	if (uaPublic.length !== 65 || uaPublic[0] !== 0x04) throw new Error("subscription p256dh is not an uncompressed P-256 point");
	if (authSecret.length !== 16) throw new Error("subscription auth secret must be 16 bytes");

	// An ephemeral pair per message: RFC 8291 §3.1 requires it, and reusing one
	// would let two messages to the same device share a key stream.
	const ecdh = createECDH("prime256v1");
	if (options.serverPrivateKey) ecdh.setPrivateKey(options.serverPrivateKey);
	else ecdh.generateKeys();
	const asPublic = ecdh.getPublicKey();
	const sharedSecret = ecdh.computeSecret(uaPublic);

	// RFC 8291 §3.3. The auth secret is the HKDF *salt* here and the ECDH output
	// is the IKM — the one place in this file where those two roles are not in
	// the order the later calls use them, and the easiest thing to get backwards.
	const keyInfo = Buffer.concat([Buffer.from("WebPush: info\0", "utf8"), uaPublic, asPublic]);
	const ikm = Buffer.from(hkdfSync("sha256", sharedSecret, authSecret, keyInfo, 32));

	const salt = options.salt ?? randomBytes(16);
	const cek = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0", "utf8"), 16));
	const nonce = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\0", "utf8"), 12));

	const plaintext = Buffer.concat([Buffer.from(payload, "utf8"), Buffer.from([LAST_RECORD])]);
	if (plaintext.length > MAX_PAYLOAD) throw new Error(`push payload is ${plaintext.length} bytes, over the ${MAX_PAYLOAD} the smallest push service accepts`);

	const cipher = createCipheriv("aes-128-gcm", cek, nonce);
	const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);

	// RFC 8188 §2.1: salt(16) | rs(4) | idlen(1) | keyid(idlen) | ciphertext.
	// For Web Push the key id is the server's ephemeral public key, so the
	// receiver can complete the same ECDH without a side channel.
	const header = Buffer.alloc(21);
	salt.copy(header, 0);
	header.writeUInt32BE(RECORD_SIZE, 16);
	header.writeUInt8(asPublic.length, 20);
	return Buffer.concat([header, asPublic, ciphertext]);
}

/**
 * The `Authorization` header for one request (RFC 8292 §3).
 *
 * `aud` is the push service's origin and nothing else — not the endpoint path.
 * Getting that wrong is a 401 from FCM and a particularly terse 403 from Apple.
 */
export function vapidAuthorization(endpoint: string, keys: VapidKeys, now: number = Date.now()): string {
	const audience = new URL(endpoint).origin;
	const header = b64(Buffer.from(JSON.stringify({ typ: "JWT", alg: "ES256" }), "utf8"));
	// 12 hours. The ceiling is 24 (RFC 8292 §2), and a token minted per request
	// need not sit near it.
	const claims = b64(Buffer.from(JSON.stringify({ aud: audience, exp: Math.floor(now / 1000) + 12 * 3600, sub: keys.subject }), "utf8"));
	const signingInput = Buffer.from(`${header}.${claims}`, "utf8");

	// ES256 wants the raw r||s pair. Node signs ECDSA as DER unless told
	// otherwise, and a DER signature here is a 401 that reads like a bad key.
	const signature = signRaw("sha256", signingInput, {
		key: privateKeyFromRaw(unb64(keys.privateKey), unb64(keys.publicKey)),
		dsaEncoding: "ieee-p1363",
	});

	return `vapid t=${header}.${claims}.${b64(signature)}, k=${keys.publicKey}`;
}

/** Generate and persist a VAPID pair. Stable for the life of the hub — see `PushStore`. */
export function generateVapidKeys(subject: string): VapidKeys {
	const ecdh = createECDH("prime256v1");
	ecdh.generateKeys();
	return { publicKey: b64(ecdh.getPublicKey()), privateKey: b64(ecdh.getPrivateKey()), subject };
}

/** Reject a subscription whose keys cannot work, at subscribe time rather than at 3am. */
export function validSubscription(value: unknown): value is PushSubscription {
	const sub = value as PushSubscription | undefined;
	if (!sub || typeof sub.endpoint !== "string" || !sub.keys) return false;
	let url: URL;
	try {
		url = new URL(sub.endpoint);
	} catch {
		return false;
	}
	// A push endpoint is always https, and accepting anything else would make
	// this an outbound request the caller chooses the scheme of.
	if (url.protocol !== "https:") return false;
	if (typeof sub.keys.p256dh !== "string" || typeof sub.keys.auth !== "string") return false;
	try {
		const point = unb64(sub.keys.p256dh);
		// Verifying the point is on the curve, not just the right length: an
		// off-curve key would otherwise fail later inside computeSecret, at
		// delivery time, where the only symptom is a notification that never came.
		createPublicKey({ key: { kty: "EC", crv: "P-256", x: b64(point.subarray(1, 33)), y: b64(point.subarray(33, 65)) }, format: "jwk" });
		return point.length === 65 && point[0] === 0x04 && unb64(sub.keys.auth).length === 16;
	} catch {
		return false;
	}
}

export interface PushStoreOptions {
	stateDir: string;
	subject: string;
	log: (msg: string) => void;
	/** Injectable so tests never reach a real push service. */
	fetchImpl?: typeof fetch;
	now?: () => number;
}

/**
 * The devices to push to, and the identity we push as.
 *
 * Subscriptions are pruned on 404/410 because a push endpoint dies quietly —
 * an app deleted, a browser's site data cleared, iOS reinstalled — and a store
 * that keeps them forever slowly becomes a list of addresses nobody is at,
 * which is indistinguishable from a working store until the day you need one.
 */
export class PushStore {
	private readonly dir: string;
	private readonly log: (msg: string) => void;
	private readonly fetchImpl: typeof fetch;
	private readonly now: () => number;
	private subscriptions = new Map<string, PushSubscription>();
	private keys: VapidKeys;

	constructor(opts: PushStoreOptions) {
		this.dir = join(opts.stateDir, "push");
		this.log = opts.log;
		this.fetchImpl = opts.fetchImpl ?? fetch;
		this.now = opts.now ?? Date.now;
		mkdirSync(this.dir, { recursive: true, mode: 0o700 });

		const keyPath = join(this.dir, "vapid.json");
		if (existsSync(keyPath)) {
			this.keys = { ...(JSON.parse(readFileSync(keyPath, "utf8")) as VapidKeys), subject: opts.subject };
		} else {
			// Generated once and never rotated: every stored subscription is bound
			// to this public key, so a new pair silently invalidates every paired
			// device. Same reasoning as the auth token in auth.ts, and the same 0600.
			this.keys = generateVapidKeys(opts.subject);
			writeFileSync(keyPath, JSON.stringify({ publicKey: this.keys.publicKey, privateKey: this.keys.privateKey }, null, 2), { mode: 0o600 });
			this.log("[push] generated a VAPID key pair");
		}

		const subPath = join(this.dir, "subscriptions.json");
		if (existsSync(subPath)) {
			try {
				this.subscriptions = new Map(JSON.parse(readFileSync(subPath, "utf8")) as [string, PushSubscription][]);
			} catch (err) {
				this.log(`[push] could not read stored subscriptions: ${(err as Error).message}`);
			}
		}
	}

	get publicKey(): string {
		return this.keys.publicKey;
	}

	/** Whether a device could actually be reached. The predicate `watches.ts` needs. */
	get subscribed(): boolean {
		return this.subscriptions.size > 0;
	}

	get count(): number {
		return this.subscriptions.size;
	}

	private save(): void {
		const path = join(this.dir, "subscriptions.json");
		writeFileSync(`${path}.tmp`, JSON.stringify([...this.subscriptions]), { mode: 0o600 });
		renameSync(`${path}.tmp`, path);
	}

	/** Idempotent: re-subscribing the same device replaces its keys rather than doubling it. */
	add(subscription: PushSubscription): void {
		this.subscriptions.set(subscription.endpoint, subscription);
		this.save();
		this.log(`[push] device subscribed (${this.subscriptions.size} total)`);
	}

	remove(endpoint: string): boolean {
		const had = this.subscriptions.delete(endpoint);
		if (had) this.save();
		return had;
	}

	/**
	 * Deliver to every subscribed device.
	 *
	 * Never throws: a notification that cannot be delivered must not take down
	 * the supervisor tick or the message fan-out that produced it, which is the
	 * same contract `Notifier.deliver` keeps around the webhook.
	 */
	async send(payload: unknown): Promise<{ sent: number; failed: number }> {
		const body = JSON.stringify(payload);
		let sent = 0;
		let failed = 0;
		for (const [endpoint, subscription] of [...this.subscriptions]) {
			try {
				const encrypted = encryptPayload(body, subscription);
				const res = await this.fetchImpl(endpoint, {
					method: "POST",
					headers: {
						Authorization: vapidAuthorization(endpoint, this.keys, this.now()),
						"Content-Encoding": "aes128gcm",
						"Content-Type": "application/octet-stream",
						TTL: "86400",
						Urgency: "normal",
					},
					body: encrypted,
				});
				if (res.status === 404 || res.status === 410) {
					// The canonical "this device is gone" pair. Prune rather than
					// retry: nothing about it will start working again.
					this.subscriptions.delete(endpoint);
					this.save();
					this.log(`[push] dropped an expired subscription (HTTP ${res.status}); ${this.subscriptions.size} left`);
					failed++;
				} else if (!res.ok) {
					failed++;
					this.log(`[push] HTTP ${res.status} from ${new URL(endpoint).host}: ${(await res.text().catch(() => "")).slice(0, 200)}`);
				} else {
					sent++;
				}
			} catch (err) {
				failed++;
				this.log(`[push] delivery failed: ${(err as Error).message}`);
			}
		}
		return { sent, failed };
	}
}

// ── the HTTP surface ────────────────────────────────────────────────────────

/**
 * `GET /push/key`, `POST /push/subscribe`, `POST /push/unsubscribe`.
 *
 * Authorised with the pairing token, like `/file`: a device that can drive an
 * agent can also ask to be told when one finishes. The VAPID public key is not
 * a secret — it goes to Apple and Google in every request — but it is served
 * behind the token anyway, so an unauthenticated caller cannot even learn that
 * this hub speaks push.
 *
 * These are the first non-GET routes in the hub, which is why `http.ts` now
 * runs its route table before the method check rather than after it.
 */
export function createPushRoute(opts: { store?: PushStore; token: string; log: (msg: string) => void }): Route {
	const json = (res: ServerResponse, status: number, payload: unknown): void => {
		const body = JSON.stringify(payload);
		res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(body), "cache-control": "no-store" });
		res.end(body);
	};

	/** Bounded, because this is the one route that accepts a body from the network. */
	const readBody = async (req: IncomingMessage): Promise<unknown> => {
		const chunks: Buffer[] = [];
		let size = 0;
		for await (const chunk of req) {
			size += (chunk as Buffer).length;
			if (size > 4096) throw new Error("body too large");
			chunks.push(chunk as Buffer);
		}
		return JSON.parse(Buffer.concat(chunks).toString("utf8"));
	};

	return (req, res, url) => {
		if (!url.pathname.startsWith("/push/")) return false;

		if (!tokenMatches(opts.token, bearerFromHeader(req.headers.authorization))) {
			json(res, 401, { error: "unauthorised" });
			return true;
		}

		if (!opts.store) {
			json(res, 503, { error: "Notifications are disabled on this hub. Enable notify.enabled and notify.web_push in the hub configuration." });
			return true;
		}
		const store = opts.store;

		if (url.pathname === "/push/key" && req.method === "GET") {
			json(res, 200, { publicKey: store.publicKey, devices: store.count });
			return true;
		}

		if (url.pathname === "/push/subscribe" && req.method === "POST") {
			void readBody(req)
				.then((body) => {
					if (!validSubscription(body)) {
						// Refused here rather than at 3am: a malformed key would
						// otherwise fail inside the ECDH at delivery time, where the
						// only symptom is a notification that never arrived.
						json(res, 400, { error: "not a usable push subscription" });
						return;
					}
					store.add(body);
					json(res, 200, { ok: true, devices: store.count });
				})
				.catch((err: Error) => json(res, 400, { error: err.message }));
			return true;
		}

		if (url.pathname === "/push/unsubscribe" && req.method === "POST") {
			void readBody(req)
				.then((body) => {
					const endpoint = (body as { endpoint?: unknown } | null)?.endpoint;
					if (typeof endpoint !== "string") {
						json(res, 400, { error: "endpoint is required" });
						return;
					}
					json(res, 200, { ok: true, removed: store.remove(endpoint), devices: store.count });
				})
				.catch((err: Error) => json(res, 400, { error: err.message }));
			return true;
		}

		json(res, 404, { error: "no such push route" });
		return true;
	};
}
