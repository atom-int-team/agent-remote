import assert from 'node:assert/strict';
import {build} from 'esbuild';
import {mkdtempSync,rmSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
const dir=mkdtempSync(join(tmpdir(),'child-history-'));
try {
 await build({entryPoints:['packages/hub/src/session-log.ts'],outfile:join(dir,'log.mjs'),bundle:true,platform:'node',format:'esm',logLevel:'silent'});
 const {SessionLog}=await import(join(dir,'log.mjs'));
 const meta={sessionId:'child',host:'lab',cwd:'/work',createdAt:1,native:{threadId:'child-thread',subagent:{parentThreadId:'parent',readOnly:true},inheritedTurnIds:['parent-turn']}};
 const log=new SessionLog(dir,meta);
 for(const turn of ['parent-turn','child-turn']) {
  const event=e=>log.append({type:'event',sessionId:'child',event:{...e,nativeKey:`child-thread/${turn}/${e.type}`,nativeRevision:'1'}});
  event({type:'user_message',text:'identical question'});
  event({type:'tool_execution_end',toolCallId:turn,toolName:'commandExecution',result:{content:[{type:'text',text:turn}]},nativeActivity:true});
  event({type:'message_end',message:{role:'assistant',content:[{type:'text',text:'identical answer'}]}});
 }
 log.flush();
 for(const view of [log,new SessionLog(dir,meta)]) {
  const replay=await view.replay(0);
  assert.equal(replay.length,3);
  assert.ok(replay.every(e=>e.event.nativeKey.includes('/child-turn/')));
  const page=view.historyBefore(undefined,{maxEntries:100,maxBytes:100000});
  assert.equal(page.hasOlder,false);
  assert.ok(!JSON.stringify(page.entries).includes('parent-turn'),'filter before activity folding');
  assert.ok(JSON.stringify(page.entries).includes('identical answer'));
  const steps=await view.stepsBetween(1,view.seq,{maxEntries:100,maxBytes:100000});
  assert.ok(!JSON.stringify(steps).includes('parent-turn'),'lazy tool details filter inherited items');
 }
 assert.ok(readFileSync(join(dir,'child.jsonl'),'utf8').includes('parent-turn'),'native and hub history retained');
 const parentView=new SessionLog(dir,{...meta,native:{...meta.native,subagent:undefined}});
 assert.equal((await parentView.replay(0)).length,6,'ordinary parent view unaffected');
 console.log('PASS child history: memory/disk replay, bounded pages, lazy tools, original preservation');
} finally {rmSync(dir,{recursive:true,force:true});}
