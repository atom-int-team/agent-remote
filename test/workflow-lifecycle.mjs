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
let model={provider:'test',id:'wrong'}, streaming=false, retryWaiting=false;
const emit=x=>process.stdout.write(JSON.stringify(x)+'\\n');
const call=async x=>{const r=await fetch(process.env.AGENT_REMOTE_CONTROL_URL+'/control',{method:'POST',headers:{authorization:'Bearer '+process.env.AGENT_REMOTE_CONTROL_TOKEN,'content-type':'application/json'},body:JSON.stringify(x)});const d=await r.json();if(!r.ok)throw new Error(d.error);return d;};
createInterface({input:process.stdin}).on('line',async line=>{const m=JSON.parse(line);
 if(m.type==='get_state')emit({type:'response',id:m.id,success:true,data:{model,isStreaming:streaming,sessionFile:${JSON.stringify(join(stateDir, 'context.jsonl'))}}});
 else if(m.type==='get_available_models')emit({type:'response',id:m.id,success:true,data:{models:[{provider:'test',id:'wanted'},{provider:'test',id:'wrong'}]}});
 else if(m.type==='set_model'){model={provider:m.provider,id:m.modelId};emit({type:'response',id:m.id,success:true});}
 else if(m.type==='get_commands')emit({type:'response',id:m.id,success:true,data:{commands:[]}});
 else if(m.type==='abort' && retryWaiting){
  retryWaiting=false;streaming=false;
  emit({type:'auto_retry_end',success:false,attempt:1,finalError:'Retry cancelled'});
  emit({type:'agent_settled'});
 }
 else if(m.type==='prompt'){
  streaming=true;emit({type:'agent_start'});
  try {
   if(m.message==='external')await call({op:'watch_create',kind:'slurm_job',host:'remote',spec:{jobId:'42'}});
   else if(m.message.includes('rewatch'))await call({op:'watch_create',kind:'slurm_job',host:'remote',spec:{jobId:'43'}});
   else if(m.message.startsWith('clarify')||m.message.includes('quiet'))await new Promise(r=>setTimeout(r,30));
   else if(m.message==='broken')throw new Error('terminated');
   else if(m.message==='retry-cancel' || m.message==='retry-exhausted'){
    emit({type:'message_end',message:{role:'assistant',stopReason:'error',errorMessage:'rate limited',content:[]}});emit({type:'agent_end'});
    emit({type:'auto_retry_start',attempt:1,maxAttempts:1,delayMs:60000,errorMessage:'rate limited'});
    if(m.message==='retry-cancel'){retryWaiting=true;return;}
    await new Promise(r=>setTimeout(r,30));
    // Exhaustion follows another failed attempt; no further agent_end follows retry_end.
    emit({type:'agent_start'});
    emit({type:'message_end',message:{role:'assistant',stopReason:'error',errorMessage:'rate limited',content:[]}});emit({type:'agent_end'});
    streaming=false;emit({type:'auto_retry_end',success:false,attempt:1,finalError:'Retry limit reached'});
    emit({type:'agent_settled'});return;
   }
   else if(m.message==='flaky'){
    // Pi 0.85's order: the failed turn ends, THEN the retry starts and succeeds.
    emit({type:'message_end',message:{role:'assistant',stopReason:'error',errorMessage:'terminated',content:[]}});emit({type:'agent_end'});
    await new Promise(r=>setTimeout(r,50));
    emit({type:'auto_retry_start',attempt:1,maxAttempts:3,delayMs:50,errorMessage:'terminated'});emit({type:'agent_start'});
    await new Promise(r=>setTimeout(r,30));emit({type:'auto_retry_end',success:true,attempt:1});
   }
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
let watches = new WatchRegistry({ config, registry, notifier, log: () => { }, exec: async (_alias, command) => ({ code: 0, stdout: command.includes('sacct') ? '42|COMPLETED|0:0' : jobDone ? '42|COMPLETED|1:00||node' : '42|RUNNING|0:10||node', stderr: '' }) });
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
	// 2026-10-11: the parent relayed a clarification while the child's job ran, the
	// child acknowledged it and ended its turn, and the parent was woken with
	// "partial" — then told the user the work was done.
	const extTask = registry.get(ext.sessionId).meta.task.id;
	const clarify = await call(pid, { op: 'session_say', sessionId: ext.sessionId, message: 'clarify: 16 moving images' }); assert.equal(clarify.ok, true, clarify.error);
	assert.equal(clarify.watchId, ext.watchId, 'a clarification keeps the parent watching the same task');
	await until(() => { const t = registry.get(ext.sessionId)?.meta.task; return t?.turnEnded && !registry.get(ext.sessionId).meta.pendingPrompt && !registry.isBusy(ext.sessionId); }, 'clarification acknowledged');
	assert.equal(registry.get(ext.sessionId).meta.task.status, 'waiting', 'an acknowledgement with its job still out is a wait, not a partial result');
	assert.equal(registry.get(ext.sessionId).meta.task.id, extTask, 'and the same task');
	for (const w of watches.list()) w.nextPollAt = 0; await watches.tick();
	assert.equal(watches.get(ext.watchId).status, 'active', 'so the parent is not woken by it');
	jobDone = true; for (const w of watches.list()) w.nextPollAt = 0; await watches.tick();
	await sleep(550); await notifier.flushWakeups();
	await until(() => registry.get(ext.sessionId)?.meta.task.status === 'completed', 'external resume');
	// The parent hears once the child has reported the verified result and settled.
	await until(async () => { for (const w of watches.list()) w.nextPollAt = 0; await watches.tick(); return watches.get(ext.watchId).status === 'fired'; }, 'parent woken by the verified result');
	console.log('PASS external-job dependency survives releasing the child and resumes to a verified result');
	console.log('PASS a clarification during a wait keeps the task and the parent\'s watch');
	// With nothing outstanding, the same acknowledgement is still a partial result.
	await until(() => registry.get(ext.sessionId)?.state === 'archived', 'completed child released');
	const late = await call(pid, { op: 'session_say', sessionId: ext.sessionId, message: 'clarify: anything else?' }); assert.equal(late.ok, true, late.error);
	assert.notEqual(late.watchId, ext.watchId, 'a message after an outcome is a new task');
	await until(() => registry.get(ext.sessionId)?.meta.task.status === 'partial', 'acknowledgement without dependencies');
	assert.notEqual(registry.get(ext.sessionId).meta.task.id, extTask);
	console.log('PASS without dependencies, a turn that reports nothing is still partial');
	// 2026-10-11: a stream broke with "terminated", Pi retried it successfully, and
	// the task stayed failed with that summary through every later turn.
	const flaky = await call(pid, { op: 'session_start', task: 'flaky' }); assert.equal(flaky.ok, true, flaky.error);
	await until(async () => { for (const w of watches.list()) w.nextPollAt = 0; await watches.tick(); return watches.get(flaky.watchId)?.status === 'fired'; }, 'retried turn settles');
	assert.equal(registry.get(flaky.sessionId).meta.task.status, 'partial', 'an error the agent retried successfully is not the outcome');
	assert.equal(registry.get(flaky.sessionId).meta.task.summary, undefined, 'and leaves no "terminated" behind');
	assert.equal(watches.get(flaky.watchId).lastState, 'partial', 'so the parent is not told it failed');
	const broken = await call(pid, { op: 'session_start', task: 'broken' }); assert.equal(broken.ok, true, broken.error);
	await until(() => registry.get(broken.sessionId)?.meta.task.turnEnded && !registry.isBusy(broken.sessionId), 'unretried failure');
	assert.equal(registry.get(broken.sessionId).meta.task.status, 'failed', 'an error nobody retries still fails the task');
	assert.equal(registry.get(broken.sessionId).meta.task.summary, 'terminated');
	console.log('PASS a provider error fails the task only if the agent does not retry it');
	for (const [task, status, summary] of [['retry-cancel', 'cancelled', 'Retry cancelled'], ['retry-exhausted', 'failed', 'Retry limit reached']]) {
		const child = await call(pid, { op: 'session_start', task }); assert.equal(child.ok, true, child.error);
		if (task === 'retry-cancel') {
			await until(async () => {
				const session = registry.get(child.sessionId);
				return session?.meta.task.status === 'running' && (await session.replay(0)).some(e => e.event?.type === 'auto_retry_start');
			}, 'retry backoff started');
			await registry.abort(child.sessionId);
		}
		await until(async () => { for (const w of watches.list()) w.nextPollAt = 0; await watches.tick(); return watches.get(child.watchId)?.status === 'fired'; }, task + ' parent notified');
		const current = registry.get(child.sessionId);
		assert.equal(current.meta.task.status, status);
		assert.equal(current.meta.task.summary, summary);
		assert.equal(current.meta.task.turnEnded, true);
		assert.equal(registry.isBusy(child.sessionId), false);
		assert.equal(watches.get(child.watchId).lastState, status);
		const persisted = JSON.parse(readFileSync(join(stateDir, 'sessions', child.sessionId + '.meta.json'), 'utf8'));
		assert.equal(persisted.task.status, status);
		assert.equal(persisted.task.turnEnded, true);
		await until(() => registry.get(child.sessionId)?.state === 'archived', task + ' child released');
	}
	console.log('PASS cancelled and exhausted retries settle, notify the parent, persist their outcome and release the child');
	// A genuine failure, then a wake-up: the new attempt must not wear the old failure.
	const own = await registry.create({ host: 'localdev', task: { id: 'own', status: 'running', updatedAt: Date.now() } }); const oid = own.meta.sessionId;
	await registry.prompt(oid, 'broken');
	await until(() => registry.get(oid)?.meta.task.status === 'failed' && registry.get(oid).meta.task.turnEnded && !registry.isBusy(oid), 'own session failed');
	await notifier.deliver({ event: 'watch_fired', title: 'rewatch check', body: 'Finished as COMPLETED.', watchId: 'w_rewatch' }, { kind: 'session', sessionId: oid });
	await sleep(550); await notifier.flushWakeups();
	await until(() => { const t = registry.get(oid)?.meta.task; return t?.status === 'waiting' && t?.turnEnded && !registry.isBusy(oid); }, 'woken attempt waiting on its new job');
	assert.equal(registry.get(oid).meta.task.summary, undefined, 'the woken attempt does not carry the earlier failure as its summary');
	for (const w of watches.list({ sessionId: oid })) watches.cancel(w.id);
	console.log('PASS a wake-up starts a clean attempt; the earlier failure stays in the transcript only');
	// A chat the user started, whose agent once reported an outcome. A quick
	// question afterwards is answered in the transcript; it is not a partial task.
	const chat = await registry.create({ host: 'localdev', task: { id: 'chat', status: 'completed', summary: 'Wrote HANDOFF.md', updatedAt: Date.now() } }); const cid = chat.meta.sessionId;
	const asked = chat.seq;
	await registry.prompt(cid, 'clarify: path for the handoff');
	await until(() => !registry.get(cid).meta.task && registry.list().find(x => x.sessionId === cid)?.completedSeq > asked && !registry.isBusy(cid), 'chat answered');
	const seen = await watches.observeSession({ spec: { sessionId: cid }, sinceSeq: asked, oneShot: true });
	assert.equal(seen.done, true);
	assert.match(seen.summary, /Reported clarify: path for the handoff/, 'a watch on the chat quotes its answer, not "ended its turn without recording a task outcome"');
	assert.equal(registry.list().find(x => x.sessionId === cid).task, undefined, 'and nobody is shown a partial result');
	console.log('PASS a reply in a chat the user started is a reply, not a partial task');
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
	await until(() => registry.timings.recent().some(turn => turn.sessionId === durable.meta.sessionId &&
		turn.outcome === 'done' && turn.stages.workflow !== undefined), 'completed turn timing across the workflow reload');
	await until(() => registry.get(cold.meta.sessionId)?.meta.task.status === 'completed', 'cold catalog model');
	assert.equal(registry.list().find(s => s.sessionId === cold.meta.sessionId).observedModel, 'test/wanted');
	console.log('PASS queued task and outcome survive hub restart, including a cold model catalog');
} finally { await control.stop(); notifier.stop(); await registry.shutdown(); for (const testRegistry of testRegistries) for (const entry of testRegistry.hosts.values()) if (entry.config.runner === "local") await entry.runner.shutdown(); rmSync(stateDir, { recursive: true, force: true }); }
