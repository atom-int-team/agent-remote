/** Durable two-phase handoff. Login controller owns maintenance; hub owns routing. */
import { randomUUID } from 'node:crypto';
import type { Config } from './config.js';
import { McodexHistory, type McodexHistoryExec } from './mcodex-history.js';
import type { CodexOwnership, CodexHistorySourceId } from './codex-ownership.js';
import { remoteQuote, shellQuote, sshExec } from './ssh.js';

export class McodexHandoff {
 readonly history: McodexHistory;
 constructor(private config: Config, private exec: McodexHistoryExec = sshExec) {
  this.history = new McodexHistory(config, config.stateDir, exec);
 }
 async destination(host: string, source: string, automatic: boolean): Promise<string | undefined> {
  const conf = this.config.hosts[host];
  if (!conf?.mcodexNodes?.includes(source)) throw new Error('Invalid conversation source');
  const probe = async (node: string) => {
   const loginArgs = conf.mcodexLoginHost ? ` --login-host ${shellQuote(conf.mcodexLoginHost)}` : '';
   const result = await this.exec(conf.sshAlias, `${remoteQuote(conf.mcodexPython ?? 'python3')} ${remoteQuote(conf.mcodexEnsurePath ?? '~/.agent-remote/bin/mcodex-ensure.py')} --probe --node ${shellQuote(node)} --partition ${shellQuote(conf.partition ?? "agent")} --job-name ${shellQuote(this.config.hosts[`${host}@${node}`]?.jobName ?? "codex")}${loginArgs}`, 30_000);
   if (result.code) throw new Error(result.stderr.trim() || `Cannot inspect mcodex allocation (exit ${result.code})`);
   let body;
   try { body = JSON.parse(result.stdout); }
   catch { throw new Error('Invalid mcodex allocation response'); }
   if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('Invalid mcodex allocation response');
   if (body.status === 'error') throw new Error(typeof body.error === 'string' ? body.error : 'Cannot inspect mcodex allocation');
   return body;
  };
  // Never pause a running source automatically, or submit a second allocation
  // just to migrate. Automatic portability applies after its old job has ended.
  if (automatic && (await probe(source)).status !== 'absent') return;
  for (const node of conf.mcodexNodes.filter(node => node !== source)) {
   const state = await probe(node);
   if (state.status === 'ready' && !state.nodeUnavailable) return node;
  }
 }
 private async control(host: string, threadId: string, owner: CodexOwnership, operation: string): Promise<void> {
  const conf = this.config.hosts[host]!, move = owner.handoff!;
  const args = ['--operation', operation, '--transaction', move.id, '--thread', threadId, '--source', move.source, '--target', move.target,
   ...(conf.mcodexNodes?.length ? ['--nodes', conf.mcodexNodes.join(',')] : []),
   ...(conf.mcodexLoginHost ? ['--login-host', conf.mcodexLoginHost] : []),
   '--partition', conf.partition ?? 'agent',
   '--job-name', this.config.hosts[`${host}@${move.source}`]?.jobName ?? 'codex'];
  const result = await this.exec(conf.sshAlias, `${remoteQuote(conf.mcodexPython ?? 'python3')} "$HOME/.agent-remote/bin/mcodex-handoff.py" ${args.map(shellQuote).join(' ')}`, 600_000);
  let body;
  try { body = JSON.parse(result.stdout); } catch { throw new Error('Handoff response was lost. Retry or recover the pending transfer; no prompt was sent.'); }
  if (result.code || body.ok !== true) throw new Error(String(body.error ?? 'Conversation handoff failed'));
  if (body.transactionId !== move.id) throw new Error('Handoff transaction identity mismatch');
  const expected = ({transfer:'prepared',ack:'committed',rollback:'rolled_back'} as Record<string,string>)[operation];
  if (!expected || body.status !== expected) throw new Error('Handoff returned an unexpected phase; recover the pending transfer before writing');
 }
 async move(host: string, threadId: string, action: 'move' | 'retry' | 'cancel', target: string | undefined, changed: (owner: CodexOwnership) => void): Promise<CodexOwnership> {
  const index = this.history.ownership(host);
  let owner = index.get(threadId);
  if (!owner) throw new Error('Conversation owner is not initialized');
  if (!owner.handoff) {
   if (action !== 'move') return owner; // Idempotent completed retry/cancel.
   if (!this.config.hosts[host]?.mcodexHandoff) throw new Error('Cross-node handoff is not enabled on this host yet');
   await this.history.validate(host, threadId);
   if (!target) throw new Error('No other mcodex allocation is ready. Start mcodex on the destination node first.');
   owner = index.beginHandoff(threadId, target as CodexHistorySourceId, randomUUID());
  }
  changed(owner);
  const id = owner.handoff!.id;
  try {
   if (action === 'cancel') {
    if (owner.handoff!.phase !== 'preparing') throw new Error('Ownership has switched; retry activation instead of rolling back');
    await this.control(host, threadId, owner, 'rollback');
    owner = index.finishHandoff(threadId, id, true);
   } else {
    if (owner.handoff!.phase === 'preparing') {
     await this.control(host, threadId, owner, 'transfer');
     const inspected = await this.history.inspect(host, threadId, owner.handoff!.target);
     owner = index.commitHandoff(inspected.thread, id); changed(owner);
    }
    await this.control(host, threadId, owner, 'ack');
    owner = index.finishHandoff(threadId, id);
   }
   changed(owner); return owner;
  } catch (error) {
   index.handoffError(threadId, id, (error as Error).message);
   changed(index.get(threadId)!); throw error;
  }
 }
}
