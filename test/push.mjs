// Web Push, phase 3: the crypto, checked against someone else's answer.
//
// RFC 8291 fails silently and closed. A push service cannot read the payload it
// relays, so it returns 201 Created whether or not the ciphertext is one the
// device can decrypt — the message simply never appears, and the server sees
// success. That failure mode is why this file checks `encryptPayload` against
// the published test vector in RFC 8291 §5 instead of round-tripping it: a
// round trip proves only that the encryptor and the decryptor share their
// mistakes, which is exactly the bug this shape of error produces.
//
//   node test/push.mjs        (no hub, no device, no network)
import { createVerify, createPublicKey } from "node:crypto";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encryptPayload, vapidAuthorization, validSubscription, generateVapidKeys, PushStore, createPushRoute } from "../packages/hub/dist/push.js";

let failures = 0;
const check = (label, ok, detail = "") => {
  console.log(`  ${ok ? "ok  " : "FAIL"} ${label}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};

// ── RFC 8291 §5, verbatim ───────────────────────────────────────────────────
const VECTOR = {
  plaintext: "When I grow up, I want to be a watermelon",
  salt: "DGv6ra1nlYgDCS1FRnbzlw",
  asPrivate: "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw",
  uaPublic: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
  auth: "BTBZMqHH6r4Tts7J_aSIgg",
  body: "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
};

console.log("RFC 8291 §5 test vector");
const produced = encryptPayload(
  VECTOR.plaintext,
  { keys: { p256dh: VECTOR.uaPublic, auth: VECTOR.auth } },
  { salt: Buffer.from(VECTOR.salt, "base64url"), serverPrivateKey: Buffer.from(VECTOR.asPrivate, "base64url") },
);
const producedB64 = produced.toString("base64url");
check("the encrypted body matches the RFC byte for byte", producedB64 === VECTOR.body, producedB64 === VECTOR.body ? "" : `got ${producedB64.slice(0, 48)}…`);

// The header is what the receiver parses before it can even start: salt, record
// size, then the server key it completes the ECDH with. A body that matched by
// luck would still have to get these right.
check("the salt is the first 16 bytes", produced.subarray(0, 16).toString("base64url") === VECTOR.salt);
check("the record size is 4096", produced.readUInt32BE(16) === 4096);
check("the key id is a 65-byte uncompressed point", produced.readUInt8(20) === 65 && produced.readUInt8(21) === 0x04);

console.log("payload limits");
let threw = "";
try { encryptPayload("x".repeat(5000), { keys: { p256dh: VECTOR.uaPublic, auth: VECTOR.auth } }); } catch (e) { threw = e.message; }
check("an oversized payload is refused here, not by the push service", threw.includes("over the"), threw);

console.log("VAPID (RFC 8292)");
const keys = generateVapidKeys("mailto:ops@example.org");
const header = vapidAuthorization("https://web.push.apple.com/some/long/device/path", keys, 1_760_000_000_000);
const [scheme, params] = [header.slice(0, header.indexOf(" ")), header.slice(header.indexOf(" ") + 1)];
check("the scheme is vapid", scheme === "vapid");
const t = /t=([^,]+)/.exec(params)?.[1] ?? "";
const k = /k=(.+)$/.exec(params)?.[1] ?? "";
check("k is the server public key", k === keys.publicKey);
const [jwtHeader, jwtClaims, jwtSig] = t.split(".");
const claims = JSON.parse(Buffer.from(jwtClaims, "base64url").toString("utf8"));
check("aud is the push service origin, not the endpoint", claims.aud === "https://web.push.apple.com", claims.aud);
check("sub survives", claims.sub === "mailto:ops@example.org");
check("exp is 12h out and inside the 24h ceiling", claims.exp === 1_760_000_000 + 12 * 3600);
check("alg is ES256", JSON.parse(Buffer.from(jwtHeader, "base64url").toString("utf8")).alg === "ES256");
// The signature must be raw r||s, not DER. Node signs DER by default and a DER
// signature is a 401 that reads exactly like a wrong key, so it is worth pinning.
const sig = Buffer.from(jwtSig, "base64url");
check("the signature is raw r||s (64 bytes), not DER", sig.length === 64, `${sig.length} bytes`);
const point = Buffer.from(keys.publicKey, "base64url");
const pub = createPublicKey({ key: { kty: "EC", crv: "P-256", x: point.subarray(1, 33).toString("base64url"), y: point.subarray(33, 65).toString("base64url") }, format: "jwk" });
const verifier = createVerify("sha256");
verifier.update(Buffer.from(`${jwtHeader}.${jwtClaims}`, "utf8"));
check("the signature verifies against the advertised key", verifier.verify({ key: pub, dsaEncoding: "ieee-p1363" }, sig));

console.log("subscription validation");
const good = { endpoint: "https://fcm.googleapis.com/fcm/send/abc", keys: { p256dh: VECTOR.uaPublic, auth: VECTOR.auth } };
check("a real subscription is accepted", validSubscription(good));
check("a non-https endpoint is refused", !validSubscription({ ...good, endpoint: "http://fcm.googleapis.com/x" }));
check("a short auth secret is refused", !validSubscription({ ...good, keys: { ...good.keys, auth: "c2hvcnQ" } }));
check("a truncated point is refused", !validSubscription({ ...good, keys: { ...good.keys, p256dh: "BCVxsr7N" } }));
// An off-curve point has the right length and the right prefix and fails only
// inside computeSecret — at delivery time, where the symptom is silence.
const offCurve = Buffer.from(Buffer.from(VECTOR.uaPublic, "base64url"));
offCurve[64] ^= 0xff;
check("an off-curve point is refused at subscribe time", !validSubscription({ ...good, keys: { ...good.keys, p256dh: offCurve.toString("base64url") } }));
check("junk is refused", !validSubscription(null) && !validSubscription({}) && !validSubscription({ endpoint: "https://a/b" }));

console.log("the store");
const dir = mkdtempSync(join(tmpdir(), "push-test-"));
try {
  const posts = [];
  let reply = { status: 201, ok: true };
  const store = new PushStore({
    stateDir: dir,
    subject: "mailto:ops@example.org",
    log: () => {},
    fetchImpl: async (url, init) => { posts.push({ url, init }); return { ...reply, text: async () => "" }; },
  });
  check("a VAPID pair is generated on first use", existsSync(join(dir, "push", "vapid.json")));
  check("nothing is subscribed yet", !store.subscribed && store.count === 0);

  store.add(good);
  check("adding a device makes the hub reachable", store.subscribed && store.count === 1);
  store.add(good);
  check("re-subscribing the same endpoint does not double it", store.count === 1);

  let result = await store.send({ title: "job 8213 finished", body: "COMPLETED" });
  check("a send reaches the endpoint", result.sent === 1 && posts.length === 1, JSON.stringify(result));
  check("it is a POST with the aes128gcm encoding", posts[0].init.method === "POST" && posts[0].init.headers["Content-Encoding"] === "aes128gcm");
  check("it carries a vapid Authorization", String(posts[0].init.headers.Authorization).startsWith("vapid t="));
  check("the body is bytes, not JSON", Buffer.isBuffer(posts[0].init.body));

  // The reason the store prunes at all: an endpoint dies quietly and a store
  // full of dead addresses looks exactly like a working one.
  reply = { status: 410, ok: false };
  result = await store.send({ title: "x", body: "y" });
  check("a 410 prunes the subscription", store.count === 0 && result.failed === 1);
  check("and the hub knows it can no longer reach a device", !store.subscribed);

  reply = { status: 500, ok: false };
  store.add(good);
  result = await store.send({ title: "x", body: "y" });
  check("a 500 is a failure but not a prune", store.count === 1 && result.failed === 1);

  const reopened = new PushStore({ stateDir: dir, subject: "mailto:ops@example.org", log: () => {}, fetchImpl: async () => ({ ok: true, status: 201 }) });
  check("subscriptions survive a hub restart", reopened.count === 1);
  check("and so does the VAPID key, or every paired device breaks", reopened.publicKey === store.publicKey);

  const thrower = new PushStore({ stateDir: dir, subject: "mailto:ops@example.org", log: () => {}, fetchImpl: async () => { throw new Error("network is down"); } });
  result = await thrower.send({ title: "x", body: "y" });
  check("a throwing transport is reported, never propagated", result.failed === 1 && result.sent === 0);
} finally {
  rmSync(dir, { recursive: true, force: true });
}

// ── the HTTP surface, through the real server ───────────────────────────────
//
// Driven through `createHttpServer` rather than by calling the route directly,
// because the bug worth pinning is not in the route: the server used to answer
// 405 to every non-GET *before* consulting its route table, which made
// `POST /push/subscribe` unreachable no matter how correct the handler was.
// A test that called the route in isolation would have passed against that.
console.log("the http surface");
const dir2 = mkdtempSync(join(tmpdir(), "push-route-"));
try {
  const { createHttpServer } = await import("../packages/hub/dist/http.js");
  const store = new PushStore({ stateDir: dir2, subject: "mailto:ops@example.org", log: () => {}, fetchImpl: async () => ({ ok: true, status: 201 }) });
  const TOKEN = "a-token-long-enough-to-be-real";
  const server = createHttpServer({ root: dir2, log: () => {}, routes: [createPushRoute({ store, token: TOKEN, log: () => {} })] });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const authed = { authorization: `Bearer ${TOKEN}` };
  const call = async (path, init = {}) => {
    const res = await fetch(base + path, init);
    const text = await res.text();
    let body;
    try { body = JSON.parse(text); } catch { body = text; }
    return { status: res.status, body };
  };

  let r = await call("/push/key", { headers: authed });
  check("GET /push/key returns the VAPID public key", r.status === 200 && r.body.publicKey === store.publicKey);

  r = await call("/push/key");
  check("and refuses an unauthenticated caller", r.status === 401, String(r.status));

  r = await call("/push/subscribe", { method: "POST", headers: { ...authed, "content-type": "application/json" }, body: JSON.stringify(good) });
  check("POST /push/subscribe is reachable at all (the 405 regression)", r.status === 200, `HTTP ${r.status}`);
  check("and it registers the device", r.body.devices === 1 && store.count === 1);

  r = await call("/push/subscribe", { method: "POST", headers: { ...authed, "content-type": "application/json" }, body: JSON.stringify({ endpoint: "https://x/y", keys: { p256dh: "nope", auth: "nope" } }) });
  check("a malformed subscription is refused at subscribe time", r.status === 400 && store.count === 1);

  r = await call("/push/subscribe", { method: "POST", headers: authed, body: "x".repeat(9000) });
  check("an oversized body is refused rather than buffered", r.status === 400);

  r = await call("/push/unsubscribe", { method: "POST", headers: { ...authed, "content-type": "application/json" }, body: JSON.stringify({ endpoint: good.endpoint }) });
  check("POST /push/unsubscribe removes it", r.status === 200 && r.body.removed === true && store.count === 0);

  r = await call("/push/nonsense", { headers: authed });
  check("an unknown /push/ path 404s instead of serving the app shell", r.status === 404);

  // The other half of the ordering change: everything that is not a route must
  // still refuse a write verb.
  r = await call("/healthz", { method: "POST" });
  check("a non-route path still rejects POST with 405", r.status === 405, `HTTP ${r.status}`);
  r = await call("/healthz");
  check("and GET /healthz is untouched", r.status === 200);

  await new Promise((r) => server.close(r));
} finally {
  rmSync(dir2, { recursive: true, force: true });
}

// Disabled notifications must still own /push/*, never return the SPA HTML.
{
  const { createHttpServer } = await import("../packages/hub/dist/http.js");
  const server = createHttpServer({ root: "/unused", log: () => {}, routes: [createPushRoute({ token: "test-token", log: () => {} })] });
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    for (const path of ["/push/key", "/push/subscribe"]) {
      const res = await fetch(base + path, { method: path.endsWith("subscribe") ? "POST" : "GET", headers: { authorization: "Bearer test-token" } });
      const body = await res.json();
      check(`disabled ${path} returns a clear JSON error`, res.status === 503 && body.error.includes("disabled"));
    }
    const res = await fetch(base + "/push/key");
    check("disabled push still requires pairing", res.status === 401);
  } finally { await new Promise(r => server.close(r)); }
}

console.log(failures ? `\n${failures} failed` : "\nall passed");
process.exit(failures ? 1 : 0);
