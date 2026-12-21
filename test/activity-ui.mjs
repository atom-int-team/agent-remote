// Activity disclosures, lifecycle noise, and child navigation in real phone layouts.
// npm run build && node test/activity-ui.mjs [--shots /tmp/activity-ui]
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
const { chromium } = await import(process.env.MA_PLAYWRIGHT_MODULE || "playwright");
import { createHttpServer } from "../packages/hub/dist/http.js";
import { attachWebSocket } from "../packages/hub/dist/ws-client.js";

const shots = process.argv.includes("--shots") ? process.argv[process.argv.indexOf("--shots") + 1] : undefined;
if (shots) mkdirSync(shots, { recursive: true });
const id = "11111111-1111-1111-1111-111111111111";
const childId = "22222222-2222-2222-2222-222222222222";
let seq = 0;
const event = (value) => ({ type: "event", sessionId: id, seq: ++seq, ts: Date.now(), event: value });
const status = (state, detail) => ({ type: "status", sessionId: id, seq: ++seq, state, detail });
const assistant = (type, text) => event({ type: "message_end", message: { role: "assistant", content: [{ type, [type === "thinking" ? "thinking" : "text"]: text }] } });
const start = (toolCallId, toolName, args) => event({ type: "tool_execution_start", toolCallId, toolName, args });
const end = (toolCallId, toolName, text, details) => event({ type: "tool_execution_end", toolCallId, toolName, result: { content: [{ type: "text", text }], details } });
const shellCommand = `node test/layout.mjs ${"long-argument-".repeat(30)}\nprintf '<done> & ready'`;
const commandOutput = `OUTPUT START\n${"browser test output\n".repeat(10500)}OUTPUT END\n`;
const answerCode = "if (a < b && ready) {\n  report('done');\n}";
const codeReply = "I’ll check the session controls while it runs.\n\n```js\n" + answerCode + "\n```";
const plainReply = "The session is available above. You can open it to follow its progress.";
const earlier = Date.now() - 82_000;
const entries = [
  status("starting", "checking the queue on lab"),
  status("queued", "queued as 29302218"),
  event({ type: "user_message", text: "Create a Codex session and tell it to wait for 1 minute." }),
  assistant("thinking", "## **Choose the requested agent and start the session.**"),
  start("child-start", "session_start", { title: "Wait 1 minute", agent: "codex", task: "Wait for 60 seconds." }),
  end("child-start", "session_start", "Session created", { sessionId: childId }),
  assistant("thinking", "Confirming the session was created."),
  assistant("text", "Created a Codex session and asked it to wait for 60 seconds."),
  assistant("text", codeReply),
  { ...start("command-one", "bash", { command: "rg -n 'hover|focus-visible' packages/client/src/styles.css" }), ts: earlier },
  end("command-one", "bash", "Matched hover and focus styles."),
  start("command-two", "bash", { command: shellCommand }),
  end("command-two", "bash", commandOutput),
  event({ type: "message_end", message: { role: "assistant", content: [
    { type: "thinking", thinking: "Checking session availability." },
    { type: "text", text: plainReply },
  ] } }),
  event({ type: "agent_end" }),
  event({ type: "wake_message", text: `[automated wake-up from the hub, not the user]\n[w_1d4061d9] Prepare and submit ensemble: partial. ${"Training awaits its dependencies; no completed training outcome is claimed. ".repeat(15)}\n/home/common/project/${"long-directory-".repeat(35)}/README.md\nContinue the task and verify the final outputs.` }),
  // A retried command: one error, recovered from, beside a short label.
  start("list-one", "bash", { command: "ls results" }),
  event({ type: "tool_execution_end", toolCallId: "list-one", toolName: "bash", isError: true, result: { content: [{ type: "text", text: "ls: cannot access 'results'" }] } }),
  start("list-two", "bash", { command: "ls results" }),
  end("list-two", "bash", "summary.csv"),
  assistant("text", "The results are in place."),
  event({ type: "agent_end" }),
  status("reconnecting", "runner released the allocation (idle)"),
  status("reconnecting", "the allocation was released; your next message starts a new one"),
  status("reconnecting", "runner released the allocation (idle)"),
  status("running", "agent started"),
];
const summary = { sessionId: id, host: "lab", cwd: "/work/agent-remote", title: "Session UI review", agent: "pi", state: "running", busy: false, seq, createdAt: 1, lastActivity: 2 };
const child = { ...summary, agent: "codex", sessionId: childId, parentId: id, title: "Wait 1 minute", state: "queued", seq: 1 };
const session = {
  meta: summary,
  get seq() { return seq; },
  replay: async () => [],
  historyBefore: () => ({ entries, hasOlder: false }),
};
const childSession = {
  meta: child, seq: 1, replay: async () => [],
  historyBefore: () => ({ entries: [{ type: "event", sessionId: childId, seq: 1, event: { type: "user_message", text: "Wait for 60 seconds." } }], hasOlder: false }),
};
let emit, roster;
const registry = {
  subscribe: (fn) => { emit = fn; return () => {}; },
  subscribeRoster: (fn) => { roster = fn; return () => {}; },
  hostRoster: () => ({ hosts: ["lab"], historyHosts: [], historyAgents: {} }),
  hostStatuses: () => [],
  list: () => [summary, child],
  get: (wanted) => wanted === id ? session : wanted === childId ? childSession : undefined,
  isBusy: () => false,
  ensureAttached: async () => {},
  models: async (sessionId) => ({ sessionId, models: [], available: false, reasoningLevels: [] }),
};
const server = createHttpServer({ root: fileURLToPath(new URL("../packages/client/dist", import.meta.url)), log: () => {} });
const wss = attachWebSocket({ server, registry, presence: { attach() {}, detach() {}, drop() {} }, token: "test-token", version: "test", log: () => {} });
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({...(process.env.MA_CHROME_PATH ? {executablePath:process.env.MA_CHROME_PATH} : {})});
const errors = [];

try {
  for (const width of [320, 390, 768, 1280, 1600]) {
    const phone = width < 800;
    const context = await browser.newContext({ viewport: { width, height: 844 }, isMobile: phone, hasTouch: phone, deviceScaleFactor: 1, colorScheme: "light", reducedMotion: "reduce" });
    await context.addInitScript(() => localStorage.setItem("agent-remote.token", "test-token"));
    const page = await context.newPage();
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(`${base}/#/s/${id}`);
    await page.waitForSelector(".child-session");
    assert.equal(await page.locator("#session-status-label").textContent(), "Connected");
    assert.equal(await page.locator("#transcript .item-notice").count(), 0, "replayed startup chatter stays out of chat");
    assert.equal(await page.locator(".group-body").count(), 0, "completed work starts collapsed");
    // A finished row's label is a few words. An error count beside it takes what
    // is left of the line, and must not squeeze the label onto two.
    const recovered = page.getByRole("button", { name: /^Activity · 2 actions\s+1 error \(recovered\)$/ });
    const labelLines = await recovered.locator(".group-label").evaluate((el) => {
      const range = document.createRange();
      range.selectNodeContents(el);
      return new Set([...range.getClientRects()].map((rect) => Math.round(rect.top))).size;
    });
    assert.equal(labelLines, 1, `a recovered error leaves the activity label on one line at ${width}px`);
    const wake = page.getByRole("button", { name: "Resumed by watch", exact: true });
    assert.equal(await wake.getAttribute("aria-expanded"), "false");
    assert.equal(await page.locator(".wake-body").count(), 0, "long wake payload stays out of the collapsed row");
    assert.ok((await page.locator(".item-wake").boundingBox()).height <= 48, "wake-up takes one compact row even on a narrow phone");
    await wake.focus();
    await page.keyboard.press("Enter");
    assert.equal(await wake.getAttribute("aria-expanded"), "true");
    assert.equal(await wake.evaluate(el => el === document.activeElement), true, "wake disclosure preserves keyboard focus");
    assert.match(await page.locator(".wake-body").innerText(), /\[w_1d4061d9\][\s\S]*README\.md[\s\S]*verify the final outputs/);
    assert.equal(await page.locator("#transcript").evaluate(el => el.scrollWidth <= el.clientWidth), true, "expanded wake paths wrap within the transcript");
    if (shots) await page.screenshot({ path: join(shots, `wake-expanded-${width}.png`) });
    await page.keyboard.press("Space");
    assert.equal(await wake.getAttribute("aria-expanded"), "false");
    if (shots) await page.screenshot({ path: join(shots, `wake-collapsed-${width}.png`) });
    assert.equal(await page.locator("#transcript").getByText(id, { exact: false }).count(), 0);
    assert.match(await page.locator(".child-session").innerText(), /Wait 1 minute[\s\S]*Codex · Waiting in queue/, "a Pi parent's child card identifies the Codex child");
    // One row per run, carrying both what it ran and how much thinking it folded.
    const group = page.getByRole("button", { name: "Activity · 1 action", exact: true });
    // A lone thought that leads into a command is the sentence introducing it,
    // and folds in with it. Only a thought with no work beside it keeps a line.
    assert.equal(await page.getByText("Choose the requested agent and start the session.", { exact: true }).count(), 0, "a thought that leads into a command folds in with it");
    assert.equal(await page.getByText(/^(Reasoning|Activity)$/).count(), 0, "generic headings do not replace the model's words or action count");
    assert.equal(await group.getAttribute("aria-expanded"), "false", "and is not counted as an action");

    if (phone) {
      for (const control of [group, page.locator(".child-session"), page.locator("#connection-button")]) {
        assert.ok((await control.boundingBox()).height >= 44, "phone controls are at least 44px high");
      }
    } else {
      const before = await group.evaluate((el) => getComputedStyle(el).backgroundColor);
      await group.hover();
      assert.notEqual(await group.evaluate((el) => getComputedStyle(el).backgroundColor), before, "disclosure responds to hover");
    }
    if (shots) await page.screenshot({ path: join(shots, `activity-${width}.png`) });

    await page.locator("#connection-button").click();
    assert.match(await page.locator("#session-connection-events").innerText(), /Waiting in queue[\s\S]*Paused while idle[\s\S]*3 updates[\s\S]*Connected/);
    assert.equal(await page.locator("#session-connection-events li").count(), 3, "recent events stay short and combine repeated updates");
    assert.equal(await page.locator("#session-id").getAttribute("title"), id);
    assert.equal(await page.locator("#session-id").innerText(), "11111111…1111");
    assert.ok((await page.locator("#session-status").boundingBox()).height <= 844 * .4 + 1, "connection preview stays within 40% of the viewport");
    assert.ok(await page.locator("#transcript").evaluate((el) => el.clientHeight > 200), "details leave room for the conversation on phones");
    if (shots) await page.screenshot({ path: join(shots, `session-details-${width}.png`) });
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.getByRole("button", { name: "Copy session ID", exact: true }).click();
    await page.getByText("Copied", { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), id, "the small copy control copies the complete ID");
    const fullLog = page.getByRole("button", { name: "View full log", exact: true });
    await fullLog.click();
    const dialog = page.getByRole("dialog", { name: "Connection log", exact: true });
    assert.equal(await dialog.isVisible(), true);
    assert.match(await page.locator("#session-connection-log").innerText(), /checking the queue[\s\S]*queued as 29302218[\s\S]*runner released[\s\S]*runner released/);
    await page.keyboard.press("Tab");
    await page.keyboard.press("Tab");
    assert.ok(await dialog.evaluate((el) => el.contains(document.activeElement)), "keyboard focus stays inside the log dialog");
    const logBox = await dialog.boundingBox();
    assert.ok(logBox.x >= 0 && logBox.x + logBox.width <= width + 1, "the log fits the viewport");
    if (width < 600) assert.ok(Math.abs(logBox.y + logBox.height - 844) <= 1, "phone logs open as a bottom sheet");
    if (shots) await page.screenshot({ path: join(shots, `session-log-${width}.png`) });
    await page.keyboard.press("Escape");
    assert.equal(await dialog.isVisible(), false);
    assert.ok(await fullLog.evaluate((el) => el === document.activeElement), "closing the log restores focus to its trigger");
    await fullLog.click();
    await page.getByRole("button", { name: "Close connection log", exact: true }).click();
    await fullLog.click();
    await page.mouse.click(1, 1);
    assert.equal(await dialog.isVisible(), false, "the backdrop dismisses the log");
    await page.locator("#connection-button").click();

    await group.focus();
    await page.keyboard.press("Enter");
    assert.equal(await group.getAttribute("aria-expanded"), "true");
    assert.equal(await group.evaluate((el) => document.activeElement === el), true, "keyboard focus survives expansion");
    assert.equal(await page.getByText("Choose the requested agent and start the session.", { exact: true }).isVisible(), true, "and comes back with it on a tap");
    assert.equal(await page.locator(".group-body .tool-head").count(), 1, "the group opens onto the work it folded");
    assert.equal(await page.locator(".child-session").count(), 1, "expanded activity does not duplicate child navigation");
    await page.getByRole("button", { name: "Created session", exact: true }).click();
    if (width < 1400) {
      assert.match(await page.locator(".tool-body").innerText(), /session_start · Input[\s\S]*Wait for 60 seconds/);
      assert.equal(await page.getByText("Choose the requested agent and start the session.", { exact: true }).isVisible(), true, "opening a tool preserves the model's thinking text");
    } else {
      assert.equal(await page.locator("#inspector-region").isVisible(), true, "wide screens retain the inspector");
    }
    await group.click();
    await page.getByRole("button", { name: "Activity for 1m 22s · 2 actions", exact: true }).click();
    const command = page.locator(".group-body .tool-head").last();
    await command.click();
    const details = page.locator(width < 1400 ? ".tool-body" : "#inspector-region");
    for (const [area, name, expected] of [
      [details, "Copy command", shellCommand],
      [details, "Copy output", commandOutput],
      [page.locator("#transcript"), "Copy code", answerCode],
      [page.locator(".item-assistant").filter({ hasText: "I’ll check the session controls" }), "Copy reply", codeReply],
      [page.locator(".item-assistant").filter({ hasText: plainReply }), "Copy reply", plainReply],
    ]) {
      const button = area.getByRole("button", { name, exact: true });
      assert.equal(await button.innerText(), "", `${name} uses an icon`);
      const initialIcon = await button.innerHTML();
      await button.click();
      await page.waitForFunction(async text => (await navigator.clipboard.readText()) === text, expected);
      assert.equal(await button.getAttribute("title"), "Copied");
      assert.notEqual(await button.innerHTML(), initialIcon, `${name} confirms the copy in place`);
    }
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `no page overflow at ${width}px`);
    assert.equal(await page.locator("#transcript").evaluate((el) => el.scrollWidth <= el.clientWidth), true, "long input and output stay within the phone transcript");
    if (phone) assert.ok((await command.boundingBox()).height >= 44);
    if (shots) await page.screenshot({ path: join(shots, `activity-expanded-${width}.png`) });

    if (width === 390) {
      await page.emulateMedia({ colorScheme: "dark" });
      assert.notEqual(await page.locator("body").evaluate((el) => getComputedStyle(el).backgroundColor), "rgb(253, 253, 251)");
      if (shots) await page.screenshot({ path: join(shots, "activity-dark-390.png") });
      await page.setViewportSize({ width, height: 420 });
      const composer = await page.locator("#composer").boundingBox();
      assert.ok(composer.y + composer.height <= 421, "the composer stays within a keyboard-sized viewport");
      assert.ok(await page.locator("#transcript").evaluate((el) => el.clientHeight > 100), "the shortened phone viewport retains room for the conversation");
      await page.setViewportSize({ width, height: 844 });
      await page.emulateMedia({ colorScheme: "light" });
      const before = await page.locator("#transcript").evaluate((el) => { el.scrollTop = 100; return { height: el.scrollHeight, top: el.scrollTop }; });
      summary.state = "starting";
      const update = status("starting", "tunnelling to cnode04");
      summary.seq = seq;
      emit(id, update);
      await page.waitForFunction(() => document.getElementById("session-status-label").textContent === "Starting…");
      assert.equal(await page.locator("#transcript .item-notice").count(), 0, "live startup chatter stays out of chat");
      assert.deepEqual(await page.locator("#transcript").evaluate((el) => ({ height: el.scrollHeight, top: el.scrollTop })), before, "connection updates do not move the transcript");
      summary.state = "running";
      summary.seq = seq + 1;
      emit(id, status("running", "agent started"));
      child.state = "running";
      child.busy = true;
      await wake.click();
      roster();
      await page.waitForFunction(() => document.querySelector(".child-state").textContent === "Working…");
      assert.equal(await page.getByRole("button", { name: "Activity for 1m 22s · 2 actions", exact: true }).getAttribute("aria-expanded"), "true", "roster updates preserve user expansion");
      assert.equal(await wake.getAttribute("aria-expanded"), "true", "roster updates preserve wake expansion too");
      await wake.click();
      // A child the roster has not caught up with yet, started WITHOUT naming an
      // agent — the ordinary case, since the host has a default and a delegating
      // agent has no reason to override it. The hub resolves the default and
      // answers with it, so the card has no excuse to call a Codex session
      // "Agent" for the minutes it spends queued.
      const orphanId = "33333333-3333-3333-3333-333333333333";
      emit(id, start("orphan-child", "session_start", { title: "Unrostered child", task: "Do the thing." }));
      emit(id, end("orphan-child", "session_start", "Session created", { sessionId: orphanId, agent: "codex" }));
      const orphan = page.locator(`.child-session[data-session="${orphanId}"]`);
      await orphan.waitFor();
      assert.match(await orphan.innerText(), /Unrostered child[\s\S]*Codex/, "the hub's resolved agent names a child the roster has not reached");

      for (const [outcome, text, isError] of [
        [{ aborted: true }, "Context compaction cancelled", false],
        [{ errorMessage: "Compaction failed: test provider unavailable" }, "Compaction failed: test provider unavailable", true],
        [{ result: { summary: "Shorter context", tokensBefore: 1000 } }, "Context compacted", false],
      ]) {
        emit(id, event({ type: "compaction_start" }));
        await page.locator("#transcript .item-notice").filter({ hasText: "Compacting context…" }).last().waitFor();
        emit(id, event({ type: "compaction_end", ...outcome }));
        const notice = page.locator("#transcript .item-notice").filter({ hasText: text });
        await notice.waitFor();
        assert.equal(await notice.evaluate((el) => el.classList.contains("notice-error")), isError, "compaction outcomes carry the appropriate tone");
      }

      emit(id, start("failed-child", "session_start", { title: "Unavailable session" }));
      emit(id, event({ type: "tool_execution_end", toolCallId: "failed-child", toolName: "session_start", isError: true, result: { content: [{ type: "text", text: "Allocation was refused" }] } }));
      await page.locator(".group-error > .group-head").click();
      await page.getByRole("button", { name: "Session creation failed", exact: true }).waitFor();
      assert.equal(await page.locator(".tool-error .tool-name").innerText(), "Session creation failed", "failed creation never reads as a created session");
      emit(id, status("dead", "agent exited (code 0)"));
      await page.waitForFunction(() => document.getElementById("session-status-label").textContent === "Ended");
      assert.equal(await page.locator("#session-status").getAttribute("data-tone"), "neutral", "normal endings are neutral");
      for (const code of [-1, -2, -9, -15, 129, 130, 137, 143]) {
        emit(id, status("dead", `agent exited (code ${code})`));
        await page.waitForFunction(() => document.getElementById("session-status-label").textContent === "Stopped");
        assert.equal(await page.locator("#session-status").getAttribute("data-tone"), "neutral", `termination code ${code} is neutral`);
        assert.match(await page.locator("#resume-status").innerText(), /Session stopped/);
        assert.equal(await page.locator("#resume-status").getAttribute("data-tone"), "neutral");
        await page.waitForFunction(() => [...document.querySelectorAll("#transcript .item-notice")].at(-1)?.textContent === "Session stopped");
        assert.equal(await page.locator("#transcript .item-notice").last().evaluate((el) => el.classList.contains("notice-error")), false);
        await page.waitForFunction((code) => document.getElementById("session-connection-log").textContent.includes(`code ${code}`), code);
        assert.equal(await page.locator("#session-connection-events li").last().getAttribute("data-tone"), "neutral");
      }
      emit(id, status("dead", "out of memory (code 137)"));
      await page.waitForFunction(() => document.getElementById("session-status-label").textContent === "Session failed");
      assert.equal(await page.locator("#session-status").getAttribute("data-tone"), "error", "an explicit cause still reports a failure");
      emit(id, status("dead", "agent exited (code 1)"));
      await page.waitForFunction(() => document.getElementById("session-status-label").textContent === "Session failed");
      assert.equal(await page.locator("#session-status").getAttribute("data-tone"), "error", "failed exits retain an error signal");
      await page.locator(`.child-session[data-session="${childId}"]`).click();
      await page.waitForURL(`**/#/s/${childId}`);
      assert.equal(await page.locator("#detail-region .session-title").innerText(), "Wait 1 minute");
      child.state = "queued";
      child.busy = false;
    }
    await context.close();
    console.log(`PASS activity interactions at ${width}px${phone ? " (touch)" : ""}`);
  }
  assert.deepEqual(errors, [], "no browser runtime errors");
} finally {
  await browser.close();
  for (const client of wss.clients) client.terminate();
  await new Promise((resolve) => wss.close(resolve));
  await new Promise((resolve) => server.close(resolve));
}
