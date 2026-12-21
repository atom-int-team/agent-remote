// Native adapter lifecycle in the registry: exits, resumed opens, idle
// reconnects, thread routing and history pins. No SSH, no cluster.
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {loadConfig} from '../packages/hub/dist/config.js';
import {SessionRegistry} from '../packages/hub/dist/session-registry.js';
import {McodexHistory} from '../packages/hub/dist/mcodex-history.js';
const dir=mkdtempSync(join(tmpdir(),'mcodex-lifecycle-'));
const originalTimeout=globalThis.setTimeout;
const originalChoose=McodexHistory.prototype.chooseOwner, originalList=McodexHistory.prototype.list;
let registry;
try {
 const path=join(dir,'config.toml');
 writeFileSync(path,'[pi]\nenabled=false\n[llm]\nproxy=false\n[hosts.lab]\nrunner="slurm"\nssh_alias="lab"\npartition="agent"\nmcodex_nodes=["cnode04","cnode05"]\n');
 const config=loadConfig(path);config.stateDir=dir;
 registry=new SessionRegistry(config,()=>{});
 const entry=registry.hosts.get('lab@cnode04');
 let connected=true;
 Object.defineProperty(entry.link,'connected',{get:()=>connected});
 const sent=[];entry.link.send=command=>{sent.push(command);return true};
 const live=async()=>{
  const session=await registry.create({host:'lab@cnode04',agent:'codex',deferStart:true});
  session.state='running';registry.opened.add(session.meta.sessionId);
  return session;
 };

 // ── an exited adapter is reopened, with its own reason, a bounded number of times
 const crashed=await live(), id=crashed.meta.sessionId;
 registry.recordNativeState(id,{threadId:'thread-crash',node:'cnode04',generation:'g1',turnId:'turn-live'});
 assert.equal(registry.isBusy(id),true);
 const reopened=[];
 const originalEnsureAttached=registry.ensureAttached;
 registry.ensureAttached=async sessionId=>{reopened.push(sessionId)};
 const timers=[];
 globalThis.setTimeout=(callback,delay)=>{timers.push({callback,delay});return {unref(){}}};
 registry.onRunnerMessage('lab@cnode04',{type:'stderr',sessionId:id,text:'native Codex: Managed daemon/proxy version mismatch'});
 registry.onRunnerMessage('lab@cnode04',{type:'exited',sessionId:id,code:1});
 assert.equal(crashed.state,'reconnecting');
 assert.match(crashed.detail,/version mismatch/,'the adapter\'s own reason reaches the session');
 assert.equal(registry.streaming.has(id),false,'live turn state is not left claiming the turn');
 assert.equal(registry.isBusy(id),true,'the daemon turn may still run: it stays busy until reconciled');
 assert.equal(timers.at(-1).delay,1000);
 timers.at(-1).callback();
 await new Promise(resolve=>setImmediate(resolve));
 assert.deepEqual(reopened,[id],'a reopen is scheduled instead of waiting for the next prompt');
 for(const delay of [5000,30_000]) {
  registry.onRunnerMessage('lab@cnode04',{type:'exited',sessionId:id,code:1});
  assert.equal(timers.at(-1).delay,delay);
 }
 const scheduled=timers.length;
 registry.onRunnerMessage('lab@cnode04',{type:'exited',sessionId:id,code:1});
 assert.equal(timers.length,scheduled,'a refusal that keeps repeating stops retrying');
 assert.equal(crashed.state,'dead');
 assert.match(crashed.detail,/version mismatch/);
 // An adapter that ran for a while gets a fresh budget.
 const stable=await live(), stableId=stable.meta.sessionId;
 registry.onRunnerMessage('lab@cnode04',{type:'exited',sessionId:stableId,code:0});
 registry.onRunnerMessage('lab@cnode04',{type:'opened',sessionId:stableId,resumed:false,seq:0});
 registry.nativeReopens.get(stableId).openedAt=Date.now()-120_000;
 registry.onRunnerMessage('lab@cnode04',{type:'exited',sessionId:stableId,code:0});
 assert.equal(registry.nativeReopens.get(stableId).attempts,1);
 // Archive cancels a pending reopen; a link that is down leaves it to reattachAll.
 registry.rpc=async()=>({success:true,data:{}});
 await registry.archive(stableId);
 assert.equal(registry.nativeReopens.has(stableId),false);
 const offline=await live();
 connected=false;
 const before=timers.length;
 registry.onRunnerMessage('lab@cnode04',{type:'exited',sessionId:offline.meta.sessionId,code:-15});
 assert.equal(timers.length,before,'a runner going away is restored on reconnect, not here');
 connected=true;
 globalThis.setTimeout=originalTimeout;

 // An automatic retry remains probe-only even if the allocation disappears
 // before its timer fires, or during asynchronous preparation after it fires.
 registry.ensureAttached=originalEnsureAttached;
 const originalEnsure=entry.link.ensure, originalPrepare=registry.prepareNativeHome;
 const attempts=[];
 entry.link.ensure=async(_report,options)=>{attempts.push({connected,options})};
 try {
  for(const dropDuringPreparation of [false,true]) {
   connected=true;
   const retry=await live();
   globalThis.setTimeout=(callback,delay)=>{timers.push({callback,delay});return {unref(){}}};
   registry.onRunnerMessage('lab@cnode04',{type:'exited',sessionId:retry.meta.sessionId,code:1});
   globalThis.setTimeout=originalTimeout;
   let release;
   const preparation=new Promise(resolve=>{release=resolve});
   registry.prepareNativeHome=()=>preparation;
   if(!dropDuringPreparation) connected=false;
   timers.at(-1).callback();
   if(dropDuringPreparation) connected=false;
   release();
   await new Promise(resolve=>setImmediate(resolve));
   assert.deepEqual(attempts.at(-1),{connected:false,options:{probeOnly:true}},'automatic retries never authorize an allocation submission');
   retry.state='archived';
   registry.cancelNativeReopen(retry.meta.sessionId);
  }
  // Explicit user starts keep their ability to request an allocation.
  registry.prepareNativeHome=async()=>{};
  const explicit=await live();registry.opened.delete(explicit.meta.sessionId);
  await registry.ensureAttached(explicit.meta.sessionId);
  assert.equal(attempts.at(-1).options,undefined);
 } finally {
  entry.link.ensure=originalEnsure;registry.prepareNativeHome=originalPrepare;
  connected=true;globalThis.setTimeout=originalTimeout;
 }

 // ── a resumed open cancels the detach an archive left on that adapter
 const resumed=await live();
 registry.opened.delete(resumed.meta.sessionId);
 sent.length=0;
 registry.onRunnerMessage('lab@cnode04',{type:'opened',sessionId:resumed.meta.sessionId,resumed:true,seq:3});
 const lines=sent.filter(command=>command.type==='send').map(command=>JSON.parse(command.line));
 assert.equal(lines[0].type,'reattach');
 sent.length=0;
 registry.onRunnerMessage('lab@cnode04',{type:'opened',sessionId:resumed.meta.sessionId,resumed:false,seq:0});
 assert.equal(sent.some(command=>command.type==='send' && JSON.parse(command.line).type==='reattach'),false,'a fresh adapter has nothing to undo');

 // ── a repeated adapter report costs no meta write or roster push
 let writes=0;const persist=registry.persistMeta.bind(registry);
 registry.persistMeta=meta=>{writes++;persist(meta)};
 const state={threadId:'thread-repeat',node:'cnode04',generation:'g1',turnId:null,queue:[]};
 registry.recordNativeState(resumed.meta.sessionId,{...state});
 const first=writes;
 registry.recordNativeState(resumed.meta.sessionId,{...state});
 assert.equal(writes,first,'native_state and its get_state answer write once');
 registry.recordNativeState(resumed.meta.sessionId,{...state,model:'changed'});
 assert.equal(writes,first+1);
 registry.persistMeta=persist;

 // ── idle native sessions reconnect while their allocation lives, never after
 for(const session of registry.sessions.values()) if(session.meta.host==='lab@cnode04' && session!==resumed) session.state='archived';
 registry.recordNativeState(resumed.meta.sessionId,{...state,model:'idle'});
 assert.equal(registry.isBusy(resumed.meta.sessionId),false);
 entry.link.expiresAt=null;
 assert.equal(registry.allocationWanted('lab@cnode04'),false,'no known allocation: nothing to rejoin');
 entry.link.expiresAt=Date.now()+3_600_000;entry.link.allocationState='unknown';
 assert.equal(registry.allocationWanted('lab@cnode04'),true,'a tunnel blip on a live allocation reconnects idle sessions');
 entry.link.allocationState='released';
 assert.equal(registry.allocationWanted('lab@cnode04'),false);
 entry.link.allocationState='unknown';entry.runner.allocationEnded=true;
 assert.equal(registry.allocationWanted('lab@cnode04'),false,'a probe that found no allocation ends the rebuild');
 entry.runner.allocationEnded=false;entry.link.expiresAt=Date.now()-1;
 assert.equal(registry.allocationWanted('lab@cnode04'),false,'an expired allocation waits for explicit work');

 // ── a start abandoned by archive or removal does not rewrite the session
 const originalOpen=registry.openSession;
 let fail;registry.openSession=()=>new Promise((_,reject)=>{fail=reject});
 const waiting=await registry.create({host:'lab@cnode04',agent:'codex'});
 waiting.state='archived';
 fail(new Error('stopped waiting for mcodex on cnode04: no conversation needs it'));
 await new Promise(resolve=>setImmediate(resolve));
 assert.equal(waiting.state,'archived','an archived wait is not turned into a dead session');
 registry.openSession=originalOpen;

 // ── an existing thread is created where its history is owned
 const chosen=[];
 McodexHistory.prototype.chooseOwner=async function(host,threadId,_choose,source){chosen.push({host,threadId,source});return {node:'cnode05',thread:{threadId,cwd:'/work/project'},through:0,ownership:{}}};
 const routed=await registry.create({host:'lab',agent:'codex',threadId:'owned-thread',deferStart:true,createdBy:'agent'});
 assert.deepEqual(chosen,[{host:'lab',threadId:'owned-thread',source:undefined}]);
 assert.equal(routed.meta.host,'lab@cnode05','not whichever node happens to have a ready allocation');
 assert.equal(routed.meta.cwd,config.hosts.lab.defaultCwd,'resume needs no cwd check over SSH');
 assert.equal(routed.meta.history.threadId,'owned-thread');

 // ── the history page shows pins, for every agent asking about native history
 McodexHistory.prototype.list=async function(host,limit,cursor){return {threads:[{threadId:'owned-thread',resolution:'owned',ownerSource:'cnode05',sourceId:'cnode05',name:'n',cwd:'/w'}],hasMore:false,limit,cursor}};
 const page=await registry.codexHistoryPage('lab',5);
 assert.equal(page.threads[0].ownerSource,'cnode05');
 assert.equal(page.threads[0].activeSessionId,routed.meta.sessionId);
 console.log('mcodex native lifecycle: passed');
} finally {
 globalThis.setTimeout=originalTimeout;
 McodexHistory.prototype.chooseOwner=originalChoose;McodexHistory.prototype.list=originalList;
 await registry?.shutdown();rmSync(dir,{recursive:true,force:true});
}
