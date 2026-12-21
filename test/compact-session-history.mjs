import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { SessionLog, collapseReplay } from '../packages/hub/dist/session-log.js';
import { projectEntries } from '../packages/hub/dist/projection.js';
const root = mkdtempSync(join(tmpdir(),'compact-history-'));
try {
 const src=join(root,'source');mkdirSync(src);
 const meta={sessionId:'fixture',host:'test',cwd:'/tmp',createdAt:1};
 let seq=0;const entries=[];
 const event=e=>entries.push({type:'event',sessionId:'fixture',event:e,rseq:++seq,seq,ts:seq});
 for(let turn=0;turn<3;turn++) {
  event({type:'user_message',text:`question ${turn}`});event({type:'agent_start'});
  for(let i=1;i<=100;i++) {
   const message={role:'assistant',content:[{type:'text',text:`answer ${turn} `+'abc'.repeat(i)}]};
   event({type:'message_update',message,assistantMessageEvent:{partial:message,delta:'abc'}});
  }
  const message={role:'assistant',content:[{type:'thinking',thinking:'full reasoning '.repeat(100)},{type:'text',text:`final answer ${turn}`} ]};
  event({type:'message_end',message});
  event({type:'tool_execution_start',toolCallId:`t${turn}`,toolName:'bash',args:{command:'echo hello'}});
  event({type:'tool_execution_end',toolCallId:`t${turn}`,toolName:'bash',result:{content:[{type:'text',text:'hello'}]}});
  event({type:'turn_end',message});event({type:'agent_end',messages:[message]});
 }
 writeFileSync(join(src,'fixture.jsonl'),entries.map(JSON.stringify).join('\n')+'\n');
 const stage=join(root,'stage');
 const result=spawnSync('python3',['-B','-c',`import importlib.util,pathlib; s=importlib.util.spec_from_file_location('c','scripts/compact-session-logs.py'); c=importlib.util.module_from_spec(s); s.loader.exec_module(c); root=pathlib.Path(${JSON.stringify(stage)}); (root/'compacted').mkdir(parents=True); c.compact(pathlib.Path(${JSON.stringify(src)})/'fixture.jsonl',root/'compacted'/'fixture.jsonl',root/'backup.gz',tail_bytes=0)`],{encoding:'utf8'});
 assert.equal(result.status,0,result.stderr);
 const original=new SessionLog(src,meta),compact=new SessionLog(join(stage,'compacted'),meta);
 const limits={maxEntries:1000,maxBytes:1000000};
 assert.equal(original.seq,compact.seq);assert.equal(original.runnerSeq,compact.runnerSeq);
 assert.deepEqual(compact.historyBefore(undefined,limits),original.historyBefore(undefined,limits));
 assert.deepEqual(projectEntries(await compact.replay(0),limits),projectEntries(await original.replay(0),limits));
 for(const row of entries.filter(e=>e.event.type==='message_end'))
  assert.deepEqual(await compact.reasoningAt(row.seq),await original.reasoningAt(row.seq));
 for(let turn=0;turn<3;turn++) {
  const row=entries.find(e=>e.event.type==='tool_execution_start'&&e.event.toolCallId===`t${turn}`);
  assert.deepEqual(await compact.stepsBetween(row.seq,row.seq+1,limits),await original.stepsBetween(row.seq,row.seq+1,limits));
 }
 assert.equal(collapseReplay(await compact.replay(0)).length,collapseReplay(await original.replay(0)).length);
 console.log('PASS real SessionLog: identical history, agent projection, reasoning, tool details, cursors and collapsed replay count');
} finally {rmSync(root,{recursive:true,force:true});}
