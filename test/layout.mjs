// The responsive shell, in a real browser.
//
// A grid whose columns come from custom properties cannot be verified by
// reading the source or by typechecking it — `--list: 0px` and a region that
// is `display: none` look identical in the stylesheet and are completely
// different on screen. So this drives the built app at three widths and asks
// the browser what it actually laid out.
//
// It needs no hub: the shell renders before the socket connects, which is the
// whole point of the region split. A token is planted in localStorage so the
// app gets past pairing; the WebSocket then fails and the banner says so,
// which is correct and irrelevant here.
//
//   npm run build && node test/layout.mjs [--shots <dir>]
import { createHttpServer } from "../packages/hub/dist/http.js";
import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

// Deliberately NOT a dependency of this repo. Every other file in test/ runs
// with nothing but node, and a browser engine is a poor thing to make everyone
// download to run the suite — so this one asks for it only when it is run.
//
//   npm i --no-save playwright && npx playwright install chromium-headless-shell
let chromium;
try {
  ({ chromium } = await import("playwright"));
} catch {
  console.error(
    "\nthis check needs playwright, which is not a dependency of this repo:\n" +
      "  npm i --no-save playwright && npx playwright install chromium-headless-shell\n",
  );
  process.exit(2);
}

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "packages", "client", "dist");
const shotsAt = process.argv.indexOf("--shots");
const SHOTS = shotsAt === -1 ? undefined : process.argv[shotsAt + 1];
if (SHOTS) mkdirSync(SHOTS, { recursive: true });

let failures = 0;
const check = (label, ok, detail = "") => {
  console.log(`  ${ok ? "ok  " : "FAIL"} ${label}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};

const server = createHttpServer({ root: ROOT, log: () => {} });
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${server.address().port}`;

const browser = await chromium.launch();
const context = await browser.newContext();
// Past the pairing screen. The value is never checked by anything that runs here.
await context.addInitScript(() => localStorage.setItem("agent-remote.token", "test-token"));
const page = await context.newPage();
await page.emulateMedia({ reducedMotion: "reduce" });

/** What the browser actually laid out, rather than what the stylesheet says. */
const layout = () =>
  page.evaluate(() => {
    const seen = (id) => {
      const el = document.getElementById(id);
      if (!el) return null;
      const box = el.getBoundingClientRect();
      return { shown: getComputedStyle(el).display !== "none" && getComputedStyle(el).visibility !== "hidden" && box.width > 0, width: Math.round(box.width) };
    };
    return {
      pane: document.documentElement.dataset.pane,
      section: document.documentElement.dataset.section,
      columns: getComputedStyle(document.getElementById("shell")).gridTemplateColumns,
      rail: seen("rail"),
      list: seen("list-region"),
      detail: seen("detail-region"),
      drawer: document.documentElement.dataset.drawer,
      routes: location.hash,
    };
  });

await page.goto(base, { waitUntil: "domcontentloaded" });
await page.waitForSelector("#shell");

// Both phone and tablet reserve all width for the conversation.
for (const width of [320, 390, 834, 939]) {
  console.log(`\ncompact viewport — ${width}`);
  await page.setViewportSize({ width, height: 844 });
  await page.waitForTimeout(180);
  let l = await layout();
  check("one full-width content pane", l.detail.shown && l.detail.width === width && !l.list.shown, JSON.stringify(l));
  await page.locator("#detail-region [data-toggle-sidebar]").click();
  await page.waitForTimeout(180);
  l = await layout();
  check("drawer fits within the viewport", l.list.shown && l.list.width <= width * 0.89 && l.detail.width === width);
  check("background cannot receive focus while the drawer is open", await page.locator("#detail-region").evaluate((el) => el.inert));
  await page.keyboard.press("Escape");
  await page.waitForTimeout(180);
  check("Escape closes it and restores focus", await page.evaluate(() => document.activeElement?.matches("#detail-region [data-toggle-sidebar]")));
  check("no horizontal page overflow", await page.evaluate(() => document.documentElement.scrollWidth === innerWidth));
  if (SHOTS) await page.screenshot({ animations: "disabled", path: join(SHOTS, `compact-${width}.png`) });
}
console.log("\ndesktop — 1440 x 900");
await page.setViewportSize({ width: 1440, height: 900 });
await page.waitForTimeout(180);
{
  const l = await layout();
  check("sidebar, content and an idle inspector track", l.columns.split(" ").length === 3 && l.columns.endsWith("0px"), l.columns);
  check("one 288px sidebar", l.list.shown && l.list.width === 288 && l.rail === null);
  check("conversation takes the remainder", l.detail.width === 1440 - 288);
  await page.locator("#list-region [data-toggle-sidebar]").click();
  check("collapse gives the entire width to content", (await layout()).detail.width === 1440);
  await page.reload({ waitUntil: "domcontentloaded" });
  check("desktop collapse preference survives reload", !(await layout()).list.shown);
  await page.locator("#detail-region [data-toggle-sidebar]").click();
  if (SHOTS) await page.screenshot({ animations: "disabled", path: join(SHOTS, "desktop-new-chat.png") });
}

console.log("\nSIDEBAR SHORTCUT AND RESIZE");
const sidebarWidth = () => page.locator("#list-region").evaluate((el) => Math.round(el.getBoundingClientRect().width));
const dragSidebar = async (delta) => {
  const rect = await page.locator("#sidebar-resize").boundingBox();
  await page.mouse.move(rect.x + rect.width / 2, rect.y + 100);
  await page.mouse.down();
  await page.mouse.move(rect.x + rect.width / 2 + delta, rect.y + 100, { steps: 6 });
  await page.mouse.up();
};
await page.keyboard.press("Control+b");
check("Ctrl+B closes the sidebar and hides its resize edge", !(await layout()).list.shown && !(await page.locator("#sidebar-resize").isVisible()));
await page.keyboard.press("Control+b");
check("Ctrl+B reopens the sidebar", (await layout()).list.shown);
await dragSidebar(92);
check("dragging right expands the sidebar and shrinks the conversation", await sidebarWidth() === 380 && (await layout()).detail.width === 1440 - 380);
check("the new width is saved", await page.evaluate(() => localStorage.getItem("agent-remote.sidebarWidth")) === "380");
await page.keyboard.press("Control+b");
await page.keyboard.press("Control+b");
check("closing and reopening keeps the custom width", await sidebarWidth() === 380);
await page.reload({ waitUntil: "domcontentloaded" });
check("custom width survives a reload", await sidebarWidth() === 380);
await dragSidebar(-80);
check("dragging left narrows the sidebar", await sidebarWidth() === 300);
await page.locator("#sidebar-resize").focus();
await page.keyboard.press("ArrowRight");
check("the separator also supports keyboard resizing", await sidebarWidth() === 310 && await page.locator("#sidebar-resize").getAttribute("aria-valuenow") === "310");
const handleRect = await page.locator("#sidebar-resize").boundingBox();
await page.mouse.move(handleRect.x + 4, 100);
await page.mouse.down();
await page.mouse.move(handleRect.x + 144, 100, { steps: 4 });
await page.keyboard.press("Escape");
await page.mouse.up();
check("Escape cancels a drag without losing the previous width", await sidebarWidth() === 310 && await page.evaluate(() => !document.documentElement.hasAttribute("data-resizing-sidebar")));
await dragSidebar(-500);
check("a drag cannot erase the sidebar contents", await sidebarWidth() === 220);
await dragSidebar(900);
check("a drag leaves room for the conversation", await sidebarWidth() === 600 && (await layout()).detail.width >= 480);
await page.setViewportSize({ width: 1000, height: 900 });
await page.waitForFunction(() => document.getElementById("list-region").getBoundingClientRect().width === 520);
check("narrowing the window constrains the visible sidebar", await sidebarWidth() === 520);
await page.setViewportSize({ width: 390, height: 844 });
await page.keyboard.press("Control+b");
await page.waitForTimeout(180);
check("a custom desktop width does not stretch the phone drawer", await sidebarWidth() <= 320 && !(await page.locator("#sidebar-resize").isVisible()));
await page.keyboard.press("Escape");
await page.setViewportSize({ width: 1440, height: 900 });
await page.waitForFunction(() => document.getElementById("list-region").getBoundingClientRect().width === 600);
check("returning to desktop restores the preferred width", await sidebarWidth() === 600);
await page.locator("#sidebar-resize").dblclick();
check("double-click resets the sidebar width", await sidebarWidth() === 288);

// ── inspector column ───────────────────────────────────────────────────────
// The interaction that opens it needs a hub, a session and a tool call, so it
// is exercised by hand rather than here. What IS worth pinning here is the
// layout contract: the column costs the transcript nothing until a call is
// actually selected, and does not exist at all on a screen too narrow to
// afford it — the two ways this feature could quietly ruin the desktop.
console.log("\ninspector column");
{
  const measure = async (width) => {
    await page.setViewportSize({ width, height: 900 });
    await page.waitForTimeout(120);
    return page.evaluate(() => {
      const read = () => ({
        inspector: Math.round(document.getElementById("inspector-region").getBoundingClientRect().width),
        detail: Math.round(document.getElementById("detail-region").getBoundingClientRect().width),
      });
      const idle = read();
      document.documentElement.dataset.inspect = "on";
      const open = read();
      delete document.documentElement.dataset.inspect;
      return { idle, open };
    });
  };

  const wide = await measure(1600);
  check("idle, the column takes nothing", wide.idle.inspector === 0, `${wide.idle.inspector}px`);
  check("selected, it opens to 380", wide.open.inspector === 380, `${wide.open.inspector}px`);
  check("and the transcript pays exactly that", wide.idle.detail - wide.open.detail === 380, `${wide.idle.detail} → ${wide.open.detail}`);

  const wider = await measure(1900);
  check("a very wide screen gives it 440", wider.open.inspector === 440, `${wider.open.inspector}px`);

  const narrow = await measure(1200);
  check("below 1400 it never opens", narrow.open.inspector === 0, `${narrow.open.inspector}px`);
  check("and the transcript keeps its full width", narrow.open.detail === narrow.idle.detail, `${narrow.open.detail}px`);
}

console.log("\ninspector resizing");
await page.setViewportSize({ width: 1600, height: 900 });
await page.evaluate(() => { document.documentElement.dataset.inspect = "on"; });
const inspectorWidth = () => page.locator("#inspector-region").evaluate(el => Math.round(el.getBoundingClientRect().width));
const dragInspector = async (delta, cancel = false) => {
  const rect = await page.locator("#inspector-resize").boundingBox();
  await page.mouse.move(rect.x + 4, rect.y + 100);
  await page.mouse.down();
  await page.mouse.move(rect.x + 4 + delta, rect.y + 100, { steps: 5 });
  if (cancel) await page.keyboard.press("Escape");
  await page.mouse.up();
};
await dragInspector(-120);
check("dragging the left edge left widens the tool panel", await inspectorWidth() === 500);
check("the tool panel width is saved", await page.evaluate(() => localStorage.getItem("agent-remote.inspectorWidth")) === "500");
await dragInspector(60);
check("dragging right narrows it", await inspectorWidth() === 440);
await page.locator("#inspector-resize").press("ArrowLeft");
check("keyboard resizing moves the left edge", await inspectorWidth() === 450 && await page.locator("#inspector-resize").getAttribute("aria-valuenow") === "450");
await dragInspector(-100, true);
check("Escape cancels without closing the panel", await inspectorWidth() === 450 && await page.evaluate(() => !document.documentElement.hasAttribute("data-resizing-inspector")));
await page.reload({ waitUntil: "domcontentloaded" });
await page.waitForSelector("#start-chat");
await page.evaluate(() => { document.documentElement.dataset.inspect = "on"; });
check("tool panel width survives reload", await inspectorWidth() === 450);
await page.locator("#inspector-resize").press("End");
check("maximum width leaves a readable conversation", await inspectorWidth() === 832 && (await layout()).detail.width >= 480);
await page.setViewportSize({ width: 1400, height: 900 });
await page.waitForTimeout(120);
check("viewport shrink constrains the panel", await inspectorWidth() === 632 && (await layout()).detail.width >= 480);
await page.setViewportSize({ width: 1600, height: 900 });
await page.waitForTimeout(120);
check("viewport growth restores the chosen width", await inspectorWidth() === 832);
await page.locator("#inspector-resize").press("Home");
check("minimum panel width keeps output usable", await inspectorWidth() === 320);
await page.locator("#inspector-resize").dblclick();
check("double-click restores the responsive default", await inspectorWidth() === 380 && await page.evaluate(() => localStorage.getItem("agent-remote.inspectorWidth")) === null);
await page.evaluate(() => { delete document.documentElement.dataset.inspect; });
check("closing the panel hides its resize handle", !(await page.locator("#inspector-resize").isVisible()));

// ── navigation ─────────────────────────────────────────────────────────────
await page.setViewportSize({ width: 1440, height: 900 });
await page.waitForTimeout(120);
console.log("\nnavigation");
{
  await page.click('#search-chats');
  await page.waitForTimeout(120);
  let l = await layout();
  check("Browse history switches section", l.section === "codex", l.section);
  check("and the URL follows", l.routes === "#/history", l.routes);
  check("shared recents remain beside history", l.list.shown && l.detail.shown);

  await page.goBack();
  await page.waitForTimeout(120);
  l = await layout();
  check("back returns to sessions", l.section === "sessions" && l.routes === "#/sessions", `${l.section} ${l.routes}`);

  await page.goForward();
  await page.waitForTimeout(120);
  l = await layout();
  check("forward returns to codex", l.section === "codex", `${l.section} ${l.routes}`);
}

// ── the shell survives a reload at a deep link ─────────────────────────────
console.log("\ndeep link");
{
  // A session id no roster will ever contain: the app must fall back to the
  // list rather than hanging on a screen that cannot be built, and must not
  // leave a history entry that bounces back to itself.
  await page.goto(`${base}/#/s/does-not-exist`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("#shell");
  await page.waitForTimeout(150);
  const l = await layout();
  check("a stale session link falls back to the list", l.list.shown, l.routes);
  check("and rewrites the URL rather than stacking on it", l.routes === "#/sessions", l.routes);
}

// Existing Codex bookmarks remain usable after the generic history route.
await page.goto(`${base}/#/codex`, { waitUntil: "domcontentloaded" });
check("old history bookmarks redirect to the shared browser", (await layout()).routes === "#/history");

// ── the crash reporter stayed quiet ────────────────────────────────────────
console.log("\nno errors");
{
  const crash = await page.$("#crash");
  check("nothing threw during any of that", crash === null);
}

if (SHOTS) console.log(`\nscreenshots in ${SHOTS}`);
await browser.close();
server.close();
console.log(`\n${failures ? `${failures} FAILED` : "all checks passed"}\n`);
process.exit(failures ? 1 : 0);
