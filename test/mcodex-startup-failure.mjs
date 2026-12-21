import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {McodexRunner} from '../packages/hub/dist/hosts/mcodex-runner.js';
const dir=mkdtempSync(join(tmpdir(),'mcodex-startup-'));
const originalPath=process.env.PATH;
const script=`#!/usr/bin/env node
const fs=require('node:fs');
const calls=fs.existsSync(process.env.MCODEX_TEST_CALLS)?JSON.parse(fs.readFileSync(process.env.MCODEX_TEST_CALLS,'utf8')):[];
calls.push(process.argv.slice(2));fs.writeFileSync(process.env.MCODEX_TEST_CALLS,JSON.stringify(calls));
const mode=process.env.MCODEX_TEST_MODE;
if(mode==='gone'){process.stdout.write(JSON.stringify({status:'absent',node:'cnode04'}));process.exit(0);}
if(mode==='queued'){process.stdout.write(JSON.stringify({status:'pending',jobId:'42',node:'cnode04',queueReason:'Resources'}));process.exit(0);}
process.stdout.write(JSON.stringify(calls.length===1?{status:'pending',jobId:'42',node:'cnode04',nodeUnavailable:true,nodeState:'drain',nodeReason:'batch job complete failure',queueReason:'ReqNodeNotAvail, UnavailableNodes:cnode04'}:process.env.MCODEX_TEST_MODE==='absent'?{status:'absent',node:'cnode04'}:{status:'starting',jobId:'43',node:'cnode04'}));
`;
writeFileSync(join(dir,'ssh'),script,{mode:0o700});
process.env.PATH=dir+':'+originalPath;
try{
 for(const mode of ['absent','replaced']){
  const calls=join(dir,mode+'.json');process.env.MCODEX_TEST_CALLS=calls;process.env.MCODEX_TEST_MODE=mode;
  const runner=new McodexRunner({name:'lab@cnode04',runner:'mcodex',sshAlias:'lab',mcodexNode:'cnode04',jobName:'codex'},{stateDir:dir,log(){}});
  const reports=[];
  await assert.rejects(runner.ensure((state,detail)=>reports.push({state,detail})),mode==='absent'?/allocation 42 exited before bridge readiness/:/allocation changed from 42 to 43/);
  assert.ok(reports.some(r=>r.detail.includes('cnode04 is unavailable (drain: batch job complete failure)') && r.detail.includes('This conversation stays on cnode04') && r.detail.includes('ReqNodeNotAvail')),'pinned blocked job explains unavailable node and queue reason');
  const seen=JSON.parse(readFileSync(calls,'utf8'));
  assert.equal(seen.length,2,'startup failure stops polling instead of submitting replacements');
  assert.equal(seen[0].at(-1).includes('--probe'),false,'only initial ensure can submit');
  assert.equal(seen[1].at(-1).endsWith('--probe'),true,'follow-up observation cannot submit');
 }
 // A reconnect nobody asked for may rejoin an allocation, never request one.
 {
  const calls=join(dir,'gone.json');process.env.MCODEX_TEST_CALLS=calls;process.env.MCODEX_TEST_MODE='gone';
  const runner=new McodexRunner({name:'lab@cnode04',runner:'mcodex',sshAlias:'lab',mcodexNode:'cnode04',jobName:'codex'},{stateDir:dir,log(){}});
  await assert.rejects(runner.ensure(()=>{},{probeOnly:true}),/no longer running on cnode04/);
  const seen=JSON.parse(readFileSync(calls,'utf8'));
  assert.equal(seen.length,1);
  assert.equal(seen[0].at(-1).endsWith('--probe'),true,'a background reconnect cannot submit');
  assert.equal(runner.allocationEnded,true,'the link stops rebuilding once the allocation is gone');
 }
 // A queued wait ends when nobody needs it, and in any case after the Slurm queue timeout.
 {
  const calls=join(dir,'queued.json');process.env.MCODEX_TEST_CALLS=calls;process.env.MCODEX_TEST_MODE='queued';
  let wanted=true;
  const runner=new McodexRunner({name:'lab@cnode04',runner:'mcodex',sshAlias:'lab',mcodexNode:'cnode04',jobName:'codex'},{stateDir:dir,log(){}},()=>wanted);
  await assert.rejects(runner.ensure(()=>{wanted=false}),/no conversation needs it/);
  assert.equal(JSON.parse(readFileSync(calls,'utf8')).length,1,'polling stops at the next check');
  const realNow=Date.now;let offset=0;
  Date.now=()=>realNow()+offset;
  try {
   const patient=new McodexRunner({name:'lab@cnode04',runner:'mcodex',sshAlias:'lab',mcodexNode:'cnode04',jobName:'codex'},{stateDir:dir,log(){}});
   await assert.rejects(patient.ensure(()=>{offset=31*60_000}),/still not ready after 30 min: Resources/);
  } finally {Date.now=realNow;}
 }
 console.log('mcodex startup failure: exited/replaced allocations fail after one submission; later calls are probe-only');
}finally{process.env.PATH=originalPath;delete process.env.MCODEX_TEST_CALLS;delete process.env.MCODEX_TEST_MODE;rmSync(dir,{recursive:true,force:true});}
