import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CodexOwnershipIndex } from '../packages/hub/dist/codex-ownership.js';

const dir = mkdtempSync(join(tmpdir(), 'codex-ownership-'));
const source = (sourceId, recordDigests) => ({ sourceId, codexHome: `/codex/nodes/${sourceId}`, substantiveCount: recordDigests.length, digest: recordDigests.join(), recordDigests });
const thread = (...sources) => ({ threadId: 'thread', resolution: 'conflict', ownerSource: null, sources });
try {
  const path = join(dir, 'ownership.json');
  const nodes = ['cnode04', 'cnode05'];
  const index = new CodexOwnershipIndex(path, nodes);
  const initial = thread(source('cnode04', ['a', 'b']), source('cnode05', ['a', 'c']));
  assert.equal(index.get('thread'), undefined);
  assert.throws(() => index.claim(thread(source('base', ['a'])), 'base'), /compute source/);
  assert.throws(() => index.claim(thread(source('login', ['a'])), 'login'), /compute source/);
  assert.throws(() => new CodexOwnershipIndex(join(dir, 'empty.json')).claim(thread(source('cnode04', ['a'])), 'cnode04'), /compute source/);
  index.claim(initial, 'cnode04');
  const restored = new CodexOwnershipIndex(path, nodes);
  assert.equal(restored.get('thread').sourceId, 'cnode04');
  assert.equal(restored.validate(initial).ok, true, 'existing conflict acknowledged explicitly');
  const copy=restored.get('thread'); copy.sourceId='corrupted';
  assert.equal(index.get('thread').sourceId,'cnode04','cached ownership cannot be mutated by callers');
  const external=JSON.parse(readFileSync(path,'utf8'));external.threads.thread.claimedAt='external-change';
  writeFileSync(path,JSON.stringify(external));
  assert.equal(restored.get('thread').claimedAt,'external-change','external writes invalidate cached ownership');

  assert.throws(() => restored.claim(initial, 'cnode05'), /already pinned/);
  assert.equal(restored.validate(thread(source('cnode04', ['a', 'b', 'next']), source('cnode05', ['a', 'c']))).ok, true, 'owner continues');
  assert.equal(restored.validate(thread(source('cnode04', ['a', 'b', 'next']), source('cnode05', ['a', 'c', 'other']))).ok, false, 'new divergent activity blocked');
  assert.equal(restored.validate(thread(source('cnode04', ['a', 'b', 'next']), source('cnode05', ['a', 'b']))).ok, true, 'new identical/prefix mirror harmless');
  assert.equal(restored.validate(thread(source('cnode04', ['rewritten']))).ok, false, 'owner rewrite blocked');
  assert.equal(restored.validate(thread(source('cnode05', ['a', 'c']))).ok, false, 'missing owner blocked');
  assert.equal(restored.validate(thread(source('cnode04', ['a', 'b']), source('login', ['a', 'new']))).ok, false, 'new independent source blocked');
  const moduleUrl = new URL('../packages/hub/dist/codex-ownership.js', import.meta.url).href;
  const childBase = `import {CodexOwnershipIndex} from ${JSON.stringify(moduleUrl)}; const index = new CodexOwnershipIndex(${JSON.stringify(path)}, ${JSON.stringify(nodes)});`;
  const launch = (code) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', childBase + code], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', value => { stderr += value; });
    const done = new Promise((resolve, reject) => {
      child.on('error', reject);
      child.on('exit', (code, signal) => resolve({code, signal, stderr}));
    });
    return {child, done};
  };
  // A live owner must block another process, then its SIGKILL must not leave
  // the ownership index permanently locked.
  const crashed = launch(`index.acquireLock(); console.log('locked'); setInterval(()=>{},1000);`);
  await new Promise((resolve, reject) => { crashed.child.stdout.once('data', resolve); crashed.child.once('error', reject); });
  const blocked = launch(`try {index.claim({threadId:'blocked',sources:[{sourceId:'cnode04',codexHome:'/codex/nodes/cnode04',recordDigests:[]}]},'cnode04');process.exit(9);} catch(error) {if(!error.message.includes('busy'))throw error;}`);
  assert.equal((await blocked.done).code, 0, 'live lock owner is never reclaimed');
  crashed.child.kill('SIGKILL');
  assert.equal((await crashed.done).signal, 'SIGKILL');
  index.claim({...initial,threadId:'after-crash'}, 'cnode04');
  assert.equal(index.get('after-crash').sourceId, 'cnode04', 'dead PID lock recovered');
  // A crashed hub restarted with the same PID (PID 1 in a container) must not
  // read its predecessor's leftover owner file as a live holder.
  const leftover = join(`${path}.lock`, `owner-${process.pid}-${randomUUID()}.json`);
  writeFileSync(leftover, JSON.stringify({ pid: process.pid, ticket: 7, choosing: false }), { mode: 0o600 });
  index.claim({...initial,threadId:'after-pid-reuse'}, 'cnode04');
  assert.equal(index.get('after-pid-reuse').sourceId, 'cnode04', 'same-PID leftover lock recovered');
  assert.deepEqual(readdirSync(`${path}.lock`), [], 'leftover owner removed, own owner released');
  // Compute homes come from the host's configured nodes, not a fixed list.
  const configured = new CodexOwnershipIndex(join(dir, 'configured.json'), ['cnode06']);
  assert.throws(() => configured.claim(thread(source('cnode04', ['a'])), 'cnode04'), /compute source/);
  assert.equal(configured.claim(thread(source('cnode06', ['a'])), 'cnode06').sourceId, 'cnode06');
  // Concurrent writers retry busy acquisition. No update may be lost and no
  // two holders may enter the critical section together.
  const writers = Array.from({length:8}, (_, i) => launch(`
    const fs=await import('node:fs');const marker=${JSON.stringify(join(dir, 'critical-owner'))};
    let entered=false;
    for(let attempt=0;attempt<500;attempt++) {
      let release;
      try {release=index.acquireLock();}
      catch(error) {if(!error.message.includes('busy'))throw error;await new Promise(resolve=>setTimeout(resolve,5));continue;}
      try {const fd=fs.openSync(marker,'wx');fs.closeSync(fd);await new Promise(resolve=>setTimeout(resolve,2));fs.unlinkSync(marker);entered=true;}
      finally {release();}
      break;
    }
    if(!entered) throw Error('lock acquisition timed out');
    for(let attempt=0;attempt<500;attempt++) {
      try {index.claim({threadId:'writer-${i}',sources:[{sourceId:'cnode04',codexHome:'/codex/nodes/cnode04',recordDigests:[]}]},'cnode04');break;}
      catch(error) {if(!error.message.includes('busy'))throw error;await new Promise(resolve=>setTimeout(resolve,5));}
    }
  `));
  const results = await Promise.all(writers.map(writer => writer.done));
  assert(results.every(result => result.code === 0), JSON.stringify(results));
  const saved = JSON.parse(readFileSync(path, 'utf8')).threads;
  assert.equal(Object.keys(saved).filter(key => key.startsWith('writer-')).length, 8, 'concurrent ownership updates preserved');
  console.log('PASS codex ownership persistence and divergence');
} finally {
  rmSync(dir, { recursive: true, force: true });
}
