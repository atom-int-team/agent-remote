// docs/files.md, phases 3 and 4 — does the plot actually open on the phone?
//
// The check the design asks for by name: "the hydrogen-fall PNG above opens
// from the transcript that names it". Everything below the socket is real —
// the real `/file` route, the real script, the real streaming — with one shim
// standing in for `ssh` so the far side is this machine.
//
// What is worth watching, because each was a decision rather than a
// consequence:
//
//   - a figure is fetched with a bearer token an `<img src>` cannot carry, so
//     it arrives as a blob; if that indirection breaks, the tag is left empty
//     and the transcript quietly loses the answer
//   - the transcript repaints many times a second during a live turn, and each
//     repaint rebuilds the markup — a figure must not blink, and must not
//     re-fetch
//   - a report links to another report, relative to its own directory, and
//     that has to open in the same sheet
//   - a path that cannot be served says why, in place, rather than spinning
//
//   npm run build && node test/file-viewer-ui.mjs [--shots /tmp/file-viewer]
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { crc32, deflateSync } from "node:zlib";
import { chromium } from "playwright";
import { createFileRoute } from "../packages/hub/dist/files.js";
import { createHttpServer } from "../packages/hub/dist/http.js";
import { attachWebSocket } from "../packages/hub/dist/ws-client.js";

const shots = process.argv.includes("--shots") ? process.argv[process.argv.indexOf("--shots") + 1] : undefined;
if (shots) mkdirSync(shots, { recursive: true });

// ── a cluster's worth of files, on this machine ────────────────────────────
const work = mkdtempSync(join(tmpdir(), "ar-file-ui-"));
const reports = join(work, "error_report_20260908");
mkdirSync(join(reports, "cnh"), { recursive: true });

// A real PNG, plot-shaped, built here rather than embedded as a base64 blob.
// It has to DECODE in the browser — a byte comparison, which files.mjs already
// does, cannot tell you whether what arrived is still an image — and it has to
// be big enough that a truncated or re-encoded stream would show.
const PLOT_WIDTH = 480;
const PLOT_HEIGHT = 300;
function makePng(width, height) {
  const stride = width * 3 + 1;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const at = y * stride + 1 + x * 3;
      // Two diagonal bands on a pale ground — enough structure that a scaled or
      // half-delivered image is obvious in a screenshot.
      const band = Math.abs(((x * 2 + y) % 160) - 80) < 6;
      raw[at] = band ? 0x2f : 0xf4;
      raw[at + 1] = band ? 0x81 : 0xf3;
      raw[at + 2] = band ? 0xf7 : 0xee;
    }
  }
  const chunk = (type, data) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body) >>> 0);
    return Buffer.concat([length, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // 8 bits per channel
  ihdr[9] = 2; // truecolour
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}
const plot = join(reports, "hydrogen_falls_CNH_w188.png");
writeFileSync(plot, makePng(PLOT_WIDTH, PLOT_HEIGHT));
const readme = join(reports, "README.md");
writeFileSync(readme, "# Combined summary\n\nRMSE 0.031 eV/A over 412 frames. The squared error is $x^2$.\n\nThe [CNH report](cnh/report.md) has the per-fall split.\n");
writeFileSync(join(reports, "cnh", "report.md"), "# CNH\n\nFall A: 0.028 eV/A. Fall B: 0.034 eV/A.\n");
const missing = join(reports, "never_written.md");

// The shim: `sshSpawn` runs `ssh` off PATH, so drop the options and the alias
// and run the command here.
const bin = join(work, "bin");
mkdirSync(bin);
writeFileSync(
  join(bin, "ssh"),
  ["#!/bin/sh", 'while [ "$1" = "-o" ]; do shift 2; done', "shift", 'exec /bin/sh -c "$1"', ""].join("\n"),
  { mode: 0o755 },
);
process.env.PATH = `${bin}:${process.env.PATH}`;

// ── the session that names them ────────────────────────────────────────────
const id = "33333333-3333-3333-3333-333333333333";
let seq = 0;
const event = (value) => ({ type: "event", sessionId: id, seq: ++seq, ts: Date.now(), event: value });
const assistant = (text) => event({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text }] } });
const entries = [
  event({ type: "user_message", text: "Where did the CNH run put its results?" }),
  assistant(
    `Reports\n\nCombined summary [README.md](${readme})\n\n` +
      `![CNH predictions for both hydrogen falls](${plot})\n\n` +
      `Both falls converge. The raw table is at [never_written.md](${missing}).\n`,
  ),
  event({ type: "agent_end" }),
];

const summary = {
  sessionId: id, host: "lab", cwd: "/work", title: "CNH results", agent: "pi",
  state: "running", busy: false, seq, createdAt: 1, lastActivity: 2,
};
const session = { meta: summary, get seq() { return seq; }, replay: async () => [], historyBefore: () => ({ entries, hasOlder: false }) };
const registry = {
  subscribe: () => () => {},
  subscribeRoster: () => () => {},
  hostRoster: () => ({ hosts: ["lab"], historyHosts: [], historyAgents: {} }),
  hostStatuses: () => [],
  list: () => [summary],
  get: (wanted) => (wanted === id ? session : undefined),
  isBusy: () => false,
  ensureAttached: async () => {},
  models: async (sessionId) => ({ sessionId, models: [], available: false, reasoningLevels: [] }),
};
const config = { hosts: { lab: { name: "lab", runner: "slurm", sshAlias: "lab" } } };

const server = createHttpServer({
  root: fileURLToPath(new URL("../packages/client/dist", import.meta.url)),
  log: () => {},
  routes: [createFileRoute({ config, registry, token: "test-token", log: () => {} })],
});
const wss = attachWebSocket({ server, registry, presence: { attach() {}, detach() {}, drop() {} }, token: "test-token", version: "test", log: () => {} });
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${server.address().port}`;

const browser = await chromium.launch();
const errors = [];
try {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 1, reducedMotion: "reduce", serviceWorkers: "block" });
  await context.addInitScript(() => localStorage.setItem("agent-remote.token", "test-token"));
  const page = await context.newPage();
  const mathChunk = "**/assets/katex-*.js";
  let releaseMath, mathRequests = 0;
  const gatedMath = new Promise(resolve => { releaseMath = resolve; });
  await page.route(mathChunk, async route => { mathRequests++; await gatedMath; await route.continue(); });
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(`${base}/#/s/${id}`);

  // ── the figure ───────────────────────────────────────────────────────────
  const figure = page.locator(".file-figure img");
  await figure.waitFor({ state: "attached", timeout: 15000 });
  assert.equal(await figure.evaluate((el) => el.naturalWidth), PLOT_WIDTH, "the figure decoded, so the blob carried every byte");
  assert.match(await figure.getAttribute("src"), /^blob:/, "an image is fetched with a header and pointed at a blob");
  assert.equal(await page.locator(".file-figure-caption").first().innerText(), "CNH predictions for both hydrogen falls");
  // The bang used to survive into the transcript in front of the alt text.
  assert.equal(await page.locator("#transcript").innerText().then((t) => t.includes("!CNH")), false, "no leftover image bang");
  if (shots) await page.screenshot({ path: join(shots, "figure-inline.png") });

  // A repaint must not blink it: the same blob URL, and no second fetch.
  const before = await figure.getAttribute("src");
  await page.evaluate(() => {
    const el = document.querySelector("#transcript > div");
    el.innerHTML = el.innerHTML; // what a rebuilt card does to its children
  });
  await page.waitForFunction(() => document.querySelector(".file-figure img") !== null);
  assert.equal(await page.locator(".file-figure img").getAttribute("src"), before, "a cached figure is repainted in the same frame");

  // ── the sheet ────────────────────────────────────────────────────────────
  assert.equal(mathRequests, 0, "a conversation without equations never requests KaTeX");
  const mathRequested = page.waitForRequest(mathChunk);
  await page.locator(".file-link", { hasText: "README.md" }).click();
  await page.waitForSelector("#file-sheet .file-body");
  await mathRequested;
  assert.equal(await page.locator("#file-sheet .math-fallback").innerText(), "x^2", "TeX stays readable during the first download");
  releaseMath();
  await page.locator("#file-sheet math msup").waitFor({ state: "attached" });
  assert.equal(mathRequests, 1, "the open Markdown file upgrades in place without another download");
  assert.match(await page.locator("#file-sheet .file-body").innerText(), /RMSE 0\.031/, "markdown renders as a report");
  assert.match(await page.locator("#file-sheet .file-meta").innerText(), /lab/, "and says which machine it came from");
  if (shots) await page.screenshot({ path: join(shots, "sheet-readme.png") });

  // A relative link inside the document resolves against its directory.
  await page.locator("#file-sheet .file-link").first().click();
  await page.waitForFunction(() => /Fall A/.test(document.querySelector("#file-sheet .file-body")?.innerText ?? ""));
  assert.match(await page.locator("#file-sheet h2").innerText(), /report\.md/, "the sheet is now the second document");
  assert.equal(await page.locator("#file-back").count(), 1, "and there is a way back");
  await page.locator("#file-back").click();
  await page.waitForFunction(() => /RMSE 0\.031/.test(document.querySelector("#file-sheet .file-body")?.innerText ?? ""));
  await page.locator("#file-close").click();
  assert.equal(await page.locator("#file-sheet").count(), 0);

  // A path renders as an <a> with no href — there is no URL to follow — so the
  // keyboard activation a real link gets for free has to be routed by hand.
  await page.locator(".file-link", { hasText: "README.md" }).focus();
  await page.keyboard.press("Enter");
  await page.waitForSelector("#file-sheet .file-body");
  await page.locator("#file-close").click();

  // ── the full-screen viewer ───────────────────────────────────────────────
  await page.locator(".file-figure").click();
  await page.waitForSelector("#file-viewer img");
  assert.equal(await page.locator("#file-viewer img").evaluate((el) => el.naturalWidth), PLOT_WIDTH);
  if (shots) await page.screenshot({ path: join(shots, "viewer.png") });
  await page.locator("#file-viewer-close").click();
  assert.equal(await page.locator("#file-viewer").count(), 0);

  // ── a path that cannot be served ─────────────────────────────────────────
  await page.locator(".file-link", { hasText: "never_written.md" }).click();
  await page.waitForSelector("#file-sheet .sheet-error");
  const message = await page.locator("#file-sheet .sheet-error").innerText();
  assert.match(message, /never_written\.md/, "the refusal names the file");
  assert.match(message, /lab/, "and the machine that was looked at");
  assert.equal(await page.locator("#file-retry").count(), 1, "and offers to try again");
  if (shots) await page.screenshot({ path: join(shots, "sheet-missing.png") });
  await page.locator("#file-close").click();

  // ── the sheet on a desktop ───────────────────────────────────────────────
  // A mouse gets compact picker styling for menus, and a document must not:
  // it opened as a narrow, title-less box pinned over the sidebar.
  const desktop = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1, reducedMotion: "reduce", serviceWorkers: "block" });
  await desktop.addInitScript(() => localStorage.setItem("agent-remote.token", "test-token"));
  const wide = await desktop.newPage();
  await wide.route(mathChunk, route => route.abort());
  wide.on("pageerror", (error) => errors.push(error.message));
  await wide.goto(`${base}/#/s/${id}`);
  const failedMath = wide.waitForEvent("requestfailed", request => request.url().includes("/assets/katex-"));
  await wide.locator(".file-link", { hasText: "README.md" }).click();
  await wide.waitForSelector("#file-sheet .file-body");
  await failedMath;
  assert.equal(await wide.locator("#file-sheet .math-fallback").innerText(), "x^2", "a failed download leaves readable TeX");
  const sheetBox = await wide.locator("#file-sheet .file-sheet").boundingBox();
  assert.ok(sheetBox.width >= 700, `a document gets a reading width on a desktop, not a menu's (${sheetBox.width}px)`);
  assert.ok(Math.abs(sheetBox.x + sheetBox.width / 2 - 640) <= 2, `and sits in the middle of the window, not over the sidebar (x=${sheetBox.x})`);
  assert.ok(sheetBox.y >= 0 && sheetBox.y + sheetBox.height <= 800, "entirely on screen");
  assert.equal(await wide.locator("#file-close").isVisible(), true, "with its close button");
  assert.match(await wide.locator("#file-sheet h2").innerText(), /README\.md/, "and its title");
  if (shots) await wide.screenshot({ path: join(shots, "sheet-readme-desktop.png") });
  await wide.keyboard.press("Escape");
  assert.equal(await wide.locator("#file-sheet").count(), 0, "Escape closes it");
  await desktop.close();

  assert.deepEqual(errors, [], "no page errors");
  console.log("\nfile-viewer-ui: all passed\n");
} finally {
  await browser.close();
  wss.close();
  server.close();
}
