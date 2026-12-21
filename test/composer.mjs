// The composer: its two chips, its box, and its send key.
//
// What this pins down, and why each one is here:
//
//   - tapping a chip must not throw. The sheet used to be appended to
//     `#screen`, an element the responsive shell stopped rendering when it was
//     split into rail/list/detail — so the tap produced a red crash bar and no
//     picker. Nothing typechecks that: `getElementById` is typed as if it
//     always finds something.
//   - the model chip must not read "default" for a session nobody has pinned
//     on a host whose config names no model either. True of the pin, and
//     useless as an answer to "what am I talking to?" — so the hub remembers
//     what the child reported and puts it on the summary as `observedModel`.
//   - model and reasoning are two chips and two sheets, because they are two
//     decisions. Models group by provider so Claude can sit beside GPT.
//   - Enter sends and Shift+Enter does not, which is the whole desktop
//     composer; and the box grows with the text instead of scrolling one line.
//
// No hub: a fake registry over the real WebSocket handler, like
// test/session-history-browser.mjs.
//
//   npm run build && node test/composer.mjs [--shots <dir>]
import { createHttpServer } from "../packages/hub/dist/http.js";
import { attachWebSocket } from "../packages/hub/dist/ws-client.js";
import { fileURLToPath } from "node:url";
import { mkdirSync } from "node:fs";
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

// `--shots <dir>` writes what each stage looked like, the same way
// test/layout.mjs does: a composer is a thing to look at, not only to assert.
const shotsAt = process.argv.indexOf("--shots");
const SHOTS = shotsAt === -1 ? undefined : process.argv[shotsAt + 1];
if (SHOTS) mkdirSync(SHOTS, { recursive: true });
const shoot = async (name, target) => {
  if (SHOTS) await (target ?? page).screenshot({ animations: "disabled", path: join(SHOTS, `${name}.png`) });
};
const closePicker = async (target = page) => {
  const close = target.locator("#sheet-close");
  if (await close.isVisible()) await close.click();
  else await target.locator("#picker-sheet").click({ position: { x: 2, y: 2 } });
};

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "packages", "client", "dist");

// The session the hub knows nothing about beyond what its child said once.
const observedId = "11111111-1111-1111-1111-111111111111";
// The session nobody has pinned and no child has ever reported.
const blankId = "22222222-2222-2222-2222-222222222222";
// An archived one: no composer to hold the chips, but choosing what it comes
// back on is exactly when they matter.
const archivedId = "33333333-3333-3333-3333-333333333333";

const log = (sessionId, seq, text) => ({
  type: "event",
  sessionId,
  seq,
  event: { type: "message_end", message: { role: "assistant", content: [{ type: "text", text }] } },
});

const fakeSession = (sessionId, answer) => ({
  meta: { sessionId, host: "lab", cwd: "/work", title: "Session" },
  seq: 1,
  replay: async () => [],
  historyBefore: () => ({ entries: [log(sessionId, 1, answer)], before: 1, hasOlder: false }),
  reasoningAt: async () => [],
  stepsBetween: async () => ({ entries: [], omitted: 0 }),
});

const summary = (sessionId, title, extra = {}) => ({
  sessionId,
  host: "lab",
  cwd: "/work",
  title,
  state: "queued",
  createdAt: 1,
  lastActivity: 2,
  seq: 1,
  ...extra,
});

// Two providers on one agent, which is the case the picker has to stay
// general for — nothing in the client may know what "openai" is.
const MODELS = [
  { id: "openai/gpt-5.6-terra", name: "GPT-5.6 Terra", provider: "openai", contextWindow: 400000 },
  { id: "anthropic/claude-opus-5", name: "Claude Opus 5", provider: "anthropic", contextWindow: 200000 },
];

// What a queued session's picker really answers with: no `current` (there is
// no child to ask), no pin, and no `resolved` because nothing in the config
// names a model for this agent either.
const dormant = (sessionId) => ({
  sessionId,
  models: MODELS,
  available: true,
  reasoningLevels: ["low", "medium", "high"],
  detail: "the agent is not running; this choice applies when the session resumes",
});

const prompts = [];
let rejectPrompt = false;
let publishPrompt = false;
let promptSeq = 100;
let publishEvent = () => {};
let publishRoster = () => {};
let contextUsage;
let contextBusy = false;
const setModels = [];
const setReasonings = [];
// The real registry answers every later `models` with the choice it just
// made; a fake that forgot would let the client look right for the wrong
// reason.
const pinned = {};
let holdModels = false;
const heldModels = [];

const registry = {
  subscribe: (listener) => { publishEvent = listener; return () => {}; },
  subscribeRoster: (listener) => { publishRoster = listener; return () => {}; },
  hostRoster: () => ({ hosts: ["lab"], historyHosts: [], historyAgents: {} }),
  hostStatuses: () => [{ name: "lab", runner: "slurm", connected: true, sessions: 1, busy: 0, lastActivity: Date.now() }],
  list: () => [
    summary(observedId, "Observed model", { observedModel: "anthropic/claude-opus-5", contextUsage, busy: contextBusy }),
    summary(blankId, "Nothing known"),
    summary(archivedId, "Archived", { state: "archived", observedModel: "openai/gpt-5.6-terra" }),
  ],
  get: (wanted) => (wanted === observedId ? observed : wanted === blankId ? blank : wanted === archivedId ? archived : undefined),
  isBusy: () => false,
  ensureAttached: async () => {},
  models: async (sessionId, refresh, onUpdate) => {
    if (holdModels) return new Promise(resolve => heldModels.push({ sessionId, resolve, onUpdate }));
    return { ...dormant(sessionId), ...pinned[sessionId] };
  },
  prompt: async (sessionId, message, options = {}) => {
    prompts.push({ sessionId, message });
    if (rejectPrompt) throw new Error("the agent did not start in time");
    if (publishPrompt) {
      const entry = { type: "event", sessionId, seq: ++promptSeq, event: { type: "user_message", text: message, requestId: options.requestId } };
      publishEvent(sessionId, entry);
      return entry;
    }
    return { seq: 2 };
  },
  setModel: async (sessionId, model, forNewSessions) => {
    setModels.push({ model, forNewSessions });
    pinned[sessionId] = { ...pinned[sessionId], pinned: model };
    return { ...dormant(sessionId), ...pinned[sessionId] };
  },
  setReasoning: async (sessionId, level, forNewSessions) => {
    setReasonings.push({ level, forNewSessions });
    pinned[sessionId] = { ...pinned[sessionId], reasoning: level };
    return { ...dormant(sessionId), ...pinned[sessionId] };
  },
};
const observed = fakeSession(observedId, "OBSERVED ANSWER");
const blank = fakeSession(blankId, "BLANK ANSWER");
const archived = fakeSession(archivedId, "ARCHIVED ANSWER");

const server = createHttpServer({ root: ROOT, log: () => {} });
const presence = { attach: () => {}, detach: () => {}, drop: () => {} };
attachWebSocket({ server, registry, presence, token: "test-token", version: "test", log: () => {} });
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${server.address().port}`;

const browser = await chromium.launch();
const context = await browser.newContext();
await context.addInitScript(() => localStorage.setItem("agent-remote.token", "test-token"));
const page = await context.newPage();
// The desktop first — a machine with a keyboard is where Enter has to send.
// The phone gets its own section at the end.
await page.setViewportSize({ width: 1280, height: 900 });
await page.goto(base, { waitUntil: "domcontentloaded" });

const barText = () => page.locator("#model-value").innerText();

/**
 * Does this control answer the mouse?
 *
 * Reads the properties hover is allowed to touch before and after, rather than
 * asserting a specific colour: the point is that SOMETHING changes, and pinning
 * the exact value would break on every theme tweak.
 */
const FX = ["backgroundColor", "filter", "borderTopColor", "textDecorationLine", "opacity"];
const hoverChanges = async (target, selector) => {
  // A preceding click may already have left the pointer on this control.
  await target.mouse.move(0, 0);
  await target.waitForTimeout(40);
  const el = target.locator(selector).first();
  const read = () => el.evaluate((node, props) => {
    const style = getComputedStyle(node);
    return props.map((prop) => style[prop]).join("|");
  }, FX);
  const before = await read();
  await el.hover();
  await target.waitForTimeout(90);
  const after = await read();
  await target.mouse.move(0, 0);
  await target.waitForTimeout(40);
  return before !== after;
};
const openSession = async (sessionId, answer) => {
  await page.goto(base, { waitUntil: "domcontentloaded" });
  if (page.viewportSize().width < 1000) await page.locator("#detail-region [data-toggle-sidebar]").click();
  await page.click(`.session-open[data-id="${sessionId}"]`);
  await page.waitForSelector(`text=${answer}`);
};

console.log("\nWHAT THE CHIPS SAY");
await openSession(observedId, "OBSERVED ANSWER");
await page.waitForFunction(() => document.getElementById("model-value")?.textContent !== "…");
check("a queued session names the model its child reported", (await barText()) === "Claude Opus 5", await barText());
check("the chips are in the composer, not in a bar of their own",
  await page.evaluate(() => document.getElementById("model")?.closest(".composer") !== null && document.querySelector(".modelbar") === null));
check("the send button is inside the box with them",
  await page.evaluate(() => document.getElementById("send")?.closest(".composer-box") !== null));
// The agent has levels but has not said which one it is on, so the chip names
// the setting and says it follows the model rather than inventing a value.
check("reasoning has its own control", (await page.locator("#reasoning #reasoning-value").isVisible()) && (await page.locator("#reasoning-value").innerText()) === "Model default",
  await page.locator("#reasoning-value").innerText());
check("the composer follows the same reading column as the answer", await page.evaluate(() => {
  const box = document.querySelector(".composer-box").getBoundingClientRect();
  const answer = document.querySelector(".bubble.assistant").getBoundingClientRect();
  return Math.abs(box.left - answer.left) < 2 && Math.abs(box.right - answer.right) < 2;
}));
check("chip labels have an unclipped line box", await page.evaluate(() => {
  const value = document.getElementById("model-value");
  const chip = document.getElementById("model");
  const style = getComputedStyle(value);
  return value.scrollHeight <= value.clientHeight && parseFloat(style.lineHeight) > parseFloat(style.fontSize) && chip.getBoundingClientRect().height >= 28;
}));

await openSession(blankId, "BLANK ANSWER");
await page.waitForFunction(() => document.getElementById("model-value")?.textContent !== "…");
check("with nothing to report it still says so honestly", (await barText()) === "default", await barText());

console.log("\nBACKGROUND MODEL REFRESH");
await openSession(observedId, "OBSERVED ANSWER");
await page.click("#model");
await page.waitForFunction(() => document.getElementById("model-refresh")?.disabled === false);
await closePicker();
holdModels = true;
await page.click("#model");
await page.waitForFunction(() => document.getElementById("model-refresh")?.disabled === true);
check("known choices remain visible during refresh", (await page.locator("[data-model]").count()) > 0);
await closePicker();
await page.click("#reasoning");
check("opening another picker reuses the pending lookup", heldModels.length === 1);
heldModels[0].onUpdate({ ...dormant(observedId), reasoning: "high", refreshing: true });
await page.waitForFunction(() => document.getElementById("reasoning-value")?.textContent === "High");
check("partial replies update the chip before discovery completes", await page.locator("#model-refresh").isDisabled());
heldModels[0].resolve(dormant(observedId));
await page.waitForFunction(() => document.getElementById("model-refresh")?.disabled === false);
await closePicker();
await page.locator(`[data-id="${blankId}"]`).click();
await page.locator(`[data-id="${observedId}"]`).click();
check("reopening a chat immediately restores its reasoning options", await page.locator("#reasoning-value").innerText() === "Model default");
holdModels = false;
for (const held of heldModels) held.resolve(dormant(held.sessionId));

console.log("\nTHE MODEL SHEET");
await openSession(observedId, "OBSERVED ANSWER");
holdModels = true;
await page.click("#model");
await page.waitForSelector("#picker-sheet .sheet", { timeout: 2000 }).catch(() => {});
check("the picker opens", (await page.locator("#picker-sheet .sheet").count()) === 1);
check("it is over the transcript, not clipped inside a region", await page.evaluate(() => {
  const sheet = document.getElementById("picker-sheet");
  if (!sheet) return false;
  const box = sheet.getBoundingClientRect();
  return sheet.parentElement === document.body && Math.round(box.width) === window.innerWidth;
}));
check("on desktop it is a compact window beside the model chip", await page.evaluate(() => {
  const chip = document.getElementById("model").getBoundingClientRect();
  const picker = document.querySelector("#picker-sheet .sheet").getBoundingClientRect();
  const backdrop = getComputedStyle(document.getElementById("picker-sheet")).backgroundColor;
  return picker.width <= 320 && picker.bottom <= chip.top && chip.top - picker.bottom <= 10 && backdrop === "rgba(0, 0, 0, 0)";
}));
check("model choices are compact single-line rows", await page.evaluate(() => {
  const row = document.querySelector("#picker-sheet .option[data-model]");
  return row.getBoundingClientRect().height <= 34 && getComputedStyle(row).flexDirection === "row";
}));
check("the chips do not carry redundant arrows", (await page.locator(".chip-caret").count()) === 0);
// Built phone-first, everything here had a press state and nothing else, so on
// a desktop a screen of controls gave no sign it could be clicked at all.
check("a model row answers the mouse", await hoverChanges(page, '#picker-sheet .option[data-model]:not(.selected)'));
check("including the one already chosen, which keeps its tint",
  await hoverChanges(page, "#picker-sheet .option.selected"));
check("both providers are listed", (await page.locator("#picker-sheet .option[data-model]").count()) === 2);
check("the unfiltered list uses plain rows for distinct model names", await page.locator("#picker-sheet .option[data-model] .sub").count() === 0);
check("the current one is ticked", (await page.locator("#picker-sheet .option.selected .name").innerText()) === "Claude Opus 5",
  await page.locator("#picker-sheet .option.selected .name").innerText());
check("the agent's own explanation is shown", (await page.getByText("the agent is not running", { exact: false }).count()) === 1);
await shoot("desktop-model-sheet");
check("reasoning levels are NOT in the model sheet", (await page.locator("#picker-sheet .option[data-reasoning]").count()) === 0);
await page.locator('#picker-sheet .option[data-model="openai/gpt-5.6-terra"]').click();
await page.waitForFunction(() => document.getElementById("picker-sheet") === null);
check("one tap switches and closes it", setModels.length === 1 && setModels[0].model === "openai/gpt-5.6-terra", JSON.stringify(setModels));
check("and the chip follows", (await barText()) === "GPT-5.6 Terra", await barText());
const lateRead = heldModels.at(-1);
lateRead.onUpdate({ ...dormant(observedId), refreshing: true });
lateRead.resolve(dormant(observedId));
holdModels = false;
await page.waitForTimeout(100);
check("late discovery cannot overwrite a confirmed model switch", (await barText()) === "GPT-5.6 Terra");
await shoot("desktop-chips");

console.log("\nEVERY CONTROL ANSWERS THE MOUSE");
check("the model chip", await hoverChanges(page, "#model"));
check("send", await hoverChanges(page, ".send"));
check("the history search button", await hoverChanges(page, '#search-chats'));
await page.locator("#new").click();
await page.waitForSelector("#new");
check("New session", await hoverChanges(page, "#new"));
check("a session row", await hoverChanges(page, ".session-entry"));
await page.locator(".session-menu-trigger").first().click();
check("the items inside a session's menu", await hoverChanges(page, ".session-context-menu button:not([disabled])"));
await page.keyboard.press("Escape");
// This fixture configures ONE host, so the picker is deliberately inert — the
// name still reads, but nothing invites a tap that could not change anything.
// test/session-recents.mjs has two hosts and checks the live case there.
check("but a host picker with nothing to pick stays quiet",
  (await hoverChanges(page, "#host-pick .host-pick-value")) === false);

// The guard that makes all of the above safe on a phone: a touch tap matches
// :hover on most mobile browsers and KEEPS matching until something else is
// tapped, so an unguarded rule leaves a highlight stuck behind every screen.
const coarse = await browser.newContext({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });
await coarse.addInitScript(() => localStorage.setItem("agent-remote.token", "test-token"));
const coarsePage = await coarse.newPage();
await coarsePage.goto(base, { waitUntil: "domcontentloaded" });
await coarsePage.waitForSelector("#start-chat");
await coarsePage.locator("#detail-region [data-toggle-sidebar]").click();
check("none of it fires on a touchscreen, so no tap leaves a stuck highlight",
  (await hoverChanges(coarsePage, "#new")) === false);
await coarse.close();

// Back to a session: the sections below this one open its chips.
await openSession(observedId, "OBSERVED ANSWER");

console.log("\nTHE REASONING SHEET");
await page.click("#reasoning");
await page.waitForSelector("#picker-sheet .sheet", { timeout: 2000 }).catch(() => {});
check("it is a separate sheet", (await page.locator("#picker-sheet .option[data-reasoning]").count()) === 3 && (await page.locator("#picker-sheet .option[data-model]").count()) === 0);
check("with no model text field in it", (await page.locator("#model-custom").count()) === 0);
// Each level carries a one-line description under its name, so a row is two
// short lines rather than one, and never grows into a paragraph.
check("reasoning choices are compact rows that say what each level does", await page.evaluate(() => {
  const rows = [...document.querySelectorAll("#picker-sheet .option[data-reasoning]")];
  return rows.length > 0 && rows.every((row) => row.getBoundingClientRect().height <= 56 && row.querySelector(".sub")?.textContent.trim());
}));
await shoot("desktop-reasoning-sheet");
await page.locator('#picker-sheet .option[data-reasoning="high"]').click();
await page.waitForFunction(() => document.getElementById("picker-sheet") === null);
check("a level applies on one tap", setReasonings.length === 1 && setReasonings[0].level === "high", JSON.stringify(setReasonings));
check("and the chip follows", (await page.locator("#reasoning-value").innerText()) === "High", await page.locator("#reasoning-value").innerText());

console.log("\nTHE BOX ITSELF");
{
  // Chromium reports `pointer: fine`, so this is the desktop composer.
  const oneLine = await page.locator("#input").evaluate((el) => el.getBoundingClientRect().height);
  // Enter cannot send into a box the caret was never in, and a session opened
  // with a click on the list would otherwise need a second click to type.
  check("opening a session puts the caret in the box", await page.evaluate(() => document.activeElement?.id === "input"),
    await page.evaluate(() => document.activeElement?.id));
  await page.keyboard.type("one");
  for (let i = 0; i < 4; i++) {
    await page.keyboard.down("Shift");
    await page.keyboard.press("Enter");
    await page.keyboard.up("Shift");
    await page.keyboard.type(`line ${i}`);
  }
  const grown = await page.locator("#input").evaluate((el) => el.getBoundingClientRect().height);
  check("shift+enter makes a newline rather than sending", prompts.length === 0 && (await page.inputValue("#input")).split("\n").length === 5);
  check("and the box grows to fit the text", grown > oneLine + 40, `${Math.round(oneLine)}px → ${Math.round(grown)}px`);
  check("without growing past its share of the window", await page.evaluate(() => {
    const box = document.querySelector(".composer-box").getBoundingClientRect();
    return box.height < window.innerHeight * 0.6;
  }));

  await shoot("desktop-composer-grown");
  await page.dispatchEvent("#input", "keydown", { key: "Enter", isComposing: true });
  await page.dispatchEvent("#input", "keydown", { key: "Enter", keyCode: 229 });
  check("confirming an IME candidate preserves the desktop draft", prompts.length === 0 && (await page.inputValue("#input")).startsWith("one\nline 0"));
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => document.getElementById("input").value === "");
  check("enter sends, on a machine with a keyboard", prompts.length === 1 && prompts[0].message.startsWith("one\nline 0"), JSON.stringify(prompts[0]?.message));
  const shrunk = await page.locator("#input").evaluate((el) => el.getBoundingClientRect().height);
  check("and the box shrinks back to one line", Math.abs(shrunk - oneLine) < 2, `${Math.round(shrunk)}px vs ${Math.round(oneLine)}px`);
}

console.log("\nCONTEXT RING");
{
  const pushUsage = async (value) => {
    contextUsage = value; publishRoster();
    await page.waitForTimeout(80);
  };
  const reading = (tokens, extra = {}) => ({ state: "ready", tokens, contextWindow: 200000, model: "anthropic/claude-opus-5", updatedAt: Date.now(), approximate: true, ...extra });
  await pushUsage(undefined);
  check("missing usage is a dashed neutral ring", await page.locator("#context-ring").getAttribute("data-state") === "unknown");
  await page.locator("#context-ring").focus();
  check("keyboard focus shows only the compact tooltip", await page.locator("#context-tooltip").isVisible() && !await page.locator("#context-details").isVisible());
  await page.keyboard.press("Enter");
  check("keyboard activation opens the details card", await page.locator("#context-details").isVisible() && !await page.locator("#context-tooltip").isVisible());
  await page.keyboard.press("Escape");
  check("Escape dismisses details while keeping focus", !await page.locator("#context-details").isVisible() && !await page.locator("#context-tooltip").isVisible() && await page.evaluate(() => document.activeElement.id === "context-ring"));
  const sentBefore = prompts.length;
  await page.click("#context-ring");
  check("clicking the ring opens details without sending", await page.locator("#context-details").isVisible() && prompts.length === sentBefore);
  await page.click("#input");
  check("an outside tap closes details", !await page.locator("#context-details").isVisible());
  await page.fill("#input", "a draft that must survive\na context update");
  await page.evaluate(() => {
    window.contextInput = document.getElementById("input");
    window.contextInput.setSelectionRange(2, 9);
    window.contextScroll = document.getElementById("transcript").scrollTop;
  });
  const cachedReading = reading(84000, { model: "openai/gpt-5.6-terra",
    lastRequest: { inputTokens: 83500, cachedInputTokens: 82500, outputTokens: 500 },
    sessionUsage: { inputTokens: 200000, cachedInputTokens: 150000, outputTokens: 9500 } });
  await pushUsage(cachedReading);
  check("updates preserve the input node, draft, focus, selection and scroll", await page.evaluate(() => {
    const input = document.getElementById("input");
    return input === window.contextInput && input.value === "a draft that must survive\na context update"
      && document.activeElement === input && input.selectionStart === 2 && input.selectionEnd === 9
      && Math.abs(document.getElementById("transcript").scrollTop - window.contextScroll) < 2;
  }));
  check("counts use reported usage and exclude the draft", (await page.locator("#context-ring").getAttribute("aria-label")).includes("42% context used · 84k / 200k tokens"));
  await page.hover("#context-ring");
  check("hover shows one compact line without opening the card", (await page.locator("#context-tooltip").innerText()) === "~84k / 200k tokens · 42%" && !await page.locator("#context-details").isVisible());
  await shoot("desktop-context-tooltip");
  await page.click("#context-ring");
  check("click replaces the tooltip with exact counts and remaining capacity", !await page.locator("#context-tooltip").isVisible()
    && await page.locator("#context-summary").innerText() === "~84,000 / 200,000 tokens"
    && await page.locator("#context-remaining-value").innerText() === "~116,000 tokens");
  check("request details separate cached input, fresh input and output", await page.locator("#request-cached").innerText() === "82,500"
    && await page.locator("#request-fresh").innerText() === "1,000" && await page.locator("#request-output").innerText() === "500");
  check("session share uses input-weighted totals", (await page.locator("#session-cache").innerText()).includes("75% of 200k"));
  await shoot("desktop-context-ring");
  await page.mouse.move(0, 0);
  check("clicked details stay open when the pointer leaves", await page.locator("#context-details").isVisible());
  await page.keyboard.press("Escape");
  await page.click("#input");
  await page.hover("#context-ring");
  await page.mouse.move(0, 0);
  check("hover preview closes when the pointer leaves", !await page.locator("#context-tooltip").isVisible() && !await page.locator("#context-details").isVisible());
  await page.click("#model");
  check("picker gives the measured cache notice before switching", await page.locator("#model-cache-notice").isVisible()
    && (await page.locator("#model-cache-notice").innerText()).includes("82.5k input tokens"));
  await pushUsage(reading(1000, {model: cachedReading.model, lastRequest: {inputTokens: 900, cachedInputTokens: 0, outputTokens: 100}}));
  check("a cold request removes the open picker notice", !await page.locator("#model-cache-notice").isVisible());
  await closePicker();
  for (const [tokens, tone] of [[0, "muted"], [159999, "muted"], [160000, "warning"], [190000, "danger"], [240000, "danger"]]) {
    await pushUsage(reading(tokens));
    check(`context threshold ${tokens}`, await page.locator("#context-ring").getAttribute("data-tone") === tone && await page.locator("#context-ring").getAttribute("data-state") === "ready");
  }
  check("over-limit ring clamps without hiding the count", await page.locator(".context-fill").evaluate(node => node.style.strokeDasharray === "100, 0") && (await page.locator("#context-ring").getAttribute("aria-label")).includes("120%"));
  await pushUsage({ state: "compacting" });
  check("compaction clears the old reading", (await page.locator("#context-ring").getAttribute("aria-label")) === "Updating after compaction");
  await pushUsage(reading(12000, { state: "stale" }));
  check("stale readings are labelled", (await page.locator("#context-ring").getAttribute("aria-label")).includes("Last known reading"));
  await pushUsage({ state: "unavailable" });
  check("unsupported agents are explicit", await page.locator("#context-ring").getAttribute("aria-label") === "Usage unavailable");
  await pushUsage(reading(84000));
  await page.fill("#input", "");
  contextBusy = true;
  publishEvent(observedId, { type: "event", sessionId: observedId, seq: ++promptSeq, event: { type: "agent_start" } });
  publishRoster();
  await page.waitForFunction(() => document.getElementById("send").dataset.mode === "stop");
  check("the ring stays visible beside Stop", await page.locator("#context-ring").isVisible());
  contextBusy = false;
  publishEvent(observedId, { type: "event", sessionId: observedId, seq: ++promptSeq, event: { type: "agent_end" } });
  publishRoster();
  await page.waitForFunction(() => document.getElementById("send").dataset.mode === "send");
}

console.log("\nFAILED PROMPT ECHO");
{
  rejectPrompt = true;
  await page.fill("#input", "failed prompt regression");
  await page.press("#input", "Enter");
  await page.waitForFunction(() => document.getElementById("input").value === "failed prompt regression");
  // The draft is restored synchronously; transcript removal paints next frame.
  await page.waitForFunction(() => ![...document.querySelectorAll(".item-user")].some(node => node.textContent.includes("failed prompt regression")));
  check("a refused prompt returns to the composer and loses its optimistic bubble",
    await page.locator(".item-user").filter({ hasText: "failed prompt regression" }).count() === 0);
  rejectPrompt = false;
  publishPrompt = true;
  await page.fill("#input", "next prompt regression");
  await page.press("#input", "Enter");
  await page.waitForFunction(() => JSON.parse(localStorage.getItem("agent-remote.outbox") || "[]").length === 0);
  check("the next accepted prompt appears exactly once",
    await page.locator(".item-user").filter({ hasText: "next prompt regression" }).count() === 1);
  await page.fill("#input", "failed prompt regression");
  await page.press("#input", "Enter");
  await page.waitForFunction(() => JSON.parse(localStorage.getItem("agent-remote.outbox") || "[]").length === 0);
  check("retrying the refused text also appears exactly once",
    await page.locator(".item-user").filter({ hasText: "failed prompt regression" }).count() === 1);
  publishPrompt = false;
}

console.log("\nAN ARCHIVED SESSION");
{
  await openSession(archivedId, "ARCHIVED ANSWER");
  await page.waitForFunction(() => document.getElementById("model-value")?.textContent !== "…");
  check("archived sessions have no context ring", await page.locator("#context-ring").count() === 0);
  check("has no composer to type into", (await page.locator("#input").count()) === 0 && (await page.locator("#resume").count()) === 1);
  check("but still says what it would come back on", (await barText()) === "GPT-5.6 Terra", await barText());
  await page.click("#model");
  await page.waitForSelector("#picker-sheet .sheet", { timeout: 2000 }).catch(() => {});
  check("and can still be pointed at another model", (await page.locator("#picker-sheet .option[data-model]").count()) === 2);
  await closePicker();
}

console.log("\nON A PHONE");
{
  await page.setViewportSize({ width: 390, height: 844 });
  await openSession(observedId, "OBSERVED ANSWER");
  await page.click(".draft-preview");
  await page.waitForFunction(() => document.getElementById("model-value")?.textContent !== "…");
  const row = await page.evaluate(() => {
    const controls = document.querySelector(".composer-controls").getBoundingClientRect();
    const send = document.getElementById("send").getBoundingClientRect();
    const box = document.querySelector(".composer-box").getBoundingClientRect();
    return {
      sendInside: send.right <= box.right + 1 && send.bottom <= box.bottom + 1,
      sendLast: send.right > document.getElementById("model").getBoundingClientRect().right,
      fits: controls.width <= box.width,
    };
  });
  check("the send button sits inside the box, after the chips", row.sendInside && row.sendLast);
  check("and the row fits the box", row.fits);
  check("the ring sits immediately left of Send", await page.evaluate(() => {
    const ring = document.getElementById("context-ring").getBoundingClientRect();
    const send = document.getElementById("send").getBoundingClientRect();
    const input = document.getElementById("input").getBoundingClientRect();
    return ring.width === 44 && ring.height === 44 && ring.right <= send.left && input.bottom <= ring.top
      && Math.abs((ring.top + ring.bottom) / 2 - (send.top + send.bottom) / 2) < 1;
  }));
  await page.click("#context-ring");
  await shoot("phone-context-ring");
  await page.keyboard.press("Escape");
  await shoot("phone-composer");
  await page.setViewportSize({ width: 320, height: 700 });
  await page.fill("#input", "A multiline draft\nwith room to type\nnext to the meter");
  await page.locator("#model-value").evaluate(node => { node.textContent = "An unusually long provider and model name"; });
  check("a narrow phone fits long model names and multiline drafts", await page.evaluate(() => {
    const ring = document.getElementById("context-ring").getBoundingClientRect();
    const send = document.getElementById("send").getBoundingClientRect();
    const input = document.getElementById("input").getBoundingClientRect();
    const chip = document.getElementById("model").getBoundingClientRect();
    return input.bottom <= ring.top && chip.right <= ring.left && ring.right <= send.left
      && send.right < window.innerWidth && document.documentElement.scrollWidth === window.innerWidth;
  }));
  await shoot("narrow-context-ring");
  await page.fill("#input", "");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.click("#model");
  await page.waitForSelector("#picker-sheet .sheet", { timeout: 2000 }).catch(() => {});
  check("the sheet still opens from a chip", (await page.locator("#picker-sheet .sheet").count()) === 1);
  await shoot("phone-model-sheet");
  await closePicker();
  check("and closes again", (await page.locator("#picker-sheet").count()) === 0);
}

// A real touchscreen, not just a narrow window: `(pointer: coarse)` is what
// decides tap sizes and whether opening a session raises the keyboard, and
// only a touch-enabled context reports it.
console.log("\nON A TOUCHSCREEN");
{
  const touch = await browser.newContext({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });
  await touch.addInitScript(() => localStorage.setItem("agent-remote.token", "test-token"));
  const phone = await touch.newPage();
  await phone.goto(base, { waitUntil: "domcontentloaded" });
  await phone.locator("#detail-region [data-toggle-sidebar]").click();
  await phone.tap(`.session-open[data-id="${observedId}"]`);
  await phone.waitForSelector("text=OBSERVED ANSWER");
  await phone.waitForFunction(() => document.getElementById("model-value")?.textContent !== "…");
  check("the keyboard is NOT raised over the transcript you just opened",
    await phone.evaluate(() => document.activeElement?.id !== "input"),
    await phone.evaluate(() => document.activeElement?.id ?? "body"));
  check("the reading pill shows only the field when idle", await phone.locator("#input").getAttribute("placeholder") === "Message the agent"
    && !await phone.locator("#send").isVisible() && !await phone.locator("#model").isVisible());
  await phone.tap(".draft-preview");
  const promptsBefore = prompts.length;
  const editor = phone.locator("#input");
  check("the phone keyboard offers a return key", await editor.getAttribute("enterkeyhint") === "enter");
  await editor.fill("First line");
  await editor.press("Enter");
  await phone.keyboard.insertText("Second line");
  const multiline = "First line\nSecond line";
  check("Return inserts a newline in the phone draft", await editor.inputValue() === multiline && prompts.length === promptsBefore);
  // Headless touch emulation doesn't display the OS keyboard. A blur would
  // let that keyboard close and move Send between the press and the click.
  await editor.evaluate(input => input.addEventListener("blur", () => { input.dataset.blurred = "true"; }, { once: true }));
  await phone.getByRole("button", { name: "Send", exact: true }).tap();
  await phone.waitForFunction(() => JSON.parse(localStorage.getItem("agent-remote.outbox") || "[]").length === 0);
  check("a single tap submits the whole draft exactly once", prompts.length === promptsBefore + 1 && prompts.at(-1)?.message === multiline && await editor.inputValue() === "");
  check("Send keeps focus in the editor throughout the tap", await editor.evaluate(input => document.activeElement === input && !input.dataset.blurred));
  check("chips and send stay finger-sized", await phone.evaluate(() => {
    const send = document.getElementById("send").getBoundingClientRect();
    const chip = document.getElementById("model").getBoundingClientRect();
    return send.width >= 32 && chip.height >= 26;
  }));
  await shoot("touch-composer", phone);
  await phone.tap("#context-ring");
  check("touch opens details directly without a hover tooltip", await phone.locator("#context-details").isVisible() && !await phone.locator("#context-tooltip").isVisible());
  await phone.tap("#input");
  check("touch outside dismisses details", !await phone.locator("#context-details").isVisible());
  await phone.tap("#model");
  await phone.waitForSelector("#picker-sheet .sheet");
  check("a tap on a chip opens the sheet", (await phone.locator("#picker-sheet .option[data-model]").count()) === 2);
  check("compact touch rows remain finger-sized", await phone.evaluate(() =>
    [...document.querySelectorAll("#picker-sheet .option")].every((row) => row.getBoundingClientRect().height >= 44)));
  check("a touchscreen anchors the menu above the model control", await phone.evaluate(() => {
    const picker = document.querySelector("#picker-sheet .sheet").getBoundingClientRect();
    const chip = document.getElementById("model").getBoundingClientRect();
    return picker.left >= 0 && picker.right <= innerWidth && picker.bottom <= chip.top && chip.top - picker.bottom <= 10;
  }));
  check("nothing threw on the phone either", (await phone.$("#crash")) === null, await phone.evaluate(() => document.getElementById("crash")?.textContent ?? ""));
  await touch.close();
}

console.log("\nno errors");
{
  const crash = await page.$("#crash");
  check("nothing threw during any of that", crash === null, crash ? await page.textContent("#crash") : "");
}

if (SHOTS) console.log(`\nscreenshots in ${SHOTS}`);
await browser.close();
server.close();
console.log(`\n${failures ? `${failures} FAILED` : "all checks passed"}\n`);
process.exit(failures ? 1 : 0);
