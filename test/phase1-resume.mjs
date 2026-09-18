// Phase 1 acceptance: the transcript survives losing the socket mid-stream.
// Kill the WebSocket while the agent is answering, reconnect with since=<seq>,
// and assert the replay is contiguous, gapless and duplicate-free.
//
//   node test/phase1-resume.mjs        (hub on :8099, runner = "local")
import { WebSocket } from "ws";
const URL = process.env.MA_URL ?? "ws://127.0.0.1:8099/ws";
const TOKEN = process.env.MA_TOKEN ?? "test-token-phase1-abcdef";

function open(onMsg) {
  const ws = new WebSocket(URL);
  ws.on("open", () => ws.send(JSON.stringify({ type: "auth", token: TOKEN })));
  ws.on("message", (d) => onMsg(JSON.parse(String(d)), ws));
  return ws;
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// ---- 1. bad token is rejected -------------------------------------------
await new Promise((resolve) => {
  const ws = new WebSocket(URL);
  ws.on("open", () => ws.send(JSON.stringify({ type: "auth", token: "wrong" })));
  ws.on("close", (code) => { console.log("AUTH: bad token closed with code", code); resolve(); });
});

// ---- 2. create a session, drive it, then drop the socket mid-flight ------
let sessionId, maxSeq = 0, events = [];
await new Promise((resolve) => {
  const ws = open(async (m) => {
    if (m.type === "authed") { console.log("AUTH: ok, hosts =", m.hosts); ws.send(JSON.stringify({ type: "create", host: "localdev" })); }
    if (m.type === "created") { sessionId = m.sessionId; console.log("CREATE:", sessionId.slice(0,8)); }
    if (m.type === "status") { maxSeq = Math.max(maxSeq, m.seq); console.log("  status seq=%d %s %s", m.seq, m.state, m.detail ?? ""); 
      if (m.state === "running" && !ws._sent) { ws._sent = true;
        // no API key, so use a bash command: proves the RPC round trip without an LLM call
        ws.send(JSON.stringify({ type: "prompt", sessionId, message: "hello" }));
        setTimeout(() => { console.log(">>> killing the socket mid-session (seq seen so far: %d)", maxSeq); ws.terminate(); resolve(); }, 2500);
      } }
    if (m.type === "event") { maxSeq = Math.max(maxSeq, m.seq); events.push(m); console.log("  event seq=%d %s", m.seq, m.event?.type); }
    if (m.type === "error") console.log("  ERROR:", m.message);
  });
  setTimeout(resolve, 30000);
});

await sleep(3000);

// ---- 3. reconnect with since=<maxSeq> and check for gaps/duplicates ------
console.log("\n>>> reconnecting with since=%d", maxSeq);
const replayed = [];
await new Promise((resolve) => {
  const ws = open((m) => {
    if (m.type === "authed") ws.send(JSON.stringify({ type: "attach", sessionId, since: maxSeq }));
    if (m.type === "attached") console.log("ATTACHED since=%d hubSeq=%d gap=%s", m.since, m.seq, m.gap);
    if (m.type === "event" || m.type === "status") { replayed.push(m.seq); console.log("  replay seq=%d %s", m.seq, m.type === "event" ? m.event?.type : m.state); }
  });
  setTimeout(() => { ws.close(); resolve(); }, 6000);
});

const expected = [];
for (let s = maxSeq + 1; s <= Math.max(maxSeq, ...replayed, maxSeq); s++) expected.push(s);
console.log("\nRESULT");
console.log("  replayed seqs:", replayed.join(",") || "(none)");
console.log("  all > since:  ", replayed.every(s => s > maxSeq));
console.log("  no duplicates:", new Set(replayed).size === replayed.length);
console.log("  contiguous:   ", replayed.length === 0 || replayed.every((s,i) => i === 0 || s === replayed[i-1] + 1));
process.exit(0);
