// npm run build --workspace packages/hub && node test/html-preview-transport.mjs
// Fake ssh keeps stat/cat races and unsuccessful exits deterministic, while
// exercising the real authenticated HTTP route and socket completion rules.
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHttpServer } from "../packages/hub/dist/http.js";
import { createFileRoute, fileKind } from "../packages/hub/dist/files.js";

const CAP = 32 * 1024 * 1024;
const TOKEN = "html-preview-test-token";
const work = mkdtempSync(join(tmpdir(), "html-preview-transport-"));
const bin = join(work, "bin");
mkdirSync(bin);
const callsPath = join(work, "ssh-calls.jsonl");
writeFileSync(callsPath, "");
const oldPath = process.env.PATH;
const oldCalls = process.env.HTML_PREVIEW_TEST_CALLS;
process.env.PATH = `${bin}:${oldPath}`;
process.env.HTML_PREVIEW_TEST_CALLS = callsPath;

writeFileSync(join(bin, "ssh"), `#!${process.execPath}
const fs = require("node:fs");
const { once } = require("node:events");
const command = process.argv.at(-1);
const mode = /fixture-([a-z-]+)\\./.exec(command)?.[1] ?? "normal";
const cat = command.includes('exec cat --');
fs.appendFileSync(process.env.HTML_PREVIEW_TEST_CALLS, JSON.stringify({ mode, cat, pid: process.pid }) + "\\n");
const cap = ${CAP};
const sizes = { normal: 38, empty: 0, boundary: cap, oversized: cap + 1, download: cap + 1,
  short: 10, growth: 5, overflow: cap, failure: 5, exactfailure: 5, earlyfailure: 5,
  delayed: 5, stalled: 5, cancel: 5 };
if (!cat) {
  process.stdout.write("size " + sizes[mode] + "\\n");
} else {
  const send = async (size) => {
    const chunk = Buffer.alloc(65536, 120);
    while (size > 0) {
      const n = Math.min(chunk.length, size);
      if (!process.stdout.write(chunk.subarray(0, n))) await once(process.stdout, "drain");
      size -= n;
    }
  };
  (async () => {
    if (mode === "earlyfailure") process.exit(9);
    if (mode === "normal") process.stdout.write('<!doctype html><script>run()</script>\\n');
    else if (mode === "short") process.stdout.write("tiny");
    else if (mode === "growth") {
      process.stdout.write("12345");
      setTimeout(() => process.stdout.write("6"), 80);
    } else if (mode === "failure" || mode === "exactfailure") {
      process.stdout.write(mode === "failure" ? "12" : "12345");
      setTimeout(() => process.exit(7), 80);
    } else if (mode === "delayed") {
      process.stdout.write("12345");
      setTimeout(() => {}, 200);
    } else if (mode === "stalled" || mode === "cancel") {
      process.stdout.write("12");
      setInterval(() => {}, 1000);
    } else if (mode === "overflow") {
      await send(cap);
      setTimeout(() => process.stdout.write("x"), 80);
    } else await send(sizes[mode]);
  })().catch(() => process.exit(8));
}
`, { mode: 0o755 });

const logs = [];
const server = createHttpServer({
  root: work,
  log: () => {},
  routes: [createFileRoute({
    token: TOKEN,
    config: { hosts: { remote: { runner: "slurm", sshAlias: "test-remote" } } },
    registry: { get: (id) => id === "session" ? { meta: { host: "remote" } } : undefined },
    log: (line) => logs.push(line),
  })],
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = server.address().port;
const auth = { authorization: `Bearer ${TOKEN}` };
const url = (mode, extension = "html", preview = "html") =>
  `/file?session=session&path=${encodeURIComponent(`/reports/fixture-${mode}.${extension}`)}` +
  `&preview=${encodeURIComponent(preview)}`;
const downloadUrl = (mode, extension) => url(mode, extension).replace(/&preview=html$/, "");
const calls = () => readFileSync(callsPath, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse);

function get(path, { headers = auth, cancel = false, onData } = {}) {
  return new Promise((resolve) => {
    let result = { status: undefined, headers: {}, body: Buffer.alloc(0), complete: false };
    const chunks = [];
    let settled = false;
    const finish = (complete) => {
      if (settled) return;
      settled = true;
      result.body = Buffer.concat(chunks);
      result.complete = complete;
      resolve(result);
    };
    const req = request({ host: "127.0.0.1", port, path, headers }, (res) => {
      result.status = res.statusCode;
      result.headers = res.headers;
      res.on("data", (chunk) => {
        chunks.push(chunk);
        onData?.();
        if (cancel) req.destroy();
      });
      res.on("end", () => finish(res.complete));
      res.on("aborted", () => finish(false));
      res.on("error", () => finish(false));
      res.on("close", () => finish(res.complete));
    });
    req.on("error", () => finish(false));
    req.end();
  });
}

const check = (label, test) => { test(); console.log(`  ok ${label}`); };
const rejectedTransfer = (result) => assert.ok(!result.complete || result.status >= 400,
  `must reject incomplete document, got ${result.status}/${result.body.length} bytes`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

try {
  const normal = await get(url("normal", "HTML"));
  check("explicit HTML preview returns intact bytes with inert headers", () => {
    assert.equal(normal.status, 200);
    assert.equal(normal.complete, true);
    assert.equal(normal.body.toString(), '<!doctype html><script>run()</script>\n');
    assert.equal(normal.headers["content-type"], "application/octet-stream");
    assert.equal(normal.headers["x-file-kind"], "html");
    assert.equal(normal.headers["x-file-size"], String(normal.body.length));
    assert.match(normal.headers["content-disposition"], /^attachment;/);
    assert.equal(normal.headers["x-frame-options"], "DENY");
    assert.equal(normal.headers["x-content-type-options"], "nosniff");
    assert.equal(normal.headers["cache-control"], "private, no-store");
    assert.equal(normal.headers["x-file-truncated"], undefined);
    assert.equal(normal.headers["content-length"], undefined);
  });
  const htm = await get(url("normal", "HtM"));
  check(".htm previews are accepted without case sensitivity", () => assert.equal(htm.status, 200));
  const empty = await get(url("empty"));
  check("empty HTML still requires successful EOF", () => {
    assert.equal(empty.status, 200);
    assert.equal(empty.complete, true);
    assert.equal(empty.body.length, 0);
  });
  const boundary = await get(url("boundary"));
  check("exactly 32 MiB is a complete preview", () => {
    assert.equal(boundary.status, 200);
    assert.equal(boundary.complete, true);
    assert.equal(boundary.body.length, CAP);
  });
  const oversized = await get(url("oversized"));
  check("32 MiB plus one is refused before cat", () => {
    assert.equal(oversized.status, 413);
    assert.match(oversized.body.toString(), /32 MiB/);
    assert.ok(!calls().some((c) => c.mode === "oversized" && c.cat));
  });
  const ordinary = await get(downloadUrl("normal", "html"));
  const ordinaryHtm = await get(downloadUrl("normal", "htm"));
  const largeDownload = await get(downloadUrl("download", "html"));
  check("ordinary HTML downloads retain binary kind and have no preview cap", () => {
    assert.equal(fileKind("/reports/report.html"), "binary");
    for (const result of [ordinary, ordinaryHtm, largeDownload]) {
      assert.equal(result.status, 200);
      assert.equal(result.complete, true);
      assert.equal(result.headers["x-file-kind"], "binary");
      assert.equal(result.headers["content-type"], "application/octet-stream");
      assert.match(result.headers["content-disposition"], /^attachment;/);
    }
    assert.equal(largeDownload.body.length, CAP + 1);
  });

  const beforeInvalid = calls().length;
  for (const path of [url("normal", "html", ""), url("normal", "html", "HTML"),
    url("normal", "html", "text"), url("normal", "svg"), url("normal", "txt"),
    url("normal") + "&preview=html", url("normal") + "&preview=bad"]) {
    assert.equal((await get(path)).status, 400, path);
  }
  check("unsupported or ambiguous preview queries fail before ssh", () => assert.equal(calls().length, beforeInvalid));
  for (const headers of [{}, { authorization: "Bearer wrong" }]) {
    assert.equal((await get(url("normal", "svg", "bad"), { headers })).status, 401);
  }
  check("authentication is checked before preview validation", () => assert.equal(calls().length, beforeInvalid));

  let firstData;
  const delayed = await get(url("delayed"), { onData: () => { firstData ??= Date.now(); } });
  check("receiving the expected size does not finish before ssh exits", () => {
    assert.equal(delayed.complete, true);
    assert.ok(Date.now() - firstData >= 150);
  });
  for (const mode of ["short", "growth", "failure", "exactfailure", "earlyfailure", "overflow"]) {
    const result = await get(url(mode));
    check(`${mode} transfer cannot become a successful HTML preview`, () => {
      rejectedTransfer(result);
      if (mode === "exactfailure") {
        assert.equal(result.status, 200);
        assert.equal(result.body.length, 5);
        assert.equal(result.complete, false);
      }
    });
  }

  // Shorten only this route's idle deadline so the stall test needs no minute
  // of sleeping and production retains its existing 60-second timeout.
  const realSetTimeout = globalThis.setTimeout;
  let stalled;
  try {
    globalThis.setTimeout = (fn, ms, ...args) => realSetTimeout(fn, ms === 60_000 ? 250 : ms, ...args);
    stalled = await get(url("stalled"));
  } finally { globalThis.setTimeout = realSetTimeout; }
  check("stalled previews terminate instead of ending as partial success", () => rejectedTransfer(stalled));

  const cancelled = await get(url("cancel"), { cancel: true });
  assert.equal(cancelled.complete, false);
  const pid = calls().findLast((c) => c.mode === "cancel" && c.cat).pid;
  let alive = true;
  for (let i = 0; i < 100 && alive; i++) {
    await sleep(10);
    try { process.kill(pid, 0); } catch { alive = false; }
  }
  check("client cancellation kills its ssh process", () => assert.equal(alive, false));
  check("failure logs preserve the reason", () => {
    assert.ok(logs.some((line) => line.includes("file grew")));
    assert.ok(logs.some((line) => line.includes("incomplete HTML preview")));
    assert.ok(logs.some((line) => line.includes("cat exited 7")));
    assert.ok(logs.some((line) => line.includes("stalled")));
    assert.ok(logs.some((line) => line.includes("client gone")));
  });
  console.log("all HTML preview transport tests passed");
} finally {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  process.env.PATH = oldPath;
  if (oldCalls === undefined) delete process.env.HTML_PREVIEW_TEST_CALLS;
  else process.env.HTML_PREVIEW_TEST_CALLS = oldCalls;
  rmSync(work, { recursive: true, force: true });
}
