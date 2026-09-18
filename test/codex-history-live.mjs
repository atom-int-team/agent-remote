#!/usr/bin/env node

import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import WebSocket from "ws";

const url = process.env.MA_URL ?? "ws://127.0.0.1:8080/ws";
const hosts = (process.env.MA_HOSTS ?? "lab,site2")
  .split(",")
  .map((host) => host.trim())
  .filter(Boolean);
const token = (
  process.env.MA_TOKEN ??
  (await readFile(join(homedir(), ".agent-remote", "token"), "utf8"))
).trim();

if (!token) throw new Error("agent-remote token is empty");

const ws = new WebSocket(url);
const pending = new Map();
let sequence = 0;

function request(type, payload) {
  const requestId = `live-${++sequence}`;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(requestId);
      reject(new Error(`${type} timed out`));
    }, 90_000);
    pending.set(requestId, {
      resolve: (message) => {
        clearTimeout(timer);
        resolve(message);
      },
      reject: (error) => {
        clearTimeout(timer);
        reject(error);
      },
    });
    ws.send(JSON.stringify({ type, requestId, ...payload }));
  });
}

const authenticated = new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error("authentication timed out")), 15_000);
  ws.on("open", () => ws.send(JSON.stringify({ type: "auth", token })));
  ws.on("message", (raw) => {
    const message = JSON.parse(raw.toString());
    if (message.type === "authed") {
      clearTimeout(timer);
      resolve(message);
      return;
    }
    if (message.type === "error" && message.requestId) {
      const waiter = pending.get(message.requestId);
      if (waiter) {
        pending.delete(message.requestId);
        waiter.reject(new Error(message.message ?? message.error ?? "request failed"));
      }
      return;
    }
    if (!message.requestId) return;
    const waiter = pending.get(message.requestId);
    if (!waiter) return;
    pending.delete(message.requestId);
    waiter.resolve(message);
  });
  ws.on("error", reject);
});

try {
  const authed = await authenticated;
  const advertised = new Set(authed.historyHosts ?? []);
  for (const host of hosts) {
    if (!advertised.has(host)) throw new Error(`${host} is not advertised as a history host`);
    const page = await request("codex_history_list", { host, limit: 5 });
    if (page.type !== "codex_history_page") throw new Error(`unexpected ${page.type}`);
    if (page.threads.length > 5) throw new Error(`${host} returned more than five threads`);

    let previewCount = 0;
    if (page.threads[0]) {
      const chunk = await request("codex_history_read", {
        host,
        threadId: page.threads[0].threadId,
      });
      if (chunk.type !== "codex_history_chunk") throw new Error(`unexpected ${chunk.type}`);
      if (chunk.entries.length > 50) throw new Error(`${host} returned more than 50 entries`);
      previewCount = chunk.entries.length;
    }

    console.log(
      JSON.stringify({
        host,
        threads: page.threads.length,
        hasMore: page.hasMore,
        cursor: Boolean(page.nextCursor),
        previewEntries: previewCount,
      }),
    );
  }
} finally {
  ws.close();
}
