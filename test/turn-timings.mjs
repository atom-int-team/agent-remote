// What the latency decomposition promises, and the three ways it could lie.
//
// The point of turn-timings.ts is to replace arguments-from-reading-the-code
// with a measurement, so the measurement itself has to be trustworthy. The
// failure modes that would make it worse than nothing:
//
//   - reporting a stage that was never reached as 0, which reads as "instant"
//     when it means "never happened". A turn that dies during `send` must show
//     no `start`, not a fast one.
//   - letting a repeated mark move a boundary. `first` fires on whichever
//     content event arrives first and every one after is still the same moment;
//     if the last one won instead, `first` would drift into `tail`.
//   - losing a turn that a second prompt interrupted. Steering is normal on a
//     phone, and the steer's own latency is the interesting one — but the turn
//     it displaced must still be accounted for, not silently dropped.
//
//   node test/turn-timings.mjs
import { TurnTimings, formatTurn, humanMs, VISIBLE_EVENTS } from "../packages/hub/dist/turn-timings.js";

let failures = 0;
const check = (label, ok, detail = "") => {
  console.log(`  ${ok ? "ok  " : "FAIL"} ${label}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const collect = () => {
  const lines = [];
  return { lines, log: (m) => lines.push(m) };
};

console.log("turn-timings");

// ── a whole turn ─────────────────────────────────────────────────────────────
{
  const { lines, log } = collect();
  const t = new TurnTimings(log);
  t.begin("session-aaaaaaaa", "lab", "codex");
  await sleep(20);
  t.mark("session-aaaaaaaa", "open");
  t.mark("session-aaaaaaaa", "send");
  await sleep(20);
  t.mark("session-aaaaaaaa", "start");
  t.mark("session-aaaaaaaa", "first");
  t.mark("session-aaaaaaaa", "tail");
  t.finish("session-aaaaaaaa", "done");

  const [r] = t.recent();
  check("a finished turn is recorded", r !== undefined);
  check("every stage reached is present", ["open", "send", "start", "first", "tail"].every((s) => r.stages[s] !== undefined));
  check("stages sum to no more than the total", Object.values(r.stages).reduce((a, b) => a + b, 0) <= r.totalMs);
  check("the slow stage is the one that was slow", r.stages.open >= 15 && r.stages.send < 15, `open=${r.stages.open} send=${r.stages.send}`);
  check("one log line per turn", lines.length === 1, JSON.stringify(lines));
  check("the line names the session and the host", lines[0].includes("session-") && lines[0].includes("lab/codex"), lines[0]);
  check("nothing is left in flight", !t.has("session-aaaaaaaa"));
}

// ── a stage never reached is absent, not zero ────────────────────────────────
{
  const { lines, log } = collect();
  const t = new TurnTimings(log);
  t.begin("session-bbbbbbbb", "lab");
  t.mark("session-bbbbbbbb", "open");
  t.finish("session-bbbbbbbb", "failed", "send: the runner link is down");

  const [r] = t.recent();
  check("an unreached stage is absent", r.stages.start === undefined && r.stages.first === undefined);
  check("the outcome survives", r.outcome === "failed" && r.detail.includes("runner link"));
  check("a failure says so in the line", lines[0].includes("failed"), lines[0]);
  check("the line does not invent stages", !lines[0].includes("first "), lines[0]);
}

// ── marks are first-wins ────────────────────────────────────────────────────
{
  const t = new TurnTimings(() => {});
  t.begin("session-cccccccc", "lab");
  t.mark("session-cccccccc", "first");
  const early = t.recent;
  await sleep(25);
  t.mark("session-cccccccc", "first"); // a second content event
  t.mark("session-cccccccc", "tail");
  t.finish("session-cccccccc", "done");

  const [r] = t.recent();
  check("a repeated mark does not move the boundary", r.stages.first < 15, `first=${r.stages.first}`);
  check("the time still lands somewhere", r.stages.tail >= 20, `tail=${r.stages.tail}`);
  void early;
}

// ── steering closes the displaced turn ──────────────────────────────────────
{
  const { lines, log } = collect();
  const t = new TurnTimings(log);
  t.begin("session-dddddddd", "lab");
  t.mark("session-dddddddd", "open");
  t.begin("session-dddddddd", "lab"); // the user types again mid-answer
  t.mark("session-dddddddd", "open");
  t.finish("session-dddddddd", "done");

  const records = t.recent();
  check("both turns are accounted for", records.length === 2, `got ${records.length}`);
  check("the displaced one is marked steered", records.some((r) => r.outcome === "steered"));
  check("the steer is timed from the steer", records[0].outcome === "done");
  check("two lines, not one", lines.length === 2);
}

// ── marks for a turn nobody started are ignored ──────────────────────────────
{
  const { lines, log } = collect();
  const t = new TurnTimings(log);
  t.mark("session-eeeeeeee", "first");
  t.finish("session-eeeeeeee", "done");
  check("an unknown session logs nothing", lines.length === 0, JSON.stringify(lines));
  check("and records nothing", t.recent().length === 0);
}

// ── the shared contract with the phone ──────────────────────────────────────
{
  check("the hub's own prompt echo is not a first token", !VISIBLE_EVENTS.has("user_message"));
  check("lifecycle events are not first tokens", !VISIBLE_EVENTS.has("agent_start") && !VISIBLE_EVENTS.has("agent_end"));
  check("what codex actually emits counts", VISIBLE_EVENTS.has("message_start") && VISIBLE_EVENTS.has("message_end"));
  check("streamed prose would count", VISIBLE_EVENTS.has("message_update"));
}

// ── formatting stays on one line ────────────────────────────────────────────
{
  check("sub-second is milliseconds", humanMs(840) === "840ms", humanMs(840));
  check("seconds get one decimal", humanMs(11_900) === "11.9s", humanMs(11_900));
  check("minutes are readable", humanMs(185_000) === "3m5s", humanMs(185_000));
  const line = formatTurn({
    sessionId: "abcdef01-2345",
    host: "lab",
    agent: "codex",
    startedAt: Date.now(),
    stages: { open: 0, send: 84, start: 213, first: 11_900, tail: 180 },
    totalMs: 12_377,
    outcome: "done",
  });
  check("the whole turn fits on one line", !line.includes("\n") && line.length < 140, `${line.length}: ${line}`);
  check("it leads with the total", line.includes("12.4s"), line);
}

console.log(failures ? `\n${failures} check(s) failed` : "\nall checks passed");
process.exit(failures ? 1 : 0);
