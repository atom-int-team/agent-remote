/** Persistent Codex write ownership, separate from disposable hub sessions. */
import { mkdirSync, readFileSync, renameSync, writeFileSync, unlinkSync, openSync, closeSync, fsyncSync, linkSync, lstatSync, readdirSync, fstatSync, constants } from "node:fs";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";

/** "base", a configured mcodex node, or a login-side copy such as "login". */
export type CodexHistorySourceId = string;
/** Lock owner files held by this process, so a same-PID leftover is recognisable. */
const heldLocks = new Set<string>();
// Shared across short-lived history services. Writes still load under the lock.
const readCache = new Map<string, {signature:string; threads:Record<string,CodexOwnership>}>();

/**
 * Kernel start time of a process, where /proc offers it.
 *
 * A PID alone cannot tell a crashed owner from an unrelated process that
 * reused its number, and a lock owned by such a ghost would never be freed.
 */
function processStart(pid: number): string | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    // Field 22; the command name before it may itself contain spaces and ")".
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
  } catch { return undefined; }
}
export interface CodexHistorySource {
  sourceId: CodexHistorySourceId;
  codexHome: string;
  substantiveCount: number;
  digest: string;
  recordDigests: string[];
  aliases?: { sourceId: CodexHistorySourceId; codexHome: string }[];
}
export interface CodexCatalogThread {
  threadId: string;
  resolution: "unowned" | "owned" | "conflict" | "browse-only";
  ownerSource: CodexHistorySourceId | null;
  sources: CodexHistorySource[];
}
export interface CodexOwnership {
  threadId: string;
  sourceId: CodexHistorySourceId;
  codexHome: string;
  /** Snapshot of each source when chosen; pre-existing branches are acknowledged. */
  baseline: Record<string, string[]>;
  claimedAt: string;
  awaitingRollout?: boolean;
  handoff?: { id: string; source: CodexHistorySourceId; target: CodexHistorySourceId; phase: "preparing" | "activating"; error?: string };
  lastHandoff?: string;
}
export interface CodexOwnershipValidation {
  ok: boolean;
  ownership?: CodexOwnership;
  error?: string;
}
function expandSources(thread: CodexCatalogThread): CodexHistorySource[] {
  return thread.sources.flatMap((source) => [source, ...(source.aliases ?? []).map((alias) => ({ ...source, ...alias, aliases: undefined }))]);
}
const prefix = (a: string[], b: string[]) => a.length <= b.length && a.every((value, i) => value === b[i]);

export class CodexOwnershipIndex {
  /** `computeSources` are the host's configured mcodex nodes: the only homes that may own a thread. */
  constructor(readonly path: string, private readonly computeSources: readonly string[] = []) {}
  private load(): Record<string, CodexOwnership> {
    try {
      const data = JSON.parse(readFileSync(this.path, "utf8"));
      if (data.version !== 1 || !data.threads || typeof data.threads !== "object" || Array.isArray(data.threads)) throw new Error("invalid Codex ownership index");
      return data.threads;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
      throw error;
    }
  }
  get(threadId: string): CodexOwnership | undefined {
    let fd: number;
    try { fd = openSync(this.path, constants.O_RDONLY | constants.O_NOFOLLOW); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") { readCache.delete(this.path); return; } throw error; }
    try {
      const stat = fstatSync(fd, {bigint:true});
      const signature = [stat.dev,stat.ino,stat.size,stat.mtimeNs,stat.ctimeNs].join(":");
      let cached = readCache.get(this.path);
      if (cached?.signature !== signature) {
        const data = JSON.parse(readFileSync(fd,"utf8"));
        if (data.version !== 1 || !data.threads || typeof data.threads !== "object" || Array.isArray(data.threads)) throw new Error("invalid Codex ownership index");
        cached = {signature,threads:data.threads};
        if (readCache.size >= 32) readCache.delete(readCache.keys().next().value!);
        readCache.set(this.path,cached);
      }
      const owner = cached.threads[threadId];
      // Callers must not be able to mutate the shared cached snapshot.
      return owner && structuredClone(owner);
    } finally { closeSync(fd); }
  }
  beginHandoff(threadId: string, target: CodexHistorySourceId, id: string): CodexOwnership {
    const release = this.acquireLock();
    try {
      const threads = this.load(), owner = threads[threadId];
      if (!owner || owner.awaitingRollout) throw new Error("Conversation history must exist before moving it");
      if (owner.handoff) return owner;
      if (!this.computeSources.includes(owner.sourceId)) throw new Error("Handoff requires a compute source");
      if (!this.computeSources.includes(target) || owner.sourceId === target) throw new Error("Choose another compute node");
      owner.handoff = { id, source: owner.sourceId, target, phase: "preparing" };
      this.save(threads); return owner;
    } finally { release(); }
  }
  /** Commit only a verified, identical snapshot; all writes remain fenced until activation. */
  commitHandoff(thread: CodexCatalogThread, id: string): CodexOwnership {
    const release = this.acquireLock();
    try {
      const threads = this.load(), owner = threads[thread.threadId], move = owner?.handoff;
      if (!owner || move?.id !== id) throw new Error("Handoff ownership changed");
      if (move.phase === "activating") return owner;
      const sources = expandSources(thread), from = sources.find(s => s.sourceId === move.source), to = sources.find(s => s.sourceId === move.target);
      if (!from || !to || from.recordDigests.length !== to.recordDigests.length || !prefix(from.recordDigests, to.recordDigests)) throw new Error("Imported conversation does not match its source");
      if (!prefix(owner.baseline[move.source] ?? [], from.recordDigests)) throw new Error("Source history changed during handoff");
      for (const other of sources.filter(s => s !== from && s !== to)) {
        const prior = owner.baseline[other.sourceId];
        if (!(prior && prior.length === other.recordDigests.length && prefix(prior, other.recordDigests)) && !prefix(other.recordDigests, from.recordDigests)) throw new Error("Another history copy diverged during handoff");
      }
      owner.sourceId = to.sourceId; owner.codexHome = to.codexHome;
      owner.baseline = Object.fromEntries(sources.map(s => [s.sourceId, [...s.recordDigests]]));
      move.phase = "activating"; delete move.error;
      this.save(threads); return owner;
    } finally { release(); }
  }
  finishHandoff(threadId: string, id: string, rollback = false): CodexOwnership {
    const release = this.acquireLock();
    try {
      const threads = this.load(), owner = threads[threadId], move = owner?.handoff;
      if (!owner || move?.id !== id) throw new Error("Handoff ownership changed");
      if (rollback ? move.phase !== "preparing" : move.phase !== "activating") throw new Error("Handoff cannot finish in this phase");
      if (!rollback) owner.lastHandoff = id;
      delete owner.handoff; this.save(threads); return owner;
    } finally { release(); }
  }
  handoffError(threadId: string, id: string, error: string): void {
    const release = this.acquireLock();
    try {
      const threads = this.load();
      if (threads[threadId]?.handoff?.id === id) { threads[threadId]!.handoff!.error = error; this.save(threads); }
    } finally { release(); }
  }
  /** Pin once. Changing a previously pinned source is deliberately refused. */
  claim(thread: CodexCatalogThread, sourceId: CodexHistorySourceId, awaitingRollout = false): CodexOwnership {
    const source = expandSources(thread).find((candidate) => candidate.sourceId === sourceId);
    if (!source || !this.computeSources.includes(sourceId)) throw new Error("A compute source must be chosen before continuing this history");
    mkdirSync(dirname(this.path), { recursive: true });
    const release = this.acquireLock();
    try {
      const threads = this.load();
      const existing = threads[thread.threadId];
      if (existing) {
        if (existing.sourceId !== sourceId || existing.codexHome !== source.codexHome) throw new Error("Codex history is already pinned to another source");
        const checked = this.validate(thread);
        if (!checked.ok) throw new Error(checked.error);
        return existing;
      }
      const ownership: CodexOwnership = {
        threadId: thread.threadId, sourceId, codexHome: source.codexHome,
        baseline: Object.fromEntries(expandSources(thread).map((item) => [item.sourceId, [...item.recordDigests]])),
        claimedAt: new Date().toISOString(),
        awaitingRollout,
      };
      threads[thread.threadId] = ownership;
      this.save(threads);
      return ownership;
    } finally { release(); }
  }
  /**
   * Lamport bakery: unique contenders avoid stale-lock pathname replacement
   * races. A busy contender fails immediately; callers may retry explicitly.
   * Every owner first publishes "choosing", then its ordered ticket atomically.
   * Only another process can contend: every hold here is synchronous.
   */
  private acquireLock(): () => void {
    const directory = `${this.path}.lock`;
    try { mkdirSync(directory, { mode: 0o700 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    const directoryInfo = lstatSync(directory);
    if (!directoryInfo.isDirectory() || directoryInfo.isSymbolicLink() || directoryInfo.uid !== process.getuid?.() || (directoryInfo.mode & 0o077)) throw new Error("Unsafe or legacy Codex ownership lock; verify no owner before removing it");
    const name = `owner-${process.pid}-${randomUUID()}.json`;
    const path = join(directory, name);
    type Owner = { pid: number; ticket: number; choosing: boolean; start?: string };
    const start = processStart(process.pid);
    const alive = (owner: Owner, ownerPath: string): boolean => {
      // Critical sections are synchronous, so a file with our PID that this
      // process does not hold was left by an earlier process given the same
      // PID — routine for a hub that is PID 1 in its container.
      if (owner.pid === process.pid) return heldLocks.has(ownerPath);
      const current = owner.start === undefined ? undefined : processStart(owner.pid);
      if (current !== undefined && current !== owner.start) return false;
      try { process.kill(owner.pid, 0); return true; }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") return false; throw error; }
    };
    const scan = (): Array<{ name: string; owner: Owner }> => {
      const owners: Array<{ name: string; owner: Owner }> = [];
      for (const candidate of readdirSync(directory)) {
        const match = /^owner-(\d+)-[0-9a-f-]+\.json$/.exec(candidate);
        if (!match) continue;
        const candidatePath = join(directory, candidate);
        let fd: number;
        try { fd = openSync(candidatePath, constants.O_RDONLY | constants.O_NOFOLLOW); }
        catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; throw error; }
        let owner: Owner;
        let info;
        try {
          info = fstatSync(fd);
          if (!info.isFile() || info.uid !== process.getuid?.() || (info.mode & 0o077)) throw new Error("Unsafe Codex ownership lock owner");
          owner = JSON.parse(readFileSync(fd, "utf8"));
        } finally { closeSync(fd); }
        if (owner.pid !== Number(match[1]) || !Number.isSafeInteger(owner.ticket) || owner.ticket < 0 || typeof owner.choosing !== "boolean"
          || (owner.start !== undefined && typeof owner.start !== "string")) throw new Error("Invalid Codex ownership lock owner");
        if (!alive(owner, candidatePath)) {
          try {
            const current = lstatSync(candidatePath);
            // A contender name is never reused by another owner. A dead owner
            // cannot replace its own inode after this liveness check.
            if (current.dev === info.dev && current.ino === info.ino) unlinkSync(candidatePath);
          } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
          continue;
        }
        owners.push({ name: candidate, owner });
      }
      return owners;
    };
    const publish = (owner: Owner, first: boolean): void => {
      const temporary = join(directory, `.tmp-${process.pid}-${randomUUID()}`);
      try {
        writeFileSync(temporary, JSON.stringify(owner), { mode: 0o600, flag: "wx" });
        const fd = openSync(temporary, "r");
        try { fsyncSync(fd); } finally { closeSync(fd); }
        if (first) linkSync(temporary, path);
        else renameSync(temporary, path);
      } finally {
        try { unlinkSync(temporary); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      }
    };
    publish({ pid: process.pid, ticket: 0, choosing: true, ...(start ? { start } : {}) }, true);
    heldLocks.add(path);
    try {
      const ticket = Math.max(0, ...scan().map((item) => item.owner.ticket)) + 1;
      if (!Number.isSafeInteger(ticket)) throw new Error("Codex ownership lock ticket exhausted");
      publish({ pid: process.pid, ticket, choosing: false, ...(start ? { start } : {}) }, false);
      for (const other of scan()) {
        if (other.name === name) continue;
        if (other.owner.choosing || other.owner.ticket < ticket || (other.owner.ticket === ticket && other.name < name)) throw new Error("Codex ownership index is busy");
      }
      return () => { heldLocks.delete(path); unlinkSync(path); };
    } catch (error) {
      heldLocks.delete(path);
      unlinkSync(path);
      throw error;
    }
  }
  private save(threads: Record<string, CodexOwnership>): void {
    readCache.delete(this.path);
    const temporary = `${this.path}.${process.pid}.${Date.now()}.tmp`;
    try {
      writeFileSync(temporary, JSON.stringify({ version: 1, threads }) + "\n", { mode: 0o600, flag: "wx" });
      const snapshot = openSync(temporary, "r");
      try { fsyncSync(snapshot); } finally { closeSync(snapshot); }
      renameSync(temporary, this.path);
      const directory = openSync(dirname(this.path), "r");
      try { fsyncSync(directory); } finally { closeSync(directory); }
    } finally {
      try { unlinkSync(temporary); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    }
  }
  /** Seal a new thread's provisional empty pin as soon as its rollout exists. */
  anchor(thread: CodexCatalogThread): CodexOwnership {
    const release = this.acquireLock();
    try {
      const checked = this.validate(thread);
      if (!checked.ok || !checked.ownership) throw new Error(checked.error);
      const ownership = checked.ownership;
      if (!ownership.awaitingRollout) return ownership;
      const owner = expandSources(thread).find((source) => source.sourceId === ownership.sourceId && source.codexHome === ownership.codexHome)!;
      const threads = this.load();
      ownership.baseline[ownership.sourceId] = [...owner.recordDigests];
      ownership.awaitingRollout = false;
      threads[thread.threadId] = ownership;
      this.save(threads);
      return ownership;
    } finally { release(); }
  }
  validate(thread: CodexCatalogThread): CodexOwnershipValidation {
    const ownership = this.get(thread.threadId);
    if (!ownership) return { ok: false, error: "Codex history has no pinned owner" };
    if (ownership.handoff) return { ok: false, ownership, error: "Conversation handoff is incomplete. Retry or recover it in Details before writing." };
    const sources = expandSources(thread);
    const owner = sources.find((item) => item.sourceId === ownership.sourceId && item.codexHome === ownership.codexHome);
    if (!owner) return { ok: false, ownership, error: "Pinned Codex source is unavailable" };
    if (!prefix(ownership.baseline[ownership.sourceId] ?? [], owner.recordDigests)) return { ok: false, ownership, error: "Pinned Codex history was rewritten" };
    for (const source of sources) {
      if (source === owner) continue;
      const previous = ownership.baseline[source.sourceId];
      if (previous && previous.length === source.recordDigests.length && prefix(previous, source.recordDigests)) continue;
      if (!prefix(source.recordDigests, owner.recordDigests)) return { ok: false, ownership, error: `New divergent activity in Codex source ${source.sourceId}` };
    }
    return { ok: true, ownership };
  }
}
