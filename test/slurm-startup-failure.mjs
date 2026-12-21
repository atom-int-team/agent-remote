// A short-lived batch job can finish between queue polls. Report its log and
// retain the outgoing allocation when a replacement fails.
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SlurmRunner } from '../packages/hub/dist/hosts/slurm-runner.js';
const runner=new SlurmRunner({name:'test',sshAlias:'unused',sshUser:'tester',transport:'reverse'},{log(){}});
const oldHandle={jobId:'99',node:'node-a',localPort:12345,expiresAt:123456};
runner.handle=oldHandle;
let oldClosed=false;
runner.tunnel={close(){oldClosed=true}};
runner.submitFresh=async()=>({jobId:'100',state:'PENDING',node:'',reason:''});
runner.jobRows=async()=>[{jobId:'99',state:'RUNNING',node:'node-a',reason:''}];
runner.whyGone=async()=> 'COMPLETED 0:0';
const readLogs=[];
runner.jobLog=async(...args)=>{readLogs.push(args);return 'bind [127.0.0.1]:8788: Address already in use';};
const released=[];
runner.release=async id=>released.push(id);
await assert.rejects(runner.renew(()=>{}),error=>{
 assert.match(error.message,/allocation 100 ended while waiting for runner readiness \(COMPLETED 0:0\)/);
 assert.match(error.message,/job 100 log/);
 assert.match(error.message,/Address already in use/);
 assert.doesNotMatch(error.message,/before running/);
 return true;
});
assert.deepEqual(readLogs,[['100',25,false]],'never use an unrelated runner log');
assert.deepEqual(released,['100'],'cancel only the failed replacement');
assert.equal(runner.handle,oldHandle);
assert.equal(oldClosed,false,'failed replacement leaves the outgoing tunnel alive');
runner.jobRows=async()=>[{jobId:'101',state:'COMPLETED',node:'node-b',reason:''}];
await assert.rejects(runner.waitForRunning('tester','101',()=>{}),/allocation 101 ended while waiting for runner readiness \(COMPLETED\)/);
runner.jobRows=async()=>[];
runner.whyGone=async()=>'';
runner.jobLog=async()=>'';
await assert.rejects(runner.waitForRunning('tester','102',()=>{}),error=>{
 assert.equal(error.message,'allocation 102 ended while waiting for runner readiness');
 return true;
});
// Drive a successful renewal through the actual endpoint reader. Its new
// compute node differs, but the login-node service listeners still overlap.
const dir=mkdtempSync(join(tmpdir(),'slurm-handover-'));
const path=process.env.PATH;
try {
 const endpoint={node:'node-b',port:40000,relayPort:41000,jobId:'100',expiresAt:999999};
 writeFileSync(join(dir,'ssh'),`#!${process.execPath}\nconst fs=require('node:fs');const command=process.argv.at(-1);fs.appendFileSync(${JSON.stringify(join(dir,'commands'))},command+'\\n');if(command.startsWith('cat '))console.log(${JSON.stringify(JSON.stringify(endpoint))});`,{mode:0o700});
 process.env.PATH=dir+':'+path;
 const success=new SlurmRunner({name:'test',sshAlias:'unused',sshUser:'tester',transport:'reverse'},
  {log(){},controlEnabled:true,controlPort:8788,llmProxyEnabled:false});
 success.handle=oldHandle;
 const order=[];
 success.tunnel={close(){order.push('close old')}};
 success.submitFresh=async()=>({jobId:'100',state:'RUNNING',node:'node-b',reason:''});
 const newTunnel={close(){}};
 success.openRunnerTunnel=async()=>{
  assert.deepEqual(order,['close old'],'release login-node listeners before opening replacement');
  order.push('open new');return {tunnel:newTunnel,localPort:42000};
 };
 const handle=await success.renew(()=>{});
 assert.equal(handle.jobId,'100');assert.equal(success.tunnel,newTunnel);
 assert.match(readFileSync(join(dir,'commands'),'utf8'),/scancel '99'/);
} finally {
 process.env.PATH=path;
 rmSync(dir,{recursive:true,force:true});
}
console.log('PASS short-lived jobs: diagnostics, job-specific logs, safe failure cleanup and cross-node reverse handover');
