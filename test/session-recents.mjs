// Session Recents in a real browser: lifecycle dots, archive filtering,
// collapsed child trees, and phone/desktop density.
//
//   npm run build && node test/session-recents.mjs [--shots <dir>]
import { createHttpServer } from "../packages/hub/dist/http.js";
import { attachWebSocket } from "../packages/hub/dist/ws-client.js";
import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

let chromium;
try {
  ({ chromium } = await import("playwright"));
} catch {
  console.error("this check needs playwright (see test/layout.mjs)");
  process.exit(2);
}

let failures = 0;
const check = (label, ok, detail = "") => {
  console.log(`  ${ok ? "ok  " : "FAIL"} ${label}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};

const shotsAt = process.argv.indexOf("--shots");
const SHOTS = shotsAt === -1 ? undefined : process.argv[shotsAt + 1];
if (SHOTS) mkdirSync(SHOTS, { recursive: true });

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "packages", "client", "dist");
const ids = {
  parent: "10000000-0000-0000-0000-000000000000",
  child: "11000000-0000-0000-0000-000000000000",
  connected: "20000000-0000-0000-0000-000000000000",
  working: "30000000-0000-0000-0000-000000000000",
  unread: "40000000-0000-0000-0000-000000000000",
  archived: "50000000-0000-0000-0000-000000000000",
  codexSaved: "60000000-0000-0000-0000-000000000000",
  codexWorking: "70000000-0000-0000-0000-000000000000",
  dead: "80000000-0000-0000-0000-000000000000",
  dropped: "90000000-0000-0000-0000-000000000000",
  codexUnread: "a0000000-0000-0000-0000-000000000000",
  codexAnswered: "b0000000-0000-0000-0000-000000000000",
};
const T = Date.now();
const summary = (sessionId, title, over = {}) => ({
  sessionId,
  host: "lab",
  cwd: "/work/project",
  title,
  state: "running",
  createdAt: T - 10_000,
  lastActivity: T,
  seq: 1,
  busy: false,
  agent: "pi",
  ...over,
});
const sessions = [
  summary(ids.parent, "Parent analysis with a long name that must truncate before its controls", { lastActivity: T - 5_000 }),
  summary(ids.child, "Delegated child", { parentId: ids.parent, createdBy: "agent", agent: "codex", busy: true, lastActivity: T + 1_000 }),
  summary(ids.connected, "Connected allocation", { lastActivity: T - 10 * 60_000 }),
  summary(ids.working, "Working on forces", { agent: "codex", busy: true, lastActivity: T - 2_000, codexThreadId: ids.codexWorking }),
  summary(ids.unread, "Finished answer", { completedSeq: 20, seq: 20, lastActivity: T - 3_000 }),
  summary(ids.archived, "Old archived session with a deliberately long descriptive title", { state: "archived", completedSeq: 7, seq: 7, lastActivity: T - 3 * 86400_000 }),
  summary(ids.dead, "Child that could not start", { state: "dead", detail: "allocation failed", lastActivity: T - 4_000 }),
  summary(ids.dropped, "Answered then lost the link", { state: "reconnecting", detail: "hub restarted", completedSeq: 12, seq: 12, lastActivity: T - 6_000 }),
  summary(ids.codexAnswered, "Codex thread that answered", { completedSeq: 30, seq: 30, lastActivity: T - 86400_000 }),
];
const codexThreads = [
  {
    host: "lab",
    threadId: ids.codexSaved,
    name: "Make a setup for orca_6_1_0_linux_x86-64_shared_openmpi418 and verify the installation in /beegfs/home/alice/projects/quantum_chemistry/orca_6_1_0_linux_x86-64_shared_openmpi418 with a small molecule calculation.",
    cwd: "/home/alice/projects/mattersim/experiments",
    bytes: 100,
    modified: T - 4 * 60_000,
  },
  {
    host: "lab",
    threadId: ids.codexWorking,
    name: "Codex force analysis",
    cwd: "/work/forces",
    bytes: 100,
    modified: T - 2 * 60_000,
    activeSessionId: ids.working,
  },
  {
    host: "lab",
    threadId: ids.codexUnread,
    name: "Codex thread with an unread answer",
    cwd: "/work/answers",
    bytes: 100,
    modified: T - 60_000,
    activeSessionId: ids.codexAnswered,
  },
];
const hostStatuses = [
  { name: "lab", runner: "slurm", connected: true, sessions: 6, busy: 2, lastActivity: T, node: "cnode21", jobId: "job7781", expiresAt: T + 80 * 60_000 },
  { name: "site2", runner: "slurm", connected: false, sessions: 1, busy: 0, lastActivity: T - 10 * 60_000 },
];
const renamed = [];
const deleted = [];
const archived = [];
const created = [];
const historyReads = [];
const fakeLog = (item) => ({
  meta: item,
  seq: item.seq,
  replay: async () => [],
  historyBefore: () => ({ entries: [{ type: "event", sessionId: item.sessionId, seq: 1, event: { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "The calculations are ready to review.\n\nBoth paths have converged. The endpoint energies and the barrier profile are available in the latest results.\n\n- Review the energy profile\n- Compare the two endpoints\n- Check the remaining forces" }] } } }], hasOlder: false }),
  reasoningAt: async () => [],
  stepsBetween: async () => ({ entries: [], omitted: 0 }),
});
const logs = new Map(sessions.map((item) => [item.sessionId, fakeLog(item)]));
let logListener;
let rosterListener;
const registry = {
  subscribe: (listener) => { logListener = listener; return () => {}; },
  subscribeRoster: (listener) => { rosterListener = listener; return () => {}; },
  hostRoster: () => ({ hosts: ["lab", "site2"], historyHosts: ["lab", "site2"], historyAgents: { lab: "codex", site2: "codex" }, historySources: [{ host: "lab", agent: "codex" }, { host: "lab", agent: "pi" }, { host: "site2", agent: "codex" }], hostAgents: { lab: ["pi", "codex", "claude-code"], site2: ["codex"] }, defaultAgents: { lab: "pi", site2: "codex" } }),
  hostStatuses: () => hostStatuses,
  list: () => sessions,
  get: (sessionId) => logs.get(sessionId),
  isBusy: (sessionId) => sessions.find((item) => item.sessionId === sessionId)?.busy === true,
  ensureAttached: async () => {},
  models: async (sessionId) => ({ sessionId, models: [], available: false, reasoningLevels: [] }),
  codexHistoryPage: async (host, limit, cursor, agent) => {
    historyReads.push({ host, limit, cursor, agent });
    if (agent === "pi") return { threads: [{ ...codexThreads[0], threadId: "/native/pi-session.jsonl", name: "Saved Pi calculation", agent }], hasMore: false };
    if (host === "site2") return { threads: [{ ...codexThreads[0], host: "site2", name: "Other host, same thread id" }], hasMore: false };
    return cursor ? { threads: [{ ...codexThreads[0], threadId: "older-thread", name: "Older saved conversation", modified: T - 4 * 86400_000 }], hasMore: false } : { threads: codexThreads, hasMore: true, nextCursor: "lab-page-2" };
  },
  codexHistoryRead: async (host, threadId, before, through, agent) => ({ entries: [{ seq: 1, kind: "assistant", text: agent === "pi" ? "Saved Pi transcript" : `Saved conversation from ${host}` }], through: 1, hasOlder: false }),
  rename: (sessionId, title) => {
    const session = sessions.find((item) => item.sessionId === sessionId);
    if (!session) throw new Error("unknown session");
    session.title = title;
    renamed.push({ sessionId, title });
  },
  create: async (opts) => {
    created.push(opts);
    const session = summary(`c${created.length}0000000-0000-0000-0000-000000000000`.slice(0, 36), "New session", { host: opts.host, agent: opts.agent });
    sessions.push(session);
    logs.set(session.sessionId, fakeLog(session));
    return { meta: { ...session, cwd: opts.cwd ?? "/host/default" } };
  },
  archive: async (sessionId) => {
    const session = sessions.find((item) => item.sessionId === sessionId);
    if (!session) throw new Error("unknown session");
    session.state = "archived";
    session.detail = "history only";
    archived.push(sessionId);
  },
  close: async (sessionId) => {
    const index = sessions.findIndex((item) => item.sessionId === sessionId);
    if (index < 0) throw new Error("unknown session");
    sessions.splice(index, 1);
    logs.delete(sessionId);
    deleted.push(sessionId);
  },
};

const server = createHttpServer({ root: ROOT, log: () => {} });
const presence = { attach: () => {}, detach: () => {}, drop: () => {} };
attachWebSocket({ server, registry, presence, token: "test-token", version: "test", log: () => {} });
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${server.address().port}`;

const browser = await chromium.launch();
const context = await browser.newContext();
await context.addInitScript(() => localStorage.setItem("agent-remote.token", "test-token"));
const page = await context.newPage();
await page.setViewportSize({ width: 1280, height: 800 });
await page.goto(base, { waitUntil: "domcontentloaded" });
await page.waitForSelector(`.session-open[data-id="${ids.parent}"]`);

console.log("\nSHARED SIDEBAR");
check("one compact sidebar replaces the rail", await page.locator("#list-region").evaluate((el) => el.getBoundingClientRect().width === 288) && (await page.locator("#rail").count()) === 0);
check("host details start closed", (await page.locator("#hosts-sheet").count()) === 0);
const listBeforeHosts = await page.locator("#list").evaluate((el) => el.getBoundingClientRect().height);
await page.locator("#hosts-nav").click();
check("host details retain node, allocation and busy-session information", (await page.locator("#tunnels").innerText()).includes("cnode21") && (await page.locator("#tunnels").innerText()).includes("2 working"));
check("disconnected hosts remain visible without assuming the allocation ended", (await page.locator("#tunnels").innerText()).includes("allocation unknown"));
check("and open over the conversations rather than taking their height", await page.locator("#list").evaluate((el) => el.getBoundingClientRect().height) === listBeforeHosts);
await page.keyboard.press("Escape");

// Agent and host are one control on the Recents heading rather than two
// selects on a row of their own — the row was the width of the column, spent
// permanently on saying "All agents / All hosts".
const chooseFilter = async (target, kind, name) => {
  await target.locator(`[data-recent-filter="${kind}"]`).click();
  await target.getByRole("button", { name, exact: true }).click();
};
const pickFilter = async (target, name) => {
  await target.locator("#recent-filter").click();
  const kind = ["Codex", "All agents"].includes(name) ? "agent" : "host";
  await chooseFilter(target, kind, name);
  await target.keyboard.press("Escape");
};
check("the filters do not take a row from the conversations", (await page.locator("#recent-filters").count()) === 0);
check("and read as an icon while nothing is filtered", await page.locator("#recent-filter").getAttribute("data-on") === "false");
await pickFilter(page, "Codex");
check("agent filtering reveals matching children independently", await page.locator(`[data-id="${ids.child}"]`).isVisible() && (await page.locator(`[data-id="${ids.parent}"]`).count()) === 0);
// A list quietly missing half its conversations, with nothing on screen to
// explain it, is what hiding the filters could have cost.
check("an active filter says so in words", await page.locator("#recent-filter").innerText() === "Codex" && await page.locator("#recent-filter").getAttribute("data-on") === "true");
check("and says so to a screen reader too", (await page.locator("#recent-filter").getAttribute("aria-label")).includes("Codex"));
await pickFilter(page, "site2");
check("host filtering composes with agent", (await page.locator(".session-open").count()) === 0 && await page.getByText("No chats match these filters.").isVisible());
check("both filters are named at once", await page.locator("#recent-filter").innerText() === "Codex · site2");
// The two share one narrow row, and the sidebar is resizable. A caption that
// fits must be shown whole; one that cannot must be the half that gives way,
// because a host is called whatever its ssh config calls it and the heading
// is two fixed words.
const headingFit = () => page.locator(".recents-heading").evaluate((row) => {
  const toggle = row.querySelector(".section-toggle");
  const value = row.querySelector(".filter-pick-value");
  return {
    headingClipped: toggle.scrollWidth > Math.ceil(toggle.clientWidth),
    captionClipped: value.scrollWidth > Math.ceil(value.clientWidth),
    overlaps: toggle.getBoundingClientRect().right > row.querySelector(".filter-pick").getBoundingClientRect().left + 1,
  };
});
const fits = await headingFit();
check("a caption with room is shown whole", !fits.captionClipped && !fits.headingClipped && !fits.overlaps, JSON.stringify(fits));
await page.locator(".filter-pick-value").evaluate((el) => { el.textContent = "Claude Code · site2-cluster-login-node"; });
const crowded = await headingFit();
check("and a caption without room truncates rather than crowding the heading",
  crowded.captionClipped && !crowded.headingClipped && !crowded.overlaps, JSON.stringify(crowded));
await pickFilter(page, "All hosts");
await pickFilter(page, "All agents");
await page.locator("#recent-filter").click();
check("filters use a compact two-field dialog", await page.getByRole("dialog", { name: "Filter chats" }).isVisible() && await page.locator(".filter-menu").evaluate(el => el.getBoundingClientRect().height < 160));
check("reset is disabled when filters are clear", await page.locator("[data-reset-filters]").isDisabled());
await chooseFilter(page, "agent", "Codex");
await chooseFilter(page, "host", "site2");
check("both filters can change without reopening the popover", await page.locator("#recent-filter").innerText() === "Codex · site2");
await page.locator("[data-reset-filters]").click();
check("Reset clears both fields and the active summary", (await page.locator('[data-recent-filter="agent"]').innerText()).includes("All agents") && (await page.locator('[data-recent-filter="host"]').innerText()).includes("All hosts") && await page.locator("#recent-filter").getAttribute("data-on") === "false");
await page.locator('[data-recent-filter="host"]').focus();
await page.keyboard.press("Tab");
check("Tab stays inside the filter popover", await page.locator('[data-recent-filter="agent"]').evaluate(el => document.activeElement === el));
if (SHOTS) await page.screenshot({ animations: "disabled", path: join(SHOTS, "desktop-filters.png") });
await page.locator('[data-recent-filter="agent"]').click();
check("custom options mark the selected value with a check", await page.getByRole("button", { name: "All agents", exact: true }).getAttribute("aria-pressed") === "true" && await page.locator('.filter-option[aria-pressed="true"] .ui-icon').count() === 1);
if (SHOTS) await page.screenshot({ animations: "disabled", path: join(SHOTS, "desktop-filter-options.png") });
await page.keyboard.press("End");
check("keyboard navigation reaches the last option", await page.locator(".filter-option").last().evaluate(el => document.activeElement === el));
await page.keyboard.press("Escape");
check("Escape returns from options to fields", await page.locator('[data-recent-filter="agent"]').isVisible());
await page.keyboard.press("Escape");
check("Escape closes filters and restores trigger focus", !(await page.locator(".filter-menu").isVisible()) && await page.locator("#recent-filter").evaluate(el => document.activeElement === el));
check("clearing both returns the button to an icon", await page.locator("#recent-filter").getAttribute("data-on") === "false" && await page.locator("#recent-filter").innerText() === "");
check("all dates appear directly in Recents", await page.locator("#list .date-heading").count() === 0 && await page.locator(`[data-id="${ids.archived}"]`).isVisible() && await page.locator(`[data-id="${ids.codexAnswered}"]`).isVisible());
check("search sits beside the sidebar toggle without an inline field", await page.locator("#chat-search").count() === 0 && await page.locator("#search-chats").evaluate((el) => el.nextElementSibling.matches("[data-toggle-sidebar]")));
await page.locator("#search-chats").click();
check("search opens Browse history and focuses its field", await page.locator("#history-search").evaluate((el) => document.activeElement === el));
await page.locator("#history-search").fill("no matching conversation");
check("history search leaves Recents visible", await page.locator(`[data-id="${ids.parent}"]`).isVisible());
await page.locator("#history-search").fill("");
await page.locator("#new").click();
await page.keyboard.press("Control+k");
check("the search shortcut opens history and focuses its field", await page.locator("#history-search").evaluate((el) => document.activeElement === el));
await page.locator("#new").click();

console.log("\nCOLLAPSIBLE RECENTS");
const toggle = (key) => page.locator(`[data-collapse="${key}"]`);
await toggle("recents").click();
check("Recents closes its filter and list", !(await page.locator("#recent-filter").isVisible()) && !(await page.locator("#list").isVisible()));
await page.locator("#hosts-nav").click();
await page.reload({ waitUntil: "domcontentloaded" });
await page.waitForSelector('[data-collapse="recents"]');
check("Recents collapse survives reload", await toggle("recents").getAttribute("aria-expanded") === "false" && !(await page.locator("#list").isVisible()));
check("the Hosts card is a glance, and does not reopen itself on reload", (await page.locator("#hosts-sheet").count()) === 0);
await toggle("recents").click();
check("reopening Recents shows old and new chats together", await page.locator(`[data-id="${ids.parent}"]`).isVisible() && await page.locator(`[data-id="${ids.archived}"]`).isVisible());

console.log("\nNEW CHAT");
check("the default agent comes from the host configuration", (await page.locator("#agent-value").innerText()) === "Pi");
await page.locator("#agent-pick").click();
check("agent choices come from the roster", (await page.locator("[data-agent]").count()) === 3);
await page.getByRole("menuitem", { name: "Claude Code", exact: true }).click();
check("agent choice is remembered", await page.evaluate(() => localStorage.getItem("agent-remote.newSessionAgent")) === "claude-code");
check("an agent available on one host keeps that host selected", (await page.locator("#host-value").innerText()) === "lab" && await page.locator("#host-pick").isDisabled());
await page.locator("#agent-pick").click();
await page.getByRole("menuitem", { name: "Codex", exact: true }).click();
await page.locator("#host-pick").click();
await page.getByRole("menuitem", { name: "site2", exact: true }).click();
check("host selection preserves the chosen agent", (await page.locator("#agent-value").innerText()) === "Codex" && !(await page.locator("#agent-pick").isDisabled()));
check("host choice is remembered", await page.evaluate(() => localStorage.getItem("agent-remote.newSessionHost")) === "site2");
await page.reload({ waitUntil: "domcontentloaded" });
await page.waitForFunction(() => !document.getElementById("start-chat").disabled);
check("the remembered host survives authentication after reload", (await page.locator("#host-value").innerText()) === "site2");
await page.locator("#host-pick").click();
await page.getByRole("menuitem", { name: "lab", exact: true }).click();
await page.locator("#agent-pick").click();
await page.getByRole("menuitem", { name: "Claude Code", exact: true }).click();
await page.reload({ waitUntil: "domcontentloaded" });
await page.waitForFunction(() => !document.getElementById("start-chat").disabled);
check("the remembered agent survives authentication after reload", (await page.locator("#agent-value").innerText()) === "Claude Code");
if (SHOTS) await page.screenshot({ animations: "disabled", path: join(SHOTS, "desktop-new-chat.png") });
await page.locator("#start-chat").click();
await page.waitForSelector("#composer");
check("starting names the chosen host and agent", created.at(-1)?.host === "lab" && created.at(-1)?.agent === "claude-code" && created.at(-1)?.cwd === undefined);
check("new agents share the same recents", (await page.locator("#list").innerText()).includes("Claude Code"));

console.log("\nDESKTOP RECENTS");
check("sessions retain their tree controls", (await page.locator(".session-disclosure").count()) > 0);
check("old sessions remain without a dot", await page.locator(`[data-id="${ids.archived}"] .status-none`).evaluate((dot) => getComputedStyle(dot).visibility === "hidden"));
check("children start collapsed", (await page.locator(`[data-id="${ids.child}"]`).count()) === 0);
// Collapsing hides rows, not news: the working child above is invisible, so its
// parent's disclosure has to say something is happening down there.
check("a collapsed parent badges the working child it is hiding",
  await page.locator(`.session-disclosure[data-tree="${ids.parent}"].signal-working`).isVisible());
check("and says so to a screen reader",
  (await page.locator(`.session-disclosure[data-tree="${ids.parent}"]`).getAttribute("aria-label")).includes("Working inside"));
// A finished answer stays unread through a link drop and a hub restart: both
// leave a session `reconnecting`, and neither means anyone has read anything.
check("a dropped link does not silence an unread answer", await page.locator(`[data-id="${ids.dropped}"] .status-unread`).isVisible());
check("a dead child is distinguishable from dormant history", await page.locator(`[data-id="${ids.dead}"] .status-failed`).isVisible());
check("the failure is readable and its reason is accessible", (await page.locator(`[data-id="${ids.dead}"] .session-meta`).textContent()).includes("Failed") && (await page.locator(`[data-id="${ids.dead}"]`).getAttribute("title")).includes("allocation failed"));
check("archived history stays quiet — no dot and no detail",
  (await page.locator(`[data-id="${ids.archived}"] .session-detail`).count()) === 0);
check("connected is a solid neutral dot", await page.locator(`[data-id="${ids.connected}"] .status-connected`).isVisible());
check("working is a blue signalling dot", await page.locator(`[data-id="${ids.working}"] .status-working`).isVisible());
check("finished unread is green", await page.locator(`[data-id="${ids.unread}"] .status-unread`).isVisible());
check("rows show compact host and agent context", await page.locator(`[data-id="${ids.connected}"]`).evaluate((row) => {
  const meta = row.querySelector(".session-meta");
  return row.getBoundingClientRect().height <= 52 && meta.textContent.includes("lab") && meta.textContent.includes("Pi");
}));
check("long titles fade at the edge", await page.locator(`[data-id="${ids.archived}"] .session-title`).evaluate((title) => {
  const style = getComputedStyle(title);
  return title.scrollWidth > title.clientWidth && style.textOverflow === "clip" && style.webkitMaskImage !== "none";
}));
check("the smaller three-dot button has no box at rest", await page.locator(`[data-session-menu="${ids.connected}"]`).evaluate((button) => {
  const style = getComputedStyle(button, "::before");
  return style.width === "26px" && style.height === "26px" && style.borderRadius === "8px" && style.backgroundColor === "rgba(0, 0, 0, 0)";
}));
if (SHOTS) await page.screenshot({ animations: "disabled", path: join(SHOTS, "desktop-recents.png") });

await page.locator(`[data-id="${ids.archived}"]`).click();
check("archived detail has no duplicate top-right delete button", (await page.locator("#detail-region #remove").count()) === 0);

await page.locator(`[data-id="${ids.connected}"]`).click();
await page.waitForTimeout(50);
logListener?.(ids.connected, { type: "status", sessionId: ids.connected, seq: 2, ts: Date.now(), state: "running", detail: "reattached" });
await page.waitForTimeout(50);
await page.locator(`.session-disclosure[data-tree="${ids.parent}"]`).click();
check("a reconnect status does not reset the visible activity time", (await page.locator(`[data-id="${ids.connected}"]`).getAttribute("title")).includes("10m ago"));
await page.locator(`.session-disclosure[data-tree="${ids.parent}"]`).click();

await page.locator(`[data-session-menu="${ids.connected}"]`).hover();
check("mouse hover softly reveals the three-dot surround", await page.locator(`[data-session-menu="${ids.connected}"]`).evaluate((button) =>
  getComputedStyle(button, "::before").backgroundColor !== "rgba(0, 0, 0, 0)"));
await page.locator(`[data-session-menu="${ids.connected}"]`).click();
check("the three-dot menu offers Rename, Archive and Delete", await page.locator(".session-context-menu [role=menuitem]").allTextContents().then((items) =>
  JSON.stringify(items.map((item) => item.trim())) === JSON.stringify(["Rename", "Archive", "Delete"])));
if (SHOTS) await page.screenshot({ animations: "disabled", path: join(SHOTS, "desktop-session-menu.png") });
page.once("dialog", (dialog) => dialog.accept("Renamed allocation"));
await page.getByRole("menuitem", { name: "Rename" }).click();
await page.waitForSelector(`.session-title:text-is("Renamed allocation")`);
check("rename is sent to the hub and reflected in the row", renamed.at(-1)?.sessionId === ids.connected && renamed.at(-1)?.title === "Renamed allocation");

// Archive is the reversible half of stopping a session, and the only way to let
// go of an allocation without erasing the transcript.
await page.locator(`[data-session-menu="${ids.dropped}"]`).click();
page.once("dialog", (dialog) => dialog.accept());
await page.getByRole("menuitem", { name: "Archive" }).click();
await page.waitForSelector(`[data-id="${ids.dropped}"] .status-none`, { state: "attached" });
check("Archive stops the agent without erasing the transcript",
  archived.at(-1) === ids.dropped && deleted.includes(ids.dropped) === false);
check("and the row stays in the list, now quiet", (await page.locator(`[data-id="${ids.dropped}"]`).count()) === 1);

await page.locator(`[data-session-menu="${ids.archived}"]`).click();
check("a session that is already history is not offered Archive again",
  (await page.locator('.session-context-menu [data-session-action="archive"]').count()) === 0);
page.once("dialog", (dialog) => dialog.accept());
await page.getByRole("menuitem", { name: "Delete" }).click();
await page.waitForSelector(`[data-id="${ids.archived}"]`, { state: "detached" });
check("Delete uses the permanent session removal path", deleted.at(-1) === ids.archived);

await page.locator(`[data-session-menu="${ids.working}"]`).click();
check("archiving is refused mid-turn rather than interrupting the answer",
  await page.locator('.session-context-menu [data-session-action="archive"]').isDisabled());
// The menu is anchored to a row in an independently scrolling list, so once the
// list moves those coordinates describe a different session.
// Its opening frame arms dismissal after focus/scroll-into-view has settled.
await page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)));
await page.locator("#list").evaluate((list) => list.dispatchEvent(new Event("scroll", { bubbles: false })));
check("scrolling the list dismisses the menu rather than leaving it over another row",
  (await page.locator(".session-context-menu").count()) === 0);
await page.locator(`[data-session-menu="${ids.working}"]`).click();
await page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)));
await page.setViewportSize({ width: 1180, height: 800 });
// `setViewportSize` delivers `resize` asynchronously; the dismissal is what is
// under test, not how fast the browser gets round to announcing it.
await page.locator(".session-context-menu").waitFor({ state: "detached" });
check("and so does a resize", (await page.locator(".session-context-menu").count()) === 0);
await page.setViewportSize({ width: 1280, height: 800 });

await page.locator(`.session-disclosure[data-tree="${ids.parent}"]`).click();
const order = await page.locator(".session-open").evaluateAll((rows) => rows.map((row) => row.dataset.id));
const parentAt = order.indexOf(ids.parent);
check("the disclosure reveals the child directly after its parent", parentAt >= 0 && order[parentAt + 1] === ids.child, order.join(" "));
check("the disclosure reports its expanded state", await page.locator(`.session-disclosure[data-tree="${ids.parent}"]`).getAttribute("aria-expanded") === "true");
// Read marks and open trees are written on every finished turn and every
// disclosure tap, and nothing else ever removes from them — so the roster,
// which is authoritative about what still exists, has to.
check("a deleted session's read mark is not kept for the life of the profile", await page.evaluate((sessionId) => {
  const marks = JSON.parse(localStorage.getItem("agent-remote.readSessions") ?? "{}");
  return !(sessionId in marks);
}, ids.archived));
check("while a session that still exists keeps its open tree", await page.evaluate((sessionId) => {
  const trees = JSON.parse(localStorage.getItem("agent-remote.expandedSessionTrees") ?? "[]");
  return trees.includes(sessionId);
}, ids.parent));
if (SHOTS) await page.screenshot({ animations: "disabled", path: join(SHOTS, "desktop-recents-expanded.png") });

await page.locator(`[data-id="${ids.unread}"]`).click();
check("opening the answer clears its green dot", await page.locator(`[data-id="${ids.unread}"] .status-connected`).isVisible());
check("the read cursor persists on this browser", await page.evaluate((sessionId) => {
  const marks = JSON.parse(localStorage.getItem("agent-remote.readSessions") ?? "{}");
  return marks[sessionId] === 20;
}, ids.unread));

await page.locator('#search-chats').click();
await page.waitForSelector(`[data-thread="${ids.codexSaved}"]`);
console.log("\nSHARED HISTORY BROWSER");
await toggle("history:Today").click();
check("saved-history date groups collapse too", !(await page.locator("#history-today-rows").isVisible()) && await toggle("history:Today").getAttribute("aria-expanded") === "false");
await toggle("history:Today").click();
check("saved history opens in the main pane", (await page.locator("#detail-region #history-list").count()) === 1 && (await page.locator("#list .session-open").count()) > 0);
check("all history hosts are fetched", historyReads.some((request) => request.host === "lab") && historyReads.some((request) => request.host === "site2"));
check("identical thread ids on different hosts remain separate", (await page.locator(`[data-thread="${ids.codexSaved}"]`).count()) === 2);
const fullHistoryTitleFits = (target) => target.locator(`[data-host="lab"][data-thread="${ids.codexSaved}"] .session-title`).evaluate((el, expected) => {
  const style = getComputedStyle(el);
  return el.textContent === expected && style.maskImage === "none"
    && el.clientHeight > parseFloat(style.lineHeight)
    && el.scrollWidth === el.clientWidth && el.scrollHeight === el.clientHeight;
}, codexThreads[0].name);
check("desktop history shows the entire long title on wrapped lines", await fullHistoryTitleFits(page));
await page.locator("#history-host").selectOption("site2");
check("history filters select the right host", (await page.locator(".history-row").count()) === 1 && (await page.locator(".history-row").getAttribute("data-host")) === "site2");
await page.locator(".history-row").click();
await page.waitForSelector("text=Saved conversation from site2");
check("opening a duplicate id reads the chosen host", await page.getByText("Saved conversation from site2").isVisible());
await page.locator("#back").click();
await page.locator("#history-host").selectOption("");
await page.locator("#history-agent").selectOption("pi");
check("Pi saved history is available alongside Codex on the same host", (await page.locator(".history-row").count()) === 1 && await page.getByText("Saved Pi calculation", { exact: true }).isVisible());
await page.locator(".history-row").click();
await page.waitForSelector("text=Saved Pi transcript");
check("opening a Pi row reads the Pi source", await page.getByText("Saved Pi transcript").isVisible());
await page.locator("#back").click();
await page.locator("#history-agent").selectOption("claude-code");
check("unsupported saved history is explained without a dead provider tab", await page.getByText("No saved-history source matches these filters.").isVisible());
await page.locator("#history-agent").selectOption("");
const beforeMore = historyReads.length;
await page.locator('[data-history-more="lab"]').click();
await page.waitForSelector('[data-thread="older-thread"]');
check("pagination appends without replacing other hosts", (await page.locator('[data-host="site2"].history-row').count()) === 1 && (await page.locator(`[data-thread="${ids.codexSaved}"]`).count()) === 2);
check("pagination uses only that host's cursor", historyReads.length === beforeMore + 1 && historyReads.at(-1).host === "lab" && historyReads.at(-1).cursor === "lab-page-2");
await page.locator("#history-search").fill("force analysis");
check("history search narrows loaded conversations", (await page.locator(".history-row").count()) === 1);
await page.locator("#history-search").fill("small molecule calculation");
check("history search finds words at the end of long names", (await page.locator(".history-row").count()) === 1 && (await page.locator(".history-row").getAttribute("data-thread")) === ids.codexSaved);
await page.locator("#history-search").fill("");
if (SHOTS) await page.screenshot({ animations: "disabled", path: join(SHOTS, "desktop-history.png") });
await page.locator(`[data-thread="${ids.codexUnread}"]`).click();
await page.waitForSelector("#composer");
check("opening an active history clears its unread state in shared recents", await page.locator(`[data-id="${ids.codexAnswered}"] .status-connected`).isVisible());
await page.locator(`[data-id="${ids.connected}"]`).click();
await page.waitForSelector("#input");
await page.locator("#input").fill("Keep this draft while browsing the sidebar");
await page.keyboard.press("Control+b");
check("desktop collapse gives space to the conversation", await page.locator("#detail-region").evaluate((el) => el.getBoundingClientRect().width === innerWidth));
await page.keyboard.press("Control+b");
check("Ctrl+B keeps the composer focused", await page.locator("#input").evaluate((el) => document.activeElement === el));
check("sidebar collapse preserves the draft", (await page.locator("#input").inputValue()).includes("Keep this draft"));
const resizeRect = await page.locator("#sidebar-resize").boundingBox();
await page.mouse.move(resizeRect.x + 4, 100);
await page.mouse.down();
await page.mouse.move(resizeRect.x + 96, 100, { steps: 5 });
await page.mouse.up();
check("resizing preserves the conversation and draft", (await page.locator("#input").inputValue()).includes("Keep this draft") && await page.locator("#list-region").evaluate((el) => el.getBoundingClientRect().width === 380));
if (SHOTS) await page.screenshot({ animations: "disabled", path: join(SHOTS, "desktop-resized.png") });
await page.locator("#sidebar-resize").dblclick();
await toggle("recents").click();
check("collapsing Recents preserves the open conversation and draft", (await page.locator("#input").inputValue()).includes("Keep this draft"));
if (SHOTS) await page.screenshot({ animations: "disabled", path: join(SHOTS, "desktop-collapsed-recents.png") });
await toggle("recents").click();
if (SHOTS) await page.screenshot({ animations: "disabled", path: join(SHOTS, "desktop-conversation.png") });
await page.emulateMedia({ colorScheme: "dark" });
check("dark mode retains readable contrast surfaces", await page.evaluate(() => getComputedStyle(document.body).backgroundColor === "rgb(32, 32, 30)"));
if (SHOTS) await page.screenshot({ animations: "disabled", path: join(SHOTS, "desktop-dark.png") });
await page.emulateMedia({ colorScheme: "light" });

console.log("\nPHONE DRAWER");
const touch = await browser.newContext({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 }, colorScheme: "light" });
await touch.addInitScript(() => localStorage.setItem("agent-remote.token", "test-token"));
const phone = await touch.newPage();
await phone.goto(base, { waitUntil: "domcontentloaded" });
await phone.waitForSelector("#start-chat");
check("phone starts with full-width content", await phone.locator("#detail-region").evaluate((el) => el.getBoundingClientRect().width === innerWidth));
await phone.locator("#detail-region [data-toggle-sidebar]").click();
await phone.waitForTimeout(200);
check("the sidebar opens as a drawer with an inert background", await phone.locator("#detail-region").evaluate((el) => el.inert) && await phone.locator("#sidebar-backdrop").isVisible());
check("phone action buttons stay unboxed", await phone.locator(`[data-session-menu="${ids.connected}"]`).evaluate((el) => getComputedStyle(el, "::before").backgroundColor === "rgba(0, 0, 0, 0)"));
check("phone rows and actions retain touch targets", await phone.locator(`[data-session-menu="${ids.connected}"]`).evaluate((el) => el.getBoundingClientRect().width >= 44 && el.getBoundingClientRect().height >= 44));
check("the filter control remains touch-sized", await phone.locator("#recent-filter").evaluate((el) => el.getBoundingClientRect().width >= 44 && el.getBoundingClientRect().height >= 44));
await phone.locator("#recent-filter").tap();
check("phone filters keep touch-sized fields", await phone.locator(".filter-field").evaluateAll(fields => fields.every(el => el.getBoundingClientRect().height >= 44)));
if (SHOTS) await phone.screenshot({ animations: "disabled", path: join(SHOTS, "phone-filters.png") });
await phone.locator('[data-recent-filter="agent"]').tap();
if (SHOTS) await phone.screenshot({ animations: "disabled", path: join(SHOTS, "phone-filter-options.png") });
await phone.getByRole("button", { name: "Back to filters" }).tap();
await chooseFilter(phone, "agent", "Codex");
await phone.locator("[data-reset-filters]").tap();
await phone.keyboard.press("Escape");
check("dismissing phone filters leaves the drawer open", await phone.locator("#sidebar-backdrop").isVisible());
await phone.locator("#hosts-nav").click();
check("host details are available on a phone", await phone.getByText("cnode21", { exact: false }).isVisible());
await phone.keyboard.press("Escape");
await phone.locator("#search-chats").tap();
check("phone search opens history, focuses the field and closes the drawer", await phone.locator("#history-search").evaluate((el) => document.activeElement === el) && !(await phone.locator("#sidebar-backdrop").isVisible()));
await phone.locator("#detail-region [data-toggle-sidebar]").click();
await phone.locator("#search-chats").tap();
check("search also dismisses the drawer when history is already open", await phone.locator("#history-search").evaluate((el) => document.activeElement === el) && !(await phone.locator("#sidebar-backdrop").isVisible()));
await phone.locator("#detail-region [data-toggle-sidebar]").click();
await phone.locator(`[data-session-menu="${ids.connected}"]`).tap();
check("the phone action menu appears above the drawer", await phone.getByRole("menuitem", { name: "Rename", exact: true }).isVisible() && await phone.locator(".session-context-menu").evaluate((el) => {
  const r = el.getBoundingClientRect();
  return el.contains(document.elementFromPoint(r.left + 10, r.top + 10));
}));
if (SHOTS) await phone.screenshot({ animations: "disabled", path: join(SHOTS, "phone-actions.png") });
const menuAnchor = await phone.locator(`[data-session-menu="${ids.connected}"]`).elementHandle();
sessions.find(session => session.sessionId === ids.working).title = "Renamed from another device";
rosterListener();
await phone.getByText("Renamed from another device", { exact: true }).waitFor();
check("another chat can update while the selected chat's action menu stays open",
  await menuAnchor.evaluate(el => el.isConnected) && await phone.getByRole("menuitem", { name: "Rename", exact: true }).isVisible());
await phone.keyboard.press("Escape");
check("closing a phone action menu leaves the drawer open", await phone.locator("#sidebar-backdrop").isVisible());
check("Escape returns focus to the same action button after a roster push", await menuAnchor.evaluate(el => document.activeElement === el));
await phone.locator(`[data-session-menu="${ids.connected}"]`).tap();
const connected = sessions.find(session => session.sessionId === ids.connected);
connected.busy = true;
rosterListener();
await phone.locator(`[data-id="${ids.connected}"] .status-working`).waitFor();
check("a menu with obsolete actions closes when its own session starts working", await phone.getByRole("menuitem", { name: "Archive" }).count() === 0);
connected.busy = false;
rosterListener();
await phone.locator(`[data-id="${ids.connected}"] .status-connected`).waitFor();
if (SHOTS) await phone.screenshot({ animations: "disabled", path: join(SHOTS, "phone-sidebar.png") });
await phone.locator(`[data-id="${ids.connected}"]`).click();
await phone.waitForSelector("#input");
check("choosing a chat closes the drawer", await phone.locator("#detail-region").evaluate((el) => !el.inert) && !(await phone.locator("#sidebar-backdrop").isVisible()));
const hiddenList = await phone.locator("#list").innerHTML();
connected.title = "Renamed with drawer closed";
rosterListener();
await phone.locator("#detail-region .topbar").getByText(connected.title, { exact: true }).waitFor();
check("a roster push updates the chat without rebuilding the hidden drawer", await phone.locator("#list").innerHTML() === hiddenList);
await phone.locator("#input").fill("Phone draft");
await phone.locator("#detail-region [data-toggle-sidebar]").click();
check("the drawer shows the latest roster as soon as it opens", await phone.locator(`[data-id="${ids.connected}"] .session-title`).innerText() === connected.title);
await phone.waitForTimeout(200);
await phone.locator("#sidebar-backdrop").click({ position: { x: 380, y: 100 } });
check("dismissal preserves the open chat and draft", (await phone.locator("#input").inputValue()) === "Phone draft");
check("the phone has no horizontal page overflow", await phone.evaluate(() => document.documentElement.scrollWidth === innerWidth));
check("composer remains within the phone viewport", await phone.locator(".composer-box").evaluate((el) => { const r = el.getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth && r.bottom <= innerHeight; }));
if (SHOTS) await phone.screenshot({ animations: "disabled", path: join(SHOTS, "phone-conversation.png") });
await phone.setViewportSize({ width: 390, height: 460 });
check("composer follows a reduced viewport", await phone.locator(".composer-box").evaluate((el) => el.getBoundingClientRect().bottom <= innerHeight));
await phone.setViewportSize({ width: 390, height: 844 });
await phone.locator("#detail-region [data-toggle-sidebar]").click();
await phone.locator('#search-chats').click();
await phone.waitForSelector(".history-row");
check("history uses the full phone width", await phone.locator("#detail-region").evaluate((el) => !el.inert && el.getBoundingClientRect().width === innerWidth));
check("phone history wraps the complete title, including long filenames", await fullHistoryTitleFits(phone));
check("long history names do not overflow the phone viewport", await phone.evaluate(() => document.documentElement.scrollWidth === innerWidth));
if (SHOTS) await phone.screenshot({ animations: "disabled", path: join(SHOTS, "phone-history.png") });

await touch.close();
await context.close();
await browser.close();
server.close();
console.log(`\n${failures ? `${failures} FAILED` : "all checks passed"}\n`);
process.exit(failures ? 1 : 0);
