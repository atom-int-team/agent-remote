// History, reconnect replay and lazy details must read the retained log rotation.
import assert from "node:assert/strict";
import { build } from "esbuild";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "agent-rotation-"));
try {
  const bundle = join(dir, "session-log.mjs");
  await build({ entryPoints: [process.env.SESSION_LOG_SOURCE ?? "packages/hub/src/session-log.ts"], outfile: bundle,
    bundle: true, platform: "node", format: "esm", logLevel: "silent" });
  const { SessionLog } = await import(bundle);
  const meta = { sessionId: "rotation-test", host: "test", cwd: "/work", createdAt: Date.now() };
  const log = new SessionLog(dir, meta);
  const event = value => log.append({ type: "event", sessionId: meta.sessionId, event: value });
  const limits = { maxEntries: 10, maxBytes: 4000 };
  let reasoningSeq, toolSeq;
  const writeTurn = turn => {
    event({ type: "user_message", text: `question ${turn} — начало` });
    event({ type: "agent_start" });
    const reasoning = event({ type: "message_end", message: { role: "assistant", content: [
      { type: "thinking", thinking: `reasoning ${turn} ` + "я".repeat(2000) },
      { type: "toolCall", id: `tool-${turn}`, name: "bash", arguments: { command: `echo ${turn}` } },
    ] } });
    const tool = event({ type: "tool_execution_start", toolCallId: `tool-${turn}`, toolName: "bash", args: { command: `echo ${turn}` } });
    if (turn === 3) {
      reasoningSeq = reasoning.seq;
      toolSeq = tool.seq;
      // Exercise the real rotation branch without manufacturing 256 MB of data.
      log.bytesWritten = 257 * 1024 * 1024;
    }
    event({ type: "tool_execution_end", toolCallId: `tool-${turn}`, toolName: "bash",
      result: { content: [{ type: "text", text: `output ${turn}` }] } });
    event({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: `answer ${turn}` }] } });
    event({ type: "agent_end" });
  };
  writeTurn(1);
  writeTurn(2);
  const cachedPage = log.historyBefore(undefined, { ...limits, maxEntries: 3 });
  writeTurn(3);
  writeTurn(4);

  const assertPages = reader => {
    const questions = [], answers = [], sequences = [];
    let before, page;
    for (let n = 0; n < 30; n++) {
      page = reader.historyBefore(before, limits);
      for (const entry of page.entries) {
        sequences.push(entry.seq);
        if (entry.event?.type === "user_message") questions.push(entry.event.text);
        if (entry.event?.type === "message_end") {
          answers.push(...(entry.event.message.content ?? []).filter(block => block.type === "text").map(block => block.text));
        }
      }
      if (!page.hasOlder) break;
      assert.ok(page.before < (before ?? Infinity), "history cursor must advance");
      before = page.before;
    }
    assert.equal(page.hasOlder, false);
    assert.deepEqual(questions.sort(), [1, 2, 3, 4].map(n => `question ${n} — начало`));
    assert.deepEqual(answers.sort(), [1, 2, 3, 4].map(n => `answer ${n}`));
    assert.equal(new Set(sequences).size, sequences.length, "no overlapping page entries");
  };
  assertPages(log);
  const oldCursor = log.historyBefore(cachedPage.before, limits);
  assert.ok(oldCursor.entries.length, "a cursor issued before rotation still works");
  const restored = new SessionLog(dir, meta);
  assertPages(restored);
  assert.equal(restored.firstUserPrompt(), "question 1 — начало");
  assert.equal(restored.seq, log.seq);
  const reasoning = await restored.reasoningAt(reasoningSeq);
  assert.ok(reasoning[0].text.startsWith("reasoning 3 "), "full reasoning in rotated file resolves");
  const steps = await restored.stepsBetween(toolSeq, toolSeq + 1, { maxEntries: 50, maxBytes: 20000 });
  assert.deepEqual(steps.entries.map(entry => entry.event.type), ["tool_execution_start", "tool_execution_end"], "steps cross rotation");
  const replay = await restored.replay(0);
  assert.deepEqual(replay.map(entry => entry.seq), Array.from({ length: log.seq }, (_, n) => n + 1));

  // A crash between creating the new active file and its first append must not
  // reset the session sequence or hide the retained conversation.
  const active = join(dir, `${meta.sessionId}.jsonl`);
  const activeBytes = readFileSync(active);
  writeFileSync(active, "");
  const emptyTail = new SessionLog(dir, meta);
  assert.equal(emptyTail.seq, toolSeq);
  assert.ok(JSON.stringify(emptyTail.historyBefore(undefined, limits)).includes("question 3"));
  writeFileSync(active, activeBytes);

  // A second rotation replaces the oldest retained file under existing policy.
  // Cached floors and offsets must describe the remaining files, not lost rows.
  log.bytesWritten = 257 * 1024 * 1024;
  writeTurn(5);
  const secondRotation = new SessionLog(dir, meta);
  let page, before;
  for (let n = 0; n < 30; n++) {
    page = secondRotation.historyBefore(before, limits);
    if (!page.hasOlder) break;
    assert.ok(page.before < (before ?? Infinity));
    before = page.before;
  }
  assert.equal(page.hasOlder, false, "paging terminates at oldest retained content");
  assert.equal(log.historyBefore(2, limits).hasOlder, false, "cached floor is invalidated by rotation");
  console.log("PASS: rotated history pagination, UTF-8, lazy details, replay, restart and cached cursors");
} finally {
  rmSync(dir, { recursive: true, force: true });
}
