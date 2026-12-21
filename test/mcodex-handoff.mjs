import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {McodexHandoff} from '../packages/hub/dist/mcodex-handoff.js';
import {CodexOwnershipIndex} from '../packages/hub/dist/codex-ownership.js';

const directory = mkdtempSync(join(tmpdir(), 'handoff-hub-'));
const source = (sourceId, recordDigests) => ({sourceId, codexHome:`/home/u/.codex/nodes/${sourceId}`,recordDigests,substantiveCount:recordDigests.length,digest:recordDigests.join(',')});
const thread = (...sources) => ({threadId:'thread',resolution:'owned',ownerSource:'cnode05',sources});
const initial = thread(source('cnode05',['a','b']),source('cnode04',['a']));
const imported = thread(source('cnode05',['a','b']),source('cnode04',['a','b']));
const config = {stateDir:directory,hosts:{lab:{sshAlias:'lab',partition:'gpu',mcodexNodes:['cnode04','cnode05'],mcodexHandoff:true}}};
let operations=[], ackLost=true, badPhase=false, sourceStatus='absent';
const exec = async (_alias, command) => {
 if(command.includes('--probe')) {
  assert(!command.includes('--ensure'),'destination selection cannot submit work');
  assert.match(command,/--partition 'gpu'/);
  assert.match(command,/--job-name 'codex'/);
  return {code:0,stderr:'',stdout:JSON.stringify({status:command.includes('cnode05')?sourceStatus:'ready'})};
 }
 const operation=/--operation' '([^']+)'/.exec(command)?.[1];
 const transaction=/--transaction' '([^']+)'/.exec(command)?.[1];
 assert(operation && transaction,command);
 operations.push(operation);
 if(operation==='ack' && ackLost) {ackLost=false;return {code:0,stderr:'',stdout:''};}
 return {code:0,stderr:'',stdout:JSON.stringify({ok:true,transactionId:transaction,status:badPhase?'exporting':{transfer:'prepared',ack:'committed',rollback:'rolled_back'}[operation]})};
};
const service = () => {
 const service = new McodexHandoff(config,exec);
 service.history.validate = async () => {
  const checked=service.history.ownership('lab').validate(initial);
  if(!checked.ok) throw Error(checked.error);
 };
 service.history.inspect = async () => ({thread:imported});
 return service;
};
try {
 for (const result of [
  {code:255, stdout:'', stderr:'ssh: connection refused'},
  {code:1, stdout:'null', stderr:'allocation probe failed'},
 ]) {
  const broken = new McodexHandoff(config, async () => result);
  await assert.rejects(broken.destination('lab','cnode05',false), error => error.message === result.stderr);
 }
 for (const stdout of ['', 'not json', 'null', '[]', '"ready"']) {
  const broken = new McodexHandoff(config, async () => ({code:0, stdout, stderr:''}));
  await assert.rejects(broken.destination('lab','cnode05',false), /Invalid mcodex allocation response/);
 }
 const denied = new McodexHandoff(config, async () => ({code:0, stdout:JSON.stringify({status:'error',error:'probe denied'}), stderr:''}));
 await assert.rejects(denied.destination('lab','cnode05',false), /probe denied/);
 let handoff=service(), index=handoff.history.ownership('lab');
 index.claim(initial,'cnode05');
 assert.equal(await handoff.destination('lab','cnode05',true),'cnode04');
 sourceStatus='ready';
 assert.equal(await handoff.destination('lab','cnode05',true),undefined,'automatic handoff never pauses a live source');
 assert.equal(await handoff.destination('lab','cnode05',false),'cnode04');
 const notifications=[];
 await assert.rejects(handoff.move('lab','thread','move','cnode04',owner=>notifications.push(structuredClone(owner))),/response was lost/);
 assert.deepEqual(operations,['transfer','ack']);
 assert.equal(index.get('thread').sourceId,'cnode04','verified import switches durable ownership');
 assert.equal(index.get('thread').handoff.phase,'activating','lost ack remains fenced');
 assert.equal(index.validate(imported).ok,false);
 assert.equal(notifications[0].sourceId,'cnode05','preparing preserves original route');
 handoff=service(); // Simulate hub restart; recovery must not recopy or send a prompt.
 await handoff.move('lab','thread','retry',undefined,()=>{});
 assert.deepEqual(operations,['transfer','ack','ack']);
 assert.equal(index.get('thread').handoff,undefined);
 assert(index.get('thread').lastHandoff);
 assert.equal(index.validate(imported).ok,true);

 const second = new CodexOwnershipIndex(join(directory,'second.json'), ['cnode04', 'cnode05']);
 second.claim(initial,'cnode05');
 second.beginHandoff('thread','cnode04','transfer-2');
 assert.throws(()=>second.commitHandoff(initial,'transfer-2'),/does not match/);
 assert.throws(()=>second.commitHandoff(thread(...imported.sources,source('login',['a','other'])),'transfer-2'),/diverged/);
 second.finishHandoff('thread','transfer-2',true);
 assert.equal(second.get('thread').sourceId,'cnode05');
 second.beginHandoff('thread','cnode04','transfer-3');
 second.commitHandoff(imported,'transfer-3');
 assert.throws(()=>second.finishHandoff('thread','transfer-3',true),/cannot finish/,'never roll ownership back after activation begins');

 config.stateDir=join(directory,'wrong-phase');
 handoff=service();index=handoff.history.ownership('lab');index.claim(initial,'cnode05');
 badPhase=true;
 await assert.rejects(handoff.move('lab','thread','move','cnode04',()=>{}),/unexpected phase/);
 assert.equal(index.get('thread').sourceId,'cnode05');
 assert.equal(index.get('thread').handoff.phase,'preparing');
 badPhase=false;
 config.hosts.lab.mcodexHandoff=false;
 await handoff.move('lab','thread','cancel',undefined,()=>{});
 assert.equal(index.get('thread').handoff,undefined,'rollback remains available after feature is disabled');
 await assert.rejects(handoff.move('lab','thread','move','cnode04',()=>{}),/not enabled/);
 console.log('PASS handoff ownership, phase validation, restart recovery and rollout gate');
} finally {rmSync(directory,{recursive:true,force:true});}
