// Real browser + hub websocket; covers selection/refresh races and small screens.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
const { chromium } = await import(process.env.MA_PLAYWRIGHT_MODULE ?? "playwright");
import { createHttpServer } from "../packages/hub/dist/http.js";
import { attachWebSocket } from "../packages/hub/dist/ws-client.js";

const id = "11111111-1111-1111-1111-111111111111";
const token = "picker-test";
const models = [
  { id: "openai/gpt-5.6-terra", name: "GPT-5.6 Terra", provider: "openai", reasoningLevels: ["low", "medium", "high"], defaultReasoning: "medium" },
  { id: "openai/gpt-6.2-astra", name: "GPT-6.2 Astra", provider: "openai", reasoningLevels: ["low", "medium", "high", "xhigh", "max", "ultra"], defaultReasoning: "medium", reasoningDescriptions: { ultra: "Maximum reasoning with automatic task delegation" } },
];
models.push(...["one", "two", "three", "four"].map(name => ({ id: `test/${name}`, provider: "test", name })));
let selected = models[0].id, reasoning = "medium", refreshes = 0, holdRead, holdWrite, holdInitial, rejectWrite = false;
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
    if (holdInitial) await new Promise(resolve => { holdInitial.resolve = resolve; });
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
const browser = await chromium.launch({ executablePath: process.env.MA_CHROME_PATH });
const errors = [];
mkdirSync("/tmp/astra-picker", { recursive: true });
try {
  for (const width of [320, 390, 1280]) {
    selected = models[0].id; reasoning = "medium";
    const context = await browser.newContext({ viewport: { width, height: 844 }, hasTouch: width < 800, isMobile: width < 800, serviceWorkers: "block" });
    await context.addInitScript((value) => localStorage.setItem("agent-remote.token", value), token);
    const page = await context.newPage();
    page.on("pageerror", (error) => errors.push(error.message));
    summary.model = width === 320 ? undefined : `${selected}:high`;
    holdInitial = {};
    await page.goto(`${base}/#/s/${id}`);
    if (width < 600) await page.locator(".draft-preview").tap();
    await page.locator("#reasoning-value").waitFor();
    assert.equal(await page.locator("#reasoning-value").innerText(), width === 320 ? "Loading…" : "High",
      "the reasoning chip appears before the model catalog arrives, using a saved effort when known");
    assert.match(await page.locator("#reasoning").getAttribute("aria-label"), /reasoning effort/i);
    while (!holdInitial.resolve) await new Promise(resolve => setTimeout(resolve, 10));
    holdInitial.resolve(); holdInitial = undefined;
    await page.waitForFunction(() => document.getElementById("reasoning-value").textContent === "Medium");
    assert.equal(await page.locator("#model-value").innerText(), "GPT-5.6 Terra");
    assert.equal(await page.locator("#reasoning-value").innerText(), "Medium");
    if (width < 600) {
      // Restore the available screen immediately on blur, as a phone can do
      // between touching a picker and delivering its click.
      await page.evaluate(() => {
        const syncKeyboard = () => {
          const typing = document.activeElement.matches("#input, #model-search");
          Object.defineProperty(visualViewport, "height", { configurable: true, value: typing ? 420 : 844 });
          visualViewport.dispatchEvent(new Event("resize"));
        };
        document.addEventListener("focusin", syncKeyboard);
        document.addEventListener("focusout", syncKeyboard);
        syncKeyboard();
      });
    }
    await page.locator("#input").fill("Keep this draft");
    const tapPicker = async (selector) => {
      if (width >= 600) return page.locator(selector).click();
      const focused = await page.evaluate(() => document.activeElement.id);
      const box = await page.locator(selector).boundingBox();
      const touch = await context.newCDPSession(page);
      try {
        await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: box.x + box.width / 2, y: box.y + box.height / 2 }] });
        assert.equal(await page.evaluate(() => document.activeElement.id), focused, "touching a picker keeps the keyboard in place until release");
        await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      } finally {
        await touch.detach();
      }
    };
    await tapPicker("#model");
    await page.locator("#picker-sheet .model-sheet").waitFor();
    const [modelButton, controls, modelMenu] = await page.evaluate(() =>
      ["#model", ".composer-controls", ".model-sheet"].map(selector => document.querySelector(selector).getBoundingClientRect().toJSON()));
    assert.ok(Math.abs(modelButton.x - controls.x) <= 1, "model button starts at the left edge");
    assert.ok(Math.abs(modelMenu.x - Math.min(modelButton.x, width - modelMenu.width - 8)) <= 1, `menu at ${modelMenu.x} with width ${modelMenu.width}, model control at ${modelButton.x}`);
    assert.equal(await page.getByRole("radio", { checked: true }).innerText(), models[0].name);
    assert.equal(await page.locator("#model-refresh").isVisible(), false);
    await page.waitForFunction(() => !document.querySelector("#model-refresh")?.disabled);
    await page.locator("#picker-settings-toggle").click();
    assert.match(await page.locator(".picker-catalog").innerText(), /Saved list/);
    assert.match(await page.locator(".sheet .check").innerText(), /Default for new Codex sessions on lab/);
    assert.equal(await page.locator("#model-custom-details").evaluate((el) => el.open), false);
    await page.locator("#picker-settings-toggle").click();
    await page.locator("#model-search").fill("absent");
    assert.match(await page.locator("#picker-sheet .options").innerText(), /absent.*saved list/i);
    await page.locator("#model-search").fill("6.2");
    assert.equal(await page.locator(".option[data-model]").count(), 1);
    assert.equal(await page.locator("#model-search").inputValue(), "6.2");
    await page.screenshot({ path: `/tmp/astra-picker/models-${width}.png` });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    if (width === 1280) {
      holdRead = {}; holdWrite = {};
      await page.locator("#picker-settings-toggle").click();
      await page.locator("#model-refresh").click();
      await page.locator('[data-model="openai/gpt-6.2-astra"]').click();
      await page.waitForFunction(() => document.querySelector("#model-value").textContent.includes("…"));
      while (!holdRead.resolve || !holdWrite.resolve) await new Promise((resolve) => setTimeout(resolve, 10));
      holdRead.resolve();
      await page.waitForTimeout(100);
      assert.ok(await page.locator("#picker-sheet").isVisible(), "a stale refresh does not acknowledge the pending switch");
      assert.match(await page.locator("#model-value").innerText(), /Astra…/);
      holdWrite.resolve(); holdRead = undefined; holdWrite = undefined;
    } else {
      await tapPicker('[data-model="openai/gpt-6.2-astra"]');
    }
    await page.locator("#picker-sheet").waitFor({ state: "detached" });
    if (width < 600) await page.locator("#input").tap();
    await tapPicker("#reasoning");
    await page.locator('[data-reasoning="ultra"]').waitFor();
    assert.equal(await page.locator("#reasoning").getAttribute("aria-expanded"), "true");
    assert.equal(await page.locator("#model").getAttribute("aria-expanded"), "false");
    const effortButton = await page.locator("#reasoning").boundingBox();
    const effortMenu = await page.locator(".reasoning-sheet").boundingBox();
    assert.ok(Math.abs(effortMenu.x - Math.min(effortButton.x, width - effortMenu.width - 8)) <= 1);
    assert.match(await page.locator('[data-reasoning="ultra"]').innerText(), /automatic task delegation/);
    await page.screenshot({ path: `/tmp/astra-picker/reasoning-${width}.png` });
    if (width < 600) await page.locator('[data-reasoning="max"]').scrollIntoViewIfNeeded();
    await tapPicker('[data-reasoning="max"]');
    await page.locator("#picker-sheet").waitFor({ state: "detached" });
    assert.equal(await page.locator("#reasoning-value").innerText(), "Max");
    await page.locator("#reasoning").click();
    await page.locator('[data-reasoning="default"]').click();
    await page.locator("#picker-sheet").waitFor({ state: "detached" });
    assert.equal(reasoning, "medium");
    await page.locator("#model").click();
    const previousModel = page.locator(`#picker-sheet [data-model="${models[0].id}"]`);
    assert.equal(await previousModel.isVisible(), true);
    rejectWrite = true;
    await previousModel.click();
    await page.getByRole("alert").filter({ hasText: "Selection refused" }).waitFor();
    assert.equal(selected, models[1].id);
    rejectWrite = false;
    await previousModel.click();
    await page.locator("#picker-sheet").waitFor({ state: "detached" });
    assert.equal(selected, models[0].id);
    assert.equal(await page.locator("#input").inputValue(), "Keep this draft");
    await page.reload();
    if (width < 600) await page.locator(".draft-preview").tap();
    await page.waitForFunction(() => document.getElementById("model-value")?.textContent === "GPT-5.6 Terra");
    await page.locator("#model").click();
    await page.locator('[data-model="openai/gpt-5.6-terra"]').focus();
    await page.keyboard.press("ArrowDown");
    assert.equal(await page.locator(":focus").getAttribute("data-model"), models[1].id);
    await page.keyboard.type("astra");
    assert.equal(await page.getByRole("radio").count(), 1);
    await page.keyboard.press("Enter");
    await page.locator("#picker-sheet").waitFor({ state: "detached" });
    assert.equal(selected, models[1].id);
    await page.locator("#model").click();
    await page.keyboard.press("Escape");
    assert.equal(await page.locator("#model").getAttribute("aria-expanded"), "false");
    await page.locator("#model").click();
    await page.locator("#use-default-model").click();
    await page.locator("#picker-sheet").waitFor({ state: "detached" });
    assert.equal(selected, models[0].id, "Default selects the named host model");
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
