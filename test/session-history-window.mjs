// Archived session history opens at the useful end, not at byte zero.
//
// This pins the storage half of the phone history contract:
//   - a bounded tail page contains the newest turns in chronological order
//   - "earlier" pages move backwards without overlap
//   - step bodies do not ride in either page
//   - the exact steps remain available on an explicit read
//   - all of that still works after a hub restart, when memory is empty
//   - paging all the way back to the first turn draws each answer ONCE
//
//   node test/session-history-window.mjs
import { build } from "esbuild";
import { appendFileSync, mkdtempSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let failures = 0;
const check = (label, ok, detail = "") => {
  console.log(`  ${ok ? "ok  " : "FAIL"} ${label}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};

const buildDir = mkdtempSync(join(tmpdir(), "ma-history-window-build-"));
const logOut = join(buildDir, "session-log.mjs");
const transcriptOut = join(buildDir, "transcript.mjs");
await Promise.all([
  build({ entryPoints: ["packages/hub/src/session-log.ts"], outfile: logOut, format: "esm", bundle: true, platform: "node", logLevel: "silent" }),
  build({ entryPoints: ["packages/client/src/render/transcript.ts"], outfile: transcriptOut, format: "esm", bundle: true, logLevel: "silent" }),
]);
const { SessionLog } = await import(logOut);
const { Transcript } = await import(transcriptOut);

const sessions = mkdtempSync(join(tmpdir(), "ma-history-window-"));
const id = "44444444-4444-4444-4444-444444444444";
const meta = { sessionId: id, host: "lab", cwd: "/work", createdAt: Date.now() };
const log = new SessionLog(sessions, meta);

for (let turn = 1; turn <= 24; turn++) {
  // Larger than the initial reverse-read suffix in aggregate: the test log
  // cannot accidentally pass by fitting in one ordinary head-to-tail read.
  const thinking = `private reasoning ${turn} ` + "x".repeat(32 * 1024);
  log.append({ type: "event", sessionId: id, event: { type: "user_message", text: `question ${turn}` } });
  log.append({ type: "event", sessionId: id, event: { type: "agent_start" } });
  log.append({ type: "event", sessionId: id, event: { type: "message_start", message: { role: "assistant", content: [] } } });
  log.append({ type: "event", sessionId: id, event: { type: "message_end", message: { role: "assistant", content: [
    { type: "thinking", thinking },
    { type: "text", text: `answer ${turn}` },
  ] } } });
  log.append({ type: "event", sessionId: id, event: { type: "tool_execution_start", toolCallId: `tool-${turn}`, toolName: "bash", args: { command: `check ${turn}` } } });
  log.append({ type: "event", sessionId: id, event: { type: "tool_execution_end", toolCallId: `tool-${turn}`, toolName: "bash", result: { content: [{ type: "text", text: `tool output ${turn}` }] } } });
  log.append({ type: "event", sessionId: id, event: { type: "agent_end" } });
}

const limits = { maxEntries: 15, maxBytes: 6000 };
// A tapped group is a page too. Small here so the cap is reachable in a test,
// but still above one clamped step: the budget evicts whole steps, and a
// budget under the size of a single one would evict everything around it.
const stepLimits = { maxEntries: 1000, maxBytes: 100_000 };
// A log as the hub wrote it before streamed snapshots were stubbed, every one
// whole: what sessions already on disk look like, and still have to page
// through. Written directly, then opened the way a restarted hub opens it.
const legacyLog = (sessionId) => {
  const path = join(sessions, `${sessionId}.jsonl`);
  let seq = 0;
  return {
    append: (message) => {
      const entry = { ...message, seq: ++seq, ts: Date.now() };
      appendFileSync(path, `${JSON.stringify(entry)}\n`);
      return entry;
    },
    open: () => new SessionLog(sessions, { ...meta, sessionId }),
  };
};

console.log("\nA TURN'S THINKING RIDES INSIDE ITS ACTION GROUP");
const phasesId = "44444444-4444-4444-4444-444444444449";
const phases = new SessionLog(sessions, { ...meta, sessionId: phasesId });
const phaseEvent = (event) => phases.append({ type: "event", sessionId: phasesId, event });
phaseEvent({ type: "user_message", text: "Check and verify" });
phaseEvent({ type: "agent_start" });
phaseEvent({ type: "message_end", message: { role: "assistant", content: [{ type: "thinking", thinking: "Let me inspect the styles." }] } });
phaseEvent({ type: "message_end", message: { role: "assistant", content: [{ type: "toolCall", id: "a", name: "bash", arguments: {} }] } });
for (const toolCallId of ["a", "b"]) {
  phaseEvent({ type: "tool_execution_start", toolCallId, toolName: "bash", args: {} });
  phaseEvent({ type: "tool_execution_end", toolCallId, toolName: "bash", result: {} });
}
const laterThought = "Now check the actual file. " + "long thinking text ".repeat(80);
phaseEvent({ type: "message_end", message: { role: "assistant", content: [{ type: "toolCall", id: "c", name: "read", arguments: {} }, { type: "thinking", thinking: laterThought }] } });
phaseEvent({ type: "tool_execution_start", toolCallId: "c", toolName: "read", args: {} });
phaseEvent({ type: "tool_execution_end", toolCallId: "c", toolName: "read", result: {} });
// The answer, which does break the run: it carries words for the reader, and a
// long thought of its own that still defers to a lazy fetch.
const answerThought = "Weighing what to report. " + "long thinking text ".repeat(80);
phaseEvent({ type: "message_end", message: { role: "assistant", content: [
  { type: "toolCall", id: "c", name: "read", arguments: {} },
  { type: "thinking", thinking: answerThought },
  { type: "text", text: "Verified." },
] } });
phaseEvent({ type: "agent_end" });
const phasePage = phases.historyBefore(undefined, { maxEntries: 30, maxBytes: 6000 });
const phaseOrder = phasePage.entries.flatMap((entry) => entry.type === "history_steps"
  ? [`${entry.count}/${entry.commandCount}`]
  : entry.event?.message?.content?.some((part) => part.type === "text" && part.text) ? ["answer"] : []);
// One row for the work, one for the answer — not a row per thought between them.
check("a turn reaches the phone as one action group and its answer", phaseOrder.join("|") === "3/2|answer", phaseOrder.join("|"));
check("declarations and execution events count as the same action", phasePage.entries.find((entry) => entry.type === "history_steps")?.count === 3);
// A thought that leads into a command is the sentence introducing it and folds
// in with it, here and live — a row of its own beside the command's row would
// cost every step of every turn two lines.
check("thinking that leads into commands folds in with them",
  !JSON.stringify(phasePage.entries).includes("Let me inspect the styles") && !JSON.stringify(phasePage.entries).includes("Now check the actual file"));
const folded = phasePage.entries.find((entry) => entry.type === "history_steps");
const opened = await phases.stepsBetween(folded.from, folded.through, { maxEntries: 1000, maxBytes: 256 * 1024 });
check("and opening the group returns every word of it",
  JSON.stringify(opened.entries).includes("Now check the actual file") && JSON.stringify(opened.entries).includes("Let me inspect the styles"),
  `${opened.entries.length} entries`);
const laterEntry = phasePage.entries.find((entry) => entry.type === "event" && entry.event?.message?.content?.[1]?.deferred);
check("removing tool declarations preserves the original thinking index", !!laterEntry && (await phases.reasoningAt(laterEntry.seq))[0]?.index === 1);
check("phase summaries and messages retain distinct chronological cursors", phasePage.entries.every((entry, index, all) => index === 0 || entry.seq > all[index - 1].seq));

// A turn that ran nothing at all. Folding thinking into the work group means a
// run can have no tool in it, and a group keyed on tools would have dropped
// this one — deleting the model's words from history rather than folding them.
phaseEvent({ type: "user_message", text: "Just think about it" });
phaseEvent({ type: "agent_start" });
for (const text of ["Preparing model manifests", "Validating model metadata", "Computing the fitted curve"]) {
  phaseEvent({ type: "message_end", message: { role: "assistant", content: [{ type: "thinking", thinking: text }] } });
}
phaseEvent({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "Thought about it." }] } });
phaseEvent({ type: "agent_end" });
const thoughtPage = phases.historyBefore(undefined, { maxEntries: 30, maxBytes: 6000 });
const thoughtGroup = thoughtPage.entries.filter((entry) => entry.type === "history_steps").at(-1);
check("a turn that ran nothing is still a group", thoughtGroup?.count === 0 && thoughtGroup?.thoughts === 3, JSON.stringify(thoughtGroup));
check("and its thinking is not on the page", !JSON.stringify(thoughtPage.entries).includes("Validating model metadata"));
const thoughtsOpened = await phases.stepsBetween(thoughtGroup.from, thoughtGroup.through, { maxEntries: 1000, maxBytes: 256 * 1024 });
check("but every word of it comes back on a tap", JSON.stringify(thoughtsOpened.entries).includes("Validating model metadata"));
check("and the answer it led to was never folded", JSON.stringify(thoughtPage.entries).includes("Thought about it."));

console.log("\nNEWEST WINDOW");
const newest = log.historyBefore(undefined, limits);
check("the first page starts near the end", (newest.entries[0]?.seq ?? 0) > 1, String(newest.entries[0]?.seq));
check("the latest answer is present", JSON.stringify(newest.entries).includes("answer 24"));
check("entries remain chronological", newest.entries.every((entry, i, all) => i === 0 || entry.seq > all[i - 1].seq));
check("the page advertises older history", newest.hasOlder && typeof newest.before === "number", JSON.stringify({ before: newest.before, hasOlder: newest.hasOlder }));
check("the wire page stays bounded", Buffer.byteLength(JSON.stringify(newest.entries)) < 7000, `${Buffer.byteLength(JSON.stringify(newest.entries))} bytes`);
check("a small thinking excerpt is transferred, not the full body", JSON.stringify(newest.entries).includes("private reasoning") && !JSON.stringify(newest.entries).includes("x".repeat(300)));
const deferred = newest.entries.find((entry) => entry.type === "history_steps");
check("the lazy summary counts commands without counting thinking", deferred?.count === 1 && deferred.commandCount === 1, JSON.stringify(deferred));

console.log("\nNO EARLIER CONVERSATION");
const singleDir = mkdtempSync(join(tmpdir(), "ma-history-single-"));
const singleId = "44444444-4444-4444-4444-444444444445";
const single = new SessionLog(singleDir, { ...meta, sessionId: singleId });
// Put the only turn after more than the initial reverse-read window. Those
// bytes are lifecycle metadata, not messages the reader can scroll back to.
single.append({ type: "status", sessionId: singleId, state: "running", detail: "x".repeat(320 * 1024) });
single.append({ type: "event", sessionId: singleId, event: { type: "user_message", text: "only question" } });
single.append({ type: "event", sessionId: singleId, event: { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "only answer" }] } } });
single.append({ type: "event", sessionId: singleId, event: { type: "agent_end" } });
const only = single.historyBefore(undefined, limits);
check("hidden bookkeeping does not advertise earlier messages", only.hasOlder === false, JSON.stringify({ before: only.before, hasOlder: only.hasOlder }));

console.log("\nONE LARGE TURN");
const giantDir = mkdtempSync(join(tmpdir(), "ma-history-giant-"));
const giantId = "44444444-4444-4444-4444-444444444446";
const giant = new SessionLog(giantDir, { ...meta, sessionId: giantId });
giant.append({ type: "event", sessionId: giantId, event: { type: "user_message", text: "large question" } });
giant.append({ type: "event", sessionId: giantId, event: { type: "agent_start" } });
giant.append({ type: "event", sessionId: giantId, event: { type: "tool_execution_start", toolCallId: "large", toolName: "bash", args: { command: "large output" } } });
giant.append({ type: "event", sessionId: giantId, event: { type: "tool_execution_end", toolCallId: "large", toolName: "bash", result: { content: [{ type: "text", text: `GIANT DETAIL ${"z".repeat(400 * 1024)}` }] } } });
giant.append({ type: "event", sessionId: giantId, event: { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "large answer" }] } } });
giant.append({ type: "event", sessionId: giantId, event: { type: "agent_end" } });
const giantWindow = giant.historyBefore(undefined, limits);
const giantSummary = giantWindow.entries.find((entry) => entry.type === "history_steps");
check("a reverse-read cut inside tool output still finds the turn boundary", giantSummary?.count === 1, JSON.stringify(giantSummary));
check("large tool output is absent from the initial window", !JSON.stringify(giantWindow.entries).includes("GIANT DETAIL"));
const giantSteps = giantSummary ? (await giant.stepsBetween(giantSummary.from, giantSummary.through, stepLimits)).entries : [];
check("large tool output is fetched and display-bounded after the tap", JSON.stringify(giantSteps).includes("GIANT DETAIL") && Buffer.byteLength(JSON.stringify(giantSteps)) < 30_000);

console.log("\nSPAWNED-AGENT SIZE");
const spawnedDir = mkdtempSync(join(tmpdir(), "ma-history-spawned-"));
const spawnedId = "44444444-4444-4444-4444-444444444447";
const spawned = new SessionLog(spawnedDir, { ...meta, sessionId: spawnedId, parentId: id, createdBy: "agent", depth: 1 });
spawned.append({ type: "event", sessionId: spawnedId, event: { type: "user_message", text: "spawned question" } });
spawned.append({ type: "event", sessionId: spawnedId, event: { type: "agent_start" } });
spawned.append({ type: "event", sessionId: spawnedId, event: { type: "tool_execution_end", toolCallId: "huge", toolName: "bash", result: { content: [{ type: "text", text: "q".repeat(12 * 1024 * 1024) }] } } });
spawned.append({ type: "event", sessionId: spawnedId, event: { type: "tool_execution_start", toolCallId: "tail-tool", toolName: "bash", args: { command: "tail" } } });
spawned.append({ type: "event", sessionId: spawnedId, event: { type: "tool_execution_end", toolCallId: "tail-tool", toolName: "bash", result: { content: [{ type: "text", text: "tail result" }] } } });
spawned.append({ type: "event", sessionId: spawnedId, event: { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "spawned answer" }] } } });
spawned.append({ type: "event", sessionId: spawnedId, event: { type: "agent_end", result: "r".repeat(512 * 1024) } });
const spawnedAt = Date.now();
const spawnedWindow = spawned.historyBefore(undefined, limits);
const spawnedMs = Date.now() - spawnedAt;
check("a tail cut inside one huge spawned turn stays at the hard scan cap", spawnedMs < 2000 && JSON.stringify(spawnedWindow.entries).includes("spawned answer"), `${spawnedMs} ms`);
check("the bounded fragment still has one stable step group", spawnedWindow.entries.some((entry) => entry.type === "history_steps" && entry.count === 1));
check("neither the huge tool body nor agent_end result crosses the wire", Buffer.byteLength(JSON.stringify(spawnedWindow.entries)) < 30_000, `${Buffer.byteLength(JSON.stringify(spawnedWindow.entries))} bytes`);
let spawnedPage = spawnedWindow;
const spawnedOlder = [];
let spawnedReads = 0;
while (spawnedPage.hasOlder && spawnedPage.before !== undefined && spawnedReads++ < 4) {
  spawnedPage = spawned.historyBefore(spawnedPage.before, limits);
  spawnedOlder.unshift(...spawnedPage.entries);
}
check("bounded byte cursors keep paging past the first 8 MB suffix", spawnedReads <= 3 && JSON.stringify(spawnedOlder).includes("spawned question"), `${spawnedReads} read(s)`);
check("paging through an oversized record terminates exactly", spawnedPage.hasOlder === false);

console.log("\nMANY-STEP TURN");
// The shape that started this: one turn holding hundreds of steps. Opening it
// must cost a page, not the turn — the hub cannot hold the range and the phone
// cannot lay it out.
const denseDir = mkdtempSync(join(tmpdir(), "ma-history-dense-"));
const denseId = "44444444-4444-4444-4444-444444444448";
const dense = new SessionLog(denseDir, { ...meta, sessionId: denseId });
dense.append({ type: "event", sessionId: denseId, event: { type: "user_message", text: "dense question" } });
dense.append({ type: "event", sessionId: denseId, event: { type: "agent_start" } });
dense.append({ type: "event", sessionId: denseId, event: { type: "message_end", message: { role: "assistant", content: [{ type: "thinking", thinking: "Let me run the checks." }] } } });
for (let step = 0; step < 300; step++) {
  dense.append({ type: "event", sessionId: denseId, event: { type: "tool_execution_start", toolCallId: `s${step}`, toolName: "bash", args: { command: `step ${step}` } } });
  dense.append({ type: "event", sessionId: denseId, event: { type: "tool_execution_end", toolCallId: `s${step}`, toolName: "bash", result: { content: [{ type: "text", text: `output ${step} ${"o".repeat(2048)}` }] } } });
}
dense.append({ type: "event", sessionId: denseId, event: { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "dense answer" }] } } });
dense.append({ type: "event", sessionId: denseId, event: { type: "agent_end" } });
const denseWindow = dense.historyBefore(undefined, limits);
const denseSummary = denseWindow.entries.find((entry) => entry.type === "history_steps");
check("consecutive commands remain one counted group", denseSummary?.count === 300 && denseSummary.commandCount === 300, JSON.stringify({ count: denseSummary?.count }));
const denseStepsAt = Date.now();
const denseSteps = await dense.stepsBetween(denseSummary.from, denseSummary.through, stepLimits);
const denseBytes = Buffer.byteLength(JSON.stringify(denseSteps.entries));
check("one tap cannot build an unbounded frame", denseBytes <= stepLimits.maxBytes, `${denseBytes} bytes in ${Date.now() - denseStepsAt} ms`);
check("the steps the budget left out are counted", denseSteps.omitted > 0 && denseSteps.omitted < denseSummary.count, String(denseSteps.omitted));
check("the newest steps are the ones kept", JSON.stringify(denseSteps.entries).includes("output 299") && !JSON.stringify(denseSteps.entries).includes("output 0 "));
// A cut head can orphan a tool_execution_end. That renders as a finished card;
// cutting the tail instead would strand tool_execution_start spinning forever.
const denseModel = new Transcript();
denseModel.applyHistoricalSteps(denseSummary);
denseModel.resolveSteps(denseSummary.from, denseSummary.through, denseSteps.entries, denseSteps.omitted);
const denseGroup = denseModel.items.find((item) => item.kind === "steps");
check("no step in a trimmed group is left running", denseGroup?.items?.every((item) => item.kind !== "tool" || item.state === "done") === true);
check("the trimmed group tells the reader what it is missing", denseGroup?.omitted === denseSteps.omitted, String(denseGroup?.omitted));
const restartedDense = new SessionLog(denseDir, { ...meta, sessionId: denseId });
const fromDisk = await restartedDense.stepsBetween(denseSummary.from, denseSummary.through, stepLimits);
check("the disk path is bounded too, not just the in-memory one", Buffer.byteLength(JSON.stringify(fromDisk.entries)) <= stepLimits.maxBytes && fromDisk.omitted > 0, `${Buffer.byteLength(JSON.stringify(fromDisk.entries))} bytes, ${fromDisk.omitted} omitted`);
// A range read starts at the nearest page cursor rather than at byte zero.
// The cursors it starts from must never cost it an entry, so a primed log and
// a cold one have to answer identically.
const primedDense = new SessionLog(denseDir, { ...meta, sessionId: denseId });
primedDense.historyBefore(undefined, limits);
const primed = await primedDense.stepsBetween(denseSummary.from, denseSummary.through, stepLimits);
check("a learned byte cursor never costs the range an entry", JSON.stringify(primed) === JSON.stringify(fromDisk), `${primed.entries.length} vs ${fromDisk.entries.length} entries`);
// Leaving a range early is the normal case, and the readline iterator closes
// only the interface: without an explicit destroy the handles pile up.
const openFds = () => readdirSync(process.platform === "darwin" ? "/dev/fd" : "/proc/self/fd").length;
const fdsBefore = openFds();
for (let tap = 0; tap < 200; tap++) await primedDense.stepsBetween(denseSummary.from, denseSummary.from + 3, stepLimits);
check("a step read that stops early does not leak its file handle", openFds() - fdsBefore <= 2, `${fdsBefore} → ${openFds()} fds`);

console.log("\nEARLIER WINDOW");
const older = log.historyBefore(newest.before, limits);
check("every earlier seq precedes the tail", older.entries.every((entry) => entry.seq < newest.before));
check("pages do not overlap", older.entries.every((entry) => !newest.entries.some((newer) => newer.seq === entry.seq)));
check("an earlier page begins at a user turn", older.entries[0]?.type === "event" && older.entries[0].event?.type === "user_message", older.entries[0]?.event?.type);

console.log("\nLAZY STEPS");
const steps = deferred ? (await log.stepsBetween(deferred.from, deferred.through, stepLimits)).entries : [];
const thinkingEntry = newest.entries.find((entry) => entry.type === "event" && entry.event?.message?.content?.some((part) => part.deferred));
const fullThinking = await log.reasoningAt(thinkingEntry.seq);
check("the complete thinking text can be loaded from its original message", fullThinking.some((block) => block.text.includes("x".repeat(300))));
check("tool output is available with the same turn steps", JSON.stringify(steps).includes("tool output"));

const transcript = new Transcript();
for (const entry of newest.entries) {
  if (entry.type === "history_steps") transcript.applyHistoricalSteps(entry);
  else if (entry.type === "event") transcript.apply(entry.event, entry.ts, entry.seq);
}
const placeholder = transcript.items.find((item) => item.kind === "steps");
check("the client model keeps one clickable step summary", placeholder?.kind === "steps" && placeholder.items === undefined);
if (deferred) transcript.resolveSteps(deferred.from, deferred.through, steps);
check("the client fills the tool group on demand", transcript.items.some((item) => item.kind === "steps" && JSON.stringify(item.items ?? []).includes("tool output")));
check("the client keeps the thinking excerpt inline", transcript.items.some((item) => item.kind === "assistant" && item.blocks.some((block) => block.type === "thinking" && block.text.includes("private reasoning"))));

const beforePrepend = transcript.items.at(-1)?.id;
transcript.prependHistory(older.entries);
check("prepending earlier history keeps the newest edge last", transcript.items.at(-1)?.id === beforePrepend);

console.log("\nAFTER HUB RESTART");
const restarted = new SessionLog(sessions, meta);
const restored = restarted.historyBefore(undefined, limits);
check("disk-only history returns the same tail boundary", restored.before === newest.before, `${restored.before} vs ${newest.before}`);
check("disk-only history retains the same bounded thinking excerpts", JSON.stringify(restored.entries).includes("private reasoning") && !JSON.stringify(restored.entries).includes("x".repeat(300)));
const restoredSteps = deferred ? (await restarted.stepsBetween(deferred.from, deferred.through, stepLimits)).entries : [];
check("disk-only lazy steps still resolve", JSON.stringify(restoredSteps).includes("tool output"));

console.log("\nPAGING BACK THROUGH A STREAMED ANSWER");
// A Codex answer is logged as a run of whole-message snapshots, and a long one
// outgrows any single page. The hub collapses a run only as far as one page's
// slice reaches, so every page the message touches carries a snapshot of it —
// and the client replays each page in its own model, which cannot see that
// they are one message. Scrolling back through such an answer used to draw it
// again for every page it spanned, each copy a shorter prefix of the one below.
const streamId = "44444444-4444-4444-4444-44444444444a";
const streamLog = legacyLog(streamId);
const streamEvent = (event) => streamLog.append({ type: "event", sessionId: streamId, event });
const TURNS = 4;
for (let turn = 1; turn <= TURNS; turn++) {
  streamEvent({ type: "user_message", text: `question ${turn}` });
  streamEvent({ type: "agent_start" });
  let prose = "";
  for (let step = 1; step <= 30; step++) {
    prose += `sentence ${turn}.${step} ` + "y".repeat(400) + " ";
    streamEvent({ type: "message_update", message: { role: "assistant", content: [{ type: "text", text: prose }] } });
  }
  streamEvent({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: prose }] } });
  streamEvent({ type: "agent_end" });
}

const streamed = streamLog.open();
const reader = new Transcript();
const first = streamed.historyBefore(undefined, limits);
for (const entry of first.entries) {
  if (entry.type === "history_steps") reader.applyHistoricalSteps(entry);
  else if (entry.type === "event") reader.apply(entry.event, entry.ts, entry.seq);
}
let window = first;
let pages = 0;
let emptyPages = 0;
while (window.hasOlder && window.before !== undefined && pages++ < 500) {
  const older = streamed.historyBefore(window.before, limits);
  if (older.entries.length === 0) emptyPages++;
  reader.prependHistory(older.entries);
  if (older.before === window.before) break;
  window = older;
}
check("paging reaches the first turn", !window.hasOlder, `${pages} pages, hasOlder=${window.hasOlder}`);
check("and a log that still has its start does not say otherwise", window.trimmed !== true);
check("no page comes back empty", emptyPages === 0, `${emptyPages} empty`);

const answers = reader.items
  .filter((item) => item.kind === "assistant")
  .flatMap((item) => item.blocks.filter((block) => block.type === "text").map((block) => block.text));
const repeats = new Map();
for (const answer of answers) {
  const key = answer.slice(0, 24);
  repeats.set(key, (repeats.get(key) ?? 0) + 1);
}
const duplicated = [...repeats].filter(([, count]) => count > 1);
check("each streamed answer is drawn exactly once", duplicated.length === 0, duplicated.map(([key, n]) => `"${key}" x${n}`).join(" | "));
check("one assistant row per turn survives", answers.length === TURNS, `${answers.length} rows for ${TURNS} turns`);
check("the surviving row is the COMPLETE answer", answers.every((answer) => answer.includes("sentence") && answer.includes(".30 ")));
const asked = reader.items.filter((item) => item.kind === "user").map((item) => item.text);
check("every question is reachable", Array.from({ length: TURNS }, (_, i) => `question ${i + 1}`).every((q) => asked.includes(q)), asked.join(","));
check("no question is drawn twice", new Set(asked).size === asked.length);

console.log("\nA PAGE CONSUMES MORE THAN IT SHOWS");
{
  // One long streamed answer, logged the way a real one is: a run of whole
  // -message snapshots, each superseding the last. `collapseReplay` folds the
  // run into its final snapshot, so the newest surviving entry sits at
  // `ceiling - 1` — and a cursor taken from it advances by exactly ONE seq no
  // matter how many megabytes the scan just read.
  //
  // The run has to be bigger than HISTORY_SCAN_MAX_BYTES for this to bite: only
  // then does a scan end mid-run, with the page under its caps and more of the
  // same message still below it. That is the shape of a real long answer — the
  // session this came from had a 59 MB log whose final turn alone was ~20 MB —
  // and at one seq per page it took ~7,200 upward gestures to read back, each
  // redrawing the same message for the client to deduplicate: a step counter
  // ticking up over a transcript that never moved.
  const streamId = "44444444-4444-4444-4444-44444444444b";
  const streamLog = legacyLog(streamId);
  streamLog.append({ type: "event", sessionId: streamId, event: { type: "user_message", text: "the question" } });
  streamLog.append({ type: "event", sessionId: streamId, event: { type: "agent_start" } });
  const SNAPSHOTS = 1100;
  // Over 12.3 MB: the scan doubles 384 KB → … → 12.288 MB before it passes the
  // 8 MB cap, so anything smaller is swallowed whole by one page and the bug
  // cannot show. This is the smallest run that ends a scan mid-message.
  const body = "word ".repeat(3200);           // ~16 KB per snapshot, ~18 MB of run
  for (let i = 1; i <= SNAPSHOTS; i++) {
    streamLog.append({ type: "event", sessionId: streamId, event: {
      type: "message_update",
      message: { role: "assistant", content: [{ type: "text", text: `${body}${i}` }] },
    } });
  }
  streamLog.append({ type: "event", sessionId: streamId, event: {
    type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "the complete answer" }] },
  } });
  streamLog.append({ type: "event", sessionId: streamId, event: { type: "agent_end" } });
  const streamed = streamLog.open();

  // The real window, not this file's deliberately tiny one: the behaviour under
  // test is how far a scan reaches before its caps stop it, so shrinking the
  // caps would cap the scan too and hide the difference.
  const shipped = { maxEntries: 200, maxBytes: 192 * 1024 };
  let cursor = undefined, pages = 0, reachedStart = false;
  for (;;) {
    const page = streamed.historyBefore(cursor, shipped);
    pages++;
    if (!page.hasOlder) { reachedStart = true; break; }
    if (page.before === cursor || pages > 50) break;
    cursor = page.before;
  }
  // One page per snapshot before the fix, which never finished inside the cap.
  check("a long stream is paged in a handful of reads", pages < 20, `${pages} pages for ${SNAPSHOTS} snapshots`);
  check("and paging reaches the start of the conversation", reachedStart, `${pages} pages, cursor ${cursor}`);
  check("the complete answer survives", JSON.stringify(streamed.historyBefore(undefined, shipped).entries).includes("the complete answer"));
}

console.log("\nA BUSY SESSION PAGES CHEAPLY");
{
  // Long-running commands, logged the way an agent streams them: every update
  // carries the output so far, and the result comes back again as a
  // tool-result message, in turn_end and in agent_end. Nearly all of such a
  // log is payload that a page folds into a summary row. Pages used to parse
  // every byte of it, doubling out to the scan cap whatever they had already
  // found — and a page ending inside a turn sent that turn raw, streamed
  // snapshots and all, as though it were the one still running.
  const busyId = "44444444-4444-4444-4444-44444444444c";
  // Logged the way a Pi session was before snapshots were stubbed, as every
  // session already on disk still is: with the runner's `rseq` cursor, and each
  // streamed delta of a tool call carrying the whole message so far, twice.
  // Those deltas alone were 90% of a real 268 MB log.
  const busyLog = legacyLog(busyId);
  let rseq = 0;
  const busyEvent = (event) => busyLog.append({ type: "event", sessionId: busyId, rseq: ++rseq, event });
  // The second turn outgrows a whole scan, so a page lies inside it and the
  // page before that ends in the middle of it: the page that went out raw.
  const turns = [{ commands: 3, deltas: 10, updates: 10 }, { commands: 5, deltas: 150, updates: 120 }];
  const script = "import numpy as np  # relax step\n".repeat(500);
  const TURNS = turns.length;
  const commands = [];
  for (const [index, plan] of turns.entries()) {
    const turn = index + 1;
    busyEvent({ type: "user_message", text: `busy question ${turn}` });
    busyEvent({ type: "agent_start" });
    const messages = [];
    for (let step = 1; step <= plan.commands; step++) {
      const id = `busy-${turn}-${step}`;
      const written = (length) => ({ role: "assistant", content: [{ type: "text", text: `Relaxing ${turn}.${step}` },
        { type: "toolCall", id, name: "bash", arguments: { command: `cat > relax_${turn}_${step}.py <<'EOF'\n${script.slice(0, length)}EOF` } }] });
      const call = written(script.length);
      const args = call.content[1].arguments;
      busyEvent({ type: "turn_start" });
      busyEvent({ type: "message_start", message: written(0) });
      for (let delta = 1; delta <= plan.deltas; delta++) {
        const partial = written(Math.floor(script.length * delta / plan.deltas));
        busyEvent({ type: "message_update", assistantMessageEvent: { type: "toolcall_delta", contentIndex: 1, delta: "#", partial }, message: partial });
      }
      busyEvent({ type: "message_end", message: call });
      commands.push(busyEvent({ type: "tool_execution_start", toolCallId: id, toolName: "bash", args }).seq);
      let output = "";
      for (let update = 1; update <= plan.updates; update++) {
        output += `iteration ${update} energy ${"0".repeat(64)}\n`;
        busyEvent({ type: "tool_execution_update", toolCallId: id, toolName: "bash", args, partialResult: { content: [{ type: "text", text: output }] } });
      }
      busyEvent({ type: "tool_execution_end", toolCallId: id, toolName: "bash", result: { content: [{ type: "text", text: output }] }, isError: false });
      const result = { role: "toolResult", toolCallId: id, toolName: "bash", content: [{ type: "text", text: output }], isError: false };
      busyEvent({ type: "message_start", message: result });
      busyEvent({ type: "message_end", message: result });
      busyEvent({ type: "turn_end", message: call, toolResults: [result] });
      messages.push(call, result);
    }
    busyEvent({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: `busy answer ${turn}` }] } });
    busyEvent({ type: "agent_end", messages });
  }
  const busy = busyLog.open();
  const logBytes = statSync(join(sessions, `${busyId}.jsonl`)).size;

  const shipped = { maxEntries: 200, maxBytes: 192 * 1024 };
  const realParse = JSON.parse;
  let parsedChars = 0;
  JSON.parse = (text, reviver) => {
    parsedChars += text.length;
    return realParse(text, reviver);
  };
  const pages = [];
  try {
    let cursor;
    for (let reads = 0; reads < 20; reads++) {
      const page = busy.historyBefore(cursor, shipped);
      pages.push(page);
      if (!page.hasOlder || page.before === undefined) break;
      cursor = page.before;
    }
  } finally {
    JSON.parse = realParse;
  }
  const all = pages.flatMap((page) => page.entries);
  const raw = pages.slice(1).flatMap((page) => page.entries).filter((entry) =>
    entry.type === "event" && (entry.event?.type?.startsWith("tool_execution_") || entry.event?.message?.role === "toolResult"));
  check("an older page folds a turn it ends inside rather than sending it raw", raw.length === 0, `${raw.length} raw tool events`);
  const largest = Math.max(...pages.map((page) => Buffer.byteLength(JSON.stringify(page.entries))));
  check("so no page carries streamed output to the phone", largest < 32 * 1024, `${(largest / 1024).toFixed(0)} KB`);
  check("reading it all back parses a fraction of the log", parsedChars < logBytes / 10,
    `${(parsedChars / 1048576).toFixed(1)} MB parsed for a ${(logBytes / 1048576).toFixed(1)} MB log in ${pages.length} pages`);
  const drawn = JSON.stringify(all);
  check("and costs no row: every question and answer is there",
    Array.from({ length: TURNS }, (_, i) => i + 1).every((turn) => drawn.includes(`busy question ${turn}`) && drawn.includes(`busy answer ${turn}`)));
  const rows = all.filter((entry) => entry.type === "history_steps");
  check("every command is behind a step row", commands.every((seq) => rows.some((row) => row.from <= seq && seq <= row.through)),
    `${rows.length} rows for ${commands.length} commands`);
  const lastRow = rows.find((row) => row.from <= commands.at(-1) && commands.at(-1) <= row.through);
  const tapped = lastRow ? JSON.stringify((await busy.stepsBetween(lastRow.from, lastRow.through, stepLimits)).entries) : "";
  check("and a tap still brings its command and output back", tapped.includes(`relax_${TURNS}_${turns.at(-1).commands}.py`) && tapped.includes("iteration 1 energy"));
}

console.log("\nA SESSION THAT OUTLIVED ITS START");
{
  // The log keeps two files, and a second rotation deletes the older: what is
  // left starts partway through the conversation. Paging stops there — there
  // is nothing older to fetch — and the page has to say that was not the start.
  const trimmedId = "44444444-4444-4444-4444-44444444444d";
  const path = join(sessions, `${trimmedId}.jsonl`);
  let seq = 499;
  const write = (file, event) => appendFileSync(file, `${JSON.stringify({ type: "event", sessionId: trimmedId, event, seq: ++seq, ts: Date.now() })}\n`);
  for (const [file, turn] of [[`${path}.1`, 1], [`${path}.1`, 2], [path, 3]]) {
    write(file, { type: "user_message", text: `kept question ${turn}` });
    write(file, { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: `kept answer ${turn}` }] } });
    write(file, { type: "agent_end" });
  }
  const trimmed = new SessionLog(sessions, { ...meta, sessionId: trimmedId });
  const small = { maxEntries: 3, maxBytes: 6000 };
  let page = trimmed.historyBefore(undefined, small);
  check("the newest page does not say it while there is more to read", page.hasOlder && page.trimmed !== true);
  for (let reads = 0; page.hasOlder && page.before !== undefined && reads < 10; reads++) page = trimmed.historyBefore(page.before, small);
  check("paging stops at the oldest turn the hub still has", !page.hasOlder && JSON.stringify(page.entries).includes("kept question 1"));
  check("and says the conversation began before it", page.trimmed === true);
}

console.log(`\nRESULT: ${failures ? `FAIL (${failures})` : "PASS"}`);
process.exit(failures ? 1 : 0);
