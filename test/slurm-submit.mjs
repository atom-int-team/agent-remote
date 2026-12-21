// Execute the real upload shell through a fake SSH transport, without a cluster.
// A quota failure must surface before sbatch sees the empty script.
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SlurmRunner } from '../packages/hub/dist/hosts/slurm-runner.js';

const dir = mkdtempSync(join(tmpdir(), 'ar-slurm-submit-'));
const savedEnv = { ...process.env };
const bin = join(dir, 'bin');
const remote = join(dir, 'remote');
const submitted = join(dir, 'submitted');
const script = '#!/bin/bash\n#SBATCH --job-name=test\necho "$HOME"\n';
const executable = (name, code) => writeFileSync(join(bin, name), `#!${process.execPath}\n${code}`, { mode: 0o755 });

try {
  mkdirSync(bin);
  mkdirSync(remote);
  process.env.PATH = `${bin}:${savedEnv.PATH}`;
  process.env.AR_TEST_REMOTE = remote;
  process.env.AR_TEST_SUBMITTED = submitted;
  executable('ssh', `
    const { spawnSync } = require('node:child_process');
    const command = process.argv.at(-1).replaceAll('$HOME/.agent-remote', process.env.AR_TEST_REMOTE + '/.agent-remote');
    process.exit(spawnSync('/bin/bash', ['-c', command], { stdio: 'inherit' }).status ?? 1);
  `);
  executable('cat', `
    if (process.env.AR_TEST_WRITE === 'quota') {
      process.stderr.write('cat: write error: Disk quota exceeded\\n');
      process.exit(1);
    }
    if (process.env.AR_TEST_WRITE === 'empty') process.exit(0);
    const { spawnSync } = require('node:child_process');
    process.exit(spawnSync('/bin/cat', process.argv.slice(2), { stdio: 'inherit' }).status ?? 1);
  `);
  executable('sbatch', `
    const fs = require('node:fs');
    fs.writeFileSync(process.env.AR_TEST_SUBMITTED, fs.readFileSync(process.argv.at(-1)));
    console.log('12345;cluster');
  `);
  const runner = new SlurmRunner({ name: 'test', sshAlias: 'test', transport: 'proxyjump' }, { log() {} });
  runner.renderJobScript = () => script;

  process.env.AR_TEST_WRITE = 'quota';
  await assert.rejects(runner.submitFresh(), /could not write the job script to test: cat: write error: Disk quota exceeded/);
  assert.equal(existsSync(submitted), false, 'must not submit after a failed write');

  process.env.AR_TEST_WRITE = 'empty';
  await assert.rejects(runner.submitFresh(), /could not write the job script to test: exit 1/);
  assert.equal(existsSync(submitted), false, 'must not submit an empty script even if cat succeeds');

  process.env.AR_TEST_WRITE = 'ok';
  assert.equal((await runner.submitFresh()).jobId, '12345');
  assert.equal(readFileSync(submitted, 'utf8'), script + '\n', 'submit the complete script without expanding its contents');
  console.log('PASS Slurm upload preserves write errors, rejects empty scripts, and submits complete scripts');
} finally {
  for (const key of ['PATH', 'AR_TEST_REMOTE', 'AR_TEST_SUBMITTED', 'AR_TEST_WRITE']) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  rmSync(dir, { recursive: true, force: true });
}
