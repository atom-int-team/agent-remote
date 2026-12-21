// Bounded running-session history, automatic upward paging, and lazy steps.
//
//   npm run build && node test/session-history-browser.mjs
import { createHttpServer } from "../packages/hub/dist/http.js";
import { attachWebSocket } from "../packages/hub/dist/ws-client.js";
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

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "packages", "client", "dist");
const id = "55555555-5555-5555-5555-555555555555";
const codexThread = "01a08888-1111-2222-3333-444444444444";
const historyEvent = (seq, event) => ({ type: "event", sessionId: id, seq, event });
const turn = (base, question, answer, steps = 1) => [
  historyEvent(base, { type: "user_message", text: question }),
  historyEvent(base + 1, { type: "message_end", message: { role: "assistant", content: [{ type: "thinking", thinking: "Let me inspect the current styles…", deferred: true }] } }),
  { type: "history_steps", sessionId: id, seq: base + 2, from: base + 2, through: base + 5, count: steps, commandCount: steps },
  historyEvent(base + 4, { type: "message_end", message: { role: "assistant", content: [
    { type: "thinking", thinking: "**Reviewing the saved outputs**\n\n**Checking the final comparison**" },
    { type: "text", text: answer },
  ] } }),
  historyEvent(base + 5, { type: "agent_end" }),
];

const newest = [
  ...turn(91, "newest question", `LATEST ANSWER\n${Array.from({ length: 180 }, (_, index) => `tail line ${index}`).join("\n")}`, 2),
  // Reproduce an interrupted historical lifecycle inside a healthy RUNNING
  // process. The registry says the turn is idle, so neither row may keep moving.
  historyEvent(97, { type: "agent_start" }),
  historyEvent(98, { type: "tool_execution_start", toolCallId: "stale", toolName: "bash", args: { command: "old work" } }),
  { type: "status", sessionId: id, seq: 99, state: "running", detail: "agent started" },
];
const earlier = turn(1, "EARLIER QUESTION", Array.from({ length: 80 }, (_, i) => `Earlier answer, paragraph ${i}.`).join("\n\n"));
const session = {
  meta: { sessionId: id, host: "lab", cwd: "/work", title: "Long history" },
  seq: 99,
  replay: async () => [],
  historyBefore: (before) => before === undefined
    ? { entries: newest, before: 91, hasOlder: true }
    : { entries: earlier, before: 1, hasOlder: false },
  reasoningAt: async () => [{ index: 0, text: `Let me inspect the current styles. ${"Check the control states. ".repeat(20)}RESTORED THINKING END` }],
  stepsBetween: async (from, through) => ({
    entries: [
      historyEvent(from, { type: "agent_start" }),
      historyEvent(from + 1, { type: "message_end", message: { role: "assistant", content: [{ type: "thinking", thinking: "LAZY PRIVATE REASONING" }] } }),
      historyEvent(from + 2, { type: "tool_execution_start", toolCallId: "lazy-tool", toolName: "bash", args: { command: "lazy command" } }),
      historyEvent(from + 3, { type: "tool_execution_end", toolCallId: "lazy-tool", toolName: "bash", result: { content: [{ type: "text", text: "LAZY TOOL OUTPUT" }] } }),
      historyEvent(through, { type: "agent_end" }),
    ],
    omitted: 3,
  }),
};
const summary = {
  sessionId: id, host: "lab", cwd: "/work", title: "Long history", state: "running",
  createdAt: 1, lastActivity: 2, seq: 99,
};

// Two logs that never fill a viewport by paging: one whose older pages are
// real but draw nothing (bookkeeping statuses the transcript has no row for),
// one that dribbles a single short row per page. Scrolling to the top of
// either is what made the client page the whole file in one unattended burst.
const reads = {};
const quietSession = (sessionId, answer, olderPage) => ({
  meta: { sessionId, host: "lab", cwd: "/work", title: "Quiet history" },
  seq: 400,
  replay: async () => [],
  historyBefore: (before) => {
    reads[sessionId] = (reads[sessionId] ?? 0) + 1;
    if (before === undefined) {
      return {
        entries: [
          { type: "event", sessionId, seq: 399, event: { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: `${answer}\n${Array.from({ length: 180 }, (_, index) => `quiet line ${index}`).join("\n")}` }] } } },
          { type: "event", sessionId, seq: 400, event: { type: "agent_end" } },
        ],
        before: 399,
        hasOlder: true,
      };
    }
    return { entries: [olderPage(sessionId, before)], before: before - 1, hasOlder: true };
  },
  reasoningAt: async () => [],
  stepsBetween: async () => ({ entries: [], omitted: 0 }),
});
const quietSummary = (sessionId, title) => ({
  sessionId, host: "lab", cwd: "/work", title, state: "running", createdAt: 1, lastActivity: 2, seq: 400,
});
const crawlId = "66666666-6666-6666-6666-666666666666";
const dribbleId = "77777777-7777-7777-7777-777777777777";
const crawlSession = quietSession(crawlId, "QUIET ANSWER", (sessionId, before) => ({
  type: "status", sessionId, seq: before - 1, state: "running", detail: "still here",
}));
const dribbleSession = quietSession(dribbleId, "DRIBBLE ANSWER", (sessionId, before) => ({
  type: "event", sessionId, seq: before - 1, event: { type: "user_message", text: `one short line ${before}` },
}));
// A session whose log rotated past its own beginning: the oldest row the hub
// still has is not where the conversation started.
const trimmedId = "88888888-8888-8888-8888-888888888888";
const trimmedSession = {
  meta: { sessionId: trimmedId, host: "lab", cwd: "/work", title: "Outlived its start" },
  seq: 10,
  replay: async () => [],
  historyBefore: () => ({
    entries: [
      { type: "event", sessionId: trimmedId, seq: 9, event: { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: `OLDEST KEPT ROW\n${Array.from({ length: 60 }, (_, index) => `kept line ${index}`).join("\n")}` }] } } },
      { type: "event", sessionId: trimmedId, seq: 10, event: { type: "agent_end" } },
    ],
    before: 9,
    hasOlder: false,
    trimmed: true,
  }),
  reasoningAt: async () => [],
  stepsBetween: async () => ({ entries: [], omitted: 0 }),
};
let listener;
const registry = {
  subscribe: (fn) => { listener = fn; return () => {}; },
  subscribeRoster: () => () => {},
  hostRoster: () => ({ hosts: ["lab"], historyHosts: ["lab"], historyAgents: { lab: "codex" } }),
  hostStatuses: () => [{ name: "lab", runner: "slurm", connected: true, sessions: 1, busy: 0, lastActivity: Date.now() }],
  list: () => [summary, quietSummary(crawlId, "Quiet history"), quietSummary(dribbleId, "Dribbled history"), quietSummary(trimmedId, "Outlived its start")],
  get: (wanted) => (wanted === id ? session : wanted === crawlId ? crawlSession : wanted === dribbleId ? dribbleSession : wanted === trimmedId ? trimmedSession : undefined),
  isBusy: () => false,
  ensureAttached: async () => {},
  models: async () => ({ sessionId: id, models: [], available: false, reasoningLevels: [] }),
  codexHistoryPage: async () => ({
    threads: [{ host: "lab", threadId: codexThread, name: "Codex long history", cwd: "/work", bytes: 100, modified: 2 }],
    hasMore: false,
  }),
  codexHistoryRead: async (_host, _thread, before, through) => before === undefined
    ? {
        entries: [
          { seq: 91, kind: "user", text: "CODEX NEWEST QUESTION" },
          { seq: 92, kind: "thinking", text: "CODEX LAZY COMMENTARY" },
          { seq: 93, kind: "steps", text: "1 action", from: 93, through: 93, count: 1, commandCount: 1 },
          { seq: 94, kind: "assistant", text: `CODEX LATEST ANSWER\n${Array.from({ length: 180 }, (_, index) => `codex line ${index}`).join("\n")}` },
        ],
        through: through ?? 94,
        olderCursor: 91,
        hasOlder: true,
      }
    : { entries: [{ seq: 1, kind: "user", text: "CODEX EARLIER QUESTION" }, { seq: 2, kind: "assistant", text: "codex earlier answer" }], through, hasOlder: false },
  codexHistorySteps: async (_host, _thread, from, through) => [
    { seq: through, kind: "tool", text: "shell → CODEX LAZY TOOL" },
  ],
};

const server = createHttpServer({ root: ROOT, log: () => {} });
const presence = { attach: () => {}, detach: () => {}, drop: () => {} };
const wss = attachWebSocket({ server, registry, presence, token: "test-token", version: "test", log: () => {} });
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${server.address().port}`;

const browser = await chromium.launch();
const context = await browser.newContext();
await context.addInitScript(() => localStorage.setItem("agent-remote.token", "test-token"));
// Hold history reads on their way out, so a page can be looked at in flight,
// or lost along with its socket.
await context.addInitScript(() => {
  const send = WebSocket.prototype.send;
  const held = [];
  window.__held = held;
  window.__sockets = [];
  window.__holdHistory = false;
  window.__holdSteps = false;
  // Browsers can coalesce the opening pin and the user's first scroll. In
  // that case the transcript receives only the final position, at the top.
  window.addEventListener("scroll", event => {
    if (!window.__coalesceOpeningScroll || event.target?.id !== "transcript") return;
    if (event.target.scrollTop > 0) event.stopImmediatePropagation();
    else window.__coalesceOpeningScroll = false;
  }, true);
  window.__stepsReceived = 0;
  window.__release = () => { for (const { socket, data } of held.splice(0)) send.call(socket, data); };
  WebSocket.prototype.send = function (data) {
    if (!window.__sockets.includes(this)) {
      window.__sockets.push(this);
      this.addEventListener("message", event => { if (JSON.parse(event.data).type === "session_steps") window.__stepsReceived++; });
    }
    if ((window.__holdHistory && String(data).includes('"session_history_read"')) || (window.__holdSteps && String(data).includes('"session_steps_read"'))) {
      held.push({ socket: this, data });
      return;
    }
    return send.call(this, data);
  };
});
const page = await context.newPage();
await page.goto(base, { waitUntil: "domcontentloaded" });
await page.click(`.session-open[data-id="${id}"]`);
await page.waitForSelector("text=LATEST ANSWER");

console.log("\nINITIAL TAIL");
check("the newest answer appears immediately", await page.getByText("LATEST ANSWER", { exact: false }).isVisible());
check("older turns were not transferred into the first view", (await page.getByText("EARLIER QUESTION").count()) === 0);
// Reading back through a conversation is scrolling up, and nothing else: the
// row above the transcript is progress and a retry, never a control the reader
// has to find. See AUTO-PAGING BACKPRESSURE for what makes the gesture enough.
check("there is no manual earlier-page button", (await page.getByRole("button", { name: "Load earlier messages" }).count()) === 0);
check("command counts are available before loading output", await page.getByRole("button", { name: "Activity · 2 actions", exact: true }).isVisible());
check("step bodies are absent before a click", (await page.getByText("LAZY PRIVATE REASONING").count()) === 0 && (await page.getByText("LAZY TOOL OUTPUT").count()) === 0);
check("historical work is reconciled as idle", (await page.locator(".spinner").count()) === 0 && (await page.getByText(/working/i).count()) === 0);
check("notes before and after deferred actions share their activity control", (await page.getByText("Let me inspect the current styles…", { exact: true }).count()) === 0 && (await page.getByText("Reviewing the saved outputs", { exact: true }).count()) === 0 && (await page.getByRole("button", { name: "Activity", exact: true }).count()) === 0);
const activity = page.getByRole("button", { name: /^Activity · 2 actions/ });
await page.evaluate(() => { window.__holdSteps = true; });
await activity.click();
await page.waitForFunction(() => window.__held.length > 0);
check("one expansion shows adjacent notes while output loads", await page.getByText("Reviewing the saved outputs", { exact: true }).isVisible() && await page.getByText("Let me inspect the current styles…", { exact: true }).isVisible());
await activity.click();
await page.evaluate(() => { window.__holdSteps = false; window.__release(); });
await page.waitForFunction(() => window.__stepsReceived > 0);
check("a completed fetch respects a group collapsed during loading", (await activity.getAttribute("aria-expanded")) === "false" && (await page.locator(".group-body").count()) === 0);
await activity.click();
await page.getByText("LAZY PRIVATE REASONING").waitFor();
check("loaded steps add no nested activity disclosure", (await activity.locator("..").locator(".group-body .group-head").count()) === 0);
check("saved thinking shows an excerpt without a generic heading", await page.getByText("Let me inspect the current styles…", { exact: true }).isVisible() && (await page.getByText("Reasoning", { exact: true }).count()) === 0);
await page.locator(".deferred-thinking").click();
await page.waitForSelector("details.thinking-more[open]");
check("one tap restores the rest of a long thinking passage", await page.getByText("RESTORED THINKING END", { exact: false }).isVisible());

console.log("\nOLDER PAGE");
// Afresh: bringing the thinking row into view for that tap was itself an
// upward scroll, and near enough the top to have paged already.
await page.goto(base, { waitUntil: "domcontentloaded" });
await page.click(`.session-open[data-id="${id}"]`);
await page.waitForSelector("text=LATEST ANSWER");
check("the older page is not already here", (await page.getByText("EARLIER QUESTION").count()) === 0);
const transcriptTop = () => page.locator("#transcript").evaluate((element) => element.getBoundingClientRect().top);
const spinnerOpacity = () => page.locator("#transcript").evaluate((element) => getComputedStyle(element, "::before").opacity);
const busy = () => page.locator("#transcript").getAttribute("aria-busy");
const topBefore = await transcriptTop();
await page.evaluate(() => { window.__holdHistory = true; });
await page.locator("#transcript").evaluate((element) => {
  element.scrollTop = 400;
  element.dispatchEvent(new Event("scroll"));
});
await page.waitForFunction(() => window.__held.length > 0);
// Progress used to be a row above the transcript: showing it shrank the
// scroller, and every line under the reader's finger dropped by its height.
const topLoading = await transcriptTop();
check("a page in flight does not move the transcript", topLoading === topBefore, `${topBefore} → ${topLoading}`);
check("nothing is drawn above the transcript while it loads", await page.locator(".history-prefix").isHidden());
check("the transcript is marked busy", (await busy()) === "true");
check("no spinner in the first moments of a request", (await spinnerOpacity()) === "0");
await page.waitForTimeout(600);
check("one that is slow shows it", (await spinnerOpacity()) === "1", await spinnerOpacity());
const question = page.getByText("newest question", { exact: true });
const placeBefore = await question.evaluate((element) => element.getBoundingClientRect().top);
await page.evaluate(() => { window.__holdHistory = false; window.__release(); });
await page.waitForSelector("text=EARLIER QUESTION");
check("an older page prepends near the top without a click", await page.getByText("EARLIER QUESTION").isVisible());
check("the newest answer remains present", await page.getByText("LATEST ANSWER").isVisible());
const placeAfter = await question.evaluate((element) => element.getBoundingClientRect().top);
// That was the last page, so the room kept for older ones goes with it.
check("the reader's place holds as the last page lands", Math.abs(placeAfter - placeBefore) <= 1, `${placeBefore} → ${placeAfter}`);
check("and the transcript is no longer busy", (await busy()) === "false");
check("with no room left for pages that do not exist",
  !(await page.locator("#transcript").evaluate((element) => element.hasAttribute("data-older"))));
check("and nothing claims the conversation began earlier", (await page.getByText(/no longer kept on the hub/).count()) === 0);

console.log("\nLAZY STEPS");
await page.getByRole("button", { name: "Activity · 2 actions", exact: true }).focus();
await page.keyboard.press("Enter");
await page.waitForSelector(".group-body .item-tool");
check("keyboard focus survives lazy activity loading", await page.evaluate(() => document.activeElement?.matches('.group-head[aria-expanded="true"]')));
check("one click fetches and opens the step list", await page.getByText("lazy command", { exact: true }).isVisible());
check("legacy thinking inside a loaded group displays its text directly", await page.getByText("LAZY PRIVATE REASONING").isVisible());
await page.locator(".group-body .tool-head").click();
check("the loaded tool step can be opened", await page.getByText("LAZY TOOL OUTPUT").isVisible());

console.log("\nOLDER PAGE DURING JUMP TO LATEST");
await page.emulateMedia({ reducedMotion: "no-preference" });
await page.goto(`${base}/#/s/${id}`);
await page.getByText("LATEST ANSWER", { exact: false }).waitFor();
await page.evaluate(() => {
  window.__holdHistory = true;
  document.getElementById("transcript").scrollTop = 0;
});
await page.waitForFunction(() => window.__held.length > 0);
const pagingJump = await page.evaluate(async () => {
  const transcript = document.getElementById("transcript");
  const height = transcript.scrollHeight;
  const gap = () => transcript.scrollHeight - transcript.clientHeight - transcript.scrollTop;
  const start = gap();
  let previous = start;
  let largestReversal = 0;
  document.querySelector(".jump-latest").click();
  const deadline = performance.now() + 2500;
  while (performance.now() < deadline) {
    await new Promise(requestAnimationFrame);
    const now = gap();
    largestReversal = Math.max(largestReversal, now - previous);
    previous = now;
    if (window.__holdHistory && now < start - 4) {
      window.__holdHistory = false;
      window.__release();
    }
    if (now <= 2 && transcript.scrollHeight > height) break;
  }
  return { largestReversal, gap: gap(), added: transcript.scrollHeight - height };
});
check("inserting older rows during the jump never moves the viewport back toward them",
  pagingJump.added > 100 && pagingJump.largestReversal <= 2 && pagingJump.gap <= 2, JSON.stringify(pagingJump));

console.log("\nCODEX HISTORY");
await page.locator('#search-chats').click();
await page.waitForSelector("text=Codex long history");
await page.evaluate(() => { window.__coalesceOpeningScroll = true; });
await page.getByText("Codex long history", { exact: true }).click();
await page.waitForSelector("text=CODEX LATEST ANSWER");
check("Codex history also opens at its latest answer", await page.getByText("CODEX LATEST ANSWER", { exact: false }).isVisible());
check("Codex notes and commands share the same activity disclosure", await page.getByRole("button", { name: "Activity · 1 action", exact: true }).isVisible() && (await page.getByText("CODEX LAZY COMMENTARY").count()) === 0 && (await page.getByText("CODEX LAZY TOOL").count()) === 0);
check("Codex history has no manual Load earlier control", (await page.getByRole("button", { name: /Load earlier Codex history/i }).count()) === 0);
const preview = page.locator("#transcript");
check("the long Codex preview starts at the bottom", await preview.evaluate(el =>
  el.scrollTop > 0 && el.scrollHeight - el.clientHeight - el.scrollTop <= 2));
await preview.hover();
await page.mouse.wheel(0, -await preview.evaluate(el => el.scrollHeight));
await page.waitForSelector("text=CODEX EARLIER QUESTION");
check("Codex history prepends an older page on upward scroll", await page.getByText("CODEX EARLIER QUESTION").isVisible());
await page.getByRole("button", { name: "Activity · 1 action", exact: true }).click();
await page.waitForSelector(".group-body .item-tool");
check("one tap fetches the Codex commentary and tool range", (await page.getByText("CODEX LAZY COMMENTARY").count()) === 1 && (await page.locator(".group-body .item-tool").count()) === 1);
check("the command count stays the same after its output loads", await page.getByRole("button", { name: "Activity · 1 action", exact: true }).isVisible());
await page.locator(".group-body .tool-head").click();
check("the loaded Codex tool can be opened", await page.getByText("CODEX LAZY TOOL", { exact: false }).isVisible());

console.log("\nAUTO-PAGING BACKPRESSURE");
const scrollTranscript = (to) => page.locator("#transcript").evaluate((element, top) => {
  element.scrollTop = top;
  element.dispatchEvent(new Event("scroll"));
}, to);
const openQuiet = async (sessionId, answer) => {
  await page.goto(base, { waitUntil: "domcontentloaded" });
  await page.click(`.session-open[data-id="${sessionId}"]`);
  await page.waitForSelector(`text=${answer}`);
  reads[sessionId] = 0;
};

await openQuiet(crawlId, "QUIET ANSWER");
await scrollTranscript(0);
await page.waitForTimeout(400);
const afterFirstApproach = reads[crawlId];
// A bounded chain, never a page per page all the way down.
check("pages that draw nothing do not chain unattended", afterFirstApproach <= 3, `${afterFirstApproach} read(s)`);
for (let nudge = 0; nudge < 5; nudge++) await scrollTranscript(0);
await page.waitForTimeout(300);
check("sitting at the top is not itself a request", reads[crawlId] === afterFirstApproach, `${reads[crawlId]} read(s)`);
await scrollTranscript(900);
await scrollTranscript(0);
await page.waitForTimeout(300);
check("coming back to the top asks again", reads[crawlId] > afterFirstApproach, `${reads[crawlId]} read(s)`);

// The measured shape: every page grows the transcript, just never by a
// screenful, so the prefetch threshold alone would never be satisfied.
await openQuiet(dribbleId, "DRIBBLE ANSWER");
await scrollTranscript(0);
await page.waitForTimeout(600);
check("one approach to the top buys one page, not a burst of them", reads[dribbleId] <= 3, `${reads[dribbleId]} read(s)`);
check("and it did fetch, rather than refusing to page at all", reads[dribbleId] >= 1 && (await page.getByText(/one short line/).count()) > 0, `${reads[dribbleId]} read(s)`);

// Backpressure is the point, but it has to leave a way forward, and the way
// forward is the gesture the reader was already making. A button they have to
// find and press instead is a worse answer to "read back through this".
check("there is no manual earlier-page control to find", (await page.getByRole("button", { name: "Load earlier messages" }).count()) === 0);

// Keep scrolling up and pages keep arriving. This is a real wheel, so it
// carries the events the edge case below depends on.
const wheelUp = async (times) => {
  const box = await page.locator("#transcript").boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  for (let i = 0; i < times; i++) {
    await page.mouse.wheel(0, -400);
    await page.waitForTimeout(120);
  }
};
const beforeScrolling = reads[dribbleId];
await wheelUp(4);
check("scrolling up keeps pulling pages, with no ceiling to hit",
  reads[dribbleId] >= beforeScrolling + 3, `${beforeScrolling} → ${reads[dribbleId]} read(s)`);
check("and every one of them is on screen", (await page.getByText(/one short line/).count()) >= 4);

// The chain must not outlive the gesture: this is what the old three-page
// ceiling was protecting, and removing it must not bring the runaway back.
const parked = reads[dribbleId];
await page.waitForTimeout(600);
check("and it stops the moment the reader does", reads[dribbleId] === parked, `${parked} → ${reads[dribbleId]} read(s)`);

// The edge the button existed for. Every page here draws NOTHING, so the
// reader is pinned at scrollTop 0 with no headroom to scroll into and no
// scroll event left to fire — but the wheel still says which way they meant.
await openQuiet(crawlId, "QUIET ANSWER");
await page.locator("#transcript").evaluate((el) => { el.scrollTop = 0; el.dispatchEvent(new Event("scroll")); });
await page.waitForTimeout(300);
const pinned = reads[crawlId];
check("a page that draws nothing leaves the reader pinned at the top",
  await page.locator("#transcript").evaluate((el) => el.scrollTop === 0));
await wheelUp(3);
check("and scrolling up there still reaches further back",
  reads[crawlId] >= pinned + 2, `${pinned} → ${reads[crawlId]} read(s)`);

console.log("\nA SESSION THAT OUTLIVED ITS START");
await page.goto(base, { waitUntil: "domcontentloaded" });
await page.click(`.session-open[data-id="${trimmedId}"]`);
await page.waitForSelector("text=OLDEST KEPT ROW");
const firstRow = (await page.locator("#transcript > *").first().textContent()) ?? "";
check("the oldest row the hub still has is marked as not the start", /no longer kept on the hub/.test(firstRow), firstRow.slice(0, 80));
check("and there is no room kept for pages that cannot come",
  !(await page.locator("#transcript").evaluate((element) => element.hasAttribute("data-older"))));

console.log("\nA PAGE LOST WITH ITS SOCKET");
// The phone locks with a page on its way, and the socket goes with its answer.
// Nothing asked again: the view kept waiting, and paging refused to start
// because a page was apparently still coming.
await openQuiet(dribbleId, "DRIBBLE ANSWER");
await page.evaluate(() => { window.__holdHistory = true; });
await scrollTranscript(0);
await page.waitForFunction(() => window.__held.length > 0);
const readsBeforeDrop = reads[dribbleId];
const linesBeforeDrop = await page.getByText(/one short line/).count();
await page.evaluate(() => {
  window.__holdHistory = false;
  window.__held.length = 0;
  window.__sockets.at(-1).close();
});
await page.waitForFunction(() => document.getElementById("transcript")?.getAttribute("aria-busy") === "false", null, { timeout: 5000 });
check("the lost read is asked for again on the next socket", reads[dribbleId] === readsBeforeDrop + 1, `${readsBeforeDrop} → ${reads[dribbleId]} read(s)`);
check("and its page is drawn", (await page.getByText(/one short line/).count()) > linesBeforeDrop);
check("with no retry left to press", await page.locator(".history-prefix").isHidden());

await browser.close();
await new Promise((resolve) => wss.close(resolve));
await new Promise((resolve) => server.close(resolve));
void listener;
console.log(`\nRESULT: ${failures ? `FAIL (${failures})` : "PASS"}`);
process.exit(failures ? 1 : 0);
