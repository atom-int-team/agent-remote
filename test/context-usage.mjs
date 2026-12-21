// Runtime observations must survive transport races without becoming activity.
// Run after npm run build.
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { ContextUsageTracker } from "../packages/hub/dist/context-usage.js";

const calls = [];
let notifications = 0;
const tracker = new ContextUsageTracker(id => new Promise((resolve, reject) => calls.push({ id, resolve, reject })), () => notifications++, 5);
const reply = (tokens, extra = {}) => ({ data: { contextUsage: { tokens, contextWindow: 200000, ...extra } } });
const flush = () => sleep(20);

tracker.connect("pi", true, "anthropic/model-a");
for (let i = 0; i < 20; i++) tracker.refresh("pi");
await flush();
assert.equal(calls.length, 1, "bursts coalesce");
tracker.refresh("pi"); tracker.refresh("pi");
await flush();
assert.equal(calls.length, 1, "only one RPC in flight");
calls.shift().resolve(reply(84000));
await flush();
assert.equal(tracker.get("pi").tokens, 84000);
assert.equal(tracker.get("pi").approximate, true);
assert.equal(calls.length, 1, "one followup for activity during a query");
const piUsage = { input: 200, cacheRead: 8000, cacheWrite: 300, output: 67 };
tracker.assistant("pi", { role: "assistant", provider: "anthropic", model: "model-a", usage: piUsage });
const piStats = reply(85000);
piStats.data.tokens = { input: 1000, cacheRead: 40000, cacheWrite: 3000, output: 600 };
calls.shift().resolve(piStats); await flush();
assert.deepEqual(tracker.get("pi").lastRequest, { inputTokens: 8500, cachedInputTokens: 8000, outputTokens: 67 });
assert.equal(tracker.get("pi").sessionUsage.inputTokens, 44000);
assert.equal(tracker.get("pi").sessionUsage.cachedInputTokens, 40000);

tracker.compaction("pi", true);
assert.equal(tracker.get("pi").lastRequest, undefined);
assert.equal(tracker.get("pi").tokens, undefined);
tracker.refresh("pi"); await flush(); assert.equal(calls.length, 0);
tracker.compaction("pi", false); await flush();
calls.shift().resolve(reply(null)); await flush();
assert.equal(tracker.get("pi").state, "compacting");
tracker.refresh("pi"); await flush(); calls.shift().resolve(reply(12000)); await flush();
assert.equal(tracker.get("pi").tokens, 12000);

tracker.refresh("pi"); await flush();
const oldModel = calls.shift();
tracker.model("pi", "anthropic/model-b");
oldModel.resolve(reply(190000)); await flush();
assert.equal(tracker.get("pi").state, "waiting", "late old model response rejected");
calls.shift().resolve(reply(190000)); await flush();
assert.equal(tracker.get("pi").tokens, undefined, "Pi old assistant usage cannot use the new model limit");
tracker.assistant("pi", { role: "assistant", provider: "anthropic", model: "model-a" });
tracker.refresh("pi"); await flush(); calls.shift().resolve(reply(190000)); await flush();
assert.equal(tracker.get("pi").tokens, undefined);
tracker.assistant("pi", { role: "assistant", provider: "anthropic", model: "model-b" });
tracker.refresh("pi"); await flush(); calls.shift().resolve(reply(30000)); await flush();
assert.equal(tracker.get("pi").tokens, 30000);

tracker.refresh("pi"); await flush();
const beforeDisconnect = calls.shift();
tracker.disconnect("pi");
assert.equal(tracker.get("pi").state, "stale");
tracker.connect("pi", true, "anthropic/model-b"); await flush();
beforeDisconnect.resolve(reply(99999)); await flush();
assert.equal(tracker.get("pi").state, "waiting", "old process cannot update a new attachment");
calls.shift().resolve(reply(0)); await flush();
assert.equal(tracker.get("pi").tokens, 0, "reported zero is valid");

tracker.connect("legacy", true, "legacy/model"); await flush();
calls.shift().resolve({success:true,data:{}}); await flush();
assert.equal(tracker.get("legacy").state,"unavailable");
tracker.refresh("legacy"); await flush();
assert.equal(calls.length,0,"missing legacy telemetry disables repeated probes");

tracker.connect("codex", false, "openai/model-a"); await flush();
calls.shift().resolve(reply(null, { model: "openai/model-a" })); await flush();
assert.equal(tracker.get("codex").state, "waiting", "usage missing before the first native turn is temporary");
tracker.refresh("codex"); await flush();
calls.shift().resolve(reply(null, { model: "openai/model-a" })); await flush();
assert.equal(tracker.get("codex").state, "waiting");
tracker.refresh("codex"); await flush();
const lastRequest = { inputTokens: 84000, cachedInputTokens: 80000, outputTokens: 6000 };
const sessionUsage = { inputTokens: 900000, cachedInputTokens: 850000, outputTokens: 80000 };
calls.shift().resolve(reply(90000, { model: "openai/model-a", updatedAt: 100, lastRequest, sessionUsage })); await flush();
assert.deepEqual(tracker.get("codex").lastRequest, lastRequest, "Codex input already includes cache reads");
assert.deepEqual(tracker.get("codex").sessionUsage, sessionUsage);
assert.equal(tracker.get("codex").updatedAt, 100);
assert.equal(tracker.get("pi").tokens, 0, "sessions are isolated");
tracker.model("codex", "openai/model-b"); await flush();
assert.equal(tracker.get("codex").lastRequest, undefined);
calls.shift().resolve(reply(90000, { model: "openai/model-a" })); await flush();
assert.equal(tracker.get("codex").state, "waiting");
tracker.refresh("codex"); await flush();
calls.shift().resolve(reply(10000, { model: "openai/model-b", lastRequest: { inputTokens: 9700, cachedInputTokens: 0, outputTokens: 300 } })); await flush();
assert.equal(tracker.get("codex").lastRequest.cachedInputTokens, 0);
assert.equal(tracker.get("codex").tokens, 10000, "matching native snapshot resolves the model gate");

tracker.refresh("codex"); await flush();
calls.shift().resolve(reply(null, { model: "openai/model-b", lastRequest, sessionUsage })); await flush();
assert.equal(tracker.get("codex").tokens, undefined);
assert.deepEqual(tracker.get("codex").lastRequest, lastRequest, "missing capacity still permits measured cache reads");
tracker.refresh("codex"); await flush();
calls.shift().resolve(reply(10000, { model: "openai/model-b", lastRequest: { ...lastRequest, cachedInputTokens: lastRequest.inputTokens + 1 } })); await flush();
assert.equal(tracker.get("codex").lastRequest, undefined, "invalid counters cannot produce negative fresh tokens");

tracker.selection("codex", true); tracker.refresh("codex"); await flush();
assert.equal(calls.length, 0, "no stats while selecting a model");
tracker.selection("codex", false); await flush();
calls.shift().reject(new Error("connection failed")); await flush();
assert.equal(tracker.get("codex").state, "stale");
tracker.refresh("codex"); await flush();
calls.shift().resolve(reply(-1)); await flush();
assert.equal(tracker.get("codex").tokens, 10000, "invalid data cannot corrupt the last reading");

tracker.connect("old", false); await flush();
calls.shift().resolve({ success: false, error: "Unknown command: get_session_stats" }); await flush();
tracker.refresh("old"); await flush();
assert.equal(calls.length, 0);
assert.equal(tracker.get("old").state, "unavailable");
tracker.connect("old", false); await flush();
calls.shift().reject(new Error('the agent did not answer "get_session_stats" within 5s')); await flush();
tracker.refresh("old"); await flush(); assert.equal(calls.length, 0);
assert.equal(tracker.get("old").state, "unavailable");
assert.ok(notifications > 0);
tracker.dispose();
console.log("Context snapshots: all checks passed");
