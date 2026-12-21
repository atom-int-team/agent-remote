// Reading codex's own history — cluster/codex-threads.py.
//
// Builds a fake ~/.codex/sessions tree and runs the real script against it by
// overriding HOME. No cluster, no codex, no model.
//
// Both bugs pinned here shipped and were caught by hand on site2, which is the
// argument for the file existing:
//
//   - `--limit 3` returned all 34 threads. The flag was parsed and then never
//     applied to --list, which is precisely the context blowup the projection
//     elsewhere exists to prevent.
//   - a hand-renamed `rollout-fixed.jsonl` was listed with threadId "fixed",
//     an id that resumes nothing. The rollout records its own id in
//     `session_meta`; the filename is a convenience, not the source of truth.
//
//   node test/codex-threads.mjs
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let failures = 0;
const check = (label, ok, detail = "") => {
  console.log(`  ${ok ? "ok  " : "FAIL"} ${label}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};

const SCRIPT = new URL("../cluster/codex-threads.py", import.meta.url).pathname;
const home = mkdtempSync(join(tmpdir(), "ma-codex-home-"));
const dir = join(home, ".codex", "sessions", "2026", "08", "19");
mkdirSync(dir, { recursive: true });

/** One rollout file: session_meta, a turn_context, then the turns. */
function rollout(fileName, { id, cwd, prompts, answers = [], work = [], age = 0, complete = false }) {
  const lines = [
    { timestamp: "2026-08-19T10:00:00.000Z", ordinal: 0, type: "session_meta", payload: { session_id: id, id, cwd, originator: "codex-tui" } },
    { timestamp: "2026-08-19T10:00:01.000Z", ordinal: 1, type: "turn_context", payload: { cwd } },
  ];
  let ordinal = 2;
  prompts.forEach((text, i) => {
    lines.push({ ordinal: ordinal++, type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text }] } });
    if (work[i]) {
      const callId = `call-${i}`;
      lines.push({ ordinal: ordinal++, type: "response_item", payload: { type: "message", role: "assistant", phase: "commentary", content: [{ type: "output_text", text: work[i].commentary }] } });
      lines.push({ ordinal: ordinal++, timestamp: "2026-08-19T10:00:10Z", type: "response_item", payload: { type: "custom_tool_call", call_id: callId, name: "shell" } });
      lines.push({ ordinal: ordinal++, timestamp: "2026-08-19T10:01:32Z", type: "response_item", payload: { type: "custom_tool_call_output", call_id: callId, output: work[i].output } });
    }
    if (answers[i]) {
      lines.push({ ordinal: ordinal++, type: "event_msg", payload: { type: "item_completed", item: { id: `i${i}`, type: "agent_message", text: answers[i] } } });
    }
  });
  // codex's own end-of-turn marker. The `codex_thread` watch fires on this and
  // on nothing else — watching the FILE would fire on every tool call instead.
  if (complete) {
    lines.push({ ordinal: ordinal++, type: "event_msg", payload: { type: "task_complete", last_agent_message: answers[answers.length - 1] ?? "" } });
  }
  const path = join(dir, fileName);
  writeFileSync(path, `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);
  // Ordering is by mtime, and files written in the same instant tie — so say
  // explicitly how old each one is rather than depending on write order.
  const when = new Date(Date.now() - age * 60_000);
  utimesSync(path, when, when);
  return path;
}

const UUID_A = "01a01453-f7f6-71d2-a7a1-c30f4cfff175";
const UUID_B = "01a01437-b3c1-79f3-bc2d-b3c6d22117df";
const UUID_RENAMED = "01a00000-0000-0000-0000-000000000000";
const LONG_PROMPT = "Check the VASP setup in here and compare the endpoint energies with the previous calculation.\n\n  Keep the full calculation name: diamond_NEB_convergence_ΔE_001.";

rollout(`rollout-2026-08-19T10-00-00-${UUID_A}.jsonl`, { id: UUID_A, cwd: "/beegfs/home/p/diamond", prompts: [LONG_PROMPT], answers: ["It looks consistent."], age: 1 });
rollout(`rollout-2026-08-19T09-00-00-${UUID_B}.jsonl`, { id: UUID_B, cwd: "/beegfs/home/p/nebs", prompts: ["prepare NEB calculation ".repeat(30)], age: 30 });
// Hand-renamed by a human. The name carries no id; the file still does.
rollout("rollout-fixed.jsonl", { id: UUID_RENAMED, cwd: "/beegfs/home/p", prompts: ["the renamed one"], age: 60 });
// One that actually finished, for --status.
const UUID_DONE = "01a02222-0000-0000-0000-000000000000";
rollout(`rollout-2026-08-19T11-00-00-${UUID_DONE}.jsonl`, {
  id: UUID_DONE,
  cwd: "/beegfs/home/p/done",
  prompts: ["run the fit"],
  answers: ["Fitted; RMSE 0.014."],
  complete: true,
  age: 0,
});
// Neither name nor content carries a usable id — nothing could resume it.
writeFileSync(join(dir, "rollout-broken.jsonl"), `${JSON.stringify({ ordinal: 0, type: "turn_context", payload: { cwd: "/x" } })}\n`);

const run = (...args) => JSON.parse(execFileSync("python3", [SCRIPT, ...args], { env: { ...process.env, HOME: home }, encoding: "utf8" }));

// ---- listing ---------------------------------------------------------------
console.log("\nLIST");
{
  const all = run("--list");
  check("every readable thread is listed", all.threads.length === 4, `${all.threads.length}`);
  check("newest first", all.threads[0].threadId === UUID_DONE, all.threads[0]?.threadId);
  check("with a name taken from the first user turn", all.threads[1].name.startsWith("Check the VASP setup"), all.threads[1]?.name);
  check("history names retain text beyond 60 characters and normalize whitespace", all.threads[1].name === LONG_PROMPT.replace(/\s+/g, " ").trim(), all.threads[1]?.name);
  const cappedName = all.threads.find((thread) => thread.threadId === UUID_B).name;
  check("very long history names stop at 160 characters", cappedName.length === 160 && cappedName.endsWith("…"));
  check("and the cwd it ran in", all.threads[1].cwd === "/beegfs/home/p/diamond", all.threads[1]?.cwd);

  const first = run("--list", "--limit", "2");
  check("--limit actually limits", first.threads.length === 2, `${first.threads.length}`);
  check("a full page carries an opaque next cursor", first.hasMore === true && typeof first.nextCursor === "string", JSON.stringify(first.nextCursor));
  const second = run("--list", "--limit", "2", "--cursor", first.nextCursor);
  check("the cursor returns only the next page", second.threads.length === all.threads.length - 2 && second.hasMore === false, `${second.threads.length}`);
  check("pages do not overlap", !second.threads.some((t) => first.threads.some((f) => f.threadId === t.threadId)));
  check("the client is not sent an expensive exact total", !("total" in first));
}

// ---- ids -------------------------------------------------------------------
console.log("\nTHREAD IDS");
{
  const all = run("--list");
  const ids = all.threads.map((t) => t.threadId);
  check("a hand-renamed file resolves via session_meta, not its name", ids.includes(UUID_RENAMED), ids.join(" "));
  check("and never yields a non-uuid id like \"fixed\"", !ids.some((i) => !/^[0-9a-f-]{36}$/i.test(i)), ids.join(" "));
  check("a file with no id anywhere is dropped, not offered", !ids.includes(""), `${ids.length} ids`);
}

// A new thread arriving after page one belongs above its cursor and therefore
// cannot duplicate or displace anything while the user presses Show more.
console.log("\nCURSOR STABILITY");
{
  const first = run("--list", "--limit", "2");
  const id = "01a09999-1111-2222-3333-444444444444";
  rollout(`rollout-2026-08-20T10-00-00-${id}.jsonl`, { id, cwd: "/new", prompts: ["new arrival"], age: 0 });
  const second = run("--list", "--limit", "2", "--cursor", first.nextCursor);
  check("a newly inserted newest thread is not injected into page two", !second.threads.some((t) => t.threadId === id));
  check("page two still does not repeat page one", !second.threads.some((t) => first.threads.some((f) => f.threadId === t.threadId)));
}

// ---- reading ---------------------------------------------------------------
console.log("\nREAD");
{
  const one = run("--read", UUID_A);
  check("reads a thread by its id", one.ok === true && one.threadId === UUID_A, one.error ?? "");
  const kinds = (one.entries ?? []).map((e) => e.kind);
  check("projects to user and assistant entries", kinds.includes("user") && kinds.includes("assistant"), kinds.join(","));
  const userText = (one.entries ?? []).find((e) => e.kind === "user")?.text ?? "";
  check("the user's words survive", userText.includes("Check the VASP setup"), userText.slice(0, 40));

  // The renamed file is reachable only through the content-derived id, which is
  // the fallback path the --read lookup gained alongside the listing fix.
  const renamed = run("--read", UUID_RENAMED);
  check("a thread whose filename carries no id is still readable", renamed.ok === true, renamed.error ?? "");

  const missing = run("--read", "01a09999-0000-0000-0000-000000000000");
  check("an unknown id is refused, not crashed on", missing.ok === false && /no codex thread/.test(missing.error), missing.error ?? "");
}

// ---- newest-first chunks ---------------------------------------------------
console.log("\nTAIL PAGING");
{
  const id = "01a08888-1111-2222-3333-444444444444";
  const path = rollout(`rollout-2026-08-18T10-00-00-${id}.jsonl`, {
    id,
    cwd: "/long",
    prompts: ["p0", "p1", "p2", "p3", "p4"],
    answers: ["a0", "a1", "a2", "a3", "a4"],
    work: [null, null, null, null, { commentary: "private progress", output: "private tool output" }],
    age: 200,
  });
  const newest = run("--read", id, "--tail", "--limit", "3");
  check("tail returns the newest bounded page in chronological order",
    newest.entries.length === 3 && newest.entries.map((e) => e.seq).join(",") === [...newest.entries].sort((a, b) => a.seq - b.seq).map((e) => e.seq).join(","));
  const summary = newest.entries.find((entry) => entry.kind === "steps");
  check("Codex commentary stays inline and only commands are counted", summary?.count === 1 && summary.commandCount === 1 && JSON.stringify(newest).includes("private progress") && !JSON.stringify(newest).includes("private tool output"), JSON.stringify(summary));
  check("the collapsed group preserves the recorded start and end", summary?.endedAt - summary?.ts === 82_000);
  const detail = run("--steps", id, "--from", String(summary.from), "--through", String(summary.through), "--limit", "20");
  check("only tool output needs the tapped range", detail.entries.every((entry) => entry.kind === "tool") && detail.entries.some((entry) => entry.text.includes("private tool output")), detail.entries.map((entry) => entry.kind).join(","));
  // A group too large for the budget keeps its newest rows, the same end the
  // hub keeps for its own step groups, so the UI can say one thing about both.
  const trimmed = run("--steps", id, "--from", String(summary.from), "--through", String(summary.through), "--limit", "1");
  check("an over-budget step range keeps its newest rows", trimmed.entries.length === 1 && trimmed.entries[0].text.includes("private tool output"), JSON.stringify(trimmed.entries));
  check("tail says older entries exist and where to continue", newest.hasOlder === true && typeof newest.olderCursor === "number");
  const older = run("--read", id, "--tail", "--limit", "3", "--before", String(newest.olderCursor), "--through", String(newest.through));
  check("Load earlier returns only ordinals before the current page", older.entries.every((e) => e.seq < newest.olderCursor));

  appendFileSync(path, `${JSON.stringify({ ordinal: 999, type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "arrived later" }] } })}\n`);
  const frozen = run("--read", id, "--tail", "--limit", "50", "--through", String(newest.through));
  check("a persisted snapshot boundary excludes later rollout appends", !frozen.entries.some((e) => e.text.includes("arrived later")));

  const inspected = run("--inspect", id);
  check("inspect returns resumable metadata and the current highest ordinal",
    inspected.thread.threadId === id && inspected.thread.cwd === "/long" && inspected.through === 999);
}

// ---- status ----------------------------------------------------------------
//
// What the hub's `codex_thread` watch asks, on a thread the user has NOT
// adopted — so their terminal keeps its TUI and its ownership of the
// conversation while the hub only reads the rollout.
console.log("\nSTATUS");
{
  const done = run("--status", UUID_DONE);
  check("a finished thread reports complete", done.state === "complete", done.state ?? done.error);
  check("with its final message, for the notification body", done.lastMessage === "Fitted; RMSE 0.014.", done.lastMessage);

  // The thing a generic `file` watch gets wrong: mtime says "it did something",
  // not "it finished", and would fire on every tool call.
  const working = run("--status", UUID_B);
  check("a thread mid-task does not", working.state === "working", working.state ?? working.error);

  const missing = run("--status", "01a09999-0000-0000-0000-000000000000");
  check("an unknown id is refused, not crashed on", missing.ok === false, missing.error ?? "");
}

console.log(`\nRESULT: ${failures === 0 ? "PASS" : `${failures} FAILURE(S)`}\n`);
process.exit(failures === 0 ? 0 : 1);
