// A mixed assistant message must keep its notes connected to its actual calls,
// including history where large tool inputs are fetched only after a click.
// npm run build && node test/note-actions.mjs [--shots /tmp/note-actions]
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { createHttpServer } from "../packages/hub/dist/http.js";
import { attachWebSocket } from "../packages/hub/dist/ws-client.js";
import { SessionLog } from "../packages/hub/dist/session-log.js";

const dir = mkdtempSync(join(tmpdir(), "ar-note-actions-"));
const shots = process.argv.includes("--shots") ? process.argv[process.argv.indexOf("--shots") + 1] : undefined;
if (shots) mkdirSync(shots, { recursive: true });
const source = '#!/usr/bin/env python3\n' + '# Saved evaluation code\n'.repeat(1100) + 'print("EVALUATOR SOURCE END")\n';
const command = 'python evaluate.py --device cpu\nprintf "EVALUATION COMMAND END\\n"';
const path = "/work/evaluation/evaluate.py";
const inspections = [
  { id: "read-train-start", name: "read", arguments: { path: "/work/training/train.py", offset: 1, limit: 200 } },
  { id: "read-train-rest", name: "read", arguments: { path: "/work/training/train.py", offset: 201, limit: 200 } },
  { id: "read-launcher", name: "read", arguments: { path: "/work/training/run_finetune.sh" } },
  { id: "read-tests", name: "read", arguments: { path: "/work/training/test_profile_loss.py" } },
  { id: "search-train", name: "bash", arguments: { command: `rg -n 'paths|profile|save-every' /work/${"training-directory/".repeat(10)}train.py | tail -28` } },
];
const sessions = new Map();
const summaries = [];
const heads = [
  "**Preparing frozen-baseline evaluation**\n\n**Checking evaluator hash**",
  "**Preparing model manifests**\n\n**Validating model metadata**",
  "**Computing the fitted curve**\n\n**Preparing CPU evaluation data**",
  "**Preparing matched comparison figures**",
  "**Refining NEB figure layout**\n\n**Tuning figure layout**",
];
let reads = 0;
for (const [mode, id] of [["history", "aaaaaaaa-1111-1111-1111-111111111111"], ["replay", "bbbbbbbb-1111-1111-1111-111111111111"]]) {
  const meta = { sessionId: id, title: "CPU evaluation", host: "lab", cwd: "/work", createdAt: 1, lastActivity: 2, state: "running", busy: false, agent: "pi" };
  const log = new SessionLog(dir, meta);
  const raw = [];
  const event = value => raw.push(log.append({ type: "event", sessionId: id, event: value }));
  event({ type: "user_message", text: "Prepare the CPU evaluation." });
  event({ type: "agent_start" });
  event({ type: "message_end", message: { role: "assistant", content: [
    ...heads.map(thinking => ({ type: "thinking", thinking })),
    { type: "text", text: "I’m writing the evaluation script." },
    ...inspections.map(call => ({ type: "toolCall", ...call })),
    { type: "toolCall", id: "write-eval", name: "write", arguments: { path, content: source } },
  ] } });
  for (const call of inspections) {
    event({ type: "tool_execution_start", toolCallId: call.id, toolName: call.name, args: call.arguments });
    event({ type: "tool_execution_end", toolCallId: call.id, toolName: call.name, result: { content: [{ type: "text", text: `Inspected ${call.id}.` }] } });
  }
  event({ type: "tool_execution_start", toolCallId: "write-eval", toolName: "write", args: { path, content: source } });
  event({ type: "tool_execution_end", toolCallId: "write-eval", toolName: "write", result: { content: [{ type: "text", text: "Wrote evaluation script." }] } });
  event({ type: "message_end", message: { role: "assistant", content: [
    { type: "thinking", thinking: "**Running CPU evaluation**\n\nCheck the saved evaluator." },
    { type: "text", text: "I’m starting the CPU evaluation." },
    { type: "toolCall", id: "run-eval", name: "bash", arguments: { command, cwd: "/work/evaluation" } },
  ] } });
  event({ type: "tool_execution_start", toolCallId: "run-eval", toolName: "bash", args: { command, cwd: "/work/evaluation" } });
  event({ type: "tool_execution_end", toolCallId: "run-eval", toolName: "bash", result: { content: [{ type: "text", text: "Evaluation finished." }] } });
  event({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "The evaluation is complete." }] } });
  event({ type: "agent_end" });
  const summary = { ...meta, seq: log.seq };
  summaries.push(summary);
  sessions.set(id, {
    meta: summary, seq: log.seq, replay: async () => [],
    historyBefore: () => mode === "replay" ? { entries: raw, hasOlder: false } : log.historyBefore(undefined, { maxEntries: 100, maxBytes: 12000 }),
    stepsBetween: (...args) => { reads++; return log.stepsBetween(...args); },
  });
  if (mode === "history") {
    const page = sessions.get(id).historyBefore();
    assert.ok(!JSON.stringify(page).includes("EVALUATOR SOURCE END"), "large inputs stay out of the initial history page");
    const refs = page.entries.flatMap(entry => entry.event?.message?.toolReferences ?? []);
    assert.equal(refs.length, inspections.length + 2);
    for (const ref of refs) assert.ok(page.entries.some(entry => entry.type === "history_steps" && entry.from === ref.from && entry.through === ref.through), "each recorded call points to its actual deferred range");
    assert.equal(raw[2].event.message.toolReferences, undefined, "history projection does not mutate source events");
  }
}
const registry = {
  subscribe: () => () => {}, subscribeRoster: () => () => {}, hostRoster: () => ({ hosts: ["lab"], historyHosts: [], historyAgents: {} }), hostStatuses: () => [],
  list: () => summaries, get: id => sessions.get(id), isBusy: () => false, ensureAttached: async () => {},
  models: async sessionId => ({ sessionId, models: [], available: false, reasoningLevels: [] }),
};
const server = createHttpServer({ root: fileURLToPath(new URL("../packages/client/dist", import.meta.url)), log: () => {} });
const wss = attachWebSocket({ server, registry, presence: { attach() {}, detach() {}, drop() {} }, token: "test", version: "test", log: () => {} });
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const browser = await chromium.launch();
try {
  for (const width of [390, 1280, 1600]) for (const [mode, summary] of [["history", summaries[0]], ["replay", summaries[1]]]) {
    const context = await browser.newContext({ viewport: { width, height: 900 }, isMobile: width < 800, hasTouch: width < 800 });
    await context.addInitScript(() => localStorage.setItem("agent-remote.token", "test"));
    const page = await context.newPage();
    await page.goto(`http://127.0.0.1:${server.address().port}/#/s/${summary.sessionId}`);
    const link = page.getByRole("button", { name: "View action: Write evaluate.py", exact: true });
    const notes = page.getByRole("button", { name: "Activity", exact: true });
    await notes.waitFor();
    assert.equal(await link.count(), 0, "actions fold with their associated notes");
    await notes.click();
    await link.waitFor();
    await page.getByText("Preparing CPU evaluation data", { exact: true }).waitFor();
    const group = notes.locator("..");
    assert.equal(await group.locator(":scope > .related-actions").count(), 0, "actions are part of the expanded activity list");
    assert.equal(await group.locator(".group-body .related-action").count(), inspections.length + 1, "one shortcut per recorded action, not one fabricated command per heading");
    const duplicates = group.getByRole("button", { name: "View action: Read train.py", exact: true });
    assert.equal(await duplicates.count(), 2, "separate reads of the same file retain separate recorded calls");
    assert.deepEqual(await duplicates.evaluateAll(rows => rows.map(row => row.dataset.relatedTool)), ["read-train-start", "read-train-rest"]);
    assert.equal(await group.locator(".related-action code").count(), 0, "action rows do not use code badges");
    assert.equal(await page.locator("#transcript").evaluate(el => el.scrollWidth <= el.clientWidth), true, "long commands fit in the activity list");
    if (width < 800) assert.ok((await link.boundingBox()).height >= 44, "action rows retain a full touch target");
    await group.scrollIntoViewIfNeeded();
    if (shots) await page.screenshot({ path: join(shots, `notes-${mode}-${width}.png`) });
    const before = reads;
    await link.focus();
    await page.keyboard.press("Enter");
    const input = page.locator(width >= 1400 ? ".inspector-input .tool-source" : ".tool-body .tool-source");
    await input.waitFor();
    assert.equal(await input.textContent(), source, "one click opens the entire written script with real newlines");
    assert.equal(reads - before, mode === "history" ? 1 : 0, "only deferred history requires a fetch");
    if (shots) await page.screenshot({ path: join(shots, `action-${mode}-${width}.png`) });
    if (width >= 1400) await page.getByRole("button", { name: "Close", exact: true }).click();
    const shell = page.locator('[data-related-tool="run-eval"]');
    // The desktop inspector leaves the later activity group folded.
    if (await shell.count() === 0) await page.getByRole("button", { name: `Activity · ${inspections.length + 1} actions`, exact: true }).click();
    await shell.click();
    const shellInput = page.locator(width >= 1400 ? ".inspector-input .tool-command" : ".tool-body .tool-command");
    await shellInput.waitFor();
    assert.equal(await shellInput.textContent(), command, "shell commands are shown exactly as invoked");
    assert.equal(await page.locator("#transcript").evaluate(el => el.scrollWidth <= el.clientWidth), true);
    console.log(`PASS note-to-action navigation: ${mode} at ${width}px`);
    await context.close();
  }
} finally {
  await browser.close();
  for (const socket of wss.clients) socket.terminate();
  wss.close();
  await new Promise(resolve => server.close(resolve));
  rmSync(dir, { recursive: true, force: true });
}
