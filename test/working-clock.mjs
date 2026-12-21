// The working card has to prove the session is alive.
//
// "working" on its own is the same sentence a dead socket writes: the agent is
// silent inside a two-minute tool call, and a phone that lost the hub looks
// exactly like one that is waiting patiently. The fix is motion plus a number
// that climbs — a spinner the CSS turns, and an elapsed clock ticking once a
// second — so the answer to "is it still going?" is on screen without a reload.
//
// What is actually load-bearing, and therefore tested here:
//   - the clock counts from when the work STARTED, on the hub's stamp, so a
//     reconnect that replays a three-minute-old turn does not restart at zero
//   - the node signature carries the clock, or the once-a-second repaint the
//     tick asks for would be skipped as "nothing changed"
//   - and it carries it only while running, or every finished card in a long
//     transcript would redraw once a second forever
//   - hasLiveWork stops the tick the moment the turn ends
//   - exactly ONE thing on screen says the turn is running
//
//   node test/working-clock.mjs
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
  constructor() {
    this.children = [];
    this.dataset = {};
    this.className = "";
    this._html = "";
    /** How many times this element was REBUILT. A clock tick must not. */
    this.paints = 0;
    this.parentNode = null;
  }
  get innerHTML() {
    return this._html;
  }
  set innerHTML(value) {
    this._html = value;
    this.paints++;
  }
  /**
   * Only what the view actually asks for: the clock spans, which it updates by
   * key. Writing through `textContent` rewrites the span inside this element's
   * HTML, so the test's own innerHTML assertions see exactly what a browser
   * would — and the in-place update path is the one under test, not a stub.
   */
  querySelectorAll(selector) {
    if (selector === ".tool-body") return [];
    if (selector !== ".elapsed") throw new Error(`mock: unexpected selector ${selector}`);
    const found = [];
    const pattern = /<span class="elapsed" data-clock="([^"]*)">([^<]*)<\/span>/g;
    for (let m = pattern.exec(this._html); m; m = pattern.exec(this._html)) {
      const [whole, key] = m;
      let current = m[2];
      const span = { dataset: { clock: key } };
      Object.defineProperty(span, "textContent", {
        get: () => current,
        set: (value) => {
          // Deliberately the backing field: this is not a rebuild.
          this._html = this._html.replace(whole, whole.replace(`>${current}<`, `>${value}<`));
          current = value;
        },
      });
      found.push(span);
    }
    return found;
  }
  get firstChild() {
    return this.children[0] ?? null;
  }
  get nextSibling() {
    const p = this.parentNode;
    if (!p) return null;
    return p.children[p.children.indexOf(this) + 1] ?? null;
  }
  appendChild(child) {
    return this.insertBefore(child, null);
  }
  insertBefore(child, ref) {
    if (child.parentNode) child.parentNode.children.splice(child.parentNode.children.indexOf(child), 1);
    child.parentNode = this;
    if (ref === null || ref === undefined) {
      this.children.push(child);
      return child;
    }
    const at = this.children.indexOf(ref);
    if (at < 0) throw new Error("NotFoundError: ref is not a child of this node");
    this.children.splice(at, 0, child);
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

// A clock the test owns, so "one second later" is a fact rather than a sleep.
const realNow = Date.now.bind(Date);
let clock = realNow();
Date.now = () => clock;

const dir = mkdtempSync(join(tmpdir(), "ma-clock-"));
const viewOut = join(dir, "view.mjs");
const transcriptOut = join(dir, "transcript.mjs");
await Promise.all([
  build({ entryPoints: ["packages/client/src/render/view.ts"], outfile: viewOut, format: "esm", bundle: true, logLevel: "silent" }),
  build({ entryPoints: ["packages/client/src/render/transcript.ts"], outfile: transcriptOut, format: "esm", bundle: true, logLevel: "silent" }),
]);
const { TranscriptView, hasLiveWork } = await import(viewOut);
const { Transcript } = await import(transcriptOut);

const screen = (container) => container.children.map((el) => el.innerHTML).join("\n");

// ── the clock moves while the agent works ────────────────────────────────────
console.log("\nA TURN IN FLIGHT");
{
  const container = new El();
  const view = new TranscriptView(container);
  const t = new Transcript();

  t.echoLocal("run the build");
  t.apply({ type: "agent_start" }, clock);
  view.render(t.items, t.busy);
  check("the working row is on screen", /group-label">Thinking</.test(screen(container)));
  check("the word itself carries the animation", screen(container).includes("data-sweep") && !screen(container).includes('class="spinner"'));
  check("and the clock starts at zero", screen(container).includes("(0 s)"));

  clock += 1000;
  view.render(t.items, t.busy);
  check("one second later it says 1 s", screen(container).includes("(1 s)"));

  clock += 1000;
  view.render(t.items, t.busy);
  check("then 2 s", screen(container).includes("(2 s)"));

  // The complaint this exists to prevent, in the user's words: the spinner
  // "looks rigid, like it starts again every second". It did. The clock was
  // part of the card's signature, so every tick rebuilt the card's HTML — and
  // a CSS animation on a freshly built element starts from the beginning, so
  // the ring snapped back to twelve o'clock once a second instead of turning.
  // The seconds move; nothing else may.
  const paintsBefore = container.children.map((el) => el.paints);
  clock += 1000;
  view.render(t.items, t.busy);
  check("a tick writes the seconds in place", screen(container).includes("(3 s)"));
  check(
    "and keeps the thinking highlight moving without rebuilding the card",
    container.children.every((el, i) => el.paints === paintsBefore[i]),
    `paints ${JSON.stringify(container.children.map((el) => el.paints))} was ${JSON.stringify(paintsBefore)}`,
  );
  // Repaints still happen for real changes — streaming output, a new step —
  // and the spinner has to survive those too. A negative delay hands the new
  // element the phase the old one had reached.
  check("the thinking highlight carries a phase offset across repaints",
    /data-sweep style="[^"]*--phase:-\d+ms/.test(screen(container)));

  // The tick is once a second; a paint that lands between ticks must not
  // rewrite the card, or an expanded tool body would fight the user's scroll.
  const before = container.children.map((el) => el.innerHTML);
  clock += 200;
  view.render(t.items, t.busy);
  check(
    "a redraw within the same second changes nothing",
    container.children.every((el, i) => el.innerHTML === before[i]),
  );

  // A tool call is where the minutes go, so it carries its own clock — its
  // own, not the turn's: how long THIS grep has been running is the number
  // that tells the user whether to keep waiting.
  clock -= 200;
  t.apply({ type: "tool_execution_start", toolCallId: "c1", toolName: "bash", args: { command: "npm run build" } }, clock);
  clock += 4000;
  view.render(t.items, t.busy);
  view.expand("gc1");
  check("the command label carries the highlight", /class="group-copy" data-sweep[^>]*><span class="group-label">Running command</.test(screen(container)));
  check("a running tool shows its own elapsed time", screen(container).includes(">4 s<"), screen(container).match(/elapsed"[^>]*>([^<]*)</)?.[1]);

  // A second step folds the pair into the working card, which counts the turn
  // — 3 s before the first tool, 4 s inside it, 1 s since.
  t.apply({ type: "tool_execution_end", toolCallId: "c1", toolName: "bash", result: { content: [{ type: "text", text: "built" }] } }, clock);
  clock += 1000;
  t.apply({ type: "tool_execution_start", toolCallId: "c2", toolName: "grep", args: { pattern: "TODO" } }, clock);
  view.render(t.items, t.busy);
  check("and the working card counts the whole turn", screen(container).includes("(8 s)"), screen(container).match(/elapsed"[^>]*>\(([^)]*)\)</)?.[1]);
  check("the expanded running tool also highlights its label", /class="tool-copy" data-sweep[^>]*><span class="tool-name">Searching files</.test(screen(container)));

  t.apply({ type: "tool_execution_end", toolCallId: "c2", toolName: "grep", result: { content: [{ type: "text", text: "none" }] } }, clock);
  t.apply({ type: "message_start", message: { role: "assistant", content: [] } }, clock);
  t.apply({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "Done." }] } }, clock);
  t.apply({ type: "agent_end" }, clock);
  clock += 1000;
  view.render(t.items, t.busy);
  const finished = screen(container);
  check("when the turn ends the live indicators go with it", !finished.includes('class="spinner"') && !finished.includes('class="group-copy" data-sweep'));
  check("and no clock is left running on a finished card", !finished.includes("elapsed"));
}

// ── longer waits stay readable ───────────────────────────────────────────────
console.log("\nA LONG TURN");
{
  const container = new El();
  const view = new TranscriptView(container);
  const t = new Transcript();
  t.apply({ type: "agent_start" }, clock);
  clock += 95_000;
  view.render(t.items, t.busy);
  check("past a minute it reads as m:ss", screen(container).includes("(1:35)"), screen(container).match(/\(([^)]*)\)/)?.[1]);
  clock += 3600_000;
  view.render(t.items, t.busy);
  check("and past an hour as h:mm:ss", screen(container).includes("(1:01:35)"));
}

// ── a reconnect replays a turn that is already old ───────────────────────────
console.log("\nREPLAY AFTER A RECONNECT");
{
  const container = new El();
  const view = new TranscriptView(container);
  const t = new Transcript();
  // The phone was in a tunnel; the hub logged this three minutes ago and is
  // only now handing it over. Dating it from arrival would say the turn just
  // began, which is the one thing the user must not be told.
  t.apply({ type: "agent_start" }, clock - 180_000);
  t.apply({ type: "tool_execution_start", toolCallId: "c9", toolName: "bash", args: {} }, clock - 180_000);
  view.render(t.items, t.busy);
  // A lone tool call is not folded into a group — it is already the whole
  // story — so the three minutes show on the tool card itself.
  check("the clock dates from the hub's stamp, not from arrival", screen(container).includes("(3:00)"), screen(container).match(/elapsed"[^>]*>([^<]*)</)?.[1]);

  // Two clocks are involved and phones drift. A stamp that cannot have come
  // from this clock is discarded rather than rendered as nonsense.
  const skewed = new Transcript();
  skewed.apply({ type: "agent_start" }, clock + 600_000);
  const c2 = new El();
  new TranscriptView(c2).render(skewed.items);
  check("a stamp from the future falls back to now", screen(c2).includes("(0 s)"), screen(c2).match(/\(([^)]*)\)/)?.[1]);
}

// ── the clock survives the hand-offs inside a turn ───────────────────────────
console.log("\nONE TURN, ONE CLOCK");
{
  const container = new El();
  const view = new TranscriptView(container);
  const t = new Transcript();
  const seen = [];
  const read = () => {
    view.render(t.items, t.busy);
    const found = screen(container).match(/elapsed"[^>]*>\(?([^)<]*)\)?</);
    if (found) seen.push(found[1]);
  };

  // Every step below replaces the card that was showing the clock a moment
  // ago: the placeholder gives way to a message, the message to a tool. A
  // clock anchored to the card would read 0 s, 0 s, 0 s through all of it.
  t.echoLocal("build it");
  t.apply({ type: "agent_start" }, clock);
  read();
  clock += 2000;
  t.apply({ type: "message_start", message: { role: "assistant", content: [] } }, clock);
  read();
  clock += 3000;
  t.apply({ type: "message_update", message: { role: "assistant", content: [{ type: "thinking", thinking: "checking the makefile" }] } }, clock);
  read();
  clock += 5000;
  t.apply({ type: "tool_execution_start", toolCallId: "b1", toolName: "bash", args: { command: "make" } }, clock);
  read();

  check("the clock keeps counting across every hand-off", seen.join(" → ") === "0 s → 2 s → 5 s → 10 s", seen.join(" → "));
}

// ── the tick knows when to stop ──────────────────────────────────────────────
console.log("\nWHEN TO TICK AT ALL");
{
  const t = new Transcript();
  check("an empty transcript needs no tick", !hasLiveWork(t.items));
  t.apply({ type: "agent_start" }, clock);
  check("a started turn does", hasLiveWork(t.items));
  t.apply({ type: "message_start", message: { role: "assistant", content: [] } }, clock);
  t.apply({ type: "tool_execution_start", toolCallId: "z", toolName: "bash", args: {} }, clock);
  t.apply({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "hi" }] } }, clock);
  check("a tool still running keeps it alive", hasLiveWork(t.items));
  t.apply({ type: "tool_execution_end", toolCallId: "z", toolName: "bash", result: {} }, clock);
  t.apply({ type: "agent_end" }, clock);
  check("and the finished turn stops it", !hasLiveWork(t.items));
}

// ── one turn, one spinner ────────────────────────────────────────────────────
console.log("\nONE TURN SAYS ITSELF ONCE");
{
  // A live assistant row carries its own spinner and clock, because a thinking
  // block renders bare — no bubble — and would otherwise read as finished. The
  // moment the model calls a tool, the group beside it says the same thing and
  // says it better, naming the step in flight. Both drew, so the screen held
  // two turning rings and two copies of the same elapsed time on adjacent
  // lines: the answer, then a bare circle and "(18 s)", then "Working… (18 s)
  // Running command". Two circles for one turn.
  const container = new El();
  const view = new TranscriptView(container);
  const t = new Transcript();
  const spinners = () => screen(container).split('class="spinner"').length - 1;
  const clocks = () => (screen(container).match(/class="elapsed"/g) ?? []).length;

  t.echoLocal("archive the run and restart it");
  t.apply({ type: "agent_start" }, clock);
  clock += 2000;
  // Mid-answer: thinking the user can read, prose the user can read, and no
  // message_end — the model has more to say after the tool it is about to run.
  t.apply({ type: "message_update", message: { role: "assistant", content: [
    { type: "thinking", thinking: "Planning safe job resubmission with archive" },
    { type: "text", text: "I'll preserve the partial run as an archive, then restart from scratch." },
  ] } }, clock);
  view.render(t.items, t.busy);
  check("thinking alone still narrates itself", spinners() === 1 && clocks() === 1, `${spinners()} spinner(s), ${clocks()} clock(s)`);
  check("and the prose is on screen, not folded into a group", screen(container).includes("preserve the partial run"));

  clock += 16_000;
  t.apply({ type: "tool_execution_start", toolCallId: "r1", toolName: "bash", args: { command: "sbatch restart.sh" } }, clock);
  view.render(t.items, t.busy);
  check("the running step owns the live indicator", spinners() === 0 && screen(container).includes('class="group-copy" data-sweep'));
  check("and ONE elapsed clock", clocks() === 1, `${clocks()} clock(s)`);
  check("the one that survives is the group's, whose label IS the step in flight",
    /group-label">Running command</.test(screen(container)), screen(container).match(/group-label">([^<]*)</)?.[1]);
  check("the model's own words are still on screen", screen(container).includes("preserve the partial run") && screen(container).includes("Planning safe job resubmission"));
  check("the clock still counts the whole turn", screen(container).includes("(18 s)"), screen(container).match(/elapsed"[^>]*>\(([^)]*)\)</)?.[1]);

  // Handing the spinner back is a change the row has to repaint for: the
  // decision comes from its NEIGHBOURS, so nothing about the row itself moved.
  clock += 1000;
  t.apply({ type: "tool_execution_end", toolCallId: "r1", toolName: "bash", result: { content: [{ type: "text", text: "Submitted 1234" }] } }, clock);
  view.render(t.items, t.busy);
  check("when the step ends the live row takes its marker back", spinners() === 1 && clocks() === 1, `${spinners()} spinner(s), ${clocks()} clock(s)`);
  check("and it is the assistant row, the only thing still running",
    /group-label">Activity for 1s · 1 action</.test(screen(container)), screen(container).match(/group-label">([^<]*)</)?.[1]);

  t.apply({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "Restarted." }] } }, clock);
  t.apply({ type: "agent_end" }, clock);
  view.render(t.items, t.busy);
  check("and the finished turn leaves neither behind", spinners() === 0 && clocks() === 0, `${spinners()} spinner(s), ${clocks()} clock(s)`);
}

console.log("\nREADING EARLIER REPLIES DURING A LIVE TURN");
{
  const container = new El();
  const view = new TranscriptView(container);
  const t = new Transcript();
  for (const content of [
    [{ type: "text", text: "First answer" }],
    [{ type: "thinking", thinking: "Checking the total" }, { type: "text", text: "Second answer" }],
  ]) {
    t.apply({ type: "message_end", message: { role: "assistant", content } }, clock);
  }
  view.render(t.items, t.busy);
  const earlier = [...container.children];
  const paints = earlier.map(row => row.paints);
  view.render(t.items, t.busy);
  check("split thinking and text retain their DOM on an unrelated paint",
    earlier.every((row, i) => row.paints === paints[i]));
  t.echoLocal("check again");
  t.apply({ type: "agent_start" }, clock);
  view.render(t.items, t.busy);
  check("starting a new turn preserves every earlier reply's DOM",
    earlier.every((row, i) => row.paints === paints[i]));
}

Date.now = realNow;
console.log(`\nRESULT: ${failures ? `FAIL (${failures})` : "PASS"}`);
process.exit(failures ? 1 : 0);
