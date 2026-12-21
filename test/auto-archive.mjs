// Automatic cleanup must preserve unfinished work across restarts and delegation.
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../packages/hub/dist/config.js";
import { SessionRegistry } from "../packages/hub/dist/session-registry.js";
import { Notifier } from "../packages/hub/dist/notify.js";
import { Presence } from "../packages/hub/dist/presence.js";
import { WatchRegistry } from "../packages/hub/dist/watches.js";
import { idleArchiveCandidates, archiveIdleSessions } from "../packages/hub/dist/auto-archive.js";

const dir = mkdtempSync(join(tmpdir(), "auto-archive-"));
let registry, notifier;
try {
  const configPath = join(dir, "config.toml");
  const base = '[shared_pi]\nenabled=false\n[llm]\nproxy=false\n[hosts.local]\nrunner="local"\n';
  writeFileSync(configPath, base);
  const config = loadConfig(configPath);
  assert.equal(config.supervision.autoArchiveHours, 0);
  writeFileSync(configPath, base + '[supervision]\nauto_archive_hours=24\n');
  assert.equal(loadConfig(configPath).supervision.autoArchiveHours, 24);
  writeFileSync(configPath, base + '[supervision]\nauto_archive_hours=0\n');
  assert.equal(loadConfig(configPath).supervision.autoArchiveHours, 0);
  writeFileSync(configPath, base + '[supervision]\nauto_archive_hours=-1\n');
  assert.throws(() => loadConfig(configPath), /auto_archive_hours/);
  config.stateDir = dir;
  config.notify.enabled = false;
  config.watches.enabled = true;
  const sessionsDir = join(dir, "sessions");
  mkdirSync(sessionsDir);
  const now = Date.now();
  const old = now - 25 * 3600_000;
  const records = new Map();
  function saved(id, patch = {}, events = [{ type: "user_message", text: "work" }, { type: "agent_start" }, { type: "agent_end" }], ts = old) {
    const meta = { sessionId: id, host: "local", agent: "pi", cwd: dir, createdAt: old - 1000, title: id, ...patch };
    writeFileSync(join(sessionsDir, id + ".meta.json"), JSON.stringify(meta));
    const text = events.map((event, i) => JSON.stringify({ type: "event", sessionId: id, event, seq: i + 1, ts, rseq: i + 1 }) + "\n").join("");
    writeFileSync(join(sessionsDir, id + ".jsonl"), text);
    records.set(id, text);
  }
  saved("stale");
  saved("fresh", {}, undefined, now - 23 * 3600_000);
  saved("boundary", {}, undefined, now - 24 * 3600_000);
  saved("busy"); saved("queued", { pendingPrompt: "waiting" });
  for (const status of ["running", "queued", "waiting"]) saved("task-" + status, { task: { id: status, status, updatedAt: old } });
  saved("unfinished", {}, [{ type: "agent_start" }, { type: "tool_execution_start" }]);
  saved("compacting", {}, [{ type: "agent_end" }, { type: "compaction_start" }]);
  saved("compacted", {}, [{ type: "agent_end" }, { type: "compaction_start" }, { type: "compaction_end" }]);
  saved("archived", { archived: true });
  saved("old-parent"); saved("fresh-child", { parentId: "old-parent" }, undefined, now);
  saved("fresh-parent", {}, undefined, now); saved("old-child", { parentId: "fresh-parent" });
  saved("tree-parent"); saved("tree-child", { parentId: "tree-parent" });
  saved("orphan", { parentId: "missing" });
  saved("watch-owner"); saved("watch-target"); saved("watch-sink");
  saved("pending-wake"); saved("expired-watch");
  saved("cycle-a", { parentId: "cycle-b" }); saved("cycle-b", { parentId: "cycle-a" }, undefined, now);

  registry = new SessionRegistry(config, () => {});
  registry.streaming.add("busy");
  notifier = new Notifier({ config: config.notify, registry, presence: new Presence(), log() {}, stateDir: dir });
  notifier.enqueueWake("pending-wake", { event: "test", title: "job done", body: "continue" });
  assert.ok(notifier.pendingWakeSessionIds().has("pending-wake"));
  const watches = new WatchRegistry({ config, registry, notifier, log() {} });
  watches.watches.set("live", { id: "live", status: "active", kind: "session", sessionId: "watch-owner", spec: { sessionId: "watch-target" }, sink: "session:watch-sink", expiresAt: now + 100000, createdAt: old });
  watches.watches.set("expired", { id: "expired", status: "active", kind: "session", sessionId: "expired-watch", spec: {}, sink: "phone", expiresAt: now - 1, createdAt: old });
  const opts = { registry, notifier, watches, hours: 24, log() {} };
  const expected = ["stale", "boundary", "tree-parent", "tree-child", "orphan", "expired-watch", "compacted"].sort();
  assert.deepEqual(idleArchiveCandidates(opts, now).sort(), expected);
  assert.deepEqual(idleArchiveCandidates({ ...opts, hours: 0 }, now), []);
  assert.equal(registry.get("unfinished").hasUnfinishedTurn(), true, "cold restore protects silent work");
  registry.get("unfinished").append({ type: "event", sessionId: "unfinished", event: { type: "agent_end" } });
  assert.equal(registry.get("unfinished").hasUnfinishedTurn(), false, "new completion invalidates cached check");
  assert.ok(!idleArchiveCandidates(opts, now).includes("unfinished"), "new activity earns a fresh day");

  // New work arriving during an awaited archive protects the remaining tree.
  const originalArchive = registry.archive.bind(registry);
  let changed = false;
  registry.archive = async id => {
    await originalArchive(id);
    if (!changed) { registry.streaming.add("tree-child"); changed = true; }
  };
  const archived = await archiveIdleSessions(opts);
  assert.ok(archived.includes("stale"));
  assert.ok(!archived.includes("tree-child"));
  assert.ok(!archived.includes("tree-parent"));
  for (const id of archived) {
    assert.equal(registry.get(id).state, "archived");
    assert.equal(JSON.parse(readFileSync(join(sessionsDir, id + ".meta.json"))).archived, true);
    assert.ok(readFileSync(join(sessionsDir, id + ".jsonl"), "utf8").startsWith(records.get(id)), "archive retains transcript");
    assert.equal(registry.get(id).lastEvent, id === "boundary" ? now - 24 * 3600_000 : old);
  }
  assert.ok(registry.list().some(s => s.sessionId === "stale"), "archived conversations remain in Recents");
  await registry.shutdown();
  registry = new SessionRegistry(config, () => {});
  assert.equal(registry.get("stale").state, "archived", "automatic archive survives restart");
  assert.equal(registry.get("compacting").hasUnfinishedTurn(), true);
  console.log("PASS: one-day threshold, cold unfinished turns, queued work, watches, pending wakeups, conversation trees, races and durable history");
} finally {
  notifier?.stop();
  await registry?.shutdown();
  rmSync(dir, { recursive: true, force: true });
}
