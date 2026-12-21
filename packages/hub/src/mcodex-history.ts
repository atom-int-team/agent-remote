/** Canonical public-host history and durable ownership over the login SSH hop. */
import { join } from "node:path";
import type { Config, HostConfig } from "./config.js";
import type { ProjectedEntry } from "./protocol.js";
import { remoteQuote, shellQuote, sshExec, type ExecResult } from "./ssh.js";
import { CodexOwnershipIndex, type CodexCatalogThread, type CodexHistorySourceId, type CodexOwnership } from "./codex-ownership.js";

export interface McodexCatalogThread extends CodexCatalogThread {
  name: string;
  cwd: string;
  bytes: number;
  modified: number;
  activityAt: string;
  sourceId: CodexHistorySourceId;
  codexHome: string | null;
  host?: string;
}
export type McodexHistoryExec = (alias: string, command: string, timeoutMs?: number) => Promise<ExecResult>;
export type McodexNodeChooser = (nodes: string[], thread: McodexCatalogThread) => string | Promise<string>;

export class McodexHistory {
  constructor(private readonly config: Config, private readonly stateDir: string, private readonly exec: McodexHistoryExec = sshExec) {}
  enabled(hostName: string): boolean { return !!this.config.hosts[hostName]?.mcodexNodes?.length; }
  private host(hostName: string): HostConfig {
    const host = this.config.hosts[hostName];
    if (!host || !host.mcodexNodes?.length) throw new Error(`Host ${hostName} has no mcodex history catalog`);
    return host;
  }
  ownership(hostName: string): CodexOwnershipIndex {
    const host = this.host(hostName);
    return new CodexOwnershipIndex(join(this.stateDir, "codex-ownership", `${encodeURIComponent(hostName)}.json`), host.mcodexNodes);
  }
  private async execute(hostName: string, args: string[], source?: string): Promise<Record<string, unknown>> {
    const host = this.host(hostName);
    const argv = [...args];
    if (source) argv.push("--source", source);
    // The catalog scans exactly these compute homes; it has no config of its own.
    argv.push("--compute", host.mcodexNodes!.join(","));
    if (host.mcodexLoginHost) argv.push("--login", host.mcodexLoginHost);
    const command = `${remoteQuote(host.mcodexPython ?? "python3")} "$HOME/.agent-remote/bin/codex-history-catalog.py" ${argv.map(shellQuote).join(" ")}`;
    const result = await this.exec(host.sshAlias, command, 60_000);
    if (result.code !== 0) throw new Error(`Codex history unavailable on ${hostName}: ${result.stderr.trim() || `exit ${result.code}`}`);
    let body: Record<string, unknown>;
    try { body = JSON.parse(result.stdout.trim()); } catch { throw new Error(`Codex history on ${hostName} returned unparseable output`); }
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("Invalid Codex catalog response");
    return body;
  }
  /** Raw adapter for existing saved-history command paths. */
  async run(hostName: string, args: string[], source?: string): Promise<Record<string, unknown>> {
    // A durable pin is authoritative even after sessions have been archived.
    const operation = args.findIndex((arg) => ["--read", "--inspect", "--steps", "--status"].includes(arg));
    const threadId = operation >= 0 ? args[operation + 1] : undefined;
    const owner = threadId ? this.ownership(hostName).get(threadId) : undefined;
    const body = await this.execute(hostName, args, source ?? owner?.sourceId);
    if (body.ok !== true) throw new Error(String(body.error ?? "Codex history unavailable"));
    return body;
  }
  async list(hostName: string, limit = 5, cursor?: string): Promise<{ threads: McodexCatalogThread[]; nextCursor?: string; hasMore: boolean }> {
    const args = ["--list", "--limit", String(Math.max(1, Math.min(20, Math.floor(limit)))), "--max-threads", "20"];
    if (cursor) args.push("--cursor", cursor);
    const body = await this.run(hostName, args);
    const index = this.ownership(hostName);
    const threads = ((body.threads ?? []) as McodexCatalogThread[]).map((row) => {
      const pinned = index.get(row.threadId);
      // The catalog cannot see pins. A pinned thread has made its choice, so
      // it offers no source picker, and continuing names exactly the pin.
      return { ...row, host: hostName, ...(pinned ? { resolution: "owned" as const, ownerSource: pinned.sourceId, codexHome: pinned.codexHome } : {}) };
    });
    return { threads, nextCursor: typeof body.nextCursor === "string" ? body.nextCursor : undefined, hasMore: body.hasMore === true };
  }
  async inspect(hostName: string, threadId: string, source?: string): Promise<{ thread: McodexCatalogThread; through: number; selectedSource: string }> {
    const body = await this.run(hostName, ["--inspect", threadId], source);
    const thread = body.thread as McodexCatalogThread;
    const through = Number(body.through);
    if (thread?.threadId !== threadId || !Number.isSafeInteger(through) || through < 0) throw new Error("Invalid Codex history inspection");
    return { thread, through, selectedSource: String(body.selectedSource ?? source ?? thread.sourceId) };
  }
  async read(hostName: string, threadId: string, before?: number, through?: number, source?: string): Promise<{ entries: ProjectedEntry[]; through: number; olderCursor?: number; hasOlder: boolean }> {
    const args = ["--read", threadId, "--tail", "--limit", "50", "--bytes", "32768"];
    if (before !== undefined) args.push("--before", String(Math.max(0, Math.floor(before))));
    if (through !== undefined) args.push("--through", String(Math.max(0, Math.floor(through))));
    const body = await this.run(hostName, args, source);
    return { entries: (body.entries ?? []) as ProjectedEntry[], through: Number(body.through ?? through ?? 0), olderCursor: typeof body.olderCursor === "number" ? body.olderCursor : undefined, hasOlder: body.hasOlder === true };
  }
  async steps(hostName: string, threadId: string, from: number, through: number, source?: string): Promise<ProjectedEntry[]> {
    const body = await this.run(hostName, ["--steps", threadId, "--from", String(Math.max(0, Math.floor(from))), "--through", String(Math.max(0, Math.floor(through))), "--limit", "1000", "--bytes", String(256 * 1024)], source);
    return (body.entries ?? []) as ProjectedEntry[];
  }
  async chooseOwner(hostName: string, threadId: string, chooseNode: McodexNodeChooser, explicitSource?: string): Promise<{ ownership: CodexOwnership; thread: McodexCatalogThread; through: number; node: string }> {
    const host = this.host(hostName);
    const index = this.ownership(hostName);
    const pinned = index.get(threadId);
    if (pinned && explicitSource && pinned.sourceId !== explicitSource) throw new Error("Codex history is already pinned to another source");
    const initial = await this.execute(hostName, ["--inspect", threadId], pinned?.sourceId ?? explicitSource);
    const thread = initial.thread as McodexCatalogThread | undefined;
    if (thread?.threadId !== threadId) throw new Error(String(initial.error ?? "Invalid Codex history inspection"));
    if (pinned) {
      const validation = index.validate(thread);
      if (!validation.ok) throw new Error(validation.error);
      const inspected = await this.inspect(hostName, threadId, pinned.sourceId);
      return { ...inspected, ownership: pinned, node: pinned.sourceId };
    }
    if (thread.resolution === "browse-only") throw new Error("This history exists only on the login source and is browse-only");
    if (thread.resolution === "conflict" && !explicitSource) throw new Error("Divergent Codex history requires an explicit source choice");
    const sources = thread.sources.flatMap((s) => [s.sourceId, ...(s.aliases ?? []).map((a) => a.sourceId)]);
    const candidates = host.mcodexNodes!.filter((node) => sources.includes(node as CodexHistorySourceId));
    if (!candidates.length) throw new Error("No compute source is available for this history");
    if (thread.ownerSource && explicitSource && thread.ownerSource !== explicitSource) throw new Error("This history already has a unique compute owner");
    const selected = explicitSource ?? thread.ownerSource ?? await chooseNode(candidates, thread);
    if (!candidates.includes(selected)) throw new Error(`Codex source ${selected} is unavailable for continuation`);
    // Reinspect after the chooser's await and before committing the durable pin.
    const inspected = await this.inspect(hostName, threadId, selected);
    if (inspected.thread.resolution === "conflict" && !explicitSource) throw new Error("New divergent history requires an explicit source choice");
    if (inspected.thread.ownerSource && inspected.thread.ownerSource !== selected) throw new Error("Codex history owner changed while choosing a node");
    const ownership = index.claim(inspected.thread, selected as CodexHistorySourceId);
    return { ...inspected, ownership, node: selected };
  }
  /** Pin a newly minted native thread before its lazily created rollout exists. */
  async claimNew(hostName: string, threadId: string, node: string, codexHome: string): Promise<CodexOwnership> {
    const host = this.host(hostName);
    if (!host.mcodexNodes!.includes(node) || !codexHome.startsWith("/") || !codexHome.endsWith(`/nodes/${node}`)) throw new Error("Invalid native thread owner identity");
    const index = this.ownership(hostName);
    const existing = index.get(threadId);
    if (existing) {
      if (existing.sourceId !== node || existing.codexHome !== codexHome) throw new Error("Codex history is already pinned to another source");
      return existing;
    }
    const body = await this.execute(hostName, ["--inspect", threadId], node);
    const thread = body.thread as McodexCatalogThread | undefined;
    if (thread?.threadId === threadId) return index.claim(thread, node as CodexHistorySourceId);
    if (body.ok !== false || !String(body.error).startsWith("no codex thread ")) throw new Error(String(body.error ?? "Invalid Codex catalog response"));
    return index.claim({ threadId, resolution: "owned", ownerSource: node as CodexHistorySourceId, sources: [{ sourceId: node as CodexHistorySourceId, codexHome, substantiveCount: 0, digest: "", recordDigests: [] }] }, node as CodexHistorySourceId, true);
  }
  /** Call immediately before every write/turn, not only during initial adoption. */
  async validate(hostName: string, threadId: string): Promise<CodexOwnership> {
    const index = this.ownership(hostName);
    const ownership = index.get(threadId);
    if (!ownership) throw new Error("Codex history has no pinned owner");
    const body = await this.execute(hostName, ["--inspect", threadId], ownership.sourceId);
    if (body.ok === false && ownership.awaitingRollout && String(body.error).startsWith("no codex thread ")) return ownership;
    if (body.ok !== true) throw new Error(String(body.error ?? "Codex history unavailable"));
    const thread = body.thread as McodexCatalogThread;
    if (thread?.threadId !== threadId) throw new Error("Invalid Codex history inspection");
    if (ownership.awaitingRollout) return index.anchor(thread);
    const checked = index.validate(thread);
    if (!checked.ok) throw new Error(checked.error);
    return ownership;
  }
}
