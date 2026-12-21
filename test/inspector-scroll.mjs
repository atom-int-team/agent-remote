// npm run build && node test/inspector-scroll.mjs
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { createHttpServer } from "../packages/hub/dist/http.js";
import { attachWebSocket } from "../packages/hub/dist/ws-client.js";

const id = "11111111-1111-1111-1111-111111111111";
let seq = 0, emit;
const event = value => ({ type: "event", sessionId: id, seq: ++seq, ts: Date.now(), event: value });
const output = "Convergence results and numerical tolerances\n".repeat(300);
const entries = [
  event({ type: "user_message", text: "Check convergence." }),
  event({ type: "agent_start" }),
  event({ type: "tool_execution_start", toolCallId: "read-file", toolName: "read", args: { path: "/work/convergence.md" } }),
  event({ type: "tool_execution_end", toolCallId: "read-file", toolName: "read", result: { content: [{ type: "text", text: output }] } }),
  event({ type: "tool_execution_start", toolCallId: "run-check", toolName: "bash", args: { command: "check-convergence" } }),
  event({ type: "tool_execution_update", toolCallId: "run-check", toolName: "bash", partialResult: { content: [{ type: "text", text: output }] } }),
];
const summary = { sessionId: id, host: "lab", cwd: "/work", title: "Convergence", agent: "pi", state: "running", busy: true, seq, createdAt: 1, lastActivity: 2 };
const session = { meta: summary, get seq() { return seq; }, replay: async () => [], historyBefore: () => ({ entries, hasOlder: false }) };
const registry = {
  subscribe: fn => { emit = fn; return () => {}; }, subscribeRoster: () => () => {},
  hostRoster: () => ({ hosts: ["lab"], historyHosts: [], historyAgents: {} }), hostStatuses: () => [],
  list: () => [summary], get: wanted => wanted === id ? session : undefined,
  isBusy: () => true, ensureAttached: async () => {},
  models: async sessionId => ({ sessionId, models: [], available: false, reasoningLevels: [] }),
};
const server = createHttpServer({ root: fileURLToPath(new URL("../packages/client/dist", import.meta.url)), log: () => {} });
const wss = attachWebSocket({ server, registry, presence: { attach() {}, detach() {}, drop() {} }, token: "test", version: "test", log: () => {} });
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const browser = await chromium.launch();
try {
  const context = await browser.newContext({ viewport: { width: 1600, height: 900 } });
  await context.addInitScript(() => localStorage.setItem("agent-remote.token", "test"));
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.goto(`http://127.0.0.1:${server.address().port}/#/s/${id}`);
  await page.locator(".group-head").first().click();
  const read = page.locator('[data-disclosure-id="read-file"]');
  await read.waitFor();
  await read.click();
  const body = page.locator(".inspector-body");
  assert.ok(await page.evaluate(() => {
    const panel = document.getElementById("inspector-region").getBoundingClientRect();
    const shell = document.getElementById("shell").getBoundingClientRect();
    return Math.abs(panel.top - shell.top) < 2 && Math.abs(panel.bottom - shell.bottom) < 2;
  }), "the right inspector spans the full shell height");
  assert.equal(await page.locator(".inspector-body .open-child").isVisible(), false, "ordinary tools do not show a child-session link");
  const scroll = () => body.evaluate(el => el.scrollTop);
  await body.evaluate(el => { el.scrollTop = 700; });
  const original = await scroll();
  assert.ok(original > 0);
  const node = await body.elementHandle();
  const resize = await page.locator("#inspector-resize").boundingBox();
  await page.mouse.move(resize.x + 4, resize.y + 100);
  await page.mouse.down();
  await page.mouse.move(resize.x - 116, resize.y + 100, { steps: 5 });
  await page.mouse.up();
  assert.equal(await page.locator("#inspector-region").evaluate(el => el.getBoundingClientRect().width), 500, "drag resizes the selected tool panel");
  assert.equal(await node.evaluate(el => el.isConnected), true, "resizing retains the output container");
  assert.equal(await scroll(), original, "resizing preserves the output scroll position");
  await page.waitForTimeout(2200);
  assert.equal(await scroll(), original, "completed tool stays scrolled during the agent's timer ticks");
  assert.equal(await node.evaluate(el => el.isConnected), true, "timer ticks retain the scroll container");
  await page.locator('[data-disclosure-id="run-check"]').click();
  assert.equal(await scroll(), 0, "selecting another tool starts at the top");
  await body.evaluate(el => { el.scrollTop = 500; });
  const runningScroll = await scroll();
  const clock = await page.locator(".inspector-head .session-subtitle").textContent();
  await page.waitForTimeout(2200);
  assert.equal(await scroll(), runningScroll, "the running tool's clock preserves scroll");
  assert.notEqual(await page.locator(".inspector-head .session-subtitle").textContent(), clock, "the clock still advances");
  const runningNode = await body.elementHandle();
  emit(id, event({ type: "tool_execution_update", toolCallId: "run-check", toolName: "bash", partialResult: { content: [{ type: "text", text: output + "NEW OUTPUT" }] } }));
  await page.waitForFunction(() => document.querySelector(".inspector-pre")?.textContent.includes("NEW OUTPUT"));
  assert.equal(await runningNode.evaluate(el => el.isConnected), true, "streaming retains the scroll container for wheel and touch scrolling");
  assert.equal(await scroll(), runningScroll, "streamed output preserves scroll");
  const bounds = await body.boundingBox();
  await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
  for (let update = 0; update < 4; update++) {
    const beforeWheel = await scroll();
    await page.mouse.wheel(0, 150);
    emit(id, event({ type: "tool_execution_update", toolCallId: "run-check", toolName: "bash", partialResult: { content: [{ type: "text", text: output + `STREAM ${update}` }] } }));
    await page.waitForFunction(previous => document.querySelector(".inspector-body").scrollTop > previous, beforeWheel);
  }
  const afterWheel = await scroll();
  emit(id, event({ type: "tool_execution_end", toolCallId: "run-check", toolName: "bash", result: { content: [{ type: "text", text: output + "FINISHED" }] } }));
  await page.waitForFunction(() => document.querySelector(".inspector-head .session-subtitle")?.textContent === "done");
  assert.equal(await scroll(), afterWheel, "completion preserves scroll");
  assert.equal(await runningNode.evaluate(el => el.isConnected), true, "completion retains the scroll container");
  await page.screenshot({ path: "/tmp/agent-remote-inspector-scroll.png" });
  await page.getByRole("button", { name: "Close", exact: true }).click();
  await read.click();
  assert.equal(await scroll(), 0, "reopening starts at the top");
  assert.equal(await page.locator("#inspector-region").evaluate(el => el.getBoundingClientRect().width), 500, "reopening retains the chosen width");
  assert.deepEqual(errors, []);
  console.log("PASS inspector scroll: timer, streaming, completion, switching and reopening");
} finally {
  await browser.close();
  for (const socket of wss.clients) socket.terminate();
  wss.close();
  await new Promise(resolve => server.close(resolve));
}
