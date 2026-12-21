import assert from 'node:assert/strict';
import {createServer} from 'node:net';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {RunnerLink} from '../packages/hub/dist/runner-link.js';
const dir=mkdtempSync(join(tmpdir(),'mc-handshake-'));
const socketPath=join(dir,'control.sock');
const expected={node:'cnode04',jobId:'42',runtimeId:'mcodex:42:cnode04',generation:'fresh',ownerPid:123};
let generation='stale';
let node='cnode04.cluster.example.org';
const server=createServer(socket=>socket.on('data',chunk=>{
 for(const line of chunk.toString().trim().split('\n')) {
  const request=JSON.parse(line);
  if(request.type==='hello') socket.write(JSON.stringify({type:'hello',protocol:1,sessions:[],...expected,node,generation})+'\n');
 }
}));
await new Promise(resolve=>server.listen(socketPath,resolve));
let disconnects=0;
const runner={config:{name:'native'},ensure:async()=>({localPort:0,socketPath,jobId:'42',expectedIdentity:expected}),disconnect:async()=>{disconnects++}};
const deps={heartbeatSeconds:30,log(){},onMessage(){},onReconnect:async()=>{},onLinkState(){},shouldRebuild:()=>false};
let link=new RunnerLink(runner,deps);
try {
 await assert.rejects(link.ensure(()=>{}),/generation mismatch/);
 assert.equal(disconnects,1,'mismatching identity tears down tunnel');
 generation='fresh';
 node='cnode05.cluster.example.org';
 await assert.rejects(link.ensure(()=>{}),/node mismatch/,'a different node is still refused');
 node='cnode04.cluster.example.org';
 await link.ensure(()=>{});
 assert.equal(link.connected,true,'a fully qualified runner hostname matches its short mcodex node');
 console.log('mcodex handshake: passed');
} finally {
 await link.close();
 await new Promise(resolve=>server.close(resolve));
 rmSync(dir,{recursive:true,force:true});
}
