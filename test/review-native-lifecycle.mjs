// Review regressions: action coalescing, removal failure, and resume isolation.
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,rmSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {loadConfig} from '../packages/hub/dist/config.js';
import {SessionRegistry} from '../packages/hub/dist/session-registry.js';
import {McodexHistory} from '../packages/hub/dist/mcodex-history.js';
import {McodexHandoff} from '../packages/hub/dist/mcodex-handoff.js';
const dir=mkdtempSync(join(tmpdir(),'native-review-'));
const originalMove=McodexHandoff.prototype.move;
let registry;
try {
 const path=join(dir,'config.toml');
 writeFileSync(path,'[pi]\nenabled=false\n[llm]\nproxy=false\n[hosts.lab]\nrunner="slurm"\nssh_alias="lab"\npartition="agent"\nmcodex_nodes=["cnode04","cnode05"]\n[hosts.local]\nrunner="local"\n');
 const config=loadConfig(path);config.stateDir=dir;config.hosts.lab.mcodexHandoff=true;
 registry=new SessionRegistry(config,()=>{});
 const session=await registry.create({host:'lab@cnode05',agent:'codex',deferStart:true});
 const id=session.meta.sessionId;
 session.state='running';registry.agentSessionFiles.set(id,id);
 const index=new McodexHistory(config,dir).ownership('lab');
 const sources=['cnode04','cnode05'].map(sourceId=>({sourceId,codexHome:`/home/u/.codex/nodes/${sourceId}`,substantiveCount:1,digest:'a',recordDigests:['a']}));
 index.claim({threadId:id,resolution:'owned',ownerSource:'cnode05',sources},'cnode05');
 registry.detachNativeForHandoff=async()=>{};
 let finish,started,moveCalls=0;
 const starting=new Promise(resolve=>{started=resolve});
 McodexHandoff.prototype.move=async()=>{moveCalls++;started();await new Promise(resolve=>{finish=resolve})};
 const moving=registry.nativeHandoff(id,'move','cnode04');
 await starting;
 const same=registry.nativeHandoff(id,'move','cnode04');
 await assert.rejects(registry.nativeHandoff(id,'cancel'),/Cannot cancel while move is in progress.*not performed/);
 await assert.rejects(registry.nativeHandoff(id,'retry'),/Cannot retry while move is in progress.*not performed/);
 finish();await Promise.all([moving,same]);
 assert.equal(moveCalls,1,'matching move callers share the operation');
 assert.equal(registry.nativeMoves.size,0);

 // A timeout/refusal from detach cannot block local removal or stop native work.
 const entry=registry.hosts.get(session.meta.host),commands=[];
 Object.defineProperty(entry.link,'connected',{get:()=>true});
 entry.link.send=command=>{commands.push(command);return true};
 registry.opened.add(id);
 registry.rpc=async(_id,command)=>{assert.equal(command.type,'detach');throw Error('Detach timed out')};
 await registry.close(id);
 assert.equal(registry.get(id),undefined);
 assert.equal(existsSync(join(dir,'sessions',id+'.meta.json')),false);
 assert.equal(commands.some(command=>command.type==='close'||command.type==='send'),false,'removing a failed native subscriber never interrupts native work');

 // Pi resume opens normally after being archived.
 const pi=await registry.create({host:'local',agent:'pi',deferStart:true});pi.state='archived';
 let release;
 registry.openSession=()=>new Promise(resolve=>{release=resolve});
 await registry.resume(pi.meta.sessionId);
 release();await new Promise(resolve=>setImmediate(resolve));
 console.log('PASS handoff action conflicts, native removal after detach failure, and Pi resume isolation');
} finally {
 McodexHandoff.prototype.move=originalMove;
 await registry?.shutdown();rmSync(dir,{recursive:true,force:true});
}
