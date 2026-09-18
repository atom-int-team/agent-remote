// The hub must not forget where it was reading from.
//
// The bug, exactly as it reached the user: they opened a session on their phone
// and the transcript showed six answers they had already read, one after
// another, with no questions between them. It looked like a client rendering
// fault. It was not — the duplicates were really in the hub's log, with fresh
// sequence numbers, and no client-side cursor can tell a re-logged answer from
// a new one.
//
// The chain: the hub restarts (a deploy). SessionLog recovers its own seq from
// disk — there is a comment in its constructor about exactly why — but the
// RUNNER cursor was rebuilt as 0. On reconnect the hub asked the runner for
// "everything after 0", the runner dutifully replayed the whole live child's
// buffer, and the hub logged all of it again. Every phone then drew the
// conversation twice. Restart the hub again and it drew three times.
//
// The two halves of the fix, tested here:
//   - the cursor is written beside the entry it produced, so a restarted hub
//     recovers it from the log the same way it recovers its own seq
//   - what to ask a child for on open is one pure decision, including the case
//     where the cursor is unknowable because the log predates it
//
//   node test/runner-cursor.mjs
import { build } from "esbuild";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let failures = 0;
const check = (label, ok, detail = "") => {
  console.log(`  ${ok ? "ok  " : "FAIL"} ${label}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};

const out = mkdtempSync(join(tmpdir(), "ma-cursor-"));
const logOut = join(out, "session-log.mjs");
const registryOut = join(out, "registry.mjs");
await Promise.all([
  build({ entryPoints: ["packages/hub/src/session-log.ts"], outfile: logOut, format: "esm", bundle: true, platform: "node", logLevel: "silent" }),
  build({ entryPoints: ["packages/hub/src/session-registry.ts"], outfile: registryOut, format: "esm", bundle: true, platform: "node", logLevel: "silent" }),
]);
const { SessionLog } = await import(logOut);
const { runnerCursorOnOpen } = await import(registryOut);

const dir = mkdtempSync(join(tmpdir(), "ma-sessions-"));
const meta = (id) => ({ sessionId: id, host: "lab", cwd: "~/", createdAt: Date.now() });

// ── the Recents clock survives a restart ────────────────────────────────────
console.log("\nTHE RECENTS CLOCK SURVIVES A HUB RESTART");
{
  const id = "00000000-0000-0000-0000-000000000000";
  const path = join(dir, `${id}.jsonl`);
  const eventAt = Date.now() - 3 * 60 * 60 * 1000;
  writeFileSync(path, [
    JSON.stringify({ type: "event", sessionId: id, seq: 1, rseq: 1, ts: eventAt, event: { type: "user_message", text: "old work" } }),
    JSON.stringify({ type: "status", sessionId: id, seq: 2, ts: eventAt + 1000, state: "reconnecting", detail: "old reconnect" }),
    "",
  ].join("\n"));

  const restored = new SessionLog(dir, { ...meta(id), createdAt: eventAt - 1000 });
  check("restore uses the latest persisted event time", restored.summary().lastActivity === eventAt, String(restored.summary().lastActivity));
  restored.append({ type: "status", sessionId: id, state: "running", detail: "hub restarted" });
  check("a fresh reconnect status does not become activity", restored.summary().lastActivity === eventAt, String(restored.summary().lastActivity));

  const restartedAgain = new SessionLog(dir, { ...meta(id), createdAt: eventAt - 1000 });
  check("the event time survives another restart after status churn", restartedAgain.summary().lastActivity === eventAt, String(restartedAgain.summary().lastActivity));
  const next = restartedAgain.append({ type: "event", sessionId: id, rseq: 2, event: { type: "agent_end" } });
  check("a real new event advances the clock", restartedAgain.summary().lastActivity === next.ts && next.ts > eventAt, String(next.ts));
}

// ── and so does the hold decision that reads the same clock ─────────────────
//
// `lastEvent` is not only a display field: `SessionRegistry.hostActivity` feeds
// it to `allocationInUse`. While it was `Date.now()` at construction, every hub
// deploy told the supervisor that every restored session had just spoken — so a
// node held for a conversation abandoned on Friday was renewed by a Monday
// restart, which is the exact cost test/idle-allocation.mjs exists to stop.
console.log("\nA RESTART DOES NOT LAUNDER IDLENESS INTO ACTIVITY");
{
  const { allocationInUse } = await import(registryOut);
  const id = "00000000-0000-0000-0000-00000000000a";
  const GRACE = 30 * 60 * 1000;
  const staleAt = Date.now() - 14 * 60 * 60 * 1000;
  writeFileSync(join(dir, `${id}.jsonl`), `${JSON.stringify({ type: "event", sessionId: id, seq: 1, rseq: 1, ts: staleAt, event: { type: "user_message", text: "last friday" } })}\n`);

  const restored = new SessionLog(dir, { ...meta(id), createdAt: staleAt - 1000 });
  check("the restored session reports when it really last spoke", restored.lastEvent === staleAt, String(restored.lastEvent));
  check("so the deploy does not renew a node nobody is using",
    allocationInUse({ liveSessions: 1, busySessions: 0, lastActivity: restored.lastEvent }, GRACE) === false);

  // The same session after a reconnect status, which is all a deploy writes.
  restored.append({ type: "status", sessionId: id, state: "reconnecting", detail: "hub restarted" });
  check("and reconnecting it does not either", restored.lastEvent === staleAt, String(restored.lastEvent));

  const fresh = new SessionLog(dir, { sessionId: "00000000-0000-0000-0000-00000000000b", host: "lab", cwd: "~/", createdAt: Date.now() });
  fresh.append({ type: "event", sessionId: fresh.meta.sessionId, rseq: 1, event: { type: "user_message", text: "now" } });
  check("a host someone is actually using is still held",
    allocationInUse({ liveSessions: 1, busySessions: 0, lastActivity: fresh.lastEvent }, GRACE) === true);
}

// ── the cursor survives a restart ────────────────────────────────────────────
console.log("\nTHE CURSOR SURVIVES A HUB RESTART");
{
  const id = "11111111-1111-1111-1111-111111111111";
  const log = new SessionLog(dir, meta(id));
  log.append({ type: "status", sessionId: id, state: "running", detail: "agent started" });
  // Four agent lines, as the registry logs them: the runner's seq beside the
  // entry it produced.
  for (let rseq = 1; rseq <= 4; rseq++) {
    log.runnerSeq = rseq;
    log.append({ type: "event", sessionId: id, rseq, event: { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "Pong!" }] } } });
  }
  check("the live cursor tracks the runner", log.runnerSeq === 4, String(log.runnerSeq));

  // The hub restarts: same file, brand-new object, nothing carried in memory.
  const restarted = new SessionLog(dir, meta(id));
  check("its own seq comes back (it always did)", restarted.seq === 5, String(restarted.seq));
  check("and now the runner cursor does too", restarted.runnerSeq === 4, String(restarted.runnerSeq));
  check("which it knows to be a real cursor", restarted.runnerSeqKnown === true);

  // The bug, stated as the arithmetic that caused it: asking from 0 replays
  // every line the child ever produced.
  check(
    "so the reattach asks for the gap, not for the whole conversation",
    runnerCursorOnOpen({ runnerSeq: restarted.runnerSeq, known: restarted.runnerSeqKnown }, { resumed: true, childSeq: 9 }).attachSince === 4,
  );
}

// ── a log from before the cursor existed ─────────────────────────────────────
console.log("\nA LOG WRITTEN BEFORE THE CURSOR WAS RECORDED");
{
  const id = "22222222-2222-2222-2222-222222222222";
  const path = join(dir, `${id}.jsonl`);
  // Exactly what the old hub wrote: events, no rseq anywhere.
  writeFileSync(path, [
    JSON.stringify({ type: "status", sessionId: id, seq: 1, state: "running" }),
    JSON.stringify({ type: "event", sessionId: id, seq: 2, event: { type: "agent_start" } }),
    JSON.stringify({ type: "event", sessionId: id, seq: 3, event: { type: "agent_end" } }),
    "",
  ].join("\n"));

  const log = new SessionLog(dir, meta(id));
  check("the hub seq still recovers", log.seq === 3, String(log.seq));
  check("but the runner cursor is admitted to be unknown", log.runnerSeqKnown === false);

  const decision = runnerCursorOnOpen({ runnerSeq: log.runnerSeq, known: log.runnerSeqKnown }, { resumed: true, childSeq: 120 });
  check("so it asks for NO backlog rather than replaying 120 lines", decision.attachSince === undefined);
  check("and adopts the child's position instead", decision.runnerSeq === 120 && decision.adopted === true, String(decision.runnerSeq));
}

// ── an empty log really is at zero ───────────────────────────────────────────
console.log("\nA SESSION WITH NO PAST");
{
  const id = "33333333-3333-3333-3333-333333333333";
  const log = new SessionLog(dir, meta(id));
  check("a fresh log is a known zero", log.runnerSeq === 0 && log.runnerSeqKnown === true);
  const decision = runnerCursorOnOpen({ runnerSeq: 0, known: true }, { resumed: true, childSeq: 7 });
  check("and a child that ran ahead of it is fully replayed, correctly", decision.attachSince === 0, String(decision.attachSince));
}

// ── the decision table ───────────────────────────────────────────────────────
console.log("\nWHAT TO ASK A CHILD FOR");
{
  const fresh = runnerCursorOnOpen({ runnerSeq: 300, known: true }, { resumed: false, childSeq: 0 });
  check("a NEW child resets the cursor — its numbering starts over", fresh.runnerSeq === 0, String(fresh.runnerSeq));
  check("and there is nothing to ask it for", fresh.attachSince === undefined);

  const caughtUp = runnerCursorOnOpen({ runnerSeq: 42, known: true }, { resumed: true, childSeq: 42 });
  check("a resumed child we are level with is not asked to replay", caughtUp.attachSince === undefined);
  check("and the cursor stands still", caughtUp.runnerSeq === 42);

  const ahead = runnerCursorOnOpen({ runnerSeq: 42, known: true }, { resumed: true, childSeq: 50 });
  check("a resumed child that ran ahead is asked for exactly the gap", ahead.attachSince === 42, String(ahead.attachSince));

  // The regression in one line: a fresh child whose cursor was left high would
  // be asked for output past the end of its life, and would send nothing.
  check("a new child is never asked for output it cannot have", fresh.attachSince === undefined && fresh.runnerSeq === 0);
}

// ── and the duplicate itself is identifiable ─────────────────────────────────
console.log("\nWHAT A DUPLICATE LOOKED LIKE");
{
  // From the real log: the replayed answer was byte-identical to the original,
  // including the agent's own stamp on the message. Only the hub's envelope
  // differed. That is the signature of a re-logged line, and the reason the
  // client could not have been at fault.
  const original = { seq: 28, ts: 1787761524072, event: { type: "message_end", message: { role: "assistant", timestamp: 1787761524060, content: [{ type: "text", text: "Pong!" }] } } };
  const replayed = { seq: 70, ts: 1787762880563, event: { type: "message_end", message: { role: "assistant", timestamp: 1787761524060, content: [{ type: "text", text: "Pong!" }] } } };
  check("same message, different hub seq", JSON.stringify(original.event) === JSON.stringify(replayed.event) && original.seq !== replayed.seq);
}

console.log(`\nRESULT: ${failures ? `FAIL (${failures})` : "PASS"}`);
process.exit(failures ? 1 : 0);
