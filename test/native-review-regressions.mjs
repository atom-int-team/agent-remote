// Lifecycle failures from the branch review, without SSH or model requests.
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,rmSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {loadConfig} from '../packages/hub/dist/config.js';
import {SessionRegistry} from '../packages/hub/dist/session-registry.js';
import {McodexRunner} from '../packages/hub/dist/hosts/mcodex-runner.js';
import {RunnerLink} from '../packages/hub/dist/runner-link.js';
import {McodexHandoff} from '../packages/hub/dist/mcodex-handoff.js';

const tick=()=>new Promise(resolve=>setImmediate(resolve));
const dir=mkdtempSync(join(tmpdir(),'native-review-regressions-'));
let registry,restored;
const originalMove=McodexHandoff.prototype.move;
try {
 const configPath=join(dir,'config.toml');
 writeFileSync(configPath,'[pi]\nenabled=false\n[llm]\nproxy=false\n[hosts.lab]\nrunner="slurm"\nssh_alias="lab"\npartition="agent"\nmcodex_nodes=["cnode04","cnode05"]\nmcodex_handoff=true\n');
 const config=loadConfig(configPath);config.stateDir=dir;
 registry=new SessionRegistry(config,()=>{});
 const entry=registry.hosts.get('lab@cnode04'),commands=[];
 let connected=true;
 Object.defineProperty(entry.link,'connected',{get:()=>connected});
 entry.link.send=command=>{commands.push(command);return connected};
 const live=async()=>{
  const session=await registry.create({host:'lab@cnode04',agent:'codex',deferStart:true});
  session.state='running';registry.opened.add(session.meta.sessionId);return session;
 };

 // A failure before the runner write is not ambiguous. Post-write loss is.
 const prompt=await live(),pid=prompt.meta.sessionId;
 prompt.meta.publicHost=undefined; // No ownership SSH in this isolated test.
 registry.opened.delete(pid);
 registry.openSession=async()=>{};registry.waitUntilOpened=async()=>{};
 await assert.rejects(registry.nativePrompt(pid,'test',{requestId:'before'}),e=>e.code==='not_sent');
 registry.opened.add(pid);connected=false;
 await assert.rejects(registry.nativePrompt(pid,'test',{requestId:'link-down'}),e=>e.code==='not_sent');
 connected=true;
 const sending=registry.nativePrompt(pid,'test',{requestId:'after'});
 await tick();registry.failPendingRpc(pid,'connection lost after write');
 await assert.rejects(sending,e=>e.code==='delivery_unconfirmed');

 // Deferred archive cleanup must attach to an existing child, never spawn one.
 const archived=await live(),aid=archived.meta.sessionId;
 archived.meta.native={subagent:{parentThreadId:'parent',readOnly:true}};
 connected=false;await registry.archive(aid);connected=true;commands.length=0;
 await registry.reattachAll('lab@cnode04');
 const opening=commands.find(c=>c.sessionId===aid && c.type==='open');
 assert.equal(opening.attachOnly,true);
 assert.equal(opening.env.AGENT_REMOTE_SESSION_ID,aid);
 assert.equal(opening.env.AGENT_REMOTE_CODEX_PARENT_THREAD_ID,'parent');
 assert.equal(opening.env.AGENT_REMOTE_CODEX_READ_ONLY,'1');
 registry.onRunnerMessage('lab@cnode04',{type:'opened',sessionId:aid,replayOnly:true,resumed:true,seq:0});
 assert.equal(registry.metas.get(aid).nativeDetachPending,false,'ended child needs no detach');

 // Removal persists cleanup separately from the deleted chat; startup restores
 // it. The cleanup handshake uses only attachOnly/open, attach and detach.
 const removed=await live(),rid=removed.meta.sessionId;
 connected=false;await registry.close(rid);
 assert.equal(registry.get(rid),undefined);
 assert.equal(existsSync(join(dir,'native-detaches',rid+'.json')),true);
 const startupCalls=[];
 // Also persist an interrupted native chat to verify startup is probe-only.
 registry.updateMeta(pid,{nativeInterrupted:true});
 await registry.shutdown();registry=undefined;
 restored=new SessionRegistry(config,()=>{});
 restored.ensureAttached=async(id,opts)=>startupCalls.push({id,opts});
 const restoredEntry=restored.hosts.get('lab@cnode04'),cleanup=[];
 Object.defineProperty(restoredEntry.link,'connected',{get:()=>true});
 restoredEntry.link.send=command=>{cleanup.push(command);return true};
 await tick();
 assert.deepEqual(startupCalls.find(c=>c.id===pid)?.opts,{probeOnly:true});
 assert.equal(cleanup.find(c=>c.type==='open' && c.sessionId===rid)?.attachOnly,true);
 restored.onRunnerMessage('lab@cnode04',{type:'opened',sessionId:rid,resumed:true,seq:5});
 assert.equal(cleanup.some(c=>c.type==='attach' && c.sessionId===rid),true);
 const detach=cleanup.find(c=>c.type==='send' && c.sessionId===rid);
 assert.equal(JSON.parse(detach.line).type,'detach');
 // A transport receipt alone does not clear the durable cleanup obligation.
 restored.onRunnerMessage('lab@cnode04',{type:'sent',sessionId:rid,id:detach.id});
 assert.equal(existsSync(join(dir,'native-detaches',rid+'.json')),true);
 restored.onRunnerMessage('lab@cnode04',{type:'line',sessionId:rid,seq:6,line:JSON.stringify({type:'response',id:detach.id,success:true})});
 assert.equal(existsSync(join(dir,'native-detaches',rid+'.json')),false);
 assert.equal(cleanup.some(c=>c.type==='close'),false,'cleanup must not stop native work');

 // Handoff completion must wake both routes, including unrelated views.
 const moving=await restored.create({host:'lab@cnode04',agent:'codex',deferStart:true});
 const other=await restored.create({host:'lab@cnode05',agent:'codex',deferStart:true});
 moving.state=other.state='running';
 restored.agentSessionFiles.set(moving.meta.sessionId,'move-thread');
 const index=new McodexHandoff(config).history.ownership('lab');
 index.claim({threadId:'move-thread',sources:[{sourceId:'cnode04',codexHome:'/codex/nodes/cnode04',recordDigests:[]}]},'cnode04');
 restored.detachNativeForHandoff=async()=>{};
 McodexHandoff.prototype.move=async()=>{};
 startupCalls.length=0;
 await restored.nativeHandoff(moving.meta.sessionId,'move','cnode05');
 for(const id of [moving.meta.sessionId,other.meta.sessionId]) assert.deepEqual(startupCalls.find(c=>c.id===id)?.opts,{probeOnly:true});

 // At both coalescing layers, a user start waiting on a failed probe retries
 // once with startup authorization; it does not submit competing allocations.
 for (const layer of ['runner','link']) {
  const runner=new McodexRunner({name:'test'}, {log(){}});
  const calls=[];let rejectProbe;
  runner.start=async(_report,probeOnly)=>{
   calls.push(probeOnly);
   if(probeOnly) await new Promise((_,reject)=>{rejectProbe=reject});
   return {localPort:0};
  };
  const link=new RunnerLink(runner,{});
  link.doConnect=async(report,opts)=>{await runner.ensure(report,opts)};
  const target=layer==='runner'?runner:link;
  const probe=target.ensure(()=>{},{probeOnly:true});
  const refused=assert.rejects(probe,e=>e.code==='allocation_absent');
  const explicit=target.ensure(()=>{});
  rejectProbe(Object.assign(Error('absent'),{code:'allocation_absent'}));
  await refused;await explicit;
  assert.deepEqual(calls,[true,false],layer);
 }
 console.log('PASS native delivery boundaries, durable detach, startup/handoff probes and concurrent user starts');
} finally {
 McodexHandoff.prototype.move=originalMove;
 await registry?.shutdown();await restored?.shutdown();rmSync(dir,{recursive:true,force:true});
}
