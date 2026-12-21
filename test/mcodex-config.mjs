import assert from 'node:assert/strict';
import {mkdtempSync, writeFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {loadConfig} from '../packages/hub/dist/config.js';
const dir = mkdtempSync(join(tmpdir(), 'mcodex-config-'));
try {
 const path = join(dir, 'config.toml');
 const base = '[pi]\nenabled=false\n[hosts.lab]\nrunner="slurm"\nssh_alias="lab"\npartition="agent"\n';
 writeFileSync(path, base);
 const before = loadConfig(path);
 assert.deepEqual(Object.keys(before.hosts), ['lab']);
 writeFileSync(path, base + 'mcodex_nodes=["cnode04","cnode05"]\n');
 const after = loadConfig(path);
 assert.equal(after.hosts.lab.runner, 'slurm');
 assert.deepEqual(after.hosts.lab.agentDefs, before.hosts.lab.agentDefs);
 for (const node of ['cnode04','cnode05']) {
  const host = after.hosts['lab@' + node];
  assert.equal(host.runner, 'mcodex');
  assert.equal(host.publicHost, 'lab');
  assert.equal(host.mcodexNode, node);
  assert.deepEqual(Object.keys(host.agentDefs), ['codex']);
  assert.deepEqual(host.agentDefs.codex.command, ['python3','~/.agent-remote/bin/codex-app-server-shim.py']);
  assert.deepEqual(host.agentDefs.codex.resumeArgs, [['--thread','{resume}']]);
  assert.deepEqual(host.agentDefs.codex.modelArgs, []);
  assert.deepEqual(host.agentDefs.codex.systemPromptArgs, []);
 }
 writeFileSync(path, base + 'mcodex_new_sessions=false\nmcodex_nodes=["cnode04","cnode05"]\n');
 const rollback=loadConfig(path);
 assert.equal(rollback.hosts.lab.mcodexNewSessions,false);
 assert.equal(rollback.hosts['lab@cnode04'].runner,'mcodex','rollback preserves hidden native bindings');
 writeFileSync(path, base + 'mcodex_nodes=["cnode04","cnode05"]\nmcodex_login_host="login01"\n');
 const withLogin = loadConfig(path);
 assert.equal(withLogin.hosts.lab.mcodexLoginHost, 'login01');
 assert.equal(withLogin.hosts['lab@cnode04'].mcodexLoginHost, 'login01');
 writeFileSync(path, base + 'mcodex_nodes=["cnode04","cnode05"]\nmcodex_login_host="../bad"\n');
 assert.throws(() => loadConfig(path), /invalid mcodex_login_host/);
 writeFileSync(path, base + 'mcodex_nodes=["cnode04","cnode05"]\nmcodex_login_host="base"\n');
 assert.throws(() => loadConfig(path), /invalid mcodex_login_host/);
 writeFileSync(path, base + 'mcodex_nodes=["cnode04","cnode04"]\n');
 assert.throws(() => loadConfig(path), /duplicate mcodex node/);
 writeFileSync(path, base + 'mcodex_nodes=["../escape"]\n');
 assert.throws(() => loadConfig(path), /invalid mcodex node/);
 console.log('mcodex config: passed');
} finally { rmSync(dir, {recursive:true,force:true}); }
