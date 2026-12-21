// Streamed snapshots on disk: a stub each, and the last one whole.
//
// `message_update` carries the whole message so far, once per delta. A real
// Pi session wrote 241 MB of them into a 268 MB log file, and rotation then
// deleted the start of its conversation. The hub now writes each snapshot as a
// stub — seq, runner cursor, clock — and only the last of a run whole. What
// that must never cost:
//   - a seq: every one is on disk, so a restart can never hand one out twice
//   - a row: replay and history show the finished message, and never a stub
//   - the latest words: a stream that goes quiet, or a hub that stops, still
//     leaves the newest snapshot on disk, and a page or a replay taken
//     mid-stream still shows the message so far
//
//   node test/streamed-snapshots.mjs
import { build } from "esbuild";
import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let failures = 0;
const check = (label, ok, detail = "") => {
  console.log(`  ${ok ? "ok  " : "FAIL"} ${label}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};

const dir = mkdtempSync(join(tmpdir(), "ma-snapshots-"));
const bundle = join(dir, "session-log.mjs");
await build({ entryPoints: ["packages/hub/src/session-log.ts"], outfile: bundle, format: "esm", bundle: true, platform: "node", logLevel: "silent" });
const { SessionLog, collapseReplay } = await import(bundle);

const sessions = join(dir, "sessions");
const limits = { maxEntries: 200, maxBytes: 192 * 1024 };
const onDisk = (id) => readFileSync(join(sessions, `${id}.jsonl`), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
const isStub = (entry) => entry?.event?.type === "message_update" && entry.event.message === undefined;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A session as the runner feeds it: every event carries the runner's own cursor. */
function session(id) {
  const meta = { sessionId: id, host: "site2", cwd: "~/", createdAt: Date.now() };
  const log = new SessionLog(sessions, meta);
  let rseq = 0;
  const event = (value) => log.append({ type: "event", sessionId: id, rseq: ++rseq, event: value });
  return { log, event, reopen: () => new SessionLog(sessions, meta) };
}

// A tool call being written, the way Pi streams one: each delta carries the
// message so far twice, as the delta's `partial` and as the event's `message`.
const script = "import numpy as np  # relax\n".repeat(400);
const call = (length) => ({ role: "assistant", content: [
  { type: "thinking", thinking: `Planning the runner. ${"weigh the options ".repeat(40)}PLAN END` },
  { type: "text", text: "Writing the runner" },
  { type: "toolCall", id: "write", name: "bash", arguments: { command: script.slice(0, length) } },
] });
function stream(event, deltas) {
  event({ type: "message_start", message: call(0) });
  for (let delta = 1; delta <= deltas; delta++) {
    const partial = call(Math.floor(script.length * delta / deltas));
    event({ type: "message_update", assistantMessageEvent: { type: "toolcall_delta", contentIndex: 2, delta: "#", partial }, message: partial });
  }
}
const wholeScript = (entry) => entry?.event?.message?.content?.[2]?.arguments?.command === script;

console.log("\nA FINISHED STREAM");
{
  const { log, event, reopen } = session("55555555-0000-0000-0000-000000000001");
  event({ type: "user_message", text: "write the runner" });
  event({ type: "agent_start" });
  stream(event, 200);
  event({ type: "message_end", message: call(script.length) });
  event({ type: "agent_end" });
  const lines = onDisk(log.meta.sessionId);
  const bytes = statSync(join(sessions, `${log.meta.sessionId}.jsonl`)).size;
  check("two hundred snapshots of a growing script are written as stubs", lines.filter(isStub).length === 200 && bytes < 150 * 1024,
    `${(bytes / 1024).toFixed(0)} KB on disk`);
  check("each stub keeps its seq and the runner's cursor", lines.filter(isStub).every((entry) => Number.isSafeInteger(entry.seq) && Number.isSafeInteger(entry.rseq)));
  const seqs = new Set(lines.map((entry) => entry.seq));
  check("so every seq is on disk", Array.from({ length: log.seq }, (_, i) => i + 1).every((seq) => seqs.has(seq)), `${seqs.size} of ${log.seq}`);
  const last = lines.filter((entry) => entry.event?.type === "message_update" && !isStub(entry)).at(-1);
  check("and the last snapshot is there whole, under its stub's seq", wholeScript(last) && lines.some((entry) => isStub(entry) && entry.seq === last.seq));

  const restarted = reopen();
  check("a restart resumes from the last seq", restarted.seq === log.seq, `${restarted.seq} vs ${log.seq}`);
  const replay = collapseReplay(await restarted.replay(0));
  check("a replay from disk carries no stub and no seq twice", !replay.some(isStub) && new Set(replay.map((entry) => entry.seq)).size === replay.length);
  const end = replay.at(-2);
  check("and ends the message whole", end?.event?.type === "message_end" && wholeScript(end));
  const page = restarted.historyBefore(undefined, limits);
  check("history shows the finished message and no stub", JSON.stringify(page.entries).includes("Writing the runner") && !page.entries.some(isStub));
  const deferred = page.entries.filter((entry) => entry.event?.message?.content?.some?.((part) => part.deferred));
  const opened = await Promise.all(deferred.map((entry) => restarted.reasoningAt(entry.seq)));
  check("its thinking still opens in full from every row that shows it",
    deferred.length > 0 && opened.every((blocks) => blocks.some((block) => block.text.includes("PLAN END"))), `${deferred.length} row(s)`);
}

console.log("\nA STREAM THAT GOES QUIET");
{
  const { log, event, reopen } = session("55555555-0000-0000-0000-000000000002");
  event({ type: "user_message", text: "write the runner" });
  event({ type: "agent_start" });
  stream(event, 30);
  check("while it streams, the newest snapshot is only a stub on disk", isStub(onDisk(log.meta.sessionId).at(-1)));
  const live = log.historyBefore(undefined, limits);
  check("yet a page taken now shows the message so far", live.entries.some(wholeScript) && !live.entries.some(isStub));
  await sleep(1300);
  const quiet = onDisk(log.meta.sessionId).at(-1);
  check("quiet for a second, it is written whole", quiet.event?.type === "message_update" && wholeScript(quiet));
  check("and a restart then still shows it", reopen().historyBefore(undefined, limits).entries.some(wholeScript));
}

console.log("\nA HUB THAT STOPS");
{
  const { log, event } = session("55555555-0000-0000-0000-000000000003");
  event({ type: "user_message", text: "write the runner" });
  event({ type: "agent_start" });
  stream(event, 10);
  log.flush();
  const lines = onDisk(log.meta.sessionId);
  check("stopping writes the held snapshot out whole", wholeScript(lines.at(-1)) && lines.at(-1).seq === log.seq);
  log.flush();
  check("and only once", onDisk(log.meta.sessionId).length === lines.length);
}

console.log("\nA CRASH MID-STREAM");
{
  const { log, event, reopen } = session("55555555-0000-0000-0000-000000000004");
  event({ type: "user_message", text: "write the runner" });
  event({ type: "agent_start" });
  stream(event, 10);
  const seen = log.seq;
  // The process dies holding the newest snapshot, and its timer dies with it.
  clearTimeout(log.heldTimer);
  log.heldSnapshot = undefined;
  const restarted = reopen();
  const next = restarted.append({ type: "status", sessionId: log.meta.sessionId, state: "running", detail: "hub restarted" });
  check("a seq a client has already been sent is never handed out again", next.seq > seen, `${seen} sent, next is ${next.seq}`);
  const replay = collapseReplay(await restarted.replay(0));
  check("and the replay carries no stub", !replay.some(isStub) && JSON.stringify(replay).includes("write the runner"));
}

console.log("\nA RECONNECT SERVED FROM DISK");
{
  const { log, event } = session("55555555-0000-0000-0000-000000000005");
  // Past the in-memory window, so a reconnect from the start has to read the file.
  for (let tick = 0; tick < 5100; tick++) log.append({ type: "status", sessionId: log.meta.sessionId, state: "running", detail: `tick ${tick}` });
  event({ type: "user_message", text: "write the runner" });
  event({ type: "agent_start" });
  stream(event, 10);
  const through = log.seq;
  const pending = log.replay(1);
  event({ type: "message_update", message: call(12) });
  const replay = collapseReplay(await pending);
  const newest = replay.at(-1);
  check("mid-stream, it still ends with the message so far", newest?.event?.type === "message_update" && wholeScript(newest));
  check("once", replay.filter((entry) => entry.seq === newest?.seq).length === 1);
  check("a later snapshot stays outside the replay already in flight", newest?.seq === through && (await log.replay(through))[0]?.seq === through + 1);
}

console.log(`\nRESULT: ${failures ? `FAIL (${failures})` : "PASS"}`);
process.exit(failures ? 1 : 0);
