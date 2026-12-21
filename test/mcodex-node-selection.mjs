import assert from 'node:assert/strict';
import {chooseMcodexNode} from '../packages/hub/dist/hosts/mcodex-runner.js';
const config={name:'lab',sshAlias:'lab',partition:'agent',mcodexNodes:['cnode05','cnode04'],cpus:2};
const row=(node,state,idle=10,reason='none')=>`${node}|${state}|${24-idle}/${idle}/0/24|${reason}`;
const probe=(node,status,extra={})=>({node,status,...extra});
async function choose(rows,states,expected){
 const calls=[];
 const exec=async(_alias,command)=>{
  calls.push(command);
  if(command.startsWith('sinfo '))return {code:0,stdout:rows.join('\n'),stderr:''};
  assert.ok(command.includes('--probe'),'selection must never submit');
  const node=command.includes('cnode04')?'cnode04':'cnode05';
  assert.ok(states[node],`unavailable node ${node} must not be probed or selected`);
  return {code:0,stdout:JSON.stringify(states[node]),stderr:''};
 };
 if(expected instanceof RegExp)await assert.rejects(chooseMcodexNode(config,exec),expected);
 else assert.equal(await chooseMcodexNode(config,exec),expected);
 assert.ok(calls[0].startsWith('sinfo '),'scheduler checked before allocation reuse');
 return calls;
}
// The actual failure: an old conversation waits on drained04 while new chats
// must be able to start on05. Even a stale ready descriptor cannot override drain.
for(const state of ['drain','drng','down','idle*','idle~','maint','resv','unknown']){
 const calls=await choose([row('cnode04',state),row('cnode05','mix')],{cnode05:probe('cnode05','absent')},'cnode05');
 assert.equal(calls.length,2);
}
await choose([row('cnode04','drain',0,'batch job complete failure'),row('cnode05','down',0)],{},/No available mcodex compute node.*cnode04: drain.*cnode05: down/);
await choose([],{},/No available mcodex compute node/);
// Reuse an eligible running allocation, even if its node has no unused CPUs.
await choose([row('cnode04','alloc',0),row('cnode05','idle')],{cnode04:probe('cnode04','ready'),cnode05:probe('cnode05','absent')},'cnode04');
await choose([row('cnode04','mix',0),row('cnode05','idle')],{cnode04:probe('cnode04','starting'),cnode05:probe('cnode05','absent')},'cnode04');
// Resources-pending04 must not beat an eligible node that can start now.
await choose([row('cnode04','alloc',0),row('cnode05','idle')],{cnode04:probe('cnode04','pending'),cnode05:probe('cnode05','absent')},'cnode05');
// Reuse pending jobs on eligible nodes; busy is different from unavailable.
await choose([row('cnode04','mix'),row('cnode05','idle')],{cnode04:probe('cnode04','pending'),cnode05:probe('cnode05','absent')},'cnode04');
await choose([row('cnode04','alloc',0),row('cnode05','alloc',0)],{cnode04:probe('cnode04','pending'),cnode05:probe('cnode05','absent')},'cnode04');
await choose([row('cnode04','idle'),row('cnode05','idle')],{cnode04:probe('cnode04','absent'),cnode05:probe('cnode05','absent')},'cnode04');
// A drain transition after sinfo must fail closed, not use stale availability.
await choose([row('cnode04','idle'),row('cnode05','idle')],{cnode04:probe('cnode04','ready',{nodeUnavailable:true}),cnode05:probe('cnode05','absent')},'cnode05');
await choose([row('cnode04','idle'),row('cnode05','idle')],{cnode04:{status:'error',error:'This allocation predates phone access'},cnode05:probe('cnode05','absent')},'cnode05');
await choose(['cnode04|idle|invalid|none',row('cnode05','idle')],{cnode05:probe('cnode05','absent')},'cnode05');
console.log('mcodex node selection: drained/down/unresponsive nodes skipped; eligible allocations reused; available capacity wins; fixed histories untouched');
