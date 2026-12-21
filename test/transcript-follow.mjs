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
let aborts = 0;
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
  abort: async () => { aborts++; },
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
  for (const width of [320, 390, 1280]) {
    seq = entries.at(-1).seq;
    lines = 0;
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

    assert.ok(await page.evaluate((phone) => {
      const transcript = document.getElementById("transcript").getBoundingClientRect();
      const pane = document.getElementById("detail-region").getBoundingClientRect();
      const footer = document.getElementById("session-composer").getBoundingClientRect();
      const last = document.querySelector("#transcript > :last-child").getBoundingClientRect();
      return Math.abs(transcript.bottom - pane.bottom) < 2 && footer.bottom <= pane.bottom
        && last.bottom <= footer.top - (phone ? 0 : 40);
    }, phone), "the last message clears the composer");

    const jump = page.getByRole("button", { name: "Jump to latest" });
    const checkJumpPosition = async () => {
      const [arrow, box] = await Promise.all([jump.boundingBox(), page.locator("#composer").boundingBox()]);
      assert.ok(arrow && arrow.width >= 44 && arrow.height >= 44, "the arrow has a full touch target");
      assert.ok(Math.abs(arrow.x + arrow.width / 2 - box.x - box.width / 2) <= 1, "the arrow is centered over the message box");
      const space = box.y - arrow.y - arrow.height;
      assert.ok(space >= 0 && space <= 12, "the arrow sits just outside the top edge of the message box");
    };
    assert.equal(await jump.isVisible(), false);
    if (width === 390) {
      const cdp = await context.newCDPSession(page);
      // A settled position of zero can hide a transcript that bounces between
      // frames. Record both the frames and scroll events from the tap onward.
      const recordJump = () => jump.evaluateHandle(button => {
        const el = document.getElementById("transcript");
        const frames = [], gaps = [];
        const sample = () => {
          const gap = el.scrollHeight - el.clientHeight - el.scrollTop;
          gaps.push(gap);
          return gap;
        };
        let frame;
        const onFrame = () => { frames.push(sample()); frame = requestAnimationFrame(onFrame); };
        button.addEventListener("click", () => {
          sample();
          el.addEventListener("scroll", sample, true);
          frame = requestAnimationFrame(onFrame);
        }, { once: true });
        return () => {
          cancelAnimationFrame(frame);
          el.removeEventListener("scroll", sample, true);
          return { gaps, frames };
        };
      });
      const finishRecording = async trace => {
        const samples = await trace.evaluate(stop => stop());
        await trace.dispose();
        assert.ok(samples.frames.length, "the jump produced animation frames");
        return samples;
      };
      const largestReversal = gaps => Math.max(0, ...gaps.slice(1).map((gap, i) => gap - gaps[i]));
      for (const reducedMotion of ["no-preference", "reduce"]) {
        await page.emulateMedia({ reducedMotion });
        // A fast downward swipe moves the transcript upward even after lift.
        await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: 100, y: 180 }] });
        for (let i = 1; i <= 5; i++) {
          await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: 100, y: 180 + i * 54 }] });
          await page.waitForTimeout(10);
        }
        await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
        await jump.waitFor();
        const touchJump = await recordJump();
        await jump.tap();
        await page.waitForTimeout(550);
        const { frames } = await finishRecording(touchJump);
        assert.ok(largestReversal(frames) <= 1, "the jump never moves back during a touch fling");
        if (reducedMotion === "reduce") {
          assert.ok(Math.max(...frames) <= 1, `instant jump left a ${Math.max(...frames)}px gap on a frame`);
        }
        assert.ok(await gap() <= 4 && !await jump.isVisible(), "one tap during a native fling returns to the latest message");

        await page.mouse.move(110, 320);
        await page.mouse.wheel(0, -95);
        await jump.waitFor();
        const wheelJump = await recordJump();
        await jump.tap();
        for (const delta of [-70, -50, -32, -18, -9]) await page.mouse.wheel(0, delta);
        await page.waitForTimeout(550);
        const { gaps } = await finishRecording(wheelJump);
        const retreat = largestReversal(gaps);
        assert.ok(retreat <= 1, `jump reversed ${retreat}px during the wheel tail (${reducedMotion})`);
        assert.ok(await gap() <= 4 && !await jump.isVisible(), "the wheel gesture already in flight cannot undo the tap");
      }
      await cdp.detach();
    }
    if (phone) {
      // iOS can keep reporting the home-indicator inset even above the open keyboard.
      await page.evaluate(() => document.documentElement.style.setProperty("--safe-bottom", "34px"));
      const pill = await page.locator("#composer").boundingBox();
      assert.ok(pill.height <= 56, "the reading pill takes a single row");
      assert.equal(844 - pill.y - pill.height, 34, "the pill sits on the safe-area edge");
      assert.match(await transcript.evaluate(el => getComputedStyle(el).maskImage), /linear-gradient/, "the transcript fades beneath the pill");
      await page.getByRole("button", { name: "Stop", exact: true }).waitFor();
      await transcript.evaluate(el => { el.scrollTop -= 600; });
      await jump.waitFor();
      assert.ok(await page.evaluate(() => {
        const box = document.getElementById("composer").getBoundingClientRect();
        const footer = document.getElementById("session-composer");
        const beside = document.elementFromPoint(box.left - 3, box.top + box.height / 2);
        return !!beside?.closest("#transcript") && getComputedStyle(footer).backgroundColor === "rgba(0, 0, 0, 0)";
      }), "messages extend into the transparent, scrollable margins beside the pill");
      const readingTop = await transcript.evaluate(el => el.scrollTop);
      const header = page.locator("#detail-region .topbar");
      const headerY = (await header.boundingBox()).y;
      await page.emulateMedia({ reducedMotion: "no-preference" });
      await page.locator("#input").evaluate(input => {
        const focus = input.focus;
        input.focus = function(options) {
          window.editorFocusPreventsScroll = options?.preventScroll && document.activeElement !== this;
          return focus.call(this, options);
        };
      });
      await page.locator(".draft-preview").tap();
      assert.ok(await page.evaluate(() => window.editorFocusPreventsScroll && document.activeElement.id === "input"),
        "tapping the reading pill focuses the field without a browser scroll-to-focus");
      await page.locator("#input").evaluate(input => { delete input.focus; });
      // A phone keyboard can pan and shrink the visual viewport while keeping
      // the layout viewport at its original size. A window resize misses this.
      for (const [offsetTop, height] of [[0, 780], [60, 660], [120, 540], [160, 420]]) {
        await page.evaluate(([top, height]) => {
          Object.defineProperties(visualViewport, {
            offsetTop: { configurable: true, value: top },
            height: { configurable: true, value: height },
          });
          visualViewport.dispatchEvent(new Event("resize"));
          visualViewport.dispatchEvent(new Event("scroll"));
        }, [offsetTop, height]);
        assert.ok(Math.abs((await header.boundingBox()).y - offsetTop - headerY) <= 1, "the header stays in place throughout keyboard opening");
      }
      const editor = await page.locator("#composer").boundingBox();
      assert.equal(580 - editor.y - editor.height, 3, "the keyboard takes over the home-indicator inset");
      assert.equal(await transcript.evaluate(el => el.scrollTop), readingTop, "opening the editor preserves the line being read");
      assert.ok(pill.width <= editor.width * 0.92 && Math.abs(pill.x * 2 + pill.width - width) <= 1, "the reading pill is narrower and centered");
      await page.evaluate(() => {
        delete visualViewport.offsetTop;
        delete visualViewport.height;
        visualViewport.dispatchEvent(new Event("resize"));
      });
      assert.ok(Math.abs((await header.boundingBox()).y - headerY) <= 1, "dismissing the keyboard restores the header position");
      const restored = await page.locator("#composer").boundingBox();
      assert.equal(844 - restored.y - restored.height, 34, "dismissing the keyboard restores the safe area");
      await page.emulateMedia({ reducedMotion: "reduce" });
      await jump.tap();
    }

    await page.locator("#input").fill("A draft\n".repeat(8));
    await page.waitForFunction((phone) => {
      const el = document.getElementById("transcript");
      const footer = document.getElementById("session-composer");
      return footer.offsetHeight > 130 && parseFloat(getComputedStyle(el).paddingBottom) >= footer.offsetHeight + (phone ? 8 : 24)
        && el.scrollHeight - el.scrollTop - el.clientHeight <= 4;
    }, phone);
    assert.ok(await gap() <= 4, "growing the composer keeps the newest output visible");
    await transcript.evaluate(el => { el.scrollTop -= 300; });
    await page.waitForTimeout(50);
    const readingTop = await transcript.evaluate(el => el.scrollTop);
    await page.locator("#input").fill("Short draft");
    await page.waitForTimeout(100);
    assert.ok(Math.abs(await transcript.evaluate(el => el.scrollTop) - readingTop) < 2,
      "resizing the composer preserves the reader's position in older messages");
    if (phone) {
      await transcript.tap({ position: { x: 6, y: 16 } });
      await page.locator("#composer:not([data-editing])").waitFor();
      assert.equal(await page.locator(".draft-preview").innerText(), "Short draft");
      assert.equal(await page.getByRole("button", { name: "Stop", exact: true }).isVisible(), true, "Stop stays reachable with a saved draft");
      await checkJumpPosition();
      await jump.tap();
      assert.equal(await jump.isVisible(), false);
      assert.ok(await gap() <= 4);
      assert.equal(await page.locator("#input").evaluate(el => el === document.activeElement), false, "jumping from reading keeps the keyboard closed");
      await page.locator(".draft-preview").tap();
      assert.equal(await page.locator("#input").inputValue(), "Short draft");
      await page.locator("#input").evaluate(el => el.setSelectionRange(1, 4));
      await page.setViewportSize({ width, height: 420 });
      await transcript.evaluate(el => { el.scrollTop -= 300; });
      await jump.waitFor();
      await checkJumpPosition();
      await jump.tap();
      assert.equal(await page.locator("#input").evaluate(el => el === document.activeElement), true, "jumping while editing preserves focus");
      assert.equal(await page.locator("#input").inputValue(), "Short draft");
      assert.deepEqual(await page.locator("#input").evaluate(el => [el.selectionStart, el.selectionEnd]), [1, 4]);
      await transcript.tap({ position: { x: 6, y: 16 } });
      const interrupted = aborts;
      await page.getByRole("button", { name: "Stop", exact: true }).tap();
      await page.getByText("Stopping…", { exact: true }).waitFor();
      assert.equal(aborts, interrupted + 1, "Stop interrupts the turn from the reading pill");
      assert.equal(await page.locator("#input").inputValue(), "Short draft");
      await page.setViewportSize({ width, height: 844 });
    }
    await page.locator("#input").fill("");
    await transcript.evaluate(el => { el.scrollTop = el.scrollHeight; });
    await page.waitForTimeout(100);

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
    assert.equal(await jump.isVisible(), true);
    await checkJumpPosition();
    await page.emulateMedia({ reducedMotion: "no-preference" });
    const startTop = await transcript.evaluate(el => el.scrollTop);
    await jump.click();
    await page.waitForFunction(start => {
      const el = document.getElementById("transcript");
      return el.scrollTop > start + 4 && el.scrollHeight - el.clientHeight - el.scrollTop > 30
        && el.hasAttribute("data-follow-paused");
    }, startTop);
    await page.mouse.move(spot.x, spot.y);
    await page.mouse.wheel(0, -150);
    await page.waitForTimeout(400);
    assert.ok(await gap() > 100 && await jump.isVisible(), "manual scrolling interrupts a jump while output streams");
    await jump.click();
    await jump.waitFor({ state: "hidden" });
    await written();
    assert.ok(await gap() <= 4 && !await jump.isVisible(), "jumping resumes following streamed output");

    // Coming back to the bottom is how following resumes.
    await transcript.evaluate(el => { el.scrollTop -= 300; });
    await jump.waitFor();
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
