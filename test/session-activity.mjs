// Reconnect readiness replies must not move old conversations into Today.
import assert from "node:assert/strict";
import { build } from "esbuild";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "agent-activity-"));
try {
  const bundle = join(dir, "session-log.mjs");
  await build({ entryPoints: [process.env.SESSION_LOG_SOURCE ?? "packages/hub/src/session-log.ts"], outfile: bundle,
    bundle: true, platform: "node", format: "esm", logLevel: "silent" });
  const { SessionLog } = await import(bundle);
  const createdAt = Date.now() - 10 * 86400_000;
  const workAt = createdAt + 86400_000;
  const meta = sessionId => ({ sessionId, host: "test", cwd: "/work", createdAt });
  const work = { type: "event", seq: 1, rseq: 10, ts: workAt, event: { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "done" }] } } };
  const probe = { type: "event", seq: 2, rseq: 11, ts: Date.now(), event: { type: "response", id: "__agent_remote_ready__", command: "get_state" } };
  const status = { type: "status", seq: 3, ts: Date.now(), state: "reconnecting" };
  const rows = entries => entries.map(e => JSON.stringify(e) + "\n").join("");
  const fixture = (id, active, rotated) => {
    const path = join(dir, `${id}.jsonl`);
    writeFileSync(path, active);
    if (rotated !== undefined) writeFileSync(path + ".1", rotated);
    const before = readFileSync(path);
    const log = new SessionLog(dir, meta(id));
    assert.deepEqual(readFileSync(path), before, "timestamp recovery must not rewrite logs");
    return log;
  };

  const log = fixture("old-probes", rows([work, probe, status]));
  assert.equal(log.lastEvent, workAt);
  assert.equal(log.summary().lastActivity, workAt);
  assert.equal(log.seq, 3, "bookkeeping still counts toward the replay cursor");
  assert.equal(log.runnerSeq, 11);
  for (const id of ["__agent_remote_ready__", "agent-remote:get_state", "agent-remote:get_state:123"]) {
    log.append({ type: "event", sessionId: "old-probes", rseq: 12, event: { type: "response", id, command: "get_state" } });
    assert.equal(log.lastEvent, workAt, "old runners cannot bump activity live");
  }
  assert.equal(new SessionLog(dir, meta("old-probes")).lastEvent, workAt, "another restart preserves the repaired date");
  assert.equal((await log.replay(0)).length, 6, "repair retains every replay entry");
  const fresh = log.append({ type: "event", sessionId: "old-probes", event: { type: "user_message", text: "new question" } });
  assert.equal(log.lastEvent, fresh.ts, "real new work still advances activity");

  const longTail = rows([probe, status]).repeat(6000);
  assert.ok(Buffer.byteLength(longTail) > 1024 * 1024);
  assert.equal(fixture("long-tail", rows([work]) + longTail).lastEvent, workAt, "search beyond the initial 1 MB tail");
  assert.equal(fixture("rotation", longTail, rows([work, probe])).lastEvent, workAt, "search the retained rotation");
  assert.equal(fixture("empty-active", "", rows([work, probe])).lastEvent, workAt);
  assert.equal(fixture("no-work", longTail).lastEvent, createdAt, "probe-only sessions retain creation time");
  assert.equal(fixture("torn-tail", rows([work, probe]) + '{"type":').lastEvent, workAt);
  const largeWork = { ...work, event: { type: "message_end", text: "данные".repeat(150000) } };
  assert.equal(fixture("large-utf8", rows([largeWork]) + longTail).lastEvent, workAt, "recover a complete multi-block UTF-8 event");
  const largeFinal = fixture("large-final", rows([status, { ...largeWork, seq: 4 }]));
  assert.equal(largeFinal.seq, 4, "a final row larger than the read block retains its sequence");
  assert.equal(largeFinal.runnerSeq, 10);
  assert.equal(largeFinal.append({ type: "status", sessionId: "large-final", state: "running" }).seq, 5);
  const oldChild = { ...work, rseq: 500 };
  const legacyStart = { ...status, state: "running", detail: "agent started" };
  assert.equal(fixture("replacement", rows([oldChild, legacyStart, probe])).runnerSeq, 11, "a replacement child has its own sequence");
  assert.equal(fixture("legacy-overlap", rows([oldChild, probe])).runnerSeq, 500, "preserve the highest cursor when legacy replay and live output overlap");
  const newChild = { ...status, state: "running", detail: "agent started", rseq: 0 };
  assert.equal(fixture("opened-only", rows([oldChild, newChild])).runnerSeq, 0, "a fresh child need not have written an event yet");
  assert.equal(fixture("rotated-cursor", rows([status]), rows([work])).runnerSeq, 10, "bookkeeping after rotation cannot hide the runner cursor");
  for (const [id, tail, expected] of [["partial", '{"type":', 1], ["no-lf", JSON.stringify(probe), 2]]) {
    const restored = fixture(id, rows([work]) + tail);
    const appended = restored.append({ type: "status", sessionId: id, state: "running" });
    assert.equal(appended.seq, expected + 1);
    const restarted = new SessionLog(dir, meta(id));
    assert.equal(restarted.seq, appended.seq, "appending after a missing LF preserves the new record");
    assert.equal((await restarted.replay(expected)).at(-1)?.seq, appended.seq);
  }
  const across = fixture("unterminated-rotation", "", JSON.stringify(work));
  const newer = across.append({ type: "event", sessionId: "unterminated-rotation", event: { type: "user_message", text: "new question" } });
  const page = across.historyBefore(undefined, { maxEntries: 20, maxBytes: 5000 });
  assert.ok(page.entries.some(row => row.seq === newer.seq), "the first new row has a boundary across both log segments");
  assert.equal(fixture("malformed", rows([work, { ...probe, event: null }])).lastEvent, probe.ts, "unknown events retain existing activity semantics");
  console.log("PASS: live and restored activity, probe filtering, replay cursors, long tails, rotation, torn writes and UTF-8");
} finally {
  rmSync(dir, { recursive: true, force: true });
}
