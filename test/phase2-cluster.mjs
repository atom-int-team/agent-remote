// Phase 2 acceptance: a real session on a real cluster, through Slurm.
// Submits an allocation, tunnels to the compute node, prompts the agent.
//
//   node test/phase2-cluster.mjs       (hub on :8099, runner = "slurm")
import { WebSocket } from "ws";
const URL = process.env.MA_URL ?? "ws://127.0.0.1:8099/ws";
const TOKEN = process.env.MA_TOKEN ?? "test-token-phase3-abcdef";
const HOST = process.env.MA_HOST ?? "lab";
let sessionId, maxSeq = 0, done = false;

const ws = new WebSocket(URL);
ws.on("open", () => ws.send(JSON.stringify({ type: "auth", token: TOKEN })));
ws.on("message", (d) => {
  const m = JSON.parse(String(d));
  if (m.type === "authed") { console.log("authed, hosts:", m.hosts); ws.send(JSON.stringify({ type: "create", host: HOST })); }
  if (m.type === "created") { sessionId = m.sessionId; console.log("session", sessionId.slice(0,8)); }
  if (m.type === "status") {
    maxSeq = Math.max(maxSeq, m.seq);
    console.log("[status] %s — %s", m.state, m.detail ?? "");
    if (m.state === "running" && m.detail === "agent started" && !ws._sent) {
      ws._sent = true;
      const q = "Run `hostname` and `squeue -u $USER -h -o \"%i %j %T\" | head -5` with bash, then tell me which node you are on and how many jobs I have. Be brief.";
      console.log("\n>>> PROMPT:", q, "\n");
      ws.send(JSON.stringify({ type: "prompt", sessionId, message: q }));
    }
    if (m.state === "dead") { console.log("SESSION DEAD:", m.detail); process.exit(1); }
  }
  if (m.type === "event") {
    maxSeq = Math.max(maxSeq, m.seq);
    const e = m.event;
    if (e.type === "tool_execution_start") console.log("  [tool] %s %s", e.toolName, JSON.stringify(e.args).slice(0,120));
    if (e.type === "tool_execution_end") console.log("  [tool done] %s", (e.result?.content?.[0]?.text ?? "").slice(0,200).replace(/\n/g," | "));
    if (e.type === "message_end" && e.message?.role === "assistant") {
      const text = (e.message.content ?? []).filter(c => c.type === "text").map(c => c.text).join("");
      if (text.trim()) console.log("\n=== ASSISTANT ===\n" + text.trim() + "\n");
    }
    if (e.type === "agent_end") { done = true; console.log("=== agent_end (hub seq=%d) ===", maxSeq); setTimeout(()=>process.exit(0), 500); }
  }
  if (m.type === "error") console.log("  ERROR:", m.message);
});
setTimeout(() => { console.log(done ? "ok" : "TIMEOUT — last seq " + maxSeq); process.exit(done?0:1); }, 480000);
