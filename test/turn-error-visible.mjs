// A turn that fails must SAY so, not go quiet.
//
// The incident this comes from: the OAuth token behind the agent's provider was
// invalidated. Every turn then came back as `stopReason: "error"` with the
// reason spelled out in `errorMessage` — and an EMPTY assistant message. The
// renderer drew the empty message, `agent_end` stopped the spinner, and the
// phone showed the question with nothing under it. It read as "the agent stopped
// answering", and the actual explanation was sitting unread in the event the
// whole time.
//
//   node test/turn-error-visible.mjs
import { build } from "esbuild";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let failures = 0;
const check = (label, ok, detail = "") => {
  console.log(`  ${ok ? "ok  " : "FAIL"} ${label}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};

const out = join(mkdtempSync(join(tmpdir(), "transcript-")), "transcript.mjs");
await build({ entryPoints: ["packages/client/src/render/transcript.ts"], outfile: out, format: "esm", bundle: true, logLevel: "silent" });
const { Transcript } = await import(out);

const WHY = "Your authentication token has been invalidated. Please try signing in again.";
const failed = (content = []) => ({
  role: "assistant",
  content,
  stopReason: "error",
  errorMessage: WHY,
});

console.log("A FAILED TURN IS VISIBLE");
{
  const t = new Transcript();
  // Exactly the shape the real session log recorded, ping for ping.
  t.apply({ type: "user_message", text: "Ping" });
  t.apply({ type: "agent_start" });
  t.apply({ type: "message_start", message: { role: "assistant", content: [] } });
  t.apply({ type: "message_end", message: failed() });
  t.apply({ type: "agent_end" });

  const notice = t.items.find((i) => i.kind === "notice");
  check("the reason reaches the transcript", Boolean(notice), t.items.map((i) => i.kind).join(" | "));
  check("it says what actually went wrong", notice?.text === WHY, notice?.text);
  check("and it is an error, not a warning", notice?.level === "error", notice?.level);
}

// ── a turn that produced words is not annotated ──────────────────────────────
//
// An agent that answered and THEN hit trouble has already told the user
// something. Stamping an error under a real answer would be the same noise
// problem in the other direction.
{
  const t = new Transcript();
  t.apply({ type: "message_start", message: { role: "assistant", content: [] } });
  t.apply({ type: "message_end", message: failed([{ type: "text", text: "here is the answer" }]) });
  check("an answered turn gets no error row", !t.items.some((i) => i.kind === "notice"), t.items.map((i) => i.kind).join(" | "));
}

// ── the ordinary case is untouched ───────────────────────────────────────────
{
  const t = new Transcript();
  t.apply({ type: "message_start", message: { role: "assistant", content: [] } });
  t.apply({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "pong" }] } });
  check("a good turn stays clean", !t.items.some((i) => i.kind === "notice"), t.items.map((i) => i.kind).join(" | "));
}

// ── a failure with no words still explains itself ────────────────────────────
{
  const t = new Transcript();
  t.apply({ type: "message_start", message: { role: "assistant", content: [] } });
  t.apply({ type: "message_end", message: { role: "assistant", content: [], stopReason: "error" } });
  const notice = t.items.find((i) => i.kind === "notice");
  check("an unexplained failure is still shown", Boolean(notice?.text), notice?.text);
}

console.log(failures ? `\n${failures} check(s) failed` : "\nall checks passed");
process.exit(failures ? 1 : 0);
