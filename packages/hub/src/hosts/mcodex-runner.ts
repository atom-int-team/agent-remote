/** mcodex owns allocation and daemon lifetime; the hub owns only its tunnel. */
import {join} from "node:path";
import type { HostConfig } from "../config.js";
import { createPrivateSocketPath, identityArgsFor, openTunnel, remoteQuote, resolveRemoteUser, sleep, sshExec, type Tunnel } from "../ssh.js";
import { type ChildSession, type HostRunner, type RunnerHandle, type RunnerHostDeps, type StatusReporter } from "./host.js";

interface Descriptor {
 status: "absent" | "pending" | "starting" | "ready" | "error";
 error?: string;
 nodeState?: string;
 nodeReason?: string;
 nodeUnavailable?: boolean;
 queueReason?: string;
 node: string;
 jobId?: string;
 socketPath?: string;
 managedCodexPath?: string;
 managedCodexVersion?: string;
 daemonSocketPath?: string;
 codexHome?:string;
 runtimeId?:string;
 generation?:string;
 ownerPid?:number;
 expiresAt?: number | null;
}

/** As long as SlurmRunner waits for a queued allocation. */
const START_TIMEOUT_MS = 30 * 60_000;

export class McodexRunner implements HostRunner {
 private tunnel?: Tunnel;
 private handle?: RunnerHandle;
 private starting?: Promise<RunnerHandle>;
 private cleanup?: () => void;
 private descriptor?:Descriptor;
 /** A probe-only reconnect found no allocation: nothing is left to rejoin. */
 allocationEnded = false;
 /**
  * `wanted` says whether any session still needs this node. A wait for an
  * allocation that nobody wants any more stops instead of polling the login
  * node for as long as the queue holds the job.
  */
 constructor(readonly config: HostConfig, private deps: RunnerHostDeps, private wanted: () => boolean = () => true) {}

 async ensure(report: StatusReporter, opts?: { probeOnly?: boolean }): Promise<RunnerHandle> {
  if (this.handle && this.tunnel?.alive) return this.handle;
  if (this.starting) {
   try { return await this.starting; }
   catch (error) {
    if (!opts?.probeOnly && (error as {code?:string}).code === "allocation_absent") return this.ensure(report,opts);
    throw error;
   }
  }
  this.starting = this.start(report, opts?.probeOnly === true).finally(() => { this.starting = undefined; });
  return this.starting;
 }

 private async start(report: StatusReporter, probeOnly: boolean): Promise<RunnerHandle> {
  await this.disconnect();
  const node = this.config.mcodexNode;
  if (!node) throw new Error("mcodex requires mcodex_node");
  const command = [remoteQuote(this.config.mcodexPython ?? "python3"), remoteQuote(this.config.mcodexEnsurePath ?? "~/.agent-remote/bin/mcodex-ensure.py"),
   "--node", remoteQuote(node), "--partition", remoteQuote(this.config.partition ?? "agent"),
   "--job-name", remoteQuote(this.config.jobName), "--cpus", String(this.config.cpus ?? 2),
   "--time", remoteQuote(this.config.walltime ?? "24:00:00"),
   ...(this.config.mcodexLoginHost ? ["--login-host", remoteQuote(this.config.mcodexLoginHost)] : [])].join(" ");
  let endpoint: Descriptor;
  let submitted = probeOnly;
  let observedJob: string | undefined;
  const deadline = Date.now() + START_TIMEOUT_MS;
  report("starting", `waiting for mcodex on ${node}`);
  for (;;) {
   const result = await sshExec(this.config.sshAlias, submitted ? `${command} --probe` : command, 60_000);
   submitted = true;
   try { endpoint = JSON.parse(result.stdout.trim()) as Descriptor; }
   catch { throw new Error(`mcodex ensure returned invalid JSON: ${result.stderr.trim()}`); }
   if (endpoint.status === "error" || result.code !== 0) throw new Error(endpoint.error ?? result.stderr.trim());
   if (endpoint.node !== node) throw new Error("mcodex ensure returned a different node");
   if (probeOnly && !observedJob && endpoint.status === "absent") {
    this.allocationEnded = true;
    throw Object.assign(new Error(`mcodex is no longer running on ${node}; the next message starts it again`), {code:"allocation_absent"});
   }
   if (observedJob && endpoint.status === "absent") {
    throw new Error(`mcodex allocation ${observedJob} exited before bridge readiness; inspect its job log before retrying`);
   }
   if (observedJob && endpoint.jobId !== observedJob) {
    throw new Error(`mcodex allocation changed from ${observedJob} to ${endpoint.jobId ?? "unknown"} before readiness; reconnect explicitly`);
   }
   if (!endpoint.jobId || !/^\d+$/.test(endpoint.jobId)) throw new Error("mcodex ensure returned no valid allocation identity");
   observedJob = endpoint.jobId;
   if (endpoint.status === "ready") break;
   if (endpoint.status !== "pending" && endpoint.status !== "starting") throw new Error("mcodex ensure returned an invalid status");
   const reason = endpoint.queueReason && endpoint.queueReason !== "None" ? `: ${endpoint.queueReason}` : "";
   if (endpoint.nodeUnavailable) {
    const state = [endpoint.nodeState, endpoint.nodeReason && endpoint.nodeReason !== "none" ? endpoint.nodeReason : undefined].filter(Boolean).join(": ");
    report("starting", `${node} is unavailable (${state || "scheduler unavailable"}). This conversation stays on ${node}. Allocation ${endpoint.jobId} is waiting${reason}.`);
   } else {
    report("starting", endpoint.status === "pending" ? `Waiting for allocation ${endpoint.jobId} on ${node}${reason}` : `Starting mcodex on ${node}`);
   }
   // The job itself is left queued: mcodex owns it, and the next start reuses it.
   if (Date.now() > deadline) throw new Error(`mcodex allocation ${endpoint.jobId} on ${node} is still not ready after ${Math.round(START_TIMEOUT_MS / 60_000)} min${reason}; send again to keep waiting`);
   await sleep(2000);
   if (!this.wanted()) throw new Error(`stopped waiting for mcodex on ${node}: no conversation needs it`);
  }
  if (endpoint.node !== node || !endpoint.jobId || !/^\d+$/.test(endpoint.jobId)
   || !endpoint.socketPath?.startsWith("/tmp/ar-mcodex-")
   || !endpoint.managedCodexPath?.startsWith("/") || !endpoint.daemonSocketPath?.startsWith("/")
   || !endpoint.codexHome?.endsWith(`/nodes/${node}`) || !endpoint.codexHome.startsWith("/")
   || !endpoint.managedCodexVersion || !endpoint.runtimeId || !endpoint.generation || !endpoint.ownerPid) throw new Error("mcodex returned an invalid allocation descriptor");
  const user = await resolveRemoteUser(this.config.sshAlias, this.config.sshUser);
  const socket = createPrivateSocketPath();
  this.cleanup = socket.cleanup;
  try {
   this.tunnel = await openTunnel({target: `${user}@${node}`, jumpAlias: this.config.sshAlias,
    acceptNewHostKeysIn:join(this.deps.stateDir,"known_hosts_nodes"),extraArgs:await identityArgsFor(this.config.sshAlias),
    forwards: [], unixForwards: [{localPath: socket.path, remotePath: endpoint.socketPath}],
    onExit: (code, stderr) => {
     this.deps.log(`[${this.config.name}] mcodex tunnel closed code=${code} ${stderr}`);
     this.handle = undefined;
    }});
  } catch (error) { socket.cleanup(); this.cleanup = undefined; throw error; }
  this.descriptor = endpoint;
  this.allocationEnded = false;
  this.handle = {localPort: 0, socketPath: socket.path, node, jobId: endpoint.jobId, expiresAt: endpoint.expiresAt ?? null, expectedIdentity: {node,jobId:endpoint.jobId,runtimeId:endpoint.runtimeId,generation:endpoint.generation,ownerPid:endpoint.ownerPid}};
  report("running", `mcodex on ${node}`);
  return this.handle;
 }

 async disconnect(): Promise<void> {
  this.tunnel?.close();
  this.tunnel = undefined;
  this.handle = undefined;
  this.cleanup?.();
  this.cleanup = undefined;
 }

 async shutdown(): Promise<void> { await this.disconnect(); }

 childEnv(session: ChildSession): Record<string, string> {
  const env:Record<string,string> = {AGENT_REMOTE_HOST:this.config.publicHost ?? this.config.name};
  if (this.descriptor?.managedCodexPath) env.AGENT_REMOTE_CODEX = this.descriptor.managedCodexPath;
  if (this.descriptor?.daemonSocketPath) env.AGENT_REMOTE_CODEX_SOCKET = this.descriptor.daemonSocketPath;
  if (this.descriptor?.managedCodexVersion) env.AGENT_REMOTE_CODEX_VERSION = this.descriptor.managedCodexVersion;
  if (this.descriptor?.generation) env.AGENT_REMOTE_CODEX_GENERATION = this.descriptor.generation;
  env.AGENT_REMOTE_CODEX_NODE = this.config.mcodexNode!;
  if(this.descriptor?.codexHome) {env.CODEX_HOME=this.descriptor.codexHome;env.CODEX_SQLITE_HOME=this.descriptor.codexHome;}
  env.MCODEX_REQUIRE_DAEMON = "1";
  return env;
 }
}

/** Read scheduler/bridge facts only; allocation creation remains in ensure. */
export async function chooseMcodexNode(config: HostConfig, exec: typeof sshExec = sshExec): Promise<string> {
 const nodes = [...(config.mcodexNodes ?? [])].sort();
 if (!nodes.length) throw new Error(`host ${config.name} has no mcodex nodes`);
 // A pending job says nothing about whether its node can ever schedule it.
 // Read current scheduler state before considering ANY allocation for a new chat.
 const result = await exec(config.sshAlias, `sinfo -N -h -p ${remoteQuote(config.partition ?? "agent")} -n ${remoteQuote(nodes.join(","))} -o '%N|%t|%C|%E'`, 30_000);
 if (result.code !== 0) throw new Error(`cannot inspect mcodex node availability: ${result.stderr.trim()}`);
 const scheduler = new Map<string, {state: string; idle: number; eligible: boolean; reason: string}>();
 for (const line of result.stdout.trim().split("\n")) {
  const [node, rawState, rawCpus, ...reason] = line.trim().split("|");
  if (!node || !nodes.includes(node)) continue;
  const state = rawState?.trim() ?? "unknown";
  const cpuFields = rawCpus?.trim().split("/") ?? [];
  const validCpus = cpuFields.length === 4 && cpuFields.every(value => /^\d+$/.test(value));
  // Flags such as '*' (unresponsive) and '~' (powered down) are not healthy.
  scheduler.set(node, {state, idle: validCpus ? Number(cpuFields[1]) : 0,
   eligible: /^(idle|mix|alloc)$/.test(state) && validCpus, reason: reason.join("|").trim()});
 }
 const eligibleNodes = nodes.filter(node => scheduler.get(node)?.eligible);
 if (!eligibleNodes.length) {
  const detail = nodes.map(node => {const status = scheduler.get(node); return `${node}: ${status?.state ?? "unknown"}${status?.reason && status.reason !== "none" ? ` (${status.reason})` : ""}`;}).join("; ");
  throw new Error(`No available mcodex compute node (${detail}). Existing conversations keep their selected home; try a new chat when a node is available.`);
 }
 const probes = await Promise.all(eligibleNodes.map(async node => {
  const command = [remoteQuote(config.mcodexPython ?? "python3"), remoteQuote(config.mcodexEnsurePath ?? "~/.agent-remote/bin/mcodex-ensure.py"),
   "--probe", "--node", remoteQuote(node), "--partition", remoteQuote(config.partition ?? "agent"), "--job-name", "codex",
   ...(config.mcodexLoginHost ? ["--login-host", remoteQuote(config.mcodexLoginHost)] : [])].join(" ");
  const response = await exec(config.sshAlias, command, 30_000);
  let data: Descriptor;
  try { data = JSON.parse(response.stdout.trim()) as Descriptor; }
  catch { throw new Error(`cannot probe mcodex on ${node}: ${response.stderr.trim()}`); }
  if (response.code !== 0 && data.status !== "error") throw new Error(`cannot probe mcodex on ${node}: ${response.stderr.trim()}`);
  if (data.status !== "error" && data.node !== node) throw new Error(`mcodex probe returned a different node for ${node}`);
  return {node, data};
 }));
 // The helper also reports availability: reject nodes that changed state since
 // sinfo. Do not submit here; persist the selected binding before ensure runs.
 const eligible = probes.filter(probe => !probe.data.nodeUnavailable);
 for (const status of ["ready", "starting"] as const) {
  const existing = eligible.find(probe => probe.data.status === status);
  if (existing) return existing.node;
 }
 const free = eligible.filter(probe => scheduler.get(probe.node)!.idle >= (config.cpus ?? 2));
 for (const candidates of [free, eligible]) {
  for (const status of ["pending", "absent"] as const) {
   const selected = candidates.find(probe => probe.data.status === status);
   if (selected) return selected.node;
  }
 }
 throw new Error(probes.find(probe => probe.data.error)?.data.error ?? "No available mcodex allocation; node availability changed. Try again.");
}
