// Native telemetry reaches the composer roster even without a message ending.
import assert from 'node:assert/strict';
import {mkdtempSync, writeFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {loadConfig} from '../packages/hub/dist/config.js';
import {SessionRegistry} from '../packages/hub/dist/session-registry.js';

const dir = mkdtempSync(join(tmpdir(), 'native-context-'));
let registry;
try {
 const path = join(dir, 'config.toml');
 writeFileSync(path, '[pi]\nenabled=false\n[llm]\nproxy=false\n[hosts.lab]\nrunner="slurm"\nssh_alias="lab"\npartition="agent"\nmcodex_nodes=["cnode04","cnode05"]\n');
 const config = loadConfig(path); config.stateDir = dir;
 registry = new SessionRegistry(config, () => {});
 const session = await registry.create({host: 'lab@cnode04', agent: 'codex', deferStart: true});
 const id = session.meta.sessionId;
 config.hosts.lab.mcodexNodes = undefined; // No remote catalog calls in this test.
 session.state = 'running';
 let usage = {tokens: null, state: 'waiting'}, reads = 0, seq = 0;
 registry.rpc = async (_id, command) => {
  assert.equal(command.type, 'get_session_stats'); reads++;
  return {success: true, data: {contextUsage: usage}};
 };
 registry.contextUsage.connect(id, false, 'openai/model-a');
 const reading = () => registry.list().find(s => s.sessionId === id).contextUsage;
 const until = async predicate => {
  for (let i = 0; i < 100 && !predicate(); i++) await sleep(20);
  assert.ok(predicate(), 'context reading reached the roster');
 };
 await until(() => reads === 1);
 assert.equal(reading().state, 'waiting');
 const report = () => registry.onAgentLine(id, ++seq, JSON.stringify({type: 'native_state', data: {
  threadId: 'thread', node: 'cnode04', turnId: 'terminal-turn', contextUsage: usage,
 }}));
 usage = {tokens: 23000, contextWindow: 258400, model: 'openai/model-a', state: 'ready', updatedAt: 123};
 report();
 await until(() => reading().tokens === 23000);
 assert.equal(reading().approximate, false);
 assert.equal(reading().updatedAt, 123);
 const before = reads;
 report(); await sleep(300);
 assert.equal(reads, before, 'duplicate reports do not query stats twice');
 usage = {tokens: null, state: 'compacting', model: 'openai/model-a'};
 report(); await until(() => reading().state === 'compacting');
 assert.equal(reading().tokens, undefined);
 usage = {tokens: 9000, contextWindow: 258400, model: 'openai/model-a', state: 'ready'};
 report(); await until(() => reading().tokens === 9000);
 registry.contextUsage.disconnect(id);
 assert.equal(reading().state, 'stale');
 registry.contextUsage.connect(id, false, 'openai/model-a');
 await until(() => reading().state === 'ready');
 assert.equal(reading().tokens, 9000, 'reconnect reads the adapter snapshot');
 console.log('Native context usage: waiting, live refresh, compaction and reconnect passed');
} finally {
 await registry?.shutdown();
 rmSync(dir, {recursive: true, force: true});
}
