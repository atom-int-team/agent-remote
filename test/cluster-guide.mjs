// The guide must reach the selected hub agent, without changing native agents
// or overwriting another user's/configuration's instruction files.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { loadConfig } from '../packages/hub/dist/config.js';
import { buildAgentArgv } from '../packages/hub/dist/session-registry.js';
import { LocalRunner } from '../packages/hub/dist/hosts/local-runner.js';
import { usesClusterGuide } from '../packages/hub/dist/cluster-guide.js';

const temp = mkdtempSync(join(tmpdir(), 'ar-cluster-guide-'));
try {
  const path = join(temp, 'config.toml');
  writeFileSync(path, `
[shared_pi]
enabled = false
[llm]
proxy = false
[agents.pi]
command = ["pi", "--mode", "rpc"]
system_prompt_args = ["--append-system-prompt", "{system_prompt}"]
resume_args = ["--session", "{resume}"]
[agents.guide-agent]
command = ["other-agent", "--mode", "rpc"]
system_prompt_args = ["--append-system-prompt", "{system_prompt}"]
ssh_targets = true
[hosts.hub]
runner = "local"
agent = "codex"
[hosts.native]
runner = "login"
ssh_alias = "fixture"
agent = "pi"
[hosts.disabled]
runner = "local"
agent = "pi"
[hosts.disabled.agents.pi]
ssh_targets = false
`);
  const config = loadConfig(path);
  const deps = { stateDir: temp, llmProxyEnabled: false, controlEnabled: false, log() {} };
  const runner = new LocalRunner(config.hosts.hub, deps, temp);
  const env = runner.childEnv({ id: 'fixture', agent: 'pi', depth: 0 });
  assert.ok(isAbsolute(env.AGENT_REMOTE_CLUSTER_GUIDE));
  assert.equal(env.AGENT_REMOTE_REPO_ROOT, resolve('.'));
  assert.equal(env.AGENT_REMOTE_STATE_DIR, temp);
  assert.ok(existsSync(env.AGENT_REMOTE_CLUSTER_GUIDE));
  const args = buildAgentArgv(config.hosts.hub, { agent: 'pi', targetCluster: 'fixture', delegation: false, resume: '/saved.jsonl' });
  assert.ok(args.includes('/saved.jsonl'));
  assert.ok(args.at(-1).includes('AGENT_REMOTE_CLUSTER_GUIDE'));
  assert.ok(args.at(-1).includes('ssh fixture'));
  assert.equal(runner.childEnv({ id: 'other', agent: 'codex', depth: 0 }).AGENT_REMOTE_CLUSTER_GUIDE, undefined);
  assert.equal(runner.childEnv({ id: 'default', depth: 0 }).AGENT_REMOTE_CLUSTER_GUIDE, undefined);
  assert.equal(usesClusterGuide(config.hosts.native, 'pi'), false);
  assert.equal(usesClusterGuide(config.hosts.disabled, 'pi'), false);
  assert.equal(usesClusterGuide(config.hosts.hub, 'missing-agent'), false);
  assert.equal(buildAgentArgv(config.hosts.native, { delegation: false }).includes('--append-system-prompt'), false);
  assert.equal(buildAgentArgv(config.hosts.disabled, { delegation: false }).includes('--append-system-prompt'), false);
  assert.ok(runner.childEnv({ id: 'opt-in', agent: 'guide-agent', depth: 0 }).AGENT_REMOTE_CLUSTER_GUIDE);
  console.log('PASS guide paths follow the session agent, stay on the VPS, and preserve SSH target/resume/opt-out');

  for (const file of [env.AGENT_REMOTE_CLUSTER_GUIDE,
    join(dirname(env.AGENT_REMOTE_CLUSTER_GUIDE), 'references/discovery.md'),
    join(dirname(env.AGENT_REMOTE_CLUSTER_GUIDE), 'references/tunnels.md'),
    join(dirname(env.AGENT_REMOTE_CLUSTER_GUIDE), 'references/slurm-host.md'),
    join(dirname(env.AGENT_REMOTE_CLUSTER_GUIDE), 'references/runner-control-auth.md')]) {
    const text = readFileSync(file, 'utf8');
    for (const [, target] of text.matchAll(/\]\(([^)]+)\)/g)) {
      if (/^https?:/.test(target)) continue;
      assert.ok(existsSync(resolve(dirname(file), target.split('#')[0])), `Missing reference: ${target}`);
    }
    for (const [, script] of text.matchAll(/```bash\n([\s\S]*?)\n```/g)) execFileSync('bash', ['-n'], { input: script, timeout: 5000 });
  }
  console.log('PASS the delivered guide has reachable references and valid Bash discovery commands');
} finally { rmSync(temp, { recursive: true, force: true }); }
