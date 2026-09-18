// The head of a running row: one line, one baseline.
//
// The complaint, in the user's words: "I don't really like the alignment for
// the time and the words." Two faults behind it, both in the same strip of
// markup:
//
//   - the row centres every child, which is right for the spinner and the
//     chevron and wrong for the clock: centring a 12px box against a 14px one
//     leaves their baselines apart, and the seconds floated above the words
//   - `.elapsed` was set in a monospace face, so the space inside "30 s" came
//     out at a mono advance — a detached "s" wedged between proportional words
//
// And a third the fix could easily have introduced: the step name is now the
// label, so a long one must clip rather than wrap the head onto three lines
// with the spinner stranded alone on the first.
//
// npm run build && node test/running-row.mjs [--shots /tmp/running-row]
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { createHttpServer } from "../packages/hub/dist/http.js";
import { attachWebSocket } from "../packages/hub/dist/ws-client.js";

const shots = process.argv.includes("--shots") ? process.argv[process.argv.indexOf("--shots") + 1] : undefined;
if (shots) mkdirSync(shots, { recursive: true });

const id = "11111111-1111-1111-1111-111111111111";
const began = Date.now() - 30_000;
const long = "Rechecking the fitted path errors against the reference forces and the cutoff";

/** A turn still in flight: one command running, and optionally one that failed. */
function fixture({ step, failed }) {
  let seq = 0;
  const event = (value) => ({ type: "event", sessionId: id, seq: ++seq, ts: began, event: value });
  const entries = [
    event({ type: "user_message", text: "Verify the force metrics." }),
    event({ type: "agent_start" }),
  ];
  if (failed) {
    entries.push(event({ type: "tool_execution_start", toolCallId: "c0", toolName: "bash", args: { command: "probe" } }));
    entries.push(event({ type: "tool_execution_end", toolCallId: "c0", toolName: "bash", isError: true, result: { content: [{ type: "text", text: "boom" }] } }));
  }
  entries.push(event({ type: "message_end", message: { role: "assistant", content: [{ type: "thinking", thinking: step }] } }));
  // A thought with no call of its own, still streaming: the label is the step.
  if (!failed) return { entries, seq };
  entries.push(event({ type: "message_end", message: { role: "assistant", content: [
    { type: "thinking", thinking: step },
    { type: "toolCall", id: "c1", name: "bash", arguments: { command: "python tools/forces.py" } },
  ] } }));
  entries.push(event({ type: "tool_execution_start", toolCallId: "c1", toolName: "bash", args: { command: "python tools/forces.py" } }));
  return { entries, seq };
}

/**
 * Where the text actually sits, as opposed to where its box does.
 *
 * A zero-height inline-block rests ON the baseline of the line box it joins, so
 * its bottom edge reports that baseline — the only way to see from the DOM
 * whether two runs of different-sized text are aligned or merely overlapping.
 */
const baselineOf = (selector) => {
  const el = document.querySelector(selector);
  const probe = document.createElement("span");
  probe.style.cssText = "display:inline-block;width:0;height:0;overflow:hidden";
  el.appendChild(probe);
  const y = probe.getBoundingClientRect().bottom;
  probe.remove();
  return y;
};

let failures = 0;
const check = (label, ok, detail = "") => {
  console.log(`  ${ok ? "ok  " : "FAIL"} ${label}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};

const browser = await chromium.launch();
try {
  for (const [name, width, opts] of [
    ["a step name and its clock", 390, { step: "Checking H/N force metrics", failed: false }],
    ["a long step name", 320, { step: long, failed: false }],
    ["a run that already failed a step", 320, { step: "Checking H/N force metrics", failed: true }],
    ["a step name on a desktop row", 1280, { step: "Checking H/N force metrics", failed: false }],
  ]) {
    const { entries, seq } = fixture(opts);
    const summary = { sessionId: id, host: "lab", cwd: "/work", title: "Force metrics", agent: "pi", state: "running", busy: true, seq, createdAt: 1, lastActivity: 2 };
    const session = { meta: summary, seq, replay: async () => [], historyBefore: () => ({ entries, hasOlder: false }) };
    const registry = {
      subscribe: () => () => {}, subscribeRoster: () => () => {},
      hostRoster: () => ({ hosts: ["lab"], historyHosts: [], historyAgents: {} }),
      hostStatuses: () => [], list: () => [summary],
      get: (w) => (w === id ? session : undefined), isBusy: () => true, ensureAttached: async () => {},
      models: async (sessionId) => ({ sessionId, models: [], available: false, reasoningLevels: [] }),
    };
    const server = createHttpServer({ root: fileURLToPath(new URL("../packages/client/dist", import.meta.url)), log: () => {} });
    attachWebSocket({ server, registry, presence: { attach() {}, detach() {}, drop() {} }, token: "t", version: "test", log: () => {} });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const phone = width < 800;
    const context = await browser.newContext({ viewport: { width, height: 844 }, isMobile: phone, hasTouch: phone, deviceScaleFactor: 2, colorScheme: "light", reducedMotion: "reduce" });
    await context.addInitScript(() => localStorage.setItem("agent-remote.token", "t"));
    const page = await context.newPage();
    await page.goto(`${base}/#/s/${id}`);
    await page.waitForSelector(".group-running .group-head");
    await page.waitForTimeout(300);

    console.log(`\n${name.toUpperCase()} AT ${width}px`);
    const labelBase = await page.evaluate(baselineOf, ".group-running .group-label");
    const clockBase = await page.evaluate(baselineOf, ".group-running .elapsed");
    check("the clock sits on the label's baseline", Math.abs(labelBase - clockBase) < 0.5, `${(clockBase - labelBase).toFixed(2)}px apart`);

    const geometry = await page.locator(".group-running .group-head").evaluate((el) => {
      const box = (s) => el.querySelector(s)?.getBoundingClientRect();
      const label = box(".group-label"), clock = box(".elapsed"), chevron = box(".group-chevron");
      return {
        gap: +(clock.left - label.right).toFixed(1),
        chevronGap: +(chevron.left - clock.right).toFixed(1),
        sameLine: clock.top < label.bottom && chevron.top < label.bottom,
        clipped: el.querySelector(".group-label").scrollWidth > el.querySelector(".group-label").clientWidth,
      };
    });
    check("the clock stays against the words it times", geometry.gap === geometry.chevronGap,
      `${geometry.gap}px to the clock, ${geometry.chevronGap}px on to the chevron`);
    check("label, clock and chevron share one line", geometry.sameLine, JSON.stringify(geometry));
    if (opts.step === long) check("a long step name is clipped, not wrapped", geometry.clipped);
    check("no sideways overflow", await page.locator("#transcript").evaluate((el) => el.scrollWidth <= el.clientWidth));

    // A monospace face set the space inside "30 s" to a mono advance.
    const family = await page.locator(".group-running .elapsed").evaluate((el) => getComputedStyle(el).fontFamily);
    check("the clock is not set in a monospace face", !/mono/i.test(family), family);

    if (shots) await page.locator(".group-running .group-head").screenshot({ path: join(shots, `${name.replace(/\s+/g, "-")}-${width}.png`) });
    await context.close();
    server.close();
  }
} finally {
  await browser.close();
}

console.log(failures ? `\nRESULT: FAIL (${failures})` : "\nRESULT: PASS");
process.exit(failures ? 1 : 0);
