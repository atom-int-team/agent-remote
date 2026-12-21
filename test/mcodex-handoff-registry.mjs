import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {loadConfig} from '../packages/hub/dist/config.js';
import {SessionRegistry} from '../packages/hub/dist/session-registry.js';
import {McodexHistory} from '../packages/hub/dist/mcodex-history.js';
const dir=mkdtempSync(join(tmpdir(),'handoff-registry-'));
let registry;
try {
 const path=join(dir,'config.toml');
 writeFileSync(path,'[pi]\nenabled=false\n[llm]\nproxy=false\n[hosts.lab]\nrunner="slurm"\nssh_alias="lab"\npartition="agent"\nmcodex_nodes=["cnode04","cnode05"]\n');
 const config=loadConfig(path);config.stateDir=dir;
 assert.equal(config.hosts.lab.mcodexHandoff,false);
 registry=new SessionRegistry(config,()=>{});
 const session=await registry.create({host:'lab@cnode05',agent:'codex',deferStart:true});
 const id=session.meta.sessionId,thread=id;
 session.state='running';
 registry.agentSessionFiles.set(id,thread);
 const index=new McodexHistory(config,dir).ownership('lab');
 const sources=['cnode04','cnode05'].map(sourceId=>({sourceId,codexHome:`/home/u/.codex/nodes/${sourceId}`,substantiveCount:1,digest:'a',recordDigests:['a']}));
 const catalog={threadId:thread,resolution:'owned',ownerSource:'cnode05',sources};
 index.claim(catalog,'cnode05');
 let calls=0;
 registry.rpc=async()=>{calls++;throw Error('unexpected native call');};
 await assert.rejects(registry.nativeHandoff(id,'move'),/not enabled/);
 await registry.prepareNativeHome(session); // Disabled feature makes no SSH probe.
 index.beginHandoff(thread,'cnode04','test-transaction');
 registry.streaming.add(id);
 assert.equal(registry.allocationWanted('lab@cnode05'),false,'a pending move cannot submit replacement compute');
 registry.streaming.delete(id);
 for(const action of [
  ()=>registry.prompt(id,'do not send'),
  ()=>registry.abort(id),
  ()=>registry.nativeReply(id,1,{},'g'),
  ()=>registry.nativeAction(id,'continue'),
  ()=>registry.setModel(id,'openai/model'),
  ()=>registry.openSession(session),
 ]) await assert.rejects(action,/maintenance is incomplete/);
 assert.equal(calls,0,'pending moves reject mutations before touching native transport');
 let opens=0;
 registry.hosts.get('lab@cnode05').link.send=()=>{opens++;return true;};
 await registry.reattachAll('lab@cnode05');
 assert.equal(opens,0,'reconnect never reattaches a pending move');
 index.commitHandoff(catalog,'test-transaction');
 const owner=index.finishHandoff(thread,'test-transaction');
 registry.applyNativeOwner('lab',thread,owner);
 assert.equal(session.meta.host,'lab@cnode04');
 assert.equal(session.meta.native.node,'cnode04');
 assert.equal(registry.nativeRuntimeEnv(session).AGENT_REMOTE_CODEX_HANDOFF,'test-transaction');
 await registry.nativeHandoff(id,'retry');
 assert.equal(calls,0,'switching routes sends no synthetic continuation');
 const entry=registry.hosts.get('lab@cnode04');
 let releaseEnsure;
 entry.link.ensure=()=>new Promise(resolve=>{releaseEnsure=resolve;});
 entry.link.send=()=>{opens++;return true;};
 registry.prepareNativeHome=async()=>{};
 const opening=registry.openSession(session);
 while(!releaseEnsure) await new Promise(resolve=>setTimeout(resolve,0));
 const previousOpens=opens;
 registry.nativeMaintenanceHosts.add('lab@cnode04');
 releaseEnsure();
 await assert.rejects(opening,/maintenance is incomplete/);
 assert.equal(opens,previousOpens,'a move fence acquired during link startup prevents sending open');
 registry.nativeMaintenanceHosts.delete('lab@cnode04');
 entry.link.ensure=async()=>{};
 await registry.openSession(session);
 assert.equal(registry.nativeOpening.has(id),true,'native open stays pending until runner acknowledges startup');
 await assert.rejects(registry.detachNativeForHandoff(['lab@cnode04']),/still connecting/);
 assert.equal(index.get(thread).handoff,undefined,'transient startup refusal leaves durable ownership unchanged');
 registry.invalidateHostSessions('lab@cnode04');
 assert.equal(registry.nativeOpening.has(id),false,'link loss clears stale pending opens');
 registry.nativeMaintenanceHosts.add('lab@cnode04');
 registry.streaming.add(id);
 assert.equal(registry.allocationWanted('lab@cnode04'),false,'maintenance pauses background replacement');
 await assert.rejects(registry.prompt(id,'still blocked'),/maintenance is incomplete/);
 assert.equal(calls,0);
 console.log('PASS registry handoff gate, mutation fence, reconnect and route activation');
} finally {await registry?.shutdown();rmSync(dir,{recursive:true,force:true});}
