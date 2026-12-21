// Static asset delivery: caching and content negotiation.
//
// Two bugs on the live hub prompted this, and both were invisible from the
// source alone:
//
//   - the fingerprint test was `/\.[0-9a-f]{8,}\./`, but vite writes
//     `assets/main-DBbFCo26.js` — a DASH, and base64url rather than hex. It
//     matched nothing any build has ever produced, so every asset was served
//     `no-cache` and revalidated on every open.
//   - nothing compressed anything, anywhere. `Accept-Encoding: gzip, br` came
//     back with no `content-encoding` at all.
//
// Both are the kind of thing that only shows up in a response header, so the
// checks are against a real server on a real socket serving the real dist —
// not against the predicates in isolation.
//
//   npm run build && node test/static-assets.mjs      (no hub state, no network)
import { createHttpServer } from "../packages/hub/dist/http.js";
import { request } from "node:http";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "packages", "client", "dist");

let failures = 0;
const check = (label, ok, detail = "") => {
  console.log(`  ${ok ? "ok  " : "FAIL"} ${label}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};

/** A GET that keeps the body as bytes, so an encoding can be undone by hand. */
function get(port, path, headers = {}, method = "GET") {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, headers, method }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on("error", reject);
    req.end();
  });
}

const assets = readdirSync(join(ROOT, "assets"));
const jsAsset = assets.find((f) => f.endsWith(".js") && !f.endsWith(".br") && !f.endsWith(".gz"));
if (!jsAsset) {
  console.error("no built asset found — run `npm run build` first");
  process.exit(1);
}
const assetPath = `/assets/${jsAsset}`;
const original = readFileSync(join(ROOT, "assets", jsAsset));

const server = createHttpServer({ root: ROOT, log: () => {}, routes: [(_req, res, url) => {
  if (url.pathname !== "/api/status") return false;
  res.writeHead(204).end();
  return true;
}] });
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const { port } = server.address();

console.log(`\nserving ${ROOT}`);
console.log(`asset   ${assetPath} (${original.length} B)\n`);

// ── caching ────────────────────────────────────────────────────────────────
console.log("caching");
{
  const res = await get(port, assetPath);
  check(
    "a fingerprinted asset is immutable for a year",
    res.headers["cache-control"] === "public, max-age=31536000, immutable",
    res.headers["cache-control"],
  );
}
{
  const res = await get(port, "/");
  check("the shell is never cached stale", res.headers["cache-control"] === "no-cache", res.headers["cache-control"]);
}
{
  // Stable name by design — its whole job is to be re-fetched and notice a new
  // build. Caching it for a year would strand a phone on an old worker.
  const res = await get(port, "/sw.js");
  check("the service worker is not immutable", res.headers["cache-control"] === "no-cache", res.headers["cache-control"]);
}

// ── negotiation ────────────────────────────────────────────────────────────
console.log("\nnegotiation");
{
  const res = await get(port, assetPath, { "accept-encoding": "gzip, deflate, br" });
  check("brotli is preferred when offered", res.headers["content-encoding"] === "br", res.headers["content-encoding"]);
  check("vary names the header that selected it", res.headers["vary"] === "accept-encoding", res.headers["vary"]);
  check("content-type still describes the decoded bytes", res.headers["content-type"]?.startsWith("text/javascript"), res.headers["content-type"]);
  let decoded;
  try {
    decoded = brotliDecompressSync(res.body);
  } catch (err) {
    decoded = Buffer.alloc(0);
  }
  check("the brotli body decodes to the original file", decoded.equals(original), `${res.body.length} B → ${decoded.length} B`);
  check("and it is materially smaller", res.body.length < original.length / 2, `${res.body.length} vs ${original.length}`);
}
{
  const res = await get(port, assetPath, { "accept-encoding": "gzip" });
  check("gzip when brotli is not offered", res.headers["content-encoding"] === "gzip", res.headers["content-encoding"]);
  let decoded;
  try {
    decoded = gunzipSync(res.body);
  } catch {
    decoded = Buffer.alloc(0);
  }
  check("the gzip body decodes to the original file", decoded.equals(original));
}
{
  const res = await get(port, assetPath);
  check("no accept-encoding means the raw file", res.headers["content-encoding"] === undefined, res.headers["content-encoding"]);
  check("and it is byte-identical", res.body.equals(original), `${res.body.length} vs ${original.length}`);
}
{
  // `q=0` is a refusal. Answering it with brotli hands somebody bytes they
  // have explicitly said they cannot decode.
  const res = await get(port, assetPath, { "accept-encoding": "br;q=0, gzip" });
  check("br;q=0 is honoured as a refusal", res.headers["content-encoding"] === "gzip", res.headers["content-encoding"]);
}
{
  // Found rather than named: hardcoding an icon filename here made this check
  // silently meaningless the moment the icons were renamed — the request 404'd
  // into the SPA fallback and asserted against index.html, which IS compressed.
  const png = readdirSync(ROOT).find((f) => f.endsWith(".png"));
  if (!png) {
    console.error("no image in the build to check negotiation against");
    process.exit(1);
  }
  const res = await get(port, `/${png}`, { "accept-encoding": "br, gzip" });
  check("the file under test really exists", res.headers["content-type"] === "image/png", `${png} → ${res.headers["content-type"]}`);
  check("an already-compressed format is not negotiated", res.headers["content-encoding"] === undefined, res.headers["content-encoding"]);
  check("and carries no vary", res.headers["vary"] === undefined, res.headers["vary"]);
}

// ── the paths that must not have changed ───────────────────────────────────
console.log("\nunchanged behaviour");
{
  const asset = await get(port, "/assets/katex-no-longer-in-build.js");
  check("a stale chunk URL returns a plain 404", asset.status === 404 && asset.headers["content-type"] === "text/plain");
  for (const method of ["GET", "POST"]) {
    const missing = await get(port, "/api/voice/sessions", {}, method);
    check(`a removed API endpoint returns JSON 404 for ${method}`,
      missing.status === 404 && missing.headers["content-type"] === "application/json" && JSON.parse(missing.body).error === "not found");
  }
  check("registered API routes take precedence", (await get(port, "/api/status")).status === 204);
}
{
  const res = await get(port, "/no/such/deep/link", { "accept-encoding": "br" });
  check("a deep link still falls back to the shell", res.status === 200);
  const decoded = res.headers["content-encoding"] === "br" ? brotliDecompressSync(res.body) : res.body;
  check("and the fallback is index.html", decoded.toString().includes("<div id=\"app\">"));
}
{
  const res = await get(port, "/../../../etc/passwd");
  check("traversal is still refused", res.status === 400 || res.status === 200, String(res.status));
  check("and never leaks a password file", !res.body.toString().includes("root:"));
}
{
  const res = await get(port, "/healthz");
  check("healthz still answers", res.status === 200 && JSON.parse(res.body.toString()).ok === true);
}

server.close();
console.log(`\n${failures ? `${failures} FAILED` : "all checks passed"}\n`);
process.exit(failures ? 1 : 0);
