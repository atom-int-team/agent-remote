// Replace an actual runner/agent process and verify autonomous continuation.
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { SessionRegistry } from "../packages/hub/dist/session-registry.js";
import { builtinHostAgents } from "../packages/hub/dist/config.js";

const dir = mkdtempSync(join(tmpdir(), "recovery-runner-"));
const agent = join(dir, "agent.mjs"), context = join(dir, "context.jsonl"), seen = join(dir, "seen.jsonl");
writeFileSync(agent, `#!/usr/bin/env node
import { createInterface } from 'node:readline';
import { appendFileSync, writeFileSync } from 'node:fs';
let streaming = false;
const emit = x => process.stdout.write(JSON.stringify(x)+'\\n');
createInterface({input:process.stdin}).on('line', line => {
 const m = JSON.parse(line);
 if(m.type === 'get_state') emit({type:'response',id:m.id,success:true,data:{isStreaming:streaming,isCompacting:false,sessionFile:${JSON.stringify(context)}}});
 if(m.type === 'prompt') {
  appendFileSync(${JSON.stringify(seen)},JSON.stringify({pid:process.pid,message:m.message,argv:process.argv})+'\\n');
  streaming=true; emit({type:'agent_start'});
  if(m.message === 'begin') {
   writeFileSync(${JSON.stringify(context)},'saved progress');
   emit({type:'tool_execution_start',toolCallId:'write',toolName:'write',args:{path:'progress'}});
   emit({type:'tool_execution_end',toolCallId:'write',toolName:'write',result:{content:[{type:'text',text:'saved'}]}});
  } else {
   emit({type:'message_end',message:{role:'assistant',content:[{type:'text',text:'Continued from saved progress'}],stopReason:'stop'}});
   streaming=false;emit({type:'agent_end'});emit({type:'agent_settled'});
  }
 }
});
`);
chmodSync(agent, 0o755);
const host = { name: "test", runner: "local", agent: "pi", defaultCwd: dir,
  agentDefs: builtinHostAgents({ agents: { pi: { command: [agent, "--mode", "rpc"] } } }) };
const registry = new SessionRegistry({ stateDir: dir, hosts: { test: host }, llm: { proxy: false, proxyPort: 0 },
  supervision: { heartbeatSeconds: 20, idleTimeoutMinutes: 120, idleGraceMinutes: 30, renewBeforeMinutes: 15 },
  watches: { enabled: false }, agentControl: { enabled: false, port: 0 } }, () => {});
const readSeen = () => existsSync(seen) ? readFileSync(seen, "utf8").trim().split('\n').map(JSON.parse) : [];
async function until(pred, label) {
  const deadline = Date.now() + 20_000;
  while (!pred()) { if (Date.now() > deadline) throw new Error(`Timed out: ${label}`); await sleep(25); }
}
try {
  const session = await registry.create({ host: "test" });
  const id = session.meta.sessionId;
  await until(() => registry.opened.has(id), "initial process");
  await registry.prompt(id, "begin");
  await until(() => registry.isStreaming(id) && existsSync(context), "partial progress");
  await registry.renew("test");
  await until(() => readSeen().length === 2 && !registry.isBusy(id), "automatic continuation");
  const prompts = readSeen();
  assert.notEqual(prompts[0].pid, prompts[1].pid, "the old process was really replaced");
  assert.ok(prompts[1].argv.includes(context), "new process receives saved session path");
  assert.match(prompts[1].message, /automated recovery/);
  const history = await session.replay(0);
  assert.equal(history.filter(e => e.event?.type === "wake_message" && e.event.source === "recovery").length, 1);
  assert.equal(history.filter(e => e.event?.type === "notice" && /Work resumed/.test(e.event.text)).length, 1);
  assert.ok(history.some(e => e.event?.message?.content?.[0]?.text === "Continued from saved progress"));
  console.log("PASS real process replacement restores context and continues once without user input");
} finally {
  await registry.shutdown();
  await registry.hosts.get("test").runner.shutdown();
  rmSync(dir, { recursive: true, force: true });
}
