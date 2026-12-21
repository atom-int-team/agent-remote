// Browser-facing Codex history protocol with a fake registry and a real socket.
import { createServer } from "node:http";
import { WebSocket } from "ws";
import { attachWebSocket } from "../packages/hub/dist/ws-client.js";

let failures = 0;
const check = (label, ok, detail = "") => {
  console.log(`  ${ok ? "ok  " : "FAIL"} ${label}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};

const THREAD = "01a01453-f7f6-71d2-a7a1-c30f4cfff175";
const history = { kind: "codex", threadId: THREAD, through: 42 };
const session = {
  meta: { sessionId: "existing", host: "lab", cwd: "/work", title: "Old work", agent: "codex", history },
  replay: async () => [],
  historyBefore: (before) => before === undefined
    ? { entries: [{ type: "event", sessionId: "existing", seq: 42, event: { type: "message_end", message: { role: "assistant", content: [{ type: "thinking", thinking: "", deferred: true }, { type: "text", text: "latest" }] } } }], before: 42, hasOlder: true }
    : { entries: [{ type: "event", sessionId: "existing", seq: 10, event: { type: "user_message", text: "earlier" } }], before: 10, hasOlder: false },
  reasoningAt: async () => [{ index: 0, text: "private detail" }],
  stepsBetween: async (from, through, limits) => {
    stepLimits.push(limits);
    return {
      entries: [{ type: "event", sessionId: "existing", seq: from, event: { type: "tool_execution_end", toolCallId: "t1", result: { content: [{ type: "text", text: "step detail" }] } } }],
      omitted: 7,
    };
  },
  seq: 42,
};
const calls = [];
const stepLimits = [];
let logListener;
const registry = {
  subscribe: (listener) => {
    logListener = listener;
    return () => {};
  },
  subscribeRoster: () => () => {},
  hostNames: () => ["localdev", "lab", "site2"],
  historyHostNames: () => ["lab", "site2"],
  // What `authed` is actually built from since agents became declarable.
  hostRoster: () => ({ hosts: ["localdev", "lab", "site2"], historyHosts: ["lab", "site2"], historyAgents: { lab: "codex", site2: "codex" } }),
  hostStatuses: () => ["localdev", "lab", "site2"].map((name) => ({ name, runner: "slurm", connected: true, sessions: 0, busy: 0, lastActivity: 0 })),
  list: () => [],
  get: (id) => id === "existing" ? session : undefined,
  isBusy: () => false,
  ensureAttached: async (sessionId, options) => {
    calls.push({ op: "ensure-attached", sessionId, options });
    if (session.meta.native?.handoff) throw new Error("Conversation maintenance is incomplete");
  },
  codexHistoryPage: async (host, limit, cursor, agent) => {
    calls.push({ op: "list", host, limit, cursor, agent });
    if (host === "bad") throw new Error('unknown host "bad"');
    return { threads: [{ host, threadId: THREAD, name: "Old work", cwd: "/work", bytes: 1, modified: 2, activeSessionId: "existing" }], nextCursor: "next", hasMore: true };
  },
  codexHistoryRead: async (host, threadId, before, through) => {
    calls.push({ op: "read", host, threadId, before, through });
    return { entries: [{ seq: 40, kind: "steps", text: "2 steps", from: 40, through: 41, count: 2 }, { seq: 42, kind: "assistant", text: "answer" }], through, olderCursor: 40, hasOlder: true };
  },
  codexHistorySteps: async (host, threadId, from, through) => {
    calls.push({ op: "codex-steps", host, threadId, from, through });
    return [{ seq: from, kind: "thinking", text: "progress" }, { seq: through, kind: "tool", text: "shell → result" }];
  },
  adoptCodex: async () => ({ session, existing: true }),
	prompt: async (sessionId, message) => {
		calls.push({ op: "prompt", sessionId, message });
		const accepted = { type: "event", sessionId, seq: 7, event: { type: "user_message", text: message } };
		logListener?.(sessionId, accepted);
		return accepted;
	},
	archive: async (sessionId) => calls.push({ op: "archive", sessionId }),
	resume: async (sessionId) => calls.push({ op: "resume", sessionId }),
  create: async (opts) => {
    calls.push({ op: "create", opts });
    return { meta: { sessionId: "fresh", host: opts.host, cwd: opts.cwd ?? "~/", agent: opts.agent } };
  },
};

const server = createServer((_req, res) => res.end("ok"));
const presence = { attach: () => {}, detach: () => {}, drop: () => {} };
const wss = attachWebSocket({ server, registry, presence, token: "secret", version: "test", log: () => {} });
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = server.address().port;
const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
const messages = [];
ws.on("message", (raw) => messages.push(JSON.parse(String(raw))));
await new Promise((resolve) => ws.once("open", resolve));
ws.send(JSON.stringify({ type: "auth", token: "secret" }));

const waitFor = async (predicate, ms = 5000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const hit = messages.find(predicate);
    if (hit) return hit;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};

const authed = await waitFor((m) => m.type === "authed");
check("auth advertises only remote history hosts", authed?.historyHosts.join(",") === "lab,site2", JSON.stringify(authed));

ws.send(JSON.stringify({ type: "attach", sessionId: "existing", since: 0, tail: true }));
const attached = await waitFor((m) => m.type === "attached" && m.sessionId === "existing");
const latest = await waitFor((m) => m.type === "event" && m.seq === 42);
check("a fresh attach advertises the older cursor", attached?.before === 42 && attached?.hasOlder === true, JSON.stringify(attached));
check("attach distinguishes an idle turn from a running child", attached?.busy === false, JSON.stringify(attached));
check("a fresh attach sends the newest bounded event", latest?.event?.message?.content?.some((part) => part.text === "latest"));

ws.send(JSON.stringify({ type: "session_history_read", requestId: "session-page-1", sessionId: "existing", before: 42 }));
const sessionPage = await waitFor((m) => m.type === "session_history_chunk" && m.requestId === "session-page-1");
check("earlier session history is request-scoped", sessionPage?.entries?.[0]?.seq === 10 && sessionPage.hasOlder === false, JSON.stringify(sessionPage));

ws.send(JSON.stringify({ type: "session_reasoning_read", requestId: "reasoning-1", sessionId: "existing", seq: 42 }));
const sessionReasoning = await waitFor((m) => m.type === "session_reasoning" && m.requestId === "reasoning-1");
check("deferred reasoning is fetched by event seq", sessionReasoning?.blocks?.[0]?.text === "private detail", JSON.stringify(sessionReasoning));

ws.send(JSON.stringify({ type: "session_steps_read", requestId: "steps-1", sessionId: "existing", from: 40, through: 42 }));
const sessionSteps = await waitFor((m) => m.type === "session_steps" && m.requestId === "steps-1");
check("deferred turn steps are fetched only for their range", sessionSteps?.entries?.[0]?.event?.result?.content?.[0]?.text === "step detail", JSON.stringify(sessionSteps));
check("a tapped group is read under a byte/entry budget, like every other page", stepLimits[0]?.maxBytes > 0 && stepLimits[0]?.maxEntries > 0, JSON.stringify(stepLimits[0]));
check("what the budget left out is reported, not silently dropped", sessionSteps?.omitted === 7, String(sessionSteps?.omitted));

ws.send(JSON.stringify({ type: "codex_history_list", requestId: "list-1", host: "lab", limit: 5 }));
const page = await waitFor((m) => m.type === "codex_history_page" && m.requestId === "list-1");
check("history pages preserve request correlation and host", page?.host === "lab" && page.threads.length === 1 && page.hasMore);
check("the requested five-row cap reaches the registry", calls.find((c) => c.op === "list")?.limit === 5);

ws.send(JSON.stringify({ type: "codex_history_list", requestId: "pi-list", host: "lab", agent: "pi", limit: 5 }));
const piPage = await waitFor((m) => m.type === "codex_history_page" && m.requestId === "pi-list");
check("the selected history agent reaches the reader and its response", piPage?.agent === "pi" && calls.some((c) => c.op === "list" && c.agent === "pi"));
ws.send(JSON.stringify({ type: "codex_history_read", requestId: "wrong-agent", host: "lab", agent: "pi", threadId: THREAD, sessionId: "existing" }));
const wrongAgent = await waitFor((m) => m.type === "error" && m.requestId === "wrong-agent");
check("a session history binding cannot be read with another agent", /agent does not match/.test(wrongAgent?.message ?? ""));

ws.send(JSON.stringify({ type: "codex_history_read", requestId: "read-1", host: "lab", threadId: THREAD, through: 999, sessionId: "existing" }));
const chunk = await waitFor((m) => m.type === "codex_history_chunk" && m.requestId === "read-1");
check("inline reads are clamped to the persisted adoption boundary", chunk?.through === 42 && calls.find((c) => c.op === "read")?.through === 42);

ws.send(JSON.stringify({ type: "codex_history_steps_read", requestId: "codex-steps-1", host: "lab", threadId: THREAD, from: 40, through: 41, sessionId: "existing" }));
const codexSteps = await waitFor((m) => m.type === "codex_history_steps" && m.requestId === "codex-steps-1");
check("Codex history steps are fetched only for the tapped range", codexSteps?.entries?.map((entry) => entry.kind).join(",") === "thinking,tool");
check("an adopted Codex step read is checked against its frozen boundary", calls.some((call) => call.op === "codex-steps" && call.from === 40 && call.through === 41));

ws.send(JSON.stringify({ type: "adopt_codex", requestId: "adopt-1", host: "lab", threadId: THREAD }));
const adopted = await waitFor((m) => m.type === "created" && m.sessionId === "existing");
check("adopting an active thread opens the existing session", adopted?.history?.through === 42 && adopted?.title === "Old work");

// A reconnect or navigation race may have detached the socket between the
// adoption response and the first prompt. The prompt itself must restore the
// subscription before the registry can emit its echo or the ensuing answer.
ws.send(JSON.stringify({ type: "detach", sessionId: "existing" }));
ws.send(JSON.stringify({ type: "prompt", requestId: "prompt-1", sessionId: "existing", message: "continue" }));
const promptEcho = await waitFor((m) => m.type === "event" && m.sessionId === "existing" && m.seq === 7);
const promptAccepted = await waitFor((m) => m.type === "prompt_accepted" && m.requestId === "prompt-1");
check("a prompt re-attaches an adopted session before live events", promptEcho?.event?.text === "continue");
check("prompt acceptance is correlated and carries the persisted seq", promptAccepted?.sessionId === "existing" && promptAccepted?.seq === 7);

ws.send(JSON.stringify({ type: "create", host: "site2", cwd: "/new", agent: "codex" }));
const fresh = await waitFor((m) => m.type === "created" && m.sessionId === "fresh");
check("a fresh browser session carries agent=codex through create", fresh?.agent === "codex" && calls.find((c) => c.op === "create")?.opts.agent === "codex");

ws.send(JSON.stringify({ type: "archive", sessionId: "existing" }));
await waitFor(() => calls.some((call) => call.op === "archive"));
check("the phone can archive a live session without deleting its transcript", calls.some((call) => call.op === "archive" && call.sessionId === "existing"));

ws.send(JSON.stringify({ type: "resume", sessionId: "existing" }));
await waitFor(() => calls.some((call) => call.op === "resume"));
check("the phone can explicitly resume history", calls.some((call) => call.op === "resume" && call.sessionId === "existing"));

ws.send(JSON.stringify({ type: "codex_history_list", requestId: "bad-1", host: "bad" }));
const error = await waitFor((m) => m.type === "error" && m.requestId === "bad-1");
check("history errors stay request-scoped", /unknown host/.test(error?.message ?? ""));

const attachCalls = calls.filter(call => call.op === "ensure-attached").length;
session.meta.native = { handoff: { id: "move", source: "cnode04", target: "cnode05", phase: "preparing" } };
const maintenanceStart = messages.length;
ws.send(JSON.stringify({ type: "attach", sessionId: "existing", since: 42 }));
ws.send(JSON.stringify({ type: "ping" }));
await waitFor(() => messages.slice(maintenanceStart).some(m => m.type === "pong"));
check("maintenance attachment subscribes without reopening the adapter", messages.slice(maintenanceStart).some(m => m.type === "attached") && calls.filter(call => call.op === "ensure-attached").length === attachCalls);
check("maintenance attachment does not report a writable-attachment error", !messages.slice(maintenanceStart).some(m => m.type === "error"));
delete session.meta.native.handoff;
ws.send(JSON.stringify({ type: "attach", sessionId: "existing", since: 42 }));
await waitFor(() => calls.filter(call => call.op === "ensure-attached").length > attachCalls);
check("ordinary attachment still opens the adapter", calls.filter(call => call.op === "ensure-attached").length === attachCalls + 1);
check("view attachment only probes existing compute", calls.filter(call => call.op === "ensure-attached").at(-1)?.options?.probeOnly === true);

ws.close();
await new Promise((resolve) => wss.close(resolve));
await new Promise((resolve) => server.close(resolve));
console.log(`\nRESULT: ${failures === 0 ? "PASS" : `${failures} FAILURE(S)`}\n`);
process.exit(failures === 0 ? 0 : 1);
