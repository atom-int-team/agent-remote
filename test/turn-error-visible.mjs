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

// ── one failure, one row ─────────────────────────────────────────────────────
//
// Pi says each failure twice: the failed message carries it, and the retry
// event that follows repeats it. The incident: a subscription token expired on
// a cluster, the first call's socket closed, the retry was refused — and the
// phone showed four red rows, two of them the same 200-asterisk masked key,
// which pushed the transcript sideways. Exactly that event sequence:
console.log("\nONE FAILURE, ONE ROW");
const SOCKET = "WebSocket closed 1011";
const KEY = `Incorrect API key provided: sk-svcac${"*".repeat(200)}. You can find your API key at https://platform.openai.com/account/api-keys.`;
const call = (t, errorMessage) => {
  t.apply({ type: "agent_start" });
  t.apply({ type: "message_start", message: { role: "assistant", content: [] } });
  t.apply({ type: "message_end", message: { role: "assistant", content: [], stopReason: "error", errorMessage } });
  t.apply({ type: "agent_end" });
};
const notices = (t) => t.items.filter((i) => i.kind === "notice");
{
  const t = new Transcript();
  t.apply({ type: "user_message", text: "What is the current progress?" });
  call(t, SOCKET);
  t.apply({ type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 2000, errorMessage: SOCKET });
  call(t, KEY);
  t.apply({ type: "auto_retry_end", success: false, attempt: 1, finalError: KEY });

  const rows = notices(t);
  check("two rows, one per distinct error", rows.length === 2, rows.map((n) => `${n.level}: ${n.text.slice(0, 60)}`).join(" | "));
  check("the first call's failure became the retry line",
    rows[0]?.level === "warn" && rows[0]?.text === `Call failed: ${SOCKET} — retrying (attempt 1/3)`, rows[0]?.text);
  check("the refusal says Pi gave up, once", rows[1]?.level === "error" && rows[1]?.text === `Gave up after 1 retry: ${KEY}`, rows[1]?.text.slice(0, 60));
}

// Exhausting the budget counts retries in the plural.
{
  const t = new Transcript();
  call(t, "overloaded");
  for (let attempt = 1; attempt <= 3; attempt++) {
    t.apply({ type: "auto_retry_start", attempt, maxAttempts: 3, errorMessage: "overloaded" });
    call(t, "overloaded");
  }
  t.apply({ type: "auto_retry_end", success: false, attempt: 3, finalError: "overloaded" });
  const rows = notices(t);
  check("every retry is a warning, then one error", rows.map((n) => n.level).join(",") === "warn,warn,warn,error", rows.map((n) => n.level).join(","));
  check("and it counts retries", rows[3]?.text === "Gave up after 3 retries: overloaded", rows[3]?.text);
}

// A retry event only folds into the row that said the same thing. One whose
// failed message carried words (so no row was drawn) still gets its own.
{
  const t = new Transcript();
  t.apply({ type: "message_start", message: { role: "assistant", content: [] } });
  t.apply({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "partial" }], stopReason: "error", errorMessage: SOCKET } });
  t.apply({ type: "auto_retry_start", attempt: 1, maxAttempts: 3, errorMessage: SOCKET });
  const rows = notices(t);
  check("a retry with no error row above it still shows", rows.length === 1 && rows[0].level === "warn", rows.map((n) => n.text).join(" | "));
}
{
  const t = new Transcript();
  call(t, SOCKET);
  t.apply({ type: "auto_retry_start", attempt: 1, maxAttempts: 3, errorMessage: SOCKET });
  t.apply({ type: "auto_retry_end", success: false, attempt: 1, finalError: "Retry cancelled" });
  const rows = notices(t);
  check("a cancelled retry keeps its retry line and adds the outcome",
    rows.map((n) => n.level).join(",") === "warn,error", rows.map((n) => n.text).join(" | "));
}

// ── what the phone draws ─────────────────────────────────────────────────────
//
// Just enough DOM for render(): the rows are what is being checked.
class El {
  constructor() { this.children = []; this.dataset = {}; this.className = ""; this.innerHTML = ""; this.parentNode = null; }
  querySelectorAll() { return []; }
  get firstChild() { return this.children[0] ?? null; }
  get nextSibling() { const p = this.parentNode; return p ? p.children[p.children.indexOf(this) + 1] ?? null : null; }
  appendChild(child) { return this.insertBefore(child, null); }
  insertBefore(child, ref) {
    if (child.parentNode) child.parentNode.children.splice(child.parentNode.children.indexOf(child), 1);
    child.parentNode = this;
    const at = ref ? this.children.indexOf(ref) : -1;
    if (at < 0) this.children.push(child); else this.children.splice(at, 0, child);
    return child;
  }
  remove() { if (this.parentNode) this.parentNode.children.splice(this.parentNode.children.indexOf(this), 1); this.parentNode = null; }
  addEventListener() {}
}
globalThis.document = { compatMode: "CSS1Compat", createElement: () => new El() };
const viewOut = join(mkdtempSync(join(tmpdir(), "view-")), "view.mjs");
await build({ entryPoints: ["packages/client/src/render/view.ts"], outfile: viewOut, format: "esm", bundle: true, logLevel: "silent" });
const { TranscriptView } = await import(viewOut);
{
  const container = new El();
  const view = new TranscriptView(container);
  const t = new Transcript();
  call(t, KEY);
  view.render(t.items);
  const row = () => container.children.find((el) => el.className.includes("item-notice"));
  check("a masked key is drawn short", row()?.innerHTML.includes("sk-svcac****. You can"), row()?.innerHTML.slice(0, 80));
  check("and the words around it survive", row()?.innerHTML.includes("platform.openai.com/account/api-keys"), row()?.innerHTML.slice(-80));

  // The retry rewrites the row in place: the phone must repaint it, colour too.
  t.apply({ type: "auto_retry_start", attempt: 1, maxAttempts: 3, errorMessage: KEY });
  view.render(t.items);
  check("a rewritten row is repainted", row()?.innerHTML.startsWith("Call failed:"), row()?.innerHTML.slice(0, 40));
  check("in its new colour", row()?.className.includes("notice-warn"), row()?.className);
}

console.log(failures ? `\n${failures} check(s) failed` : "\nall checks passed");
process.exit(failures ? 1 : 0);
