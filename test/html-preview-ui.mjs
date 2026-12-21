// Built-client lifecycle and isolation checks with the real file route and fake SSH.
// npm run build && node test/html-preview-ui.mjs
// MA_HTML_PREVIEW_BROWSER=firefox (or webkit) selects another installed browser.
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "node:http";
import { chromium, firefox, webkit } from "playwright";
import { createFileRoute } from "../packages/hub/dist/files.js";
import { createHttpServer } from "../packages/hub/dist/http.js";
import { attachWebSocket } from "../packages/hub/dist/ws-client.js";

const engine = process.env.MA_HTML_PREVIEW_BROWSER || "chromium";
assert.ok(["chromium", "firefox", "webkit"].includes(engine), "known browser engine");
const work = mkdtempSync(join(tmpdir(), "ar-html-ui-"));
const bin = join(work, "bin");
mkdirSync(bin);
writeFileSync(join(bin, "ssh"), '#!/bin/sh\nwhile [ "$1" = "-o" ]; do shift 2; done\nshift\nexec /bin/sh -c "$1"\n', { mode: 0o755 });
process.env.PATH = `${bin}:${process.env.PATH}`;
const names = ["README.md", "interactive.html", "large.HTM", "too-large.html", "evil.html", "navigate.html", "refresh.html", "rewrite.html", "error.html", "reject.html", "slow.html", "short.html", "overflow.html", "missing.html", "never-ready.html", "stall.html"];
const paths = Object.fromEntries(names.map(name => [name, join(work, name)]));
const interactive = Buffer.from(`<!doctype html><meta charset="utf-8"><title>Self-contained report</title><style>body{font:18px sans-serif}</style><h1>HTML report – π</h1><button id="increment">Count <span id="count">0</span></button><canvas id="plot" width="160" height="80"></canvas><script>
window.runs=(window.runs||0)+1;
document.getElementById('increment').onclick=()=>document.getElementById('count').textContent=+document.getElementById('count').textContent+1;
eval("document.getElementById('plot').getContext('2d').fillRect(10,10,100,30)");
</script>`);
writeFileSync(paths["interactive.html"], interactive);
writeFileSync(paths["README.md"], "# Results\n\nOpen the [interactive report](interactive.html).\n\nOpen the [slow report](slow.html).\n");
const largePrefix = '<h1 id="large">Complete large report</h1><script>document.body.dataset.complete="yes"</script><!--';
const maxBytes = 32 * 1024 * 1024;
writeFileSync(paths["large.HTM"], Buffer.concat([Buffer.from(largePrefix), Buffer.alloc(maxBytes - Buffer.byteLength(largePrefix) - 3, 32), Buffer.from('-->')]));
writeFileSync(paths["too-large.html"], Buffer.alloc(maxBytes + 1, 32));
writeFileSync(paths["error.html"], '<h1>Before error</h1><script>throw new Error("plot initialization failed")</script>');
writeFileSync(paths["reject.html"], '<script>Promise.reject(new Error("plot rejected"))</script>');
// Remove only the trusted DOMContentLoaded listener: a DOM that loaded is still not a ready report.
writeFileSync(paths["never-ready.html"], '<script>document.addEventListener("DOMContentLoaded", event=>event.stopPropagation())</script><h1>Readiness suppressed</h1>');

let probes = 0;
const probe = createServer((req, res) => { probes++; res.end("probe"); });
probe.on("upgrade", (req, socket) => { probes++; socket.destroy(); });
await new Promise(resolve => probe.listen(0, "127.0.0.1", resolve));
const external = `http://127.0.0.1:${probe.address().port}/probe`;
const id = "33333333-3333-3333-3333-333333333333";
const otherId = "44444444-4444-4444-4444-444444444444";
let seq = 0, emit;
const event = value => ({ type: "event", sessionId: id, seq: ++seq, ts: Date.now(), event: value });
const assistant = text => event({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text }] } });
const entries = [event({ type: "user_message", text: "Show the reports" }), assistant(names.map(name => `[${name}](${paths[name]})`).join("\n\n")), event({ type: "agent_end" })];
const summary = { sessionId: id, host: "lab", cwd: "/work", title: "HTML results", agent: "pi", state: "running", busy: false, seq, createdAt: 1, lastActivity: 2 };
const session = { meta: summary, get seq() { return seq; }, replay: async () => [], historyBefore: () => ({ entries, hasOlder: false }) };
const other = { ...session, meta: { ...summary, sessionId: otherId, title: "Other session" } };
const registry = {
  subscribe: fn => { emit = fn; return () => {}; }, subscribeRoster: () => () => {},
  hostRoster: () => ({ hosts: ["lab"], historyHosts: [], historyAgents: {} }), hostStatuses: () => [],
  list: () => [summary, other.meta], get: wanted => wanted === id ? session : wanted === otherId ? other : undefined,
  isBusy: () => false, ensureAttached: async () => {},
  models: async sessionId => ({ sessionId, models: [], available: false, reasoningLevels: [] }),
};
const counts = new Map();
let slowAbort = 0, slowRelease, stalledAbort = 0;
const faults = (req, res, url) => {
  if (url.pathname === "/probe") { probes++; res.end("probe"); return true; }
  if (url.pathname !== "/file") return false;
  const path = url.searchParams.get("path");
  counts.set(path, (counts.get(path) || 0) + 1);
  assert.equal(req.headers.authorization, "Bearer test-token", "file fetch authenticates in a header");
  assert.equal(url.searchParams.get("token"), null, "no pairing token in file URL");
  if (![paths["slow.html"], paths["short.html"], paths["overflow.html"], paths["stall.html"]].includes(path)) return false;
  assert.equal(url.searchParams.get("preview"), "html");
  res.writeHead(200, { "content-type": "application/octet-stream", "x-file-kind": "html", "x-file-size": path === paths["overflow.html"] ? String(maxBytes) : "100", "x-file-name": encodeURIComponent(path.split("/").pop()) });
  if (path === paths["short.html"]) res.end("<script>parent.document.body.dataset.pwned='yes'</script>");
  else if (path === paths["overflow.html"]) res.end(Buffer.alloc(maxBytes + 1, 32));
  else {
    res.write("<h1>partial");
    res.on("close", () => { if (!res.writableEnded) path === paths["stall.html"] ? stalledAbort++ : slowAbort++; });
    slowRelease = () => res.end(Buffer.alloc(89, 32));
  }
  return true;
};
const config = { hosts: { lab: { name: "lab", runner: "slurm", sshAlias: "lab" } } };
const server = createHttpServer({ root: fileURLToPath(new URL("../packages/client/dist", import.meta.url)), log: () => {}, routes: [faults, createFileRoute({ config, registry, token: "test-token", log: () => {} })] });
const wss = attachWebSocket({ server, registry, presence: { attach() {}, detach() {}, drop() {} }, token: "test-token", version: "test", log: () => {} });
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const evil = `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src * 'unsafe-inline' 'unsafe-eval'"><base href="${external}"><h1 id="evil">Untrusted HTML</h1><script>
const result={};
for(const [key,fn] of Object.entries({parent:()=>parent.document.body,storage:()=>localStorage.getItem('agent-remote.token'),cookie:()=>document.cookie})) {try {fn(); result[key]='allowed'} catch {result[key]='denied'}}
result.origin=location.origin;
try {result.popup=window.open('${external}')===null?'denied':'allowed'} catch {result.popup='denied'}
try {top.location='${external}'} catch {result.top='denied'}
try {new Worker('${external}')} catch {}
try {new WebSocket('${external.replace('http:', 'ws:')}')} catch {}
fetch('${external}').catch(()=>{});fetch('${base}/probe').catch(()=>{});
const xhr=new XMLHttpRequest();xhr.open('GET','${external}');try{xhr.send()}catch{}
window.isolation=result;
</script><script src="${external}"></script><link rel="stylesheet" href="${external}"><img src="${external}"><iframe src="${external}"></iframe><object data="${external}"></object><style>@font-face{font-family:probe;src:url('${external}')}body{font-family:probe}</style><form action="${external}"><button id="submit">Submit</button></form><a id="navigate" href="${base}/probe">Follow link</a>`;
writeFileSync(paths["evil.html"], evil);
writeFileSync(paths["navigate.html"], `<h1>Navigation attempt</h1><script>location.href='${base}/probe'</script>`);
writeFileSync(paths["refresh.html"], `<meta http-equiv="refresh" content="0;url=${external}"><h1>Refresh attempt</h1>`);
writeFileSync(paths["rewrite.html"], `<script>setTimeout(()=>{document.querySelectorAll('meta').forEach(el=>el.remove());document.open();document.write('<h1 id="rewritten">Rewritten</h1><img src="${external}"><script>fetch("${base}/probe").catch(()=>{})' + '<' + '/script>');document.close()},20)</script>`);
const browser = await ({ chromium, firefox, webkit })[engine].launch();
try {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, acceptDownloads: true });
  await context.addInitScript(() => { if (window === window.top) localStorage.setItem("agent-remote.token", "test-token"); });
  const page = await context.newPage();
  const appErrors = [];
  page.on("pageerror", error => appErrors.push(error.message));
  await page.goto(`${base}/#/s/${id}`);
  const link = name => page.locator(`#transcript .file-link[data-path="${paths[name]}"]`).first();
  const open = async name => { await link(name).click(); await page.locator(".html-sheet").waitFor(); };
  const frame = () => page.frames().find(frame => frame.parentFrame() === page.mainFrame());
  const ready = async () => page.waitForFunction(() => document.querySelector("#html-preview-status")?.textContent === "Document ready.");

  await link("README.md").focus();
  await page.keyboard.press("Enter");
  await page.locator("#file-sheet .file-link").first().click();
  await ready();
  assert.equal(await page.locator("#file-back").count(), 1, "HTML opens from a relative Markdown link");
  assert.equal(await page.locator("#html-preview-frame").getAttribute("sandbox"), "allow-scripts");
  assert.equal(await page.locator("#html-preview-frame").getAttribute("referrerpolicy"), "no-referrer");
  assert.match(await page.locator("#html-preview-frame").getAttribute("allow"), /camera 'none'.*clipboard-write 'none'/);
  assert.match(await page.locator("#html-preview-meta").innerText(), /lab · .*MiB/);
  assert.equal(await frame().evaluate(() => runs), 1, "inline scripts execute once");
  assert.ok(await frame().evaluate(() => document.querySelector('#plot').getContext('2d').getImageData(20,20,1,1).data[3] > 0), "inline eval can draw a self-contained canvas");
  await frame().locator("#increment").click();
  assert.equal(await frame().locator("#count").innerText(), "1");
  await frame().locator("#increment").focus(); await page.keyboard.press("Tab");
  assert.equal(await page.locator("#file-back").evaluate(el => el === document.activeElement), true, "Tab leaving the iframe returns to visible dialog controls");
  const originalFrame = await page.locator("#html-preview-frame").elementHandle();
  const normalBox = await page.locator(".html-sheet").boundingBox();
  assert.ok(normalBox.width >= 1000 && normalBox.height >= 700, "large desktop report panel");
  await page.locator("#file-expand").click();
  const expandedBox = await page.locator(".html-sheet").boundingBox();
  assert.equal(expandedBox.width, 1280); assert.equal(expandedBox.height, 800);
  assert.equal(await originalFrame.evaluate(el => el === document.querySelector('#html-preview-frame')), true, "expand preserves the same iframe");
  await page.locator("#file-expand").click();
  assert.equal(await frame().locator("#count").innerText(), "1", "restore preserves document state");
  emit(id, assistant("The transcript changed while the report was open."));
  await page.getByText("The transcript changed while the report was open.", { exact: true }).waitFor({ state: "attached" });
  assert.equal(await originalFrame.evaluate(el => el === document.querySelector('#html-preview-frame')), true, "transcript update preserves the same iframe");
  assert.equal(counts.get(paths["interactive.html"]), 1, "expand and transcript updates do not refetch");
  const downloadEvent = page.waitForEvent("download");
  await page.locator("#file-download").click();
  const download = await downloadEvent;
  assert.deepEqual(readFileSync(await download.path()), interactive, "download contains original bytes without the trusted prefix");
  assert.equal(download.suggestedFilename(), "interactive.html");
  await page.locator("#file-reload").click(); await ready();
  assert.equal(await frame().locator("#count").innerText(), "0", "reload resets script state");
  assert.equal(counts.get(paths["interactive.html"]), 2, "reload performs a fresh file request");
  await page.locator("#file-back").click();
  await page.locator("#file-sheet .file-body").waitFor();
  assert.equal(await page.locator("#html-preview-frame").count(), 0, "back destroys the iframe");
  await page.keyboard.press("Escape");
  assert.equal(await link("README.md").evaluate(el => el === document.activeElement), true, "closing restores keyboard focus");

  await open("large.HTM"); await ready();
  assert.equal(await frame().locator("#large").innerText(), "Complete large report", "32 MiB HTML survives the ordinary 24 MiB cache limit");
  assert.equal(await frame().evaluate(() => document.body.dataset.complete), "yes");
  await page.locator("#file-close").click();
  await open("interactive.html"); await ready(); await page.locator("#file-close").click();
  assert.equal(counts.get(paths["interactive.html"]), 3, "HTML is not retained in the ordinary file cache");

  for (const [name, reason] of [["too-large.html", /32/], ["short.html", /incomplete/], ["overflow.html", /32 MiB/], ["missing.html", /missing.html/]]) {
    await open(name);
    await page.locator("#html-preview-status.sheet-error").waitFor();
    assert.match(await page.locator("#html-preview-status").innerText(), reason, name);
    assert.equal(await page.locator("#html-preview-frame").count(), 0, "failed or partial transfers never execute HTML");
    assert.equal(await page.locator("#file-reload").isEnabled(), true);
    await page.locator("#file-close").click();
  }
  for (const name of ["error.html", "reject.html"]) {
    await open(name); await page.locator("#html-preview-status.sheet-error").waitFor();
    assert.match(await page.locator("#html-preview-status").innerText(), /script failed/);
    assert.equal(await page.locator("#file-download").isEnabled(), true, "script failures retain original download");
    await page.locator("#file-close").click();
  }

  await open("slow.html");
  await page.waitForFunction(() => document.querySelector('#html-preview-status').textContent.startsWith('Reading'));
  await assertEventually(() => counts.get(paths["slow.html"]) === 1 && slowRelease);
  assert.equal(await page.locator("#html-preview-frame").count(), 0, "partial body does not render");
  await page.locator("#file-close").click();
  await assertEventually(() => slowAbort >= 1, "close aborts body transfer");
  slowRelease();
  assert.equal(await page.locator("#file-sheet").count(), 0, "late completion cannot reopen the sheet");
  await open("slow.html"); await assertEventually(() => counts.get(paths["slow.html"]) === 2);
  await page.evaluate(id => { location.hash = `#/s/${id}`; }, otherId);
  await page.locator("#file-sheet").waitFor({ state: "detached" });
  await assertEventually(() => slowAbort >= 2, "session change aborts old file transfer");
  await page.goto(`${base}/#/s/${id}`);
  await open("slow.html"); await assertEventually(() => counts.get(paths["slow.html"]) === 3);
  await page.locator("#file-reload").click();
  await assertEventually(() => slowAbort >= 3 && counts.get(paths["slow.html"]) === 4, "reload aborts old transfer and starts a new one");
  await page.locator("#file-close").click();

  await link("README.md").click();
  await page.locator("#file-sheet .file-body").waitFor();
  const beforeBackAbort = slowAbort;
  const beforeBackRequest = counts.get(paths["slow.html"]);
  await page.locator("#file-sheet .file-link", { hasText: "slow report" }).click();
  await assertEventually(() => counts.get(paths["slow.html"]) === beforeBackRequest + 1);
  await page.locator("#file-back").click();
  await page.locator("#file-sheet .file-body").waitFor();
  await assertEventually(() => slowAbort > beforeBackAbort, "back to Markdown aborts the HTML body transfer");
  await page.locator("#file-close").click();

  const popups = [];
  page.on("popup", popup => popups.push(popup));
  await open("evil.html"); await ready();
  const isolation = await frame().evaluate(() => isolation);
  assert.equal(isolation.parent, "denied"); assert.equal(isolation.storage, "denied"); assert.equal(isolation.cookie, "denied");
  assert.equal(isolation.popup, "denied");
  assert.equal(isolation.top, "denied");
  assert.equal(isolation.origin, "null");
  await frame().locator("#submit").click();
  await frame().locator("#navigate").click();
  await page.waitForTimeout(150);
  assert.equal(frame().url().startsWith(base), false, "parent frame-src blocks navigation to the hub");
  assert.equal(probes, 0, "same-origin and external network probes never reached a server");
  assert.match(await page.locator(".html-preview-note").innerText(), /blocked.*embedded/i);
  assert.equal(popups.length, 0);
  // A different window, oversized data and arbitrary commands carry no authority.
  await page.evaluate(() => {
    postMessage({ kind: 'agent-remote-html-preview', type: 'escape', detail: '' }, '*');
    postMessage({ kind: 'agent-remote-html-preview', type: 'error', detail: 'x'.repeat(10000) }, '*');
  });
  assert.equal(await page.locator("#file-sheet").count(), 1);
  for (const name of ["navigate.html", "refresh.html", "rewrite.html"]) {
    await page.locator("#file-close").click(); await open(name);
    await page.locator("#html-preview-frame").waitFor();
    if (name === "rewrite.html") await frame().locator('#rewritten').waitFor();
    await page.waitForTimeout(150);
    assert.equal(probes, 0, `${name}: deleting CSP, replacing the document or navigating cannot permit requests`);
    assert.equal(frame().url().startsWith(base) || frame().url().startsWith(external), false, "navigation never reaches the probe origin");
  }
  await page.locator("#file-close").click();
  await open("interactive.html"); await ready();
  await frame().locator("#increment").focus(); await page.keyboard.press("Escape");
  await page.locator("#file-sheet").waitFor({ state: "detached" });
  assert.equal(await link("interactive.html").evaluate(el => el === document.activeElement), true, "Escape inside iframe closes and restores focus");
  assert.equal(await page.evaluate(() => localStorage.getItem('agent-remote.token')), 'test-token');
  assert.equal(await page.evaluate(() => document.body.dataset.pwned), undefined);

  // Accelerate only preview deadlines, retaining real fetch/body abort behaviour.
  const timing = await browser.newContext({ viewport: { width: 390, height: 844 } });
  await timing.addInitScript(() => {
    if (window !== window.top) return;
    localStorage.setItem('agent-remote.token', 'test-token');
    const original = window.setTimeout;
    window.setTimeout = (fn, ms, ...args) => original(fn, ms === 90000 || ms === 15000 ? 250 : ms, ...args);
  });
  const phone = await timing.newPage(); await phone.goto(`${base}/#/s/${id}`);
  await phone.locator(`#transcript .file-link[data-path="${paths['stall.html']}"]`).click();
  await phone.locator('#html-preview-status.sheet-error').waitFor();
  assert.match(await phone.locator('#html-preview-status').innerText(), /within 90s/, "deadline covers a body stalled after successful headers");
  await assertEventually(() => stalledAbort > 0);
  await phone.locator('#file-close').click();
  await phone.locator(`#transcript .file-link[data-path="${paths['never-ready.html']}"]`).click();
  await phone.locator('#html-preview-status.sheet-error').waitFor();
  assert.match(await phone.locator('#html-preview-status').innerText(), /ready within 15s/);
  assert.equal(await phone.locator('#file-download').isEnabled(), true, "readiness timeout offers original download");
  const phoneBox = await phone.locator('.html-sheet').boundingBox();
  assert.equal(phoneBox.width, 390); assert.equal(phoneBox.height, 844, "HTML fills the mobile viewport");
  await timing.close();
  // Fixture failures occur inside the sandbox and are reported in the parent; the app is intact.
  assert.ok(appErrors.every(message => /plot initialization failed|plot rejected/.test(message)), `unexpected app errors: ${appErrors.join('; ')}`);
  console.log(`html-preview-ui (${engine}): all passed`);
} finally {
  await browser.close(); wss.close(); server.closeAllConnections(); server.close(); probe.closeAllConnections(); probe.close();
  rmSync(work, { recursive: true, force: true });
}
async function assertEventually(check, message = "condition reached") {
  const deadline = Date.now() + 5000;
  while (!check() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
  assert.ok(check(), message);
}
