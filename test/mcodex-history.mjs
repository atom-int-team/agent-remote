import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { McodexHistory } from '../packages/hub/dist/mcodex-history.js';

const dir = mkdtempSync(join(tmpdir(), 'mcodex-history-'));
const source = (sourceId, recordDigests) => ({ sourceId, codexHome: `/codex/nodes/${sourceId}`, recordDigests, digest: recordDigests.join(), substantiveCount: recordDigests.length });
const row = (id, resolution, sources, ownerSource = null) => ({ threadId: id, resolution, sources, ownerSource, sourceId: ownerSource ?? sources[0].sourceId, cwd: '/work', name: id });
const rows = new Map([
  ['identical', row('identical', 'unowned', [source('cnode04', ['a']), source('cnode05', ['a'])])],
  ['strict', row('strict', 'owned', [source('cnode04', ['a']), source('cnode05', ['a', 'b'])], 'cnode05')],
  ['conflict', row('conflict', 'conflict', [source('cnode04', ['a', 'left']), source('cnode05', ['a', 'right'])])],
  ['base', row('base', 'browse-only', [source('base', ['a'])])],
]);
const calls = [];
const exec = async (alias, command) => {
  assert.equal(alias, 'login');
  assert.match(command, /"python3" "\$HOME\/\.agent-remote\/bin\/codex-history-catalog.py"/);
  calls.push(command);
  const args = [...command.matchAll(/'([^']*)'/g)].map((m) => m[1]);
  const sourceId = args[args.indexOf('--source') + 1];
  let body;
  if (args.includes('--list')) body = { ok: true, threads: [...rows.values()], hasMore: false };
  else {
    const thread = rows.get(args[1]);
    if (!thread) body = { ok: false, error: `no codex thread ${args[1]} on this host` };
    else if (thread.resolution === 'conflict' && !args.includes('--source')) body = { ok: false, error: 'explicit source required', thread };
    else if (args.includes('--read')) body = { ok: true, entries: [{ seq: 1, kind: 'user', text: sourceId }], through: 9, hasOlder: false };
    else if (args.includes('--steps')) body = { ok: true, entries: [{ seq: 2, kind: 'tool', text: sourceId }] };
    else body = { ok: true, thread, selectedSource: args.includes('--source') ? sourceId : thread.sourceId, through: 9 };
  }
  return { code: 0, stdout: JSON.stringify(body), stderr: '' };
};
const config = { hosts: { lab: { name: 'lab', sshAlias: 'login', mcodexNodes: ['cnode04', 'cnode05', 'login01'] } } };
try {
  const history = new McodexHistory(config, dir, exec);
  assert.equal(history.enabled('lab'), true);
  assert.equal(history.enabled('other'), false);
  assert.equal((await history.list('lab')).threads.length, 4, 'grouped catalog stays grouped');
  const identical = await history.chooseOwner('lab', 'identical', async (nodes) => { assert.deepEqual(nodes, ['cnode04', 'cnode05']); return 'cnode05'; });
  assert.equal(identical.node, 'cnode05');
  assert.equal((await history.chooseOwner('lab', 'strict', () => { throw Error('must not choose for existing unique owner'); })).node, 'cnode05');
  await assert.rejects(() => history.chooseOwner('lab', 'base', () => 'cnode04'), /browse-only/);
  await assert.rejects(() => history.chooseOwner('lab', 'conflict', () => 'cnode04'), /explicit source/);
  await assert.rejects(() => history.inspect('lab', 'conflict'), /explicit source/);
  assert.equal((await history.read('lab', 'conflict', undefined, undefined, 'cnode04')).entries[0].text, 'cnode04');
  await history.chooseOwner('lab', 'conflict', () => 'cnode05', 'cnode04');
  const listed = (await history.list('lab')).threads.find((thread) => thread.threadId === 'conflict');
  assert.equal(listed.resolution, 'owned', 'a pinned thread offers no source picker');
  assert.equal(listed.ownerSource, 'cnode04', 'continuing names exactly the pin');
  assert(calls.every((cmd) => cmd.includes("'--compute' 'cnode04,cnode05,login01'")), 'the catalog scans the configured nodes');
  const restored = new McodexHistory(config, dir, exec);
  assert.equal((await restored.read('lab', 'conflict')).entries[0].text, 'cnode04', 'persisted pin survives service restart');
  assert.equal((await restored.validate('lab', 'conflict')).sourceId, 'cnode04');
  rows.get('conflict').sources[1] = source('cnode05', ['a', 'right', 'new divergent work']);
  await assert.rejects(() => restored.validate('lab', 'conflict'), /New divergent activity/);
  await assert.rejects(() => restored.chooseOwner('lab', 'identical', () => 'cnode04', 'cnode04'), /already pinned/);
  assert.equal((await restored.steps('lab', 'identical', 1, 9))[0].text, 'cnode05');
  assert(calls.some((cmd) => cmd.includes("'--source' 'cnode05'")));
  const fresh = await restored.claimNew('lab', 'fresh', 'cnode04', '/codex/nodes/cnode04');
  assert.equal(fresh.awaitingRollout, true);
  assert.equal((await restored.validate('lab', 'fresh')).awaitingRollout, true, 'fresh lazy rollout may be absent');
  rows.set('fresh', row('fresh', 'owned', [source('cnode04', ['new prompt'])], 'cnode04'));
  assert.equal((await restored.validate('lab', 'fresh')).awaitingRollout, false, 'first real rollout seals pin');
  rows.delete('fresh');
  await assert.rejects(() => restored.validate('lab', 'fresh'), /no codex thread/, 'sealed missing rollout cannot bypass validation');
  console.log('PASS mcodex history catalog service and persistent ownership');
} finally { rmSync(dir, { recursive: true, force: true }); }
