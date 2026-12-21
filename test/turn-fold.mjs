// Notes and actions share one disclosure regardless of message packaging.
// Prose stays visible, expansion restores every step, and live status advances
// without adding a new transcript row for each note.
// node test/turn-fold.mjs
import { build } from "esbuild";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let failures = 0;
const check = (label, ok, detail = "") => {
  console.log(`  ${ok ? "ok  " : "FAIL"} ${label}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};

/** Just enough DOM for render(): see transcript-order.mjs for the semantics. */
class El {
  constructor() { this.children = []; this.dataset = {}; this.className = ""; this._html = ""; this.parentNode = null; }
  get innerHTML() { return this._html; }
  set innerHTML(value) { this._html = value; }
  querySelectorAll() { return []; }
  get firstChild() { return this.children[0] ?? null; }
  get nextSibling() {
    const p = this.parentNode;
    return p ? (p.children[p.children.indexOf(this) + 1] ?? null) : null;
  }
  appendChild(child) { return this.insertBefore(child, null); }
  insertBefore(child, ref) {
    if (child.parentNode) child.parentNode.children.splice(child.parentNode.children.indexOf(child), 1);
    child.parentNode = this;
    if (ref === null || ref === undefined) { this.children.push(child); return child; }
    this.children.splice(this.children.indexOf(ref), 0, child);
    return child;
  }
  remove() {
    if (!this.parentNode) return;
    this.parentNode.children.splice(this.parentNode.children.indexOf(this), 1);
    this.parentNode = null;
  }
  addEventListener() {}
}
globalThis.document = { compatMode: "CSS1Compat", createElement: () => new El() };

const dir = mkdtempSync(join(tmpdir(), "ma-fold-"));
const viewOut = join(dir, "view.mjs");
const transcriptOut = join(dir, "transcript.mjs");
await Promise.all([
  build({ entryPoints: ["packages/client/src/render/view.ts"], outfile: viewOut, format: "esm", bundle: true, logLevel: "silent" }),
  build({ entryPoints: ["packages/client/src/render/transcript.ts"], outfile: transcriptOut, format: "esm", bundle: true, logLevel: "silent" }),
]);
const { TranscriptView } = await import(viewOut);
const { Transcript } = await import(transcriptOut);

let clock = Date.parse("2026-09-12T09:00:00Z");
const rows = (container) => container.children.map((el) => (el.className.match(/item-([a-z]+)/) ?? [, "?"])[1]);
const screen = (container) => container.children.map((el) => el.innerHTML).join("\n");
const headline = (container) => screen(container).match(/group-label">([^<]*)</)?.[1];
/** A thought on its own, with no call in the same breath. */
const think = (t, text) => t.apply({ type: "message_end", message: { role: "assistant", content: [{ type: "thinking", thinking: text }] } }, clock);
const ran = (t, id, command, output = "ok") => {
  t.apply({ type: "tool_execution_start", toolCallId: id, toolName: "bash", args: { command } }, clock);
  t.apply({ type: "tool_execution_end", toolCallId: id, toolName: "bash", result: { content: [{ type: "text", text: output }] } }, clock);
};
/** How a model actually works: the reasoning and the call it leads to, as one message. */
const step = (t, id, command, thought, output = "ok") => {
  t.apply({ type: "message_end", message: { role: "assistant", content: [
    { type: "thinking", thinking: thought },
    { type: "toolCall", id, name: "bash", arguments: { command } },
  ] } }, clock);
  ran(t, id, command, output);
};

// ── one turn, one row ────────────────────────────────────────────────────────
console.log("\nA WHOLE TURN FOLDS INTO ONE ROW");
{
  const container = new El();
  const view = new TranscriptView(container);
  const t = new Transcript();

  t.echoLocal("finish the corrected evaluation and report");
  t.apply({ type: "agent_start" }, clock);
  step(t, "c1", "python tools/count.py", "## **Updating original/V3 H counters**\n\nThe counters disagree, so check both first.");
  step(t, "c2", "python tools/compare.py", "Checking matched control results");
  t.apply({ type: "message_end", message: { role: "assistant", content: [
    { type: "thinking", thinking: "Verifying scheduler timestamps" },
    { type: "text", text: "The corrected evaluation is running as 90485. Training remains complete and unchanged." },
  ] } }, clock);
  t.apply({ type: "agent_end" }, clock);
  view.render(t.items, t.busy);

  check("the turn is a prompt, one work row, and the answer", rows(container).join(" | ") === "user | group | assistant", rows(container).join(" | "));
  check("the row says what the work was", headline(container) === "Activity · 2 actions", headline(container));
  check("and it is closed", screen(container).includes('aria-expanded="false"'));
  check("so the reasoning behind the commands is not on the screen the reader scrolls",
    !screen(container).includes("Checking matched control results") && !screen(container).includes("Updating original/V3 H counters"));
  check("while the answer is never folded", screen(container).includes("The corrected evaluation is running as 90485"));

  // The fold is a disclosure, not a filter.
  const id = container.children[1].dataset.id;
  view.expand(id);
  check("one tap brings back every thought",
    screen(container).includes("Checking matched control results") && screen(container).includes("Updating original/V3 H counters"));
  check("and every command with it", (screen(container).match(/tools\/(count|compare)\.py/g) ?? []).length >= 2);
  check("the transcript is still three rows", rows(container).join(" | ") === "user | group | assistant", rows(container).join(" | "));
}

// ── the head line is the step in flight ──────────────────────────────────────
console.log("\nONE LINE, REWRITTEN AS THE TURN MOVES");
{
  const container = new El();
  const view = new TranscriptView(container);
  const t = new Transcript();
  const seen = [];
  // The LAST group: the live one. Once a run is followed by a run of the other
  // kind it stops narrating and reports what it did, and the new row takes over.
  const live = () => (screen(container).match(/group-label">([^<]*)</g) ?? []).at(-1)?.slice(13, -1);
  const read = () => { view.render(t.items, t.busy); seen.push(live()); };

  t.echoLocal("check the run");
  t.apply({ type: "agent_start" }, clock);
  read();
  think(t, "## **Loading trajectory NPZ data**\n\nThe arrays are large; read the header first.");
  read();
  t.apply({ type: "tool_execution_start", toolCallId: "d1", toolName: "bash", args: { command: "python tools/load.py" } }, clock);
  read();
  t.apply({ type: "tool_execution_end", toolCallId: "d1", result: {} }, clock);
  think(t, "Computing path-fit metrics");
  read();

  check("the row starts with the only word it has", seen[0] === "Thinking", String(seen[0]));
  check("then wears the model's own heading, markdown stripped", seen[1] === "Loading trajectory NPZ data", String(seen[1]));
  check("a command takes the line while it runs", seen[2] === "Running command", String(seen[2]));
  check("and the thought after it opens a line of its own", seen[3] === "Computing path-fit metrics", String(seen[3]));
  // Two thoughts have gone by and then a command: the pile holds its own row
  // above, and the row in flight is the only one still narrating.
  check("it is all one row, and that row is the one narrating",
    rows(container).join(" | ") === "user | group", rows(container).join(" | "));

  think(t, "**Checking force_v3.npz against the reference**\n\nThe arrays disagree past the cutoff.");
  view.render(t.items, t.busy);
  check("emphasis is stripped but a file name is not", live() === "Checking force_v3.npz against the reference", String(live()));

  // A heading long enough to wrap would make the row grow and shrink under the
  // reader's thumb every few seconds. One line, clipped.
  think(t, `Rechecking the fitted path errors against the reference forces ${"and the cutoff ".repeat(20)}`);
  view.render(t.items, t.busy);
  check("a long heading is cut to one line", (live() ?? "").length <= 73, `${(live() ?? "").length} chars`);
}

// ── thinking with no work beside it ──────────────────────────────────────────
console.log("\nNOTHING IS FOLDED FOR THE SAKE OF FOLDING");
{
  const container = new El();
  const view = new TranscriptView(container);
  const t = new Transcript();

  t.echoLocal("summarise");
  t.apply({ type: "agent_start" }, clock);
  think(t, "Re-reading the last report before answering");
  t.apply({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "Both legs finished." }] } }, clock);
  t.apply({ type: "agent_end" }, clock);
  view.render(t.items, t.busy);

  check("a thought with no work beside it keeps its own row", rows(container).join(" | ") === "user | assistant | assistant", rows(container).join(" | "));
  check("and stays readable without a tap", screen(container).includes("Re-reading the last report"), "");
  check("with no group head to open", !screen(container).includes("group-head"));
}

// ── a pile of thoughts with no command among them ────────────────────────────
console.log("\nTHINKING ON ITS OWN STILL FOLDS, ONCE THERE IS A PILE OF IT");
{
  const container = new El();
  const view = new TranscriptView(container);
  const t = new Transcript();

  // The shape the user reported: headline after headline after headline, with
  // no command among them, standing between the reader and the answer.
  t.echoLocal("prepare the figures");
  t.apply({ type: "agent_start" }, clock);
  for (const text of [
    "Preparing model manifests", "Validating model metadata", "Computing the fitted curve",
    "Preparing CPU evaluation data", "Preparing matched comparison figures", "Refining NEB figure layout",
    "Tuning figure layout", "Checking H/N force metrics", "Computing exact H metrics",
    "Comparing initial bias logs", "Writing checkpoint evaluation", "Checking profile audit",
    "Checking unique model hashes",
  ]) think(t, text);
  t.apply({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "The figures are ready." }] } }, clock);
  t.apply({ type: "agent_end" }, clock);
  view.render(t.items, t.busy);

  check("thirteen thoughts are one row, not thirteen", rows(container).join(" | ") === "user | group | assistant", rows(container).join(" | "));
  check("and its label does not count transport blocks", headline(container) === "Activity", headline(container));
  check("none of them is on the screen the reader scrolls",
    !screen(container).includes("Refining NEB figure layout") && !screen(container).includes("Checking profile audit"));
  view.expand(container.children[1].dataset.id);
  check("and a tap brings all thirteen back",
    (screen(container).match(/Preparing|Checking|Computing|Comparing|Validating|Refining|Tuning|Writing/g) ?? []).length >= 13);

  // Blocks, not messages: one message can carry several, and each draws a line.
  const pair = new El();
  const paired = new Transcript();
  paired.echoLocal("check it");
  paired.apply({ type: "agent_start" }, clock);
  paired.apply({ type: "message_end", message: { role: "assistant", content: [
    { type: "thinking", thinking: "Comparing NEP force outputs" },
    { type: "thinking", thinking: "Preparing endpoint diagnostics" },
  ] } }, clock);
  paired.apply({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "Done." }] } }, clock);
  paired.apply({ type: "agent_end" }, clock);
  new TranscriptView(pair).render(paired.items, paired.busy);
  check("two thoughts in one message are two lines, and so fold", headline(pair) === "Activity", headline(pair));
}

// ── one row, carrying what it folded ────────────────────────────────────────
console.log("\nONE ROW A TURN, SHOWING ACTIONS WITHOUT COUNTING NOTES");
{
  const container = new El();
  const view = new TranscriptView(container);
  const t = new Transcript();

  t.echoLocal("finish the evaluation");
  t.apply({ type: "agent_start" }, clock);
  for (const text of ["Updating original/V3 H counters", "Checking matched control results",
    "Comparing checkpoint metrics", "Checking explicit-loss validation plots",
    "Verifying independent metrics", "Preparing fresh force checks"]) think(t, text);
  ran(t, "c1", "python tools/count.py");
  ran(t, "c2", "python tools/compare.py");
  for (const text of ["Loading trajectory NPZ data", "Checking validation-unit correlations",
    "Computing path-fit metrics", "Verifying scheduler timestamps"]) think(t, text);
  ran(t, "c3", "python tools/report.py");
  t.apply({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "Finalised." }] } }, clock);
  t.apply({ type: "agent_end" }, clock);
  view.render(t.items, t.busy);

  const labels = (screen(container).match(/group-label">([^<]*)</g) ?? []).map((m) => m.slice(13, -1));
  // Ten notes and three commands share one activity row.
  check("the turn is one row", labels.join(" | ") === "Activity · 3 actions", labels.join(" | "));
  check("and it stands between the prompt and the answer",
    rows(container).join(" | ") === "user | group | assistant", rows(container).join(" | "));
  check("with the answer never folded", screen(container).includes("Finalised."));
  check("and its count stays on one line",
    !/group-summary">[^<]/.test(screen(container)), screen(container).match(/group-summary">([^<]*)</)?.[1] ?? "");

  view.expand(container.children[1].dataset.id);
  check("one tap brings back the thinking", screen(container).includes("Computing path-fit metrics"));
  check("and the commands with it", (screen(container).match(/tools\/(count|compare|report)\.py/g) ?? []).length >= 3);
}

// ── the shape the agent actually logs ────────────────────────────────────────
console.log("\nA THOUGHT AND THE CALL IT LEADS TO ARE ONE STEP");
{
  // Pi logs them as TWO messages: the thought, then the call. Reading the
  // fold off the message meant the thought never found its command, so every
  // step became a thought row plus a command row and the transcript turned back
  // into the list the fold exists to prevent.
  const separate = new El();
  const t = new Transcript();
  t.echoLocal("evaluate the models");
  t.apply({ type: "agent_start" }, clock);
  for (let i = 1; i <= 6; i++) {
    think(t, `Thought ${i}`);
    t.apply({ type: "message_end", message: { role: "assistant", content: [{ type: "toolCall", id: `s${i}`, name: "bash", arguments: { command: `run ${i}` } }] } }, clock);
    ran(t, `s${i}`, `run ${i}`);
  }
  t.apply({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "Evaluated." }] } }, clock);
  t.apply({ type: "agent_end" }, clock);
  new TranscriptView(separate).render(t.items, t.busy);
  const labels = (screen(separate).match(/group-label">([^<]*)</g) ?? []).map((m) => m.slice(13, -1));
  check("six thought-and-call pairs are one row, not twelve", labels.join(" | ") === "Activity · 6 actions", labels.join(" | "));
  check("and the rows are the prompt, the work, the answer", rows(separate).join(" | ") === "user | group | assistant", rows(separate).join(" | "));

  // The same six steps written the other way round — all the thinking first —
  // still separates, because there the pile is real.
  const batched = new El();
  const b = new Transcript();
  b.echoLocal("evaluate the models");
  b.apply({ type: "agent_start" }, clock);
  for (let i = 1; i <= 6; i++) think(b, `Thought ${i}`);
  for (let i = 1; i <= 3; i++) ran(b, `b${i}`, `run ${i}`);
  b.apply({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "Evaluated." }] } }, clock);
  b.apply({ type: "agent_end" }, clock);
  new TranscriptView(batched).render(b.items, b.busy);
  const batchedLabels = (screen(batched).match(/group-label">([^<]*)</g) ?? []).map((m) => m.slice(13, -1));
  check("and so are six thoughts followed by three commands", batchedLabels.join(" | ") === "Activity · 3 actions", batchedLabels.join(" | "));
}

// ── the shape a real session actually logs ───────────────────────────────────
console.log("\nSEVERAL THINKING BLOCKS AND A CALL IN ONE MESSAGE ARE ONE STEP");
{
  // Taken from a live Pi log on the hub:
  //   message_end assistant [thinking+thinking+thinking+thinking+toolCall]
  //   tool_execution_start / update / end
  //   message_end toolResult [text]
  // A model reasoning towards one call emits the reasoning in several blocks
  // and the call itself in the same message. Counted as blocks, that read as
  // four thoughts and fired the pile rule, splitting a single step's reasoning
  // from its own command — two rows per turn, for every turn in the session.
  const container = new El();
  const t = new Transcript();
  t.echoLocal("run the evaluation");
  t.apply({ type: "agent_start" }, clock);
  [4, 1, 3, 1, 4].forEach((blocks, i) => {
    const content = [];
    for (let k = 0; k < blocks; k++) content.push({ type: "thinking", thinking: `Step ${i} thought ${k}\n\nreasoning body` });
    content.push({ type: "toolCall", id: `c${i}`, name: "bash", arguments: { command: `python step${i}.py` } });
    t.apply({ type: "message_end", message: { role: "assistant", content } }, clock);
    ran(t, `c${i}`, `python step${i}.py`);
    t.apply({ type: "message_end", message: { role: "toolResult", content: [{ type: "text", text: "ok" }] } }, clock);
  });
  t.apply({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "Done." }] } }, clock);
  t.apply({ type: "agent_end" }, clock);
  new TranscriptView(container).render(t.items, t.busy);

  const labels = (screen(container).match(/group-label">([^<]*)</g) ?? []).map((m) => m.slice(13, -1));
  check("five such turns are one row, not ten", labels.join(" | ") === "Activity · 5 actions", labels.join(" | "));
  check("and the transcript is prompt, work, answer", rows(container).join(" | ") === "user | group | assistant", rows(container).join(" | "));
  check("thirteen blocks of reasoning are folded, not on the page", !screen(container).includes("Step 0 thought 0"));
}

// ── thinking that rides along with the answer ────────────────────────────────
console.log("\nREASONING INSIDE AN ANSWER MESSAGE FOLDS TOO");
{
  // Also from the live log, and the one shape that escaped every fold in the
  // file: the model wrote its whole reasoning AND its answer as one message —
  //   message_end assistant [thinking x12 + text + omitted]
  // That message is an answer, and answers are never folded, so twelve dim
  // headlines stood above the reply no matter what the work rows did.
  const container = new El();
  const view = new TranscriptView(container);
  const t = new Transcript();
  const heads = ["Preparing frozen-baseline evaluation", "Preparing model manifests", "Computing the fitted curve",
    "Preparing matched comparison figures", "Refining NEB figure layout", "Checking H/N force metrics",
    "Comparing initial bias logs", "Checking profile audit", "Verifying cached dataset references",
    "Comparing exported energies", "Writing metrics script", "Preparing energy-shift settings"];
  t.echoLocal("finish the evaluation");
  t.apply({ type: "agent_start" }, clock);
  t.apply({ type: "message_end", message: { role: "assistant", content: [
    ...heads.map((head) => ({ type: "thinking", thinking: `${head}\n\nthe reasoning behind it` })),
    { type: "text", text: "The frozen-baseline evaluation is complete." },
  ] } }, clock);
  t.apply({ type: "agent_end" }, clock);
  view.render(t.items, t.busy);

  const bubble = screen(container);
  check("twelve headlines are one activity disclosure", headline(container) === "Activity");
  check("the collapsed group contains no note text", !bubble.includes(heads[0]));
  check("while the answer itself is never folded", bubble.includes("The frozen-baseline evaluation is complete."));
  check("the transcript is prompt, work and answer", rows(container).join(" | ") === "user | group | assistant", rows(container).join(" | "));
  view.expand(container.children[1].dataset.id);
  check("one tap exposes every note without another group", heads.every((head) => screen(container).includes(head)) && !screen(container).includes("thinking-run"));
  check("and the short bodies are already readable", (screen(container).match(/the reasoning behind it/g) ?? []).length === 12);

  // A single thought beside an answer keeps its line, as everywhere else.
  const lone = new El();
  const one = new Transcript();
  one.echoLocal("and this one");
  one.apply({ type: "agent_start" }, clock);
  one.apply({ type: "message_end", message: { role: "assistant", content: [
    { type: "thinking", thinking: "Checking the cached hashes once more" },
    { type: "text", text: "They match." },
  ] } }, clock);
  one.apply({ type: "agent_end" }, clock);
  new TranscriptView(lone).render(one.items, one.busy);
  check("a lone thought beside an answer still reads as itself",
    screen(lone).includes("Checking the cached hashes once more") && !screen(lone).includes("1 thought"));
}

console.log("\nDEFERRED RANGES DO NOT SPLIT THE ACTIVITY");
{
  const container = new El();
  const transcript = new Transcript();
  const requests = [];
  const view = new TranscriptView(container, new Set(), {
    onLoadSteps: item => { requests.push(item.from); transcript.setStepsLoading(item.from, item.through); },
  });
  transcript.echoLocal("review the saved run");
  transcript.applyHistoricalSteps({ type: "history_steps", sessionId: "test", from: 10, through: 19, count: 4 });
  think(transcript, "Checking saved outputs");
  transcript.applyHistoricalSteps({ type: "history_steps", sessionId: "test", from: 20, through: 29, count: 2 });
  transcript.apply({ type: "message_end", message: { role: "assistant", content: [
    { type: "thinking", thinking: "**Checking final hashes**\n\n**Reviewing the comparison**" },
    { type: "text", text: "The result is ready." },
  ] } }, clock);
  view.render(transcript.items);
  check("history and notes have one group before the answer", rows(container).join(" | ") === "user | group | assistant");
  check("all deferred actions count before details arrive", headline(container) === "Activity · 6 actions");
  check("nothing is fetched while collapsed", requests.length === 0);
  view.expand(container.children[1].dataset.id);
  check("opening fetches both ranges", requests.join(",") === "10,20");
  view.render(transcript.items);
  check("repainting does not duplicate pending requests", requests.length === 2);
  check("the adjacent notes show during loading", screen(container).includes("Checking final hashes"));
  const settle = (from, command) => {
    const id = transcript.resolveSteps(from, from + 9, [
      { type: "event", seq: from, event: { type: "tool_execution_start", toolCallId: "tool", toolName: "bash", args: { command } } },
      { type: "event", seq: from + 1, event: { type: "tool_execution_end", toolCallId: "tool", toolName: "bash", result: { content: [{ type: "text", text: command + " output" }] } } },
    ]);
    view.refreshSteps(id);
    view.render(transcript.items);
  };
  settle(20, "last command");
  settle(10, "first command");
  const html = screen(container);
  check("out-of-order responses keep the recorded sequence", html.indexOf("first command") < html.indexOf("Checking saved outputs") && html.indexOf("Checking saved outputs") < html.indexOf("last command") && html.indexOf("last command") < html.indexOf("Checking final hashes"));
  check("loaded ranges have no extra group controls", (html.match(/class="group-head"/g) ?? []).length === 1);
  check("bounded detail reads do not change the recorded action count", headline(container) === "Activity · 6 actions");
  check("a tool in the second range is still directly reachable", view.openRelatedTool({ id: "tool", from: 20, through: 29 }) && screen(container).includes("last command output"));
}

// ── a stop while the model is still writing a call ───────────────────────────
console.log("\nA STOPPED TURN LEAVES NOTHING RUNNING");
{
  const container = new El();
  const view = new TranscriptView(container);
  const t = new Transcript();

  t.echoLocal("move the results");
  t.apply({ type: "agent_start" }, clock);
  // Taken from a real stopped turn: the call is already in the message when Stop
  // lands, so it never runs — no tool_execution_* follows, only the end of the turn.
  const call = { type: "toolCall", id: "never-ran", name: "bash", arguments: { command: "mv results archive/" } };
  t.apply({ type: "message_update", message: { role: "assistant", content: [call] } }, clock);
  view.render(t.items, t.busy);
  check("while the turn runs, the call reads as running", headline(container) === "Running command", headline(container));

  t.apply({ type: "message_end", message: { role: "assistant", stopReason: "aborted", content: [call] } }, clock);
  t.apply({ type: "agent_end" }, clock);
  view.render(t.items, t.busy);
  check("after the stop nothing spins", !screen(container).includes('class="spinner"') && !t.items.some((item) => item.kind === "tool" && item.state === "running"), screen(container));
  check("and the row goes back to counting actions", headline(container) === "Activity · 1 action", headline(container));

  const group = container.children.find((el) => el.className.includes("item-group"));
  view.expand(group.dataset.id);
  view.render(t.items, t.busy);
  check("the call says it was stopped, not that it ran", screen(container).includes("Command stopped") && !screen(container).includes("Ran command"), screen(container));

  // The next prompt keeps the session busy; when it finally goes idle, the hub
  // saying so must not rewrite a call that never ran into one that did.
  t.syncActivity(false);
  view.render(t.items, t.busy);
  check("the session going idle leaves it stopped", screen(container).includes("Command stopped"));
}

// A replacement closes abandoned steps without pretending their tools succeeded.
{
  const t = new Transcript();
  t.apply({ type: "agent_start" }, clock);
  t.apply({ type: "tool_execution_start", toolCallId: "interrupted", toolName: "bash", args: { command: "long-task" } }, clock);
  t.apply({ type: "notice", level: "warn", interrupted: true, text: "Agent interrupted — restoring session" }, clock);
  check("interruption closes abandoned tool spinners", t.items.find(i => i.kind === "tool")?.state === "stopped");
  t.apply({ type: "wake_message", source: "recovery", text: "[automated recovery] Continue the unfinished request." }, clock);
  t.apply({ type: "agent_start" }, clock);
  const container = new El();
  const view = new TranscriptView(container);
  view.render(t.items, t.busy);
  check("reload remains visible while the next turn works", screen(container).includes("Agent interrupted"));
  check("recovery is not labelled as a watch", screen(container).includes("Automatic continuation") && !screen(container).includes("Resumed by watch"));
}

console.log(failures ? `\nRESULT: FAIL (${failures})` : "\nRESULT: PASS");
process.exit(failures ? 1 : 0);
