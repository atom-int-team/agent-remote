// Phase 4 acceptance: a session started before a walltime boundary is still
// usable after it, with history intact. Use a short walltime (6 min) and a
// renew_before_minutes that covers most of it, or this takes a day.
//
//   node test/phase4-walltime.mjs      (hub on :8099, walltime = "00:06:00")
import { WebSocket } from "ws";
const TOKEN = process.env.MA_TOKEN ?? "test-token-phase4-abcdef";
const log = (...a) => console.log(new Date().toISOString().slice(11,19), ...a);

let sessionId, maxSeq = 0;
const states = [];
let promptsAnswered = 0;

const ws = new WebSocket(process.env.MA_URL ?? "ws://127.0.0.1:8099/ws");
ws.on("open", () => ws.send(JSON.stringify({ type: "auth", token: TOKEN })));
ws.on("message", (d) => {
  const m = JSON.parse(String(d));
  if (m.type === "authed") ws.send(JSON.stringify({ type: "create", host: "lab" }));
  if (m.type === "created") { sessionId = m.sessionId; log("session", sessionId.slice(0,8)); }
  if (m.type === "status") {
    maxSeq = Math.max(maxSeq, m.seq);
    states.push(m.state);
    log(`[status] ${m.state} — ${m.detail ?? ""}`);
    if (m.detail === "agent started" && promptsAnswered === 0 && !ws._p1) {
      ws._p1 = true;
      log(">>> prompt 1 (before the boundary)");
      ws.send(JSON.stringify({ type: "prompt", sessionId, message: "PROMPT_ONE remember the number 8675309" }));
    }
  }
  if (m.type === "event") {
    maxSeq = Math.max(maxSeq, m.seq);
    if (m.event?.type === "agent_end") {
      promptsAnswered++;
      log(`<<< agent_end #${promptsAnswered} (hub seq=${maxSeq})`);
      if (promptsAnswered === 1) log("waiting for the walltime boundary / renewal…");
    }
  }
  if (m.type === "error") log("  ERROR:", m.message);
});

// After ~5.5 min the original 6-minute allocation is at/past its renewal point.
setTimeout(() => {
  log(">>> prompt 2 (after the boundary)");
  ws.send(JSON.stringify({ type: "prompt", sessionId, message: "PROMPT_TWO what number did I ask you to remember?" }));
}, 330000);

setTimeout(async () => {
  log("--- summary ---");
  log("statuses seen:", [...new Set(states)].join(" -> "));
  log("prompts answered:", promptsAnswered);
  // Full replay from 0 proves the transcript survived the boundary.
  const ws2 = new WebSocket(process.env.MA_URL ?? "ws://127.0.0.1:8099/ws");
  const kinds = [];
  ws2.on("open", () => ws2.send(JSON.stringify({ type: "auth", token: TOKEN })));
  ws2.on("message", (d) => {
    const m = JSON.parse(String(d));
    if (m.type === "authed") ws2.send(JSON.stringify({ type: "attach", sessionId, since: 0 }));
    if (m.type === "event" && m.event?.type === "user_message") kinds.push(m.event.text.split(" ")[0]);
  });
  setTimeout(() => {
    log("user prompts present in the replayed transcript:", kinds.join(", ") || "(none)");
    log(kinds.length === 2 ? "PASS: history intact across the boundary" : "CHECK: expected 2 prompts");
    process.exit(0);
  }, 8000);
}, 400000);
