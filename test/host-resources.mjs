// A session on a small hub must be told; one on a big machine must not pay for
// the warning, and a cluster session must never be told the hub's limits.
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../packages/hub/dist/config.js';
import { buildAgentArgv } from '../packages/hub/dist/session-registry.js';
import { hostResourcesPrompt } from '../packages/hub/dist/host-resources.js';

const GB = 1024 ** 3;
const temp = mkdtempSync(join(tmpdir(), 'ar-host-resources-'));
try {
  const path = join(temp, 'config.toml');
  writeFileSync(path, `
[llm]
proxy = false
[agents.pi]
command = ["pi", "--mode", "rpc"]
system_prompt_args = ["--append-system-prompt", "{system_prompt}"]
[hosts.hub]
runner = "local"
agent = "pi"
[hosts.lab]
runner = "slurm"
ssh_alias = "lab"
agent = "pi"
partition = "agent"
`);
  const { hosts } = loadConfig(path);

  assert.match(hostResourcesPrompt(hosts.hub, 1 * GB), /1 GB of RAM/);
  assert.match(hostResourcesPrompt(hosts.hub, 1 * GB), /exit 137/);
  assert.equal(hostResourcesPrompt(hosts.hub, 64 * GB), '');
  assert.equal(hostResourcesPrompt(hosts.lab, 1 * GB), '');
  console.log('PASS the warning is sized to the machine and stays off cluster hosts');

  const small = buildAgentArgv(hosts.hub, { agent: 'pi', delegation: false, totalMemBytes: 1 * GB }).at(-1);
  const big = buildAgentArgv(hosts.hub, { agent: 'pi', delegation: false, totalMemBytes: 64 * GB }).at(-1);
  assert.ok(small.includes('Do not build, compile or install software on it'));
  assert.ok(small.includes('1 GB of RAM'));
  // The cluster guide still rides on both; only the memory warning is sized.
  assert.ok(big.includes('AGENT_REMOTE_CLUSTER_GUIDE'));
  assert.equal(big.includes('Do not build, compile or install software on it'), false);
  console.log('PASS the warning reaches a small hub\'s argv and is absent on a large one');
} finally { rmSync(temp, { recursive: true, force: true }); }
