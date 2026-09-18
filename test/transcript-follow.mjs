// Scrolling up while the agent is writing.
//
// The transcript follows the newest output, and the rule that decides when it
// stops following is the whole of this check. It used to be a distance
// measured on every redraw — inside 120 px of the bottom meant "put it back at
// the bottom" — and output arrives many times a second, so the measurement ran
// again before a drag had travelled 120 px and undid it. On a phone that reads
// as a transcript that cannot be scrolled up at all while an answer streams,
// and as one that scrolls perfectly the moment the answer stops.
//
// So what is pinned down here:
//
//   - an untouched transcript still follows the output. That is the behaviour
//     the old measurement existed to provide, and it must survive.
//   - a SHORT scroll up — shorter than the old window — stops the following
//     and stays stopped for as long as the output keeps coming.
//   - a pointer held down inside the transcript suspends the pin outright,
//     because on a phone the pin and the compositor's own scrolling fight each
//     other visibly.
//   - scrolling back to the bottom starts following again, and so does
//     sending a message: leaving is a gesture, and so is coming back.
//
// No hub: a fake registry over the real WebSocket handler, like
// test/activity-ui.mjs.
//
//   npm run build && node test/transcript-follow.mjs
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { createHttpServer } from "../packages/hub/dist/http.js";
import { attachWebSocket } from "../packages/hub/dist/ws-client.js";

const id = "33333333-3333-3333-3333-333333333333";
let seq = 0;
const event = (value) => ({ type: "event", sessionId: id, seq: ++seq, ts: Date.now(), event: value });
const assistant = (text) => event({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text }] } });

// Enough transcript that there is somewhere to scroll to.
const entries = [];
for (let i = 1; i <= 30; i++) {
  entries.push(event({ type: "user_message", text: `Question ${i}: what does step ${i} do?` }));
  entries.push(assistant(`Answer ${i}. ${"Prose that takes a line or two on a phone screen. ".repeat(4)}`));
}

const summary = { sessionId: id, host: "lab", cwd: "/work/agent-remote", title: "Long answer", agent: "claude-code", state: "running", busy: true, seq, createdAt: 1, lastActivity: 2 };
const session = {
  meta: summary,
  get seq() { return seq; },
  replay: async () => [],
  historyBefore: () => ({ entries, hasOlder: false }),
};
let emit;
const registry = {
  subscribe: (fn) => { emit = fn; return () => {}; },
  subscribeRoster: () => () => {},
  hostRoster: () => ({ hosts: ["lab"], historyHosts: [], historyAgents: {} }),
  hostStatuses: () => [],
  list: () => [summary],
  get: (wanted) => (wanted === id ? session : undefined),
  isBusy: () => true,
  ensureAttached: async () => {},
  models: async (sessionId) => ({ sessionId, models: [], available: false, reasoningLevels: [] }),
  prompt: async () => ({ seq: ++seq }),
};

const server = createHttpServer({ root: fileURLToPath(new URL("../packages/client/dist", import.meta.url)), log: () => {} });
const wss = attachWebSocket({ server, registry, presence: { attach() {}, detach() {}, drop() {} }, token: "test-token", version: "test", log: () => {} });
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch();
const errors = [];

/** The agent, writing: one more line of the same streaming message each tick. */
let lines = 0;
let ticker;
const chunk = () => {
  lines++;
  const text = Array.from({ length: lines }, (_, i) => `Streamed line ${i + 1}.`).join("\n\n");
  emit(id, event({ type: "message_update", message: { role: "assistant", content: [{ type: "text", text }] } }));
};
const startWriting = () => { ticker ??= setInterval(chunk, 16); };
const stopWriting = () => { clearInterval(ticker); ticker = undefined; };

try {
  for (const width of [390, 1280]) {
    const phone = width < 800;
    const context = await browser.newContext({ viewport: { width, height: 844 }, isMobile: phone, hasTouch: phone, deviceScaleFactor: 1, reducedMotion: "reduce" });
    await context.addInitScript(() => localStorage.setItem("agent-remote.token", "test-token"));
    const page = await context.newPage();
    page.on("pageerror", (error) => errors.push(error.message));
    const transcript = page.locator("#transcript");
    /** How far the last line sits below the fold. Zero is "following". */
    const gap = () => transcript.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);
    /** Wait for the writing to get far enough ahead to have moved the view. */
    const written = async (ahead = 12) => {
      const marker = `Streamed line ${lines + ahead}.`;
      await page.waitForFunction((text) => document.getElementById("transcript").innerText.includes(text), marker, { timeout: 15000 });
    };
    const centre = async () => {
      const box = await transcript.boundingBox();
      return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    };

    await page.goto(`${base}/#/s/${id}`);
    await transcript.waitFor();
    await page.waitForFunction(() => document.getElementById("transcript").innerText.includes("Answer 30."));
    assert.ok(await transcript.evaluate((el) => el.scrollHeight > el.clientHeight + 200), "the transcript is long enough to scroll");
    assert.ok(await gap() <= 4, "opening a session lands on the newest output");

    startWriting();
    await written();
    assert.ok(await gap() <= 4, "an untouched transcript follows the agent as it writes");

    // The bug: a scroll up shorter than the old 120px window, while writing.
    const spot = await centre();
    await page.mouse.move(spot.x, spot.y);
    await page.mouse.wheel(0, -60);
    // A wheel is dispatched, not applied. Wait for the view to actually leave
    // the bottom rather than measuring into the gap between the two — and
    // treat never leaving as the failure it is, since that is precisely what
    // the redraw used to do to it.
    const left = await page
      .waitForFunction(() => {
        const el = document.getElementById("transcript");
        const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
        return distance > 40 ? distance : false;
      }, undefined, { timeout: 5000 })
      .then((handle) => handle.jsonValue())
      .catch(() => assert.fail("a short scroll up never moved the view — the streaming redraw put it straight back at the bottom"));
    await written();
    const held = await gap();
    assert.ok(held >= left, `the streaming answer does not drag the reader back down (gap ${left} → ${held})`);

    // Coming back to the bottom is how following resumes.
    await transcript.evaluate((el) => el.scrollTo({ top: el.scrollHeight, behavior: "instant" }));
    await written();
    assert.ok(await gap() <= 4, "returning to the bottom starts following again");

    // A pointer down inside the transcript owns the scroll: nothing is pinned
    // under a finger that is mid-gesture.
    await page.mouse.move(spot.x, spot.y);
    await page.mouse.down();
    const top = await transcript.evaluate((el) => el.scrollTop);
    await written();
    assert.equal(await transcript.evaluate((el) => el.scrollTop), top, "a held pointer suspends the pin");
    assert.ok(await gap() > 4, "output written under a held pointer stays below the fold");
    await page.mouse.up();
    await written();
    assert.ok(await gap() <= 4, "releasing resumes the follow it had not left");

    // Sending is an act that means "show me the newest thing".
    await page.mouse.move(spot.x, spot.y);
    await page.mouse.wheel(0, -400);
    await written();
    assert.ok(await gap() > 100, "a deliberate scroll up survives the writing");
    await page.locator("#input").fill("and then?");
    await page.locator("#send").click();
    await page.waitForFunction(() => document.getElementById("transcript").innerText.includes("and then?"));
    assert.ok(await gap() <= 4, "sending a message returns to the bottom");

    stopWriting();
    await context.close();
    console.log(`PASS transcript follow at ${width}px${phone ? " (touch)" : ""}`);
  }
  assert.deepEqual(errors, [], "no browser runtime errors");
} finally {
  stopWriting();
  await browser.close();
  for (const client of wss.clients) client.terminate();
  await new Promise((resolve) => wss.close(resolve));
  await new Promise((resolve) => server.close(resolve));
}
