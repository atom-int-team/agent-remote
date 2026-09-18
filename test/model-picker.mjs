// Real browser + hub websocket; covers selection/refresh races and small screens.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { createHttpServer } from "../packages/hub/dist/http.js";
import { attachWebSocket } from "../packages/hub/dist/ws-client.js";

const id = "11111111-1111-1111-1111-111111111111";
const token = "picker-test";
const models = [
  { id: "openai/gpt-5.6-terra", name: "GPT-5.6 Terra", provider: "openai", reasoningLevels: ["low", "medium", "high"], defaultReasoning: "medium" },
  { id: "openai/gpt-6-astra", name: "GPT-6 Astra", provider: "openai", reasoningLevels: ["low", "medium", "high", "xhigh", "max", "ultra"], defaultReasoning: "medium", reasoningDescriptions: { ultra: "Maximum reasoning with automatic task delegation" } },
];
let selected = models[0].id, reasoning = "medium", refreshes = 0, holdRead, holdWrite, rejectWrite = false;
const summary = { sessionId: id, host: "lab", cwd: "/work", title: "Model picker test", state: "running", agent: "codex", createdAt: Date.now(), lastActivity: Date.now(), seq: 1 };
const info = () => ({ sessionId: id, models, available: true, current: selected, pinned: `${selected}:${reasoning}`, hostDefault: "openai/gpt-5.6-terra:medium", reasoning, ...Object.fromEntries(Object.entries(models.find((m) => m.id === selected)).filter(([key]) => ["reasoningLevels", "defaultReasoning", "reasoningDescriptions"].includes(key))), catalog: { source: "cache", fetchedAt: Date.now() - 600000, stale: true } });
const session = { meta: summary, seq: 1, replay: async () => [], historyBefore: () => ({ entries: [], hasOlder: false }) };
const registry = {
  subscribe: () => () => {}, subscribeRoster: () => () => {},
  hostRoster: () => ({ hosts: ["lab"], historyHosts: [] }), hostStatuses: () => [],
  list: () => [summary], get: (wanted) => wanted === id ? session : undefined,
  isBusy: () => false, ensureAttached: async () => {},
  models: async (_, refresh) => {
    const snapshot = info();
    if (refresh) { refreshes++; if (holdRead) await new Promise((resolve) => { holdRead.resolve = resolve; }); }
    return snapshot;
  },
  setModel: async (_, model) => {
    if (holdWrite) await new Promise((resolve) => { holdWrite.resolve = resolve; });
    if (rejectWrite) throw new Error("Selection refused");
    selected = model; return info();
  },
  setReasoning: async (_, level) => { reasoning = level === "default" ? "medium" : level; return info(); },
};
const server = createHttpServer({ root: fileURLToPath(new URL("../packages/client/dist", import.meta.url)), log: () => {} });
const wss = attachWebSocket({ server, registry, presence: { attach() {}, detach() {}, drop() {} }, token, version: "test", log: () => {} });
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch();
const errors = [];
mkdirSync("/tmp/astra-picker", { recursive: true });
try {
  for (const width of [320, 390, 1280]) {
    selected = models[0].id; reasoning = "medium";
    const context = await browser.newContext({ viewport: { width, height: 844 }, hasTouch: width < 800, isMobile: width < 800, serviceWorkers: "block" });
    await context.addInitScript((value) => localStorage.setItem("agent-remote.token", value), token);
    const page = await context.newPage();
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(`${base}/#/s/${id}`);
    await page.locator("#reasoning").waitFor();
    assert.equal(await page.locator("#model-value").innerText(), "GPT-5.6 Terra");
    assert.equal(await page.locator("#reasoning-value").innerText(), "Reasoning: Medium");
    await page.locator("#model").click();
    await page.waitForFunction(() => !document.querySelector("#model-refresh")?.disabled);
    assert.match(await page.locator(".picker-catalog").innerText(), /Saved list/);
    assert.match(await page.locator(".sheet .check").innerText(), /Default for new Codex sessions on lab/);
    assert.equal(await page.locator("#model-custom-details").evaluate((el) => el.open), false);
    await page.locator("#model-search").fill("astra");
    assert.equal(await page.locator(".option[data-model]").count(), 1);
    assert.equal(await page.locator("#model-search").inputValue(), "astra");
    await page.screenshot({ path: `/tmp/astra-picker/models-${width}.png` });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    if (width === 1280) {
      holdRead = {}; holdWrite = {};
      await page.locator("#model-refresh").click();
      await page.locator('[data-model="openai/gpt-6-astra"]').click();
      await page.waitForFunction(() => document.querySelector("#model-value").textContent.includes("…"));
      while (!holdRead.resolve || !holdWrite.resolve) await new Promise((resolve) => setTimeout(resolve, 10));
      holdRead.resolve();
      await page.waitForTimeout(100);
      assert.ok(await page.locator("#picker-sheet").isVisible(), "a stale refresh does not acknowledge the pending switch");
      assert.match(await page.locator("#model-value").innerText(), /Astra…/);
      holdWrite.resolve(); holdRead = undefined; holdWrite = undefined;
    } else {
      await page.locator('[data-model="openai/gpt-6-astra"]').click();
    }
    await page.locator("#picker-sheet").waitFor({ state: "detached" });
    await page.locator("#reasoning").click();
    await page.locator('[data-reasoning="ultra"]').waitFor();
    assert.match(await page.locator('[data-reasoning="ultra"]').innerText(), /automatic task delegation/);
    await page.screenshot({ path: `/tmp/astra-picker/reasoning-${width}.png` });
    await page.locator('[data-reasoning="max"]').click();
    await page.locator("#picker-sheet").waitFor({ state: "detached" });
    assert.equal(await page.locator("#reasoning-value").innerText(), "Reasoning: Max");
    await page.locator("#reasoning").click();
    await page.locator('[data-reasoning="default"]').click();
    await page.locator("#picker-sheet").waitFor({ state: "detached" });
    assert.equal(reasoning, "medium");
    await context.close();
    console.log(`PASS model picker at ${width}px`);
  }
  assert.equal(errors.length, 0, errors.join("\n"));
  assert.ok(refreshes > 0);
} finally {
  await browser.close();
  wss.close();
  await new Promise((resolve) => server.close(resolve));
}
