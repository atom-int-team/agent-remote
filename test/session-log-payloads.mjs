// Redundant payloads may go; messages, cursors, lifecycle metadata and live
// events must survive. Run after building the hub.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionLog } from "../packages/hub/dist/session-log.js";

const dir = mkdtempSync(join(tmpdir(), "log-payloads-"));
const meta = { sessionId: "payloads", host: "test", cwd: "/tmp", createdAt: Date.now() };
const path = join(dir, "payloads.jsonl");
const rows = () => readFileSync(path, "utf8").trim().split("\n").map(JSON.parse);
const message = { role: "assistant", content: [{ type: "text", text: "A complete answer. ".repeat(2000) }] };
const tool = { role: "toolResult", toolCallId: "call", content: [{ type: "text", text: "tool output" }] };
let log = new SessionLog(dir, meta), rseq = 0;
const originals = [];
const emit = event => {
  const entry = log.append({ type: "event", sessionId: meta.sessionId, rseq: ++rseq, event });
  originals.push(entry);
  return entry;
};
try {
  emit({ type: "user_message", text: "question" });
  emit({ type: "agent_start" });
  emit({ type: "message_end", message, assistantMessageEvent: { type: "done", message, partial: message } });
  emit({ type: "message_end", message: tool });
  emit({ type: "turn_end", message, toolResults: [tool], usage: { tokens: 42 } });
  emit({ type: "agent_end", messages: [message, tool], nativeKey: "turn/end", nativeRevision: "1" });
  const written = rows();
  assert.equal(written[2].event.assistantMessageEvent, undefined);
  assert.deepEqual(written[2].event.message, message);
  assert.deepEqual(written[4].event, { type: "turn_end", usage: { tokens: 42 } });
  assert.deepEqual(written[5].event, { type: "agent_end", nativeKey: "turn/end", nativeRevision: "1" });
  assert.deepEqual(await log.replay(0), originals, "live replay retains the original payloads");
  assert.ok(originals[2].event.assistantMessageEvent, "input objects were not mutated");
  const before = Buffer.byteLength(originals.map(JSON.stringify).join("\n") + "\n");
  const after = readFileSync(path).length;
  assert.ok(after < before * 0.3, "repeated payload bytes fall substantially");

  log = new SessionLog(dir, meta);
  assert.equal(log.seq, 6);
  assert.equal(log.runnerSeq, 6);
  const replay = await log.replay(0);
  assert.deepEqual(replay.map(e => [e.seq, e.rseq, e.ts]), originals.map(e => [e.seq, e.rseq, e.ts]));
  assert.deepEqual(replay[2].event.message, message);
  assert.ok(JSON.stringify(log.historyBefore(undefined, { maxEntries: 100, maxBytes: 200000 })).includes("A complete answer."));

  emit({ type: "agent_end", messages: [message] });
  assert.deepEqual(rows().at(-1).event.messages, [message], "restart cannot assume an earlier copy exists");
  emit({ type: "message_end", message });
  const changed = { ...message, stopReason: "error", errorMessage: "new diagnostic" };
  emit({ type: "turn_end", message: changed, toolResults: [tool] });
  assert.deepEqual(rows().at(-1).event.message, changed, "changed content is preserved");
  emit({ type: "agent_end", messages: [message, changed] });
  assert.deepEqual(rows().at(-1).event.messages, [message, changed], "partly unknown aggregates stay whole");

  log.bytesWritten = 257 * 1024 * 1024;
  emit({ type: "agent_end", messages: [message] });
  assert.deepEqual(rows().at(-1).event.messages, [message], "rotation resets duplicate knowledge");
  emit({ type: "message_end", message });
  emit({ type: "agent_end", messages: [message] });
  assert.equal(rows().at(-1).event.messages, undefined, "new segment can deduplicate its own messages");

  // A failed append must never authorize removal of a later aggregate.
  const failMeta = { ...meta, sessionId: "failed" };
  const failed = new SessionLog(dir, failMeta);
  const failPath = join(dir, "failed.jsonl");
  rmSync(failPath);
  mkdirSync(failPath);
  failed.append({ type: "event", sessionId: failMeta.sessionId, event: { type: "message_end", message } });
  rmSync(failPath, { recursive: true });
  failed.append({ type: "event", sessionId: failMeta.sessionId, event: { type: "agent_end", messages: [message] } });
  assert.deepEqual(JSON.parse(readFileSync(failPath, "utf8")).event.messages, [message]);
  console.log(`PASS redundant payloads: ${before} → ${after} bytes; live events, restart, history, rotation and failed writes preserved`);
} finally {
  log.flush();
  rmSync(dir, { recursive: true, force: true });
}
