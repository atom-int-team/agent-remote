// Byte eviction, complete live snapshots, and reads spanning memory and disk.
// Run after building the hub.
import assert from "node:assert/strict";
import { mkdtempSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collapseReplay, SessionLog } from "../packages/hub/dist/session-log.js";

const dir = mkdtempSync(join(tmpdir(), "replay-cache-"));
const meta = { sessionId: "cache", host: "test", cwd: "/tmp", createdAt: 1 };
const log = new SessionLog(dir, meta);
const append = event => {
  const line = JSON.stringify(event);
  return log.append({ type: "event", sessionId: meta.sessionId, event: JSON.parse(line) }, line);
};
const snapshot = (text, thinking) => ({
  type: "message_update",
  message: { role: "assistant", content: [...(thinking ? [{ type: "thinking", thinking }] : []), { type: "text", text }] },
});
const limits = { maxEntries: 30, maxBytes: 64 * 1024 };

try {
  const start = append({ type: "tool_execution_start", toolCallId: "tool", toolName: "bash" });
  const first = snapshot("first");
  const encoded = JSON.stringify(first);
  let serializations = 0;
  first.message.toJSON = () => { serializations++; return { role: "assistant", content: first.message.content }; };
  log.append({ type: "event", sessionId: meta.sessionId, event: first }, encoded);
  assert.equal(serializations, 0, "the encoded runner event supplies its size without serializing the snapshot again");
  let latest;
  for (let i = 1; i <= 1000; i++) latest = append(snapshot("a".repeat(64 * i)));
  const stepsEnd = append({ type: "tool_execution_end", toolCallId: "tool", toolName: "bash", result: { content: [] } });
  assert.ok(log.cachedBytes <= 2 * 1024 * 1024);
  assert.ok(log.memoryFloor > 2 && log.memoryFloor < latest.seq, "a stream below the count limit evicts by bytes");
  assert.equal((await log.replay(latest.seq - 1))[0], latest, "the current window retains original live payloads");
  const all = await log.replay(0);
  assert.deepEqual(all.map(row => row.seq), Array.from({ length: log.seq }, (_, i) => i + 1));
  assert.equal(collapseReplay(all).at(-2), latest);
  assert.deepEqual((await log.stepsBetween(start.seq, stepsEnd.seq, limits)).entries.map(row => row.seq), [start.seq, stepsEnd.seq]);

  // The text alone exceeds the budget in UTF-8 but fits if counted as JS characters.
  const big = append(snapshot("π".repeat(1100000), "working through it"));
  assert.equal(log.entries.size, 0, "a single oversized event is kept out of the replay cache");
  assert.equal((await log.replay(big.seq - 1))[0], big, "the pending disk snapshot still replays whole");
  const expected = [{ index: 0, text: "working through it" }];
  assert.deepEqual(await log.reasoningAt(big.seq), expected);
  assert.equal((await log.stepsBetween(big.seq, big.seq, limits)).entries[0].event.message.content[0].thinking, expected[0].text);
  const reading = log.replay(0);
  log.flush();
  const recent = append({ type: "notice", text: "after the snapshot" });
  assert.equal(collapseReplay(await reading).at(-1), big, "an in-flight read keeps its original snapshot and boundary");
  assert.deepEqual(await log.reasoningAt(big.seq), expected, "an oversized snapshot resolves from disk after flush");
  const restored = new SessionLog(dir, meta);
  assert.equal(collapseReplay(await restored.replay(big.seq - 1))[0].event.message.content[1].text.length, 1100000);

  // A missing disk prefix cannot hide entries still retained in memory.
  const path = join(dir, meta.sessionId + ".jsonl");
  renameSync(path, path + ".temporarily-away");
  assert.deepEqual(await log.replay(0), [recent]);
  console.log("PASS replay cache byte limit, UTF-8, mixed reads, oversized snapshots and disk fallback");
} finally {
  log.flush();
  rmSync(dir, { recursive: true, force: true });
}
