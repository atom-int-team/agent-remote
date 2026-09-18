// docs/files.md — the `/file` route, and the shell it builds for the far side.
//
// The route reads a file on a cluster and hands it to a phone, so the parts
// worth testing are the ones where being wrong is not an inconvenience:
//
//   - **A local host must never be served.** `[hosts.hub]` on the VPS runs the
//     agent as the hub's own user on the hub's own filesystem, where
//     ~/.agent-remote/token and tls/privkey.pem are ordinary readable files.
//     Every security argument for this route depends on the file living on
//     another machine, so the refusal is checked by runner type and not by path.
//   - **The machine comes from the session, never from the request.** A path
//     with no session, or with a session the hub has forgotten, resolves to
//     nothing rather than to a guess.
//   - **The path never becomes shell.** It is a string an agent wrote. The
//     script is run here through a real /bin/sh with genuinely hostile
//     filenames — `$(…)`, backticks, semicolons, quotes, newlines — and the
//     substitution must not happen and the file must still be read.
//   - **The route is reached before the SPA fallback.** An unmatched path is
//     answered with index.html, so a route ordered after it would return the app
//     shell with status 200 instead of a file, and the client would try to parse
//     HTML as a PNG.
//   - **The service worker skips it**, or the shell cache fills with figures the
//     hub explicitly marked `no-store`.
//
//   npm run build && node test/files.mjs        (no hub state, no ssh, no cluster)
import { createHttpServer } from "../packages/hub/dist/http.js";
import { catScript, createFileRoute, fileKind, fileScript, statScript } from "../packages/hub/dist/files.js";
import { execFileSync } from "node:child_process";
import { request } from "node:http";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = join(REPO, "packages", "client", "dist");

let failures = 0;
const check = (label, ok, detail = "") => {
  console.log(`  ${ok ? "ok  " : "FAIL"} ${label}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};

const TOKEN = "test-token-0123456789abcdef";
const work = mkdtempSync(join(tmpdir(), "ar-files-"));

// ── the fixture ────────────────────────────────────────────────────────────
// Only what the route reads: a session knows its host, a host knows its runner
// and its ssh alias. Nothing here needs a registry that can start anything.
const sessions = {
  "on-lab": { meta: { sessionId: "on-lab", host: "lab" } },
  "on-hub": { meta: { sessionId: "on-hub", host: "hub" } },
  "on-gone": { meta: { sessionId: "on-gone", host: "retired" } },
};
const config = {
  hosts: {
    // An alias that resolves to nothing: the tests below never get as far as
    // opening a connection, and one that did would be a bug worth failing on.
    lab: { name: "lab", runner: "slurm", sshAlias: "agent-remote-no-such-alias" },
    hub: { name: "hub", runner: "local", sshAlias: "" },
  },
};
const registry = { get: (id) => sessions[id] };

const server = createHttpServer({
  root: ROOT,
  log: () => {},
  routes: [createFileRoute({ config, registry, token: TOKEN, log: () => {} })],
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const { port } = server.address();

function get(path, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on("error", reject);
    req.end();
  });
}

const auth = { authorization: `Bearer ${TOKEN}` };
const fileUrl = (session, path) => `/file?session=${encodeURIComponent(session)}&path=${encodeURIComponent(path)}`;
const errorOf = (res) => {
  try {
    return JSON.parse(res.body.toString()).error ?? "";
  } catch {
    return "";
  }
};

// ── authorisation ──────────────────────────────────────────────────────────
console.log("\nauthorisation");
{
  const res = await get(fileUrl("on-lab", "/etc/hostname"));
  check("no token is refused", res.status === 401, `${res.status}`);
  check(
    "and is refused with JSON, not the app shell",
    (res.headers["content-type"] ?? "").startsWith("application/json"),
    res.headers["content-type"],
  );
  check("a challenge is offered", (res.headers["www-authenticate"] ?? "").startsWith("Bearer"), res.headers["www-authenticate"]);
}
{
  const res = await get(fileUrl("on-lab", "/etc/hostname"), { authorization: "Bearer wrong-token-here" });
  check("a wrong token is refused", res.status === 401, `${res.status}`);
}
{
  // The one thing the SPA fallback would hide: a 200 carrying index.html.
  const res = await get("/file", auth);
  check("a request with no path never becomes the app shell", res.status === 400, `${res.status}`);
}

// ── which machine ──────────────────────────────────────────────────────────
console.log("\nbinding a path to a machine");
{
  const res = await get(`/file?path=${encodeURIComponent("/home/x/report.md")}`, auth);
  check("no session is refused", res.status === 400, `${res.status}`);
}
{
  const res = await get(fileUrl("vanished", "/home/x/report.md"), auth);
  check("an unknown session is refused", res.status === 404, `${res.status}`);
  check("and says the binding is gone, not that the file is", /session/i.test(errorOf(res)), errorOf(res));
}
{
  const res = await get(fileUrl("on-gone", "/home/x/report.md"), auth);
  check("a session whose host left the config is refused", res.status === 409, `${res.status}`);
  check("and names the host", errorOf(res).includes("retired"), errorOf(res));
}
{
  const res = await get(fileUrl("on-lab", "home/x/report.md"), auth);
  check("a relative path is refused", res.status === 400, `${res.status}`);
}
{
  const res = await get(fileUrl("on-lab", "/home/x/re\u0000port.md"), auth);
  check("a path with a NUL is refused", res.status === 400, `${res.status}`);
}

// ── the local-host refusal ─────────────────────────────────────────────────
console.log("\nlocal hosts");
for (const path of ["/home/alice/.agent-remote/token", "/etc/hostname", "~/.agent-remote/tls/privkey.pem"]) {
  const res = await get(fileUrl("on-hub", path), auth);
  check(`runner = "local" refuses ${path}`, res.status === 403, `${res.status}`);
}
{
  const res = await get(fileUrl("on-hub", "/etc/hostname"), auth);
  const message = errorOf(res);
  check("and the refusal explains itself", message.includes("hub") && /own filesystem|own user/.test(message), message);
}

// ── kinds table ────────────────────────────────────────────────────────
console.log("\nwhat gets rendered and what gets downloaded");
check("a png is an image", fileKind("/a/b/plot.png") === "image");
check("case does not matter", fileKind("/a/b/PLOT.PNG") === "image");
check("a md is markdown", fileKind("/a/b/README.md") === "markdown");
check("a slurm log is text", fileKind("/a/b/slurm-1234.out") === "text");
// The sharp one: an SVG is a scriptable document and this origin holds the
// pairing token, so it is a download and never something rendered inline.
check("an svg is NOT an image", fileKind("/a/b/fig.svg") === "binary", fileKind("/a/b/fig.svg"));
check("html is not text either", fileKind("/a/b/page.html") === "binary", fileKind("/a/b/page.html"));
check("an unknown extension is a download", fileKind("/a/b/traj.h5") === "binary");
check("no extension at all is a download", fileKind("/a/b/Makefile") === "binary");

// ── the script, through a real shell ───────────────────────────────────────
//
// These run the SAME strings the hub sends over ssh, in /bin/sh, against real
// files. The remote side is a POSIX shell either way, so a local one is a fair
// stand-in — and it is the only way to prove a filename cannot become a command.
console.log("\nthe remote script");

const sh = (script) => execFileSync("/bin/sh", ["-c", script], { encoding: "utf8" });

{
  const plain = join(work, "report.md");
  writeFileSync(plain, "# hello\n");
  check("a regular file reports its size", sh(statScript(plain)).trim() === "size 8", sh(statScript(plain)).trim());
  check("and cat returns exactly its bytes", sh(catScript(plain)) === "# hello\n");
}
{
  const dir = join(work, "adir");
  mkdirSync(dir);
  check("a directory is refused before any bytes move", sh(statScript(dir)).trim() === "dir");
}
{
  check("a missing path says so", sh(statScript(join(work, "nope.md"))).trim() === "missing");
}
{
  // A fifo would stream until something gave up; /dev/zero is the same shape.
  const fifo = join(work, "pipe");
  try {
    execFileSync("mkfifo", [fifo]);
    check("a fifo is not a regular file", sh(statScript(fifo)).trim() === "special");
  } catch {
    console.log("  skip a fifo — mkfifo unavailable");
  }
}
{
  const secret = join(work, "secret.txt");
  writeFileSync(secret, "x");
  chmodSync(secret, 0o000);
  if (process.getuid?.() === 0) {
    console.log("  skip an unreadable file — running as root, which can read anything");
  } else {
    check("an unreadable file says denied, not missing", sh(statScript(secret)).trim() === "denied");
  }
  chmodSync(secret, 0o600);
}
{
  // The injection tests. Each of these filenames is legal on any unix, and each
  // is a command if the path is ever re-parsed as shell text.
  const hostile = [
    "plain name.png",
    "$(touch pwned).png",
    "`touch pwned2`.png",
    "semi; touch pwned3 .png",
    "quote'and\"both.png",
    "star*and?glob.png",
    "-rf.png",
  ];
  let allRead = true;
  for (const name of hostile) {
    const path = join(work, name);
    writeFileSync(path, `content of ${name}`);
    const out = sh(catScript(path));
    if (out !== `content of ${name}`) {
      allRead = false;
      check(`reads ${JSON.stringify(name)}`, false, out);
    }
  }
  check("hostile file names are read as file names", allRead);
  check(
    "and nothing in them ran",
    !existsSync(join(work, "pwned")) && !existsSync(join(work, "pwned2")) && !existsSync(join(work, "pwned3")),
  );
  // A leading dash must not be read as an option — that is what `--` is for.
  check("a leading dash is a name, not a flag", sh(catScript(join(work, "-rf.png"))) === "content of -rf.png");
}
{
  const withNewline = join(work, "two\nlines.txt");
  writeFileSync(withNewline, "ok");
  check("a newline in the name survives", sh(catScript(withNewline)) === "ok");
}
{
  // `~` has to expand as the CLUSTER user's home, which means expanding on the
  // far side — and only when it is the whole first segment.
  const echo = (path) => sh(fileScript(path, 'printf "%s" "$p"'));
  const home = process.env.HOME;
  check("~ expands", echo("~") === home, echo("~"));
  check("~/x expands", echo("~/reports/a.md") === `${home}/reports/a.md`, echo("~/reports/a.md"));
  check("a tilde inside the path does not", echo("/data/~backup/a.md") === "/data/~backup/a.md", echo("/data/~backup/a.md"));
  check("$HOME written literally stays literal", echo("/data/$HOME/a.md") === "/data/$HOME/a.md", echo("/data/$HOME/a.md"));
}

// ── the whole route, with a shim standing in for ssh ───────────────────────
//
// `sshSpawn` runs `ssh` off PATH, so a script called `ssh` that drops the
// options and the alias and runs the command locally exercises the real route:
// the real script, the real streaming, the real caps and the real headers. It
// is the `curl` check docs/files.md asks for in phase 2, without a cluster.
console.log("\nserving bytes");
{
  const bin = join(work, "bin");
  mkdirSync(bin);
  writeFileSync(
    join(bin, "ssh"),
    ['#!/bin/sh', 'while [ "$1" = "-o" ]; do shift 2; done', 'shift', 'exec /bin/sh -c "$1"', ''].join("\n"),
    { mode: 0o755 },
  );
  process.env.PATH = `${bin}:${process.env.PATH}`;

  const png = join(work, "hydrogen_falls_CNH_w188.png");
  // Not a real PNG — nothing here decodes it, and the point is that the bytes
  // arrive unaltered, which a body with a NUL and a high byte in it proves.
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0x10]);
  writeFileSync(png, pngBytes);

  const res = await get(fileUrl("on-lab", png), auth);
  check("a figure comes back", res.status === 200, `${res.status}`);
  check("byte for byte", res.body.equals(pngBytes), res.body.toString("hex"));
  check("typed from the allowlist", res.headers["content-type"] === "image/png", res.headers["content-type"]);
  check("kind is told to the client", res.headers["x-file-kind"] === "image", res.headers["x-file-kind"]);
  check("size is told to the client", res.headers["x-file-size"] === String(pngBytes.length), res.headers["x-file-size"]);
  check("shown inline", (res.headers["content-disposition"] ?? "").startsWith("inline"), res.headers["content-disposition"]);
  // Somebody's file, fetched with their token: no cache anywhere may keep it.
  check("never cached", res.headers["cache-control"] === "private, no-store", res.headers["cache-control"]);
  check("never sniffed", res.headers["x-content-type-options"] === "nosniff", res.headers["x-content-type-options"]);

  const head = await new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path: fileUrl("on-lab", png), method: "HEAD", headers: auth }, (r) => {
      const chunks = [];
      r.on("data", (c) => chunks.push(c));
      r.on("end", () => resolve({ status: r.statusCode, headers: r.headers, body: Buffer.concat(chunks) }));
    });
    req.on("error", reject);
    req.end();
  });
  check("HEAD answers with the headers and no body", head.status === 200 && head.body.length === 0, `${head.status}/${head.body.length}`);
}
{
  const md = join(work, "README.md");
  writeFileSync(md, "# Combined summary\n\nRMSE 0.031 eV/A\n");
  const res = await get(fileUrl("on-lab", md), auth);
  check("a report comes back as markdown", res.headers["x-file-kind"] === "markdown", res.headers["x-file-kind"]);
  check("with its text intact", res.body.toString().includes("RMSE 0.031"), res.body.toString());
  check("and a name the sheet can title itself with", res.headers["x-file-name"] === "README.md", res.headers["x-file-name"]);
}
{
  // Text is truncated rather than refused: the first 2 MB of a report is still
  // a report, and a job that is still writing its log is the normal case.
  const big = join(work, "run.log");
  writeFileSync(big, "x".repeat(3 * 1024 * 1024));
  const res = await get(fileUrl("on-lab", big), auth);
  check("a long log is served", res.status === 200, `${res.status}`);
  check("cut at 2 MB", res.body.length === 2 * 1024 * 1024, `${res.body.length}`);
  check("and says so", res.headers["x-file-truncated"] === "1", res.headers["x-file-truncated"]);
  check("while reporting the real size", res.headers["x-file-size"] === String(3 * 1024 * 1024), res.headers["x-file-size"]);
}
{
  // An image is refused instead: half a PNG is a grey box, and a refusal that
  // names the size is something the reader can act on.
  const huge = join(work, "huge.png");
  writeFileSync(huge, Buffer.alloc(9 * 1024 * 1024));
  const res = await get(fileUrl("on-lab", huge), auth);
  check("an oversized figure is refused", res.status === 413, `${res.status}`);
  check("and the refusal names the size", /9\.0 MB/.test(errorOf(res)), errorOf(res));
  check("before any bytes moved", res.body.length < 4096, `${res.body.length}`);
}
{
  const blob = join(work, "traj.h5");
  writeFileSync(blob, "not something the app can draw");
  const res = await get(fileUrl("on-lab", blob), auth);
  check("an unknown kind is offered as a download", (res.headers["content-disposition"] ?? "").startsWith("attachment"), res.headers["content-disposition"]);
  check("as octet-stream", res.headers["content-type"] === "application/octet-stream", res.headers["content-type"]);
}
{
  const res = await get(fileUrl("on-lab", join(work, "no-such-file.md")), auth);
  check("a missing file is a 404 that names the host", res.status === 404 && errorOf(res).includes("lab"), `${res.status} ${errorOf(res)}`);
  // A compute node's /tmp is invisible from the login node this route reads
  // through. Without saying so, that reads as a broken link at random.
  const local = await get(fileUrl("on-lab", "/tmp/agent-remote-no-such-run/plot.png"), auth);
  check("a node-local path explains itself", /node-local/.test(errorOf(local)), errorOf(local));
  const dir = await get(fileUrl("on-lab", work), auth);
  check("a directory is refused", dir.status === 400, `${dir.status}`);
}
{
  // `~` is expanded on the FAR side, as the cluster user — here, as whoever
  // runs the test. It must reach a real file rather than a directory named "~".
  const res = await get(fileUrl("on-lab", "~"), auth);
  check("~ reaches the remote home directory", res.status === 400 && errorOf(res).includes("directory"), `${res.status} ${errorOf(res)}`);
}

server.close();

// ── the service worker ─────────────────────────────────────────────────────
console.log("\nthe service worker");
{
  const swPath = join(ROOT, "sw.js");
  if (!existsSync(swPath)) {
    check("sw.js is built", false, "run `npm run build` first");
  } else {
    const sw = readFileSync(swPath, "utf8");
    // Left out, the network-first branch caches every ok/basic GET — so the
    // shell cache fills with figures, and a report the hub marked `no-store`
    // is kept anyway.
    check("/file is skipped by the cache", sw.includes("/file"), "no /file in the skip list");
  }
}

rmSync(work, { recursive: true, force: true });
console.log(failures ? `\n${failures} failed\n` : "\nall passed\n");
process.exit(failures ? 1 : 0);
