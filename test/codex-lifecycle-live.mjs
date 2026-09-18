#!/usr/bin/env node

// Destructive live acceptance: creates, prompts, adopts, and closes disposable
// Codex sessions. It is deliberately opt-in; the read-only history smoke test
// lives in codex-history-live.mjs.

import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import WebSocket from "ws";

if (process.env.MA_LIVE_WRITE !== "1") {
  throw new Error("set MA_LIVE_WRITE=1 to run the live Codex lifecycle test");
}

const url = process.env.MA_URL ?? "ws://127.0.0.1:8080/ws";
const hosts = (process.env.MA_HOSTS ?? "lab,site2")
  .split(",")
  .map((host) => host.trim())
  .filter(Boolean);
const model = process.env.MA_CODEX_MODEL ?? "openai/gpt-5.6-sol";
const reasoning = process.env.MA_CODEX_REASONING ?? "low";
const defaultModel = process.env.MA_CODEX_DEFAULT ?? "openai/gpt-5.6-terra:medium";
const token = (
  process.env.MA_TOKEN ??
  (await readFile(join(homedir(), ".agent-remote", "token"), "utf8"))
).trim();

const ws = new WebSocket(url);
const inbox = [];
const owned = new Set();
let requestSequence = 0;

ws.on("message", (raw) => inbox.push(JSON.parse(raw.toString())));

function send(message) {
  ws.send(JSON.stringify(message));
}

async function waitFor(predicate, label, timeoutMs = 240_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const index = inbox.findIndex(predicate);
    if (index !== -1) return inbox.splice(index, 1)[0];
    const errorIndex = inbox.findIndex((message) => message.type === "error");
    if (errorIndex !== -1) {
      const error = inbox.splice(errorIndex, 1)[0];
      throw new Error(`${label}: ${error.message ?? error.error ?? "request failed"}`);
    }
    if (Date.now() > deadline) {
      throw new Error(`${label} timed out; queued ${inbox.map((message) => message.type).join(", ")}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

async function request(type, payload, responseType) {
  const requestId = `lifecycle-${++requestSequence}`;
  send({ type, requestId, ...payload });
  return waitFor(
    (message) => message.type === responseType && message.requestId === requestId,
    `${type} response`,
    90_000,
  );
}

async function closeOwned(sessionId) {
  if (!owned.has(sessionId)) return;
  send({ type: "close", sessionId });
  await waitFor(
    (message) => message.type === "status" && message.sessionId === sessionId && message.state === "dead",
    `close ${sessionId.slice(0, 8)}`,
    30_000,
  );
  owned.delete(sessionId);
}

async function directSession(host) {
  const marker = `CODEX_LIVE_${host.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`;
  send({ type: "create", host, agent: "codex", title: `Codex live acceptance (${host})` });
  const created = await waitFor(
    (message) => message.type === "created" && message.host === host && message.agent === "codex" && !message.history,
    `${host} direct session creation`,
  );
  const sessionId = created.sessionId;
  owned.add(sessionId);

  await waitFor(
    (message) =>
      message.type === "status" &&
      message.sessionId === sessionId &&
      message.state === "running" &&
      message.detail === "agent started",
    `${host} Codex startup`,
  );

  send({ type: "models", sessionId });
  const initial = await waitFor(
    (message) => message.type === "models" && message.sessionId === sessionId,
    `${host} default model`,
    60_000,
  );
  if (initial.resolved !== defaultModel || initial.reasoning !== "medium") {
    throw new Error(`${host} did not start on ${defaultModel}: ${JSON.stringify(initial)}`);
  }

  send({ type: "prompt", sessionId, message: `Reply with exactly ${marker}_DEFAULT and nothing else.` });
  await waitFor(
    (message) => message.type === "event" && message.sessionId === sessionId && message.event?.type === "agent_end",
    `${host} default-model answer`,
    360_000,
  );

  // Switch only after one completed answer: this is the actual mid-conversation
  // path, not merely a preflight choice before the first prompt.
  send({ type: "set_model", sessionId, model });
  const selected = await waitFor(
    (message) => message.type === "models" && message.sessionId === sessionId,
    `${host} model selection`,
    60_000,
  );
  if (selected.pinned !== model) throw new Error(`${host} pinned ${selected.pinned}, expected ${model}`);

  send({ type: "set_reasoning", sessionId, level: reasoning });
  const reasoned = await waitFor(
    (message) => message.type === "models" && message.sessionId === sessionId,
    `${host} reasoning selection`,
    60_000,
  );
  if (reasoned.reasoning !== reasoning || reasoned.pinned !== `${model}:${reasoning}`) {
    throw new Error(`${host} reasoning selection did not persist: ${JSON.stringify(reasoned)}`);
  }

  send({ type: "prompt", sessionId, message: `Reply with exactly ${marker}_SWITCHED and nothing else.` });
  await waitFor(
    (message) => message.type === "event" && message.sessionId === sessionId && message.event?.type === "agent_end",
    `${host} Codex answer`,
    360_000,
  );

  const notices = inbox
    .filter(
      (message) =>
        message.type === "event" &&
        message.sessionId === sessionId &&
        message.event?.type === "extension_error",
    )
    .map((message) => message.event.error);
  // Codex deliberately reports a cross-model resume advisory through its JSON
  // `error` event even when the turn continues and answers successfully. The
  // actual acceptance criterion is the post-switch answer; other errors remain
  // fatal.
  const failures = notices.filter((message) => !/recorded with model .* resuming with/i.test(message));
  if (failures.length) throw new Error(`${host} Codex failed: ${failures.join("; ")}`);

  const assistantText = inbox
    .filter(
      (message) =>
        message.type === "event" &&
        message.sessionId === sessionId &&
        message.event?.type === "message_end" &&
        message.event.message?.role === "assistant",
    )
    .flatMap((message) => message.event.message.content ?? [])
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("");
  if (!assistantText.includes(`${marker}_DEFAULT`) || !assistantText.includes(`${marker}_SWITCHED`)) {
    throw new Error(`${host} answers did not span the model switch: ${assistantText.slice(0, 300)}`);
  }

  const roster = await waitFor(
    (message) =>
      message.type === "sessions" &&
      message.sessions?.some((session) => session.sessionId === sessionId && session.codexThreadId),
    `${host} Codex thread discovery`,
    30_000,
  );
  const threadId = roster.sessions.find((session) => session.sessionId === sessionId).codexThreadId;

  send({ type: "archive", sessionId });
  await waitFor(
    (message) => message.type === "status" && message.sessionId === sessionId && message.state === "archived",
    `${host} archive`,
    30_000,
  );
  await waitFor(
    (message) => message.type === "sessions" && message.sessions?.some((session) => session.sessionId === sessionId && session.state === "archived"),
    `${host} archived roster`,
    30_000,
  );

  send({ type: "resume", sessionId });
  await waitFor(
    (message) =>
      message.type === "status" &&
      message.sessionId === sessionId &&
      message.state === "running" &&
      ["agent started", "resumed"].includes(message.detail),
    `${host} archived context resume`,
    240_000,
  );
  await closeOwned(sessionId);
  console.log(JSON.stringify({ host, direct: "ok", defaultModel, switchedTo: model, reasoning, modelAdvisory: notices.length > failures.length, archiveResume: "ok", threadId }));
  return threadId;
}

async function adoption(host, threadId) {
  const adoptedRequest = `lifecycle-${++requestSequence}`;
  send({ type: "adopt_codex", requestId: adoptedRequest, host, threadId });
  const adopted = await waitFor(
    (message) =>
      message.type === "created" &&
      message.host === host &&
      message.history?.threadId === threadId,
    `${host} adoption`,
  );
  const sessionId = adopted.sessionId;
  owned.add(sessionId);
  if (!Number.isSafeInteger(adopted.history?.through)) throw new Error(`${host} adoption has no boundary`);

  await waitFor(
    (message) =>
      message.type === "status" &&
      message.sessionId === sessionId &&
      message.state === "running" &&
      message.detail === "agent started",
    `${host} adopted Codex startup`,
  );

  send({ type: "adopt_codex", requestId: `lifecycle-${++requestSequence}`, host, threadId });
  const reused = await waitFor(
    (message) =>
      message.type === "created" &&
      message.host === host &&
      message.history?.threadId === threadId,
    `${host} active adoption reuse`,
  );
  if (reused.sessionId !== sessionId) {
    throw new Error(`${host} created competing sessions ${sessionId} and ${reused.sessionId}`);
  }

  const chunk = await request(
    "codex_history_read",
    { host, threadId, sessionId, through: Number.MAX_SAFE_INTEGER },
    "codex_history_chunk",
  );
  if (chunk.through !== adopted.history.through || chunk.entries.length === 0) {
    throw new Error(`${host} inline history was not clamped/read at its persisted boundary`);
  }

  await closeOwned(sessionId);
  console.log(
    JSON.stringify({
      host,
      adoption: "ok",
      reused: true,
      boundary: chunk.through,
      inlineEntries: chunk.entries.length,
    }),
  );
}

try {
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("WebSocket open timed out")), 15_000);
    ws.once("open", () => {
      clearTimeout(timer);
      resolve();
    });
    ws.once("error", reject);
  });
  send({ type: "auth", token });
  const authed = await waitFor((message) => message.type === "authed", "authentication", 15_000);
  const advertised = new Set(authed.historyHosts ?? []);

  for (const host of hosts) {
    if (!advertised.has(host)) throw new Error(`${host} is not an advertised history host`);
    const threadId = await directSession(host);
    await adoption(host, threadId);
  }
} finally {
  for (const sessionId of owned) send({ type: "close", sessionId });
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  ws.close();
}
