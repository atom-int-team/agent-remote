// Real registry/control/runner, deterministic agent: no cluster or model account needed.
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, chmodSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { SessionRegistry } from '../packages/hub/dist/session-registry.js';
import { builtinHostAgents } from '../packages/hub/dist/config.js';
import { createControlServer } from '../packages/hub/dist/control.js';
import { WatchRegistry } from '../packages/hub/dist/watches.js';
import { Notifier } from '../packages/hub/dist/notify.js';
import { Presence } from '../packages/hub/dist/presence.js';
const probe = createServer(); await new Promise(r => probe.listen(0, '127.0.0.1', r)); const port = probe.address().port; await new Promise(r => probe.close(r));
const stateDir = mkdtempSync(join(tmpdir(), 'workflow-test-')); const agent = join(stateDir, 'agent.mjs');
writeFileSync(agent, `#!/usr/bin/env node
import { createInterface } from 'node:readline';
let model={provider:'test',id:'wrong'}, streaming=false;
const emit=x=>process.stdout.write(JSON.stringify(x)+'\\n');
const call=async x=>{const r=await fetch(process.env.AGENT_REMOTE_CONTROL_URL+'/control',{method:'POST',headers:{authorization:'Bearer '+process.env.AGENT_REMOTE_CONTROL_TOKEN,'content-type':'application/json'},body:JSON.stringify(x)});const d=await r.json();if(!r.ok)throw new Error(d.error);return d;};
createInterface({input:process.stdin}).on('line',async line=>{const m=JSON.parse(line);
 if(m.type==='get_state')emit({type:'response',id:m.id,success:true,data:{model,isStreaming:streaming,sessionFile:${JSON.stringify(join(stateDir, 'context.jsonl'))}}});
 else if(m.type==='get_available_models')emit({type:'response',id:m.id,success:true,data:{models:[{provider:'test',id:'wanted'},{provider:'test',id:'wrong'}]}});
 else if(m.type==='set_model'){model={provider:m.provider,id:m.modelId};emit({type:'response',id:m.id,success:true});}
 else if(m.type==='get_commands')emit({type:'response',id:m.id,success:true,data:{commands:[]}});
 else if(m.type==='prompt'){
  streaming=true;emit({type:'agent_start'});
  try {
   if(m.message==='external')await call({op:'watch_create',kind:'slurm_job',host:'remote',spec:{jobId:'42'}});
   else {await new Promise(r=>setTimeout(r,m.message==='hold'?1200:30));await call({op:'session_result',status:'completed',summary:'Verified '+m.message,artifacts:['/work/report.md']});}
   emit({type:'message_end',message:{role:'assistant',content:[{type:'text',text:'Reported '+m.message}],model:model.id}});
  } catch(error){emit({type:'message_end',message:{role:'assistant',stopReason:'error',errorMessage:error.message,content:[]}});}
  streaming=false;emit({type:'agent_end'});
 }
});
`); chmodSync(agent, 0o755);
// Declared as atom-cli, with the recipe its former built-in had: sessions of that
// agent from before workflow versions existed are the ones a restart reloads.
const host = { name: 'localdev', runner: 'local', sshAlias: '', defaultCwd: stateDir, runnerPath: '', transport: 'proxyjump', jobName: 'workflow-test', agent: 'atom-cli', agentDefs: builtinHostAgents({ agents: { 'atom-cli': { command: [agent, '--mode', 'rpc'], model_args: ['--model', '{model}'], resume_args: ['--session', '{resume}'], system_prompt_args: ['--append-system-prompt', '{system_prompt}'], model_catalog_command: 'agent-remote-models' } } }) };
host.agentDefs["atom-cli"].models = ["test/wanted", "test/wrong"];
const config = { server: { bind: '127.0.0.1', port: 0 }, llm: { proxy: false, proxyPort: 8787 }, supervision: { renewBeforeMinutes: 15, idleTimeoutMinutes: 120, heartbeatSeconds: 20 }, notify: { enabled: true, webhookFormat: 'json', webhookHeaders: {}, debounceSeconds: 30, maxWakeupsPerHour: 20 }, watches: { enabled: true, minIntervalSeconds: 1, defaultIntervalSeconds: 1, maxHours: 48, maxLive: 32, maxPerSession: 8, outputBytes: 2048, failuresBeforeAlarm: 3 }, hosts: { localdev: host, remote: { ...host, name: 'remote', runner: 'login', sshAlias: 'fake' } }, agentControl: { enabled: true, port, hosts: [], maxDepth: 2, maxChildren: 1, maxLive: 1, readLimit: 200, readBytes: 32768 }, stateDir, configPath: join(stateDir, 'config.toml') };
let registry = new SessionRegistry(config, () => { });
const testRegistries = [registry];
let notifier = new Notifier({ config: config.notify, registry, presence: new Presence(), log: () => { }, stateDir });
let jobDone = false;
let watches = new WatchRegistry({ config, registry, notifier, log: () => { }, exec: async () => ({ code: 0, stdout: jobDone ? 'COMPLETED|1:00||node' : 'RUNNING|0:10||node', stderr: '' }) });
let control = createControlServer({ config, registry, watches, log: () => { } }); await control.start();
const token = id => JSON.parse(readFileSync(join(stateDir, 'sessions', id + '.meta.json'))).controlToken;
const call = async (id, body) => { const r = await fetch('http://127.0.0.1:' + port + '/control', { method: 'POST', headers: { authorization: 'Bearer ' + token(id), 'content-type': 'application/json' }, body: JSON.stringify(body) }); return { ...await r.json(), httpStatus: r.status }; };
const until = async (fn, label) => { for (let i = 0; i < 300; i++) { if (await fn()) return; await sleep(50); } throw new Error('Timed out: ' + label + ' ' + JSON.stringify(registry.list())); };
try {
	const parent = await registry.create({ host: 'localdev' }); const pid = parent.meta.sessionId;
	const a = await call(pid, { op: 'session_start', task: 'hold', model: 'test/wanted' }); assert.equal(a.ok, true, a.error);
	const b = await call(pid, { op: 'session_start', task: 'second' }); assert.equal(b.ok, true, b.error);
	assert.equal(registry.get(b.sessionId).meta.task.status, 'queued');
	const duplicate = await call(pid, { op: 'watch_create', kind: 'session', spec: { sessionId: a.sessionId }, label: 'Duplicate' }); assert.equal(duplicate.watch.watchId, a.watchId);
	const stop = await call(pid, { op: 'session_stop', sessionId: a.sessionId }); assert.equal(stop.ok, false); assert.match(stop.error, /unfinished/);
	await until(() => registry.get(a.sessionId)?.meta.task.status === 'completed', 'first result');
	assert.equal(registry.list().find(s => s.sessionId === a.sessionId).observedModel, 'test/wanted');
	await until(() => registry.get(b.sessionId)?.meta.task.status === 'completed', 'queued task');
	await until(() => registry.get(a.sessionId).state === 'archived', 'release');
	const read = await call(pid, { op: 'session_read', sessionId: a.sessionId });
	const wait = await call(pid, { op: 'session_wait', sessionId: a.sessionId, since: read.seq, timeoutSeconds: 1 }); assert.equal(wait.done, true); assert.equal(wait.hasNewOutput, false); assert.equal(wait.task.status, 'completed');
	console.log('PASS model reconciliation, bounded admission, deduplication, completion independent of read cursor, safe cleanup');
	// Let the original watch fire, then issue another task to the same preserved context.
	for (const w of watches.list()) w.nextPollAt = 0; await watches.tick();
	const follow = await call(pid, { op: 'session_say', sessionId: a.sessionId, message: 'followup' }); assert.ok(follow.watchId); assert.notEqual(follow.watchId, a.watchId);
	await until(() => registry.get(a.sessionId).meta.task.status === 'completed' && registry.get(a.sessionId).meta.task.summary.includes('followup'), 'followup');
	console.log('PASS archived follow-up resumes and automatically watches the next task');
	const ext = await call(pid, { op: 'session_start', task: 'external' }); assert.equal(ext.ok, true, ext.error);
	await until(() => registry.get(ext.sessionId)?.meta.task.status === 'waiting' && !registry.isBusy(ext.sessionId), 'external waiting');
	await until(() => registry.get(ext.sessionId)?.state === 'archived', 'waiting process released');
	for (const w of watches.list()) w.nextPollAt = 0; await watches.tick(); assert.equal(watches.get(ext.watchId).status, 'active');
	jobDone = true; for (const w of watches.list()) w.nextPollAt = 0; await watches.tick();
	await sleep(550); await notifier.flushWakeups();
	await until(() => registry.get(ext.sessionId)?.meta.task.status === 'completed', 'external resume');
	console.log('PASS external-job dependency survives releasing the child and resumes to a verified result');
	// Keep a queued task durable across a hub restart, without starting an agent yet.
	const durable = await registry.create({ host: 'localdev', parentId: pid, createdBy: 'agent', deferStart: true, pendingPrompt: 'after restart', task: { id: 'durable', status: 'queued', updatedAt: Date.now() } });
	// Simulate a queued continuation with context saved by an older extension.
	registry.updateMeta(durable.meta.sessionId, { agentSessionFile: join(stateDir, 'context.jsonl') });
	await control.stop(); notifier.stop(); await registry.shutdown();
	host.agentDefs['atom-cli'].models = [];
	registry = new SessionRegistry(config, () => { }); testRegistries.push(registry);
	const cold = await registry.create({ host: 'localdev', parentId: pid, createdBy: 'agent', model: 'test/wanted', deferStart: true, pendingPrompt: 'cold catalog', task: { id: 'cold', status: 'queued', updatedAt: Date.now() } }); notifier = new Notifier({ config: config.notify, registry, presence: new Presence(), log: () => { }, stateDir }); watches = new WatchRegistry({ config, registry, notifier, log: () => { } }); control = createControlServer({ config, registry, watches, log: () => { } }); await control.start();
	await until(() => registry.get(durable.meta.sessionId)?.meta.task.status === 'completed', 'restart queue');
	assert.equal(registry.get(durable.meta.sessionId).meta.task.summary, 'Verified after restart');
	await until(() => registry.get(cold.meta.sessionId)?.meta.task.status === 'completed', 'cold catalog model');
	assert.equal(registry.list().find(s => s.sessionId === cold.meta.sessionId).observedModel, 'test/wanted');
	console.log('PASS queued task and outcome survive hub restart, including a cold model catalog');
} finally { await control.stop(); notifier.stop(); await registry.shutdown(); for (const testRegistry of testRegistries) for (const entry of testRegistry.hosts.values()) if (entry.config.runner === "local") await entry.runner.shutdown(); rmSync(stateDir, { recursive: true, force: true }); }
