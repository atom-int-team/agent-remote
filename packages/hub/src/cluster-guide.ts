import type { HostConfig } from "./config.js";

/** The guide is local to the hub; never hand its paths to a native cluster agent. */
export function usesClusterGuide(config: HostConfig, agent = config.agent): boolean {
	const def = config.agentDefs[agent];
	return config.runner === "local" && Boolean(def && (def.sshTargets ?? agent === "pi") && def.systemPromptArgs.length);
}

/** Small routing instruction; the detailed skill is read only when it applies. */
export const CLUSTER_GUIDE_PROMPT = `For a request to inspect, configure or troubleshoot cluster SSH access or tunnels, first read the local workflow file named by AGENT_REMOTE_CLUSTER_GUIDE. AGENT_REMOTE_REPO_ROOT locates the deployed scripts and docs; AGENT_REMOTE_STATE_DIR locates this user's setup reports. The guide is for SSH and tunnels; installing a native agent inside a Slurm allocation is a separate request, and the guide's references/slurm-host.md is the workflow for it. Selecting a cluster does not request setup. Begin with lightweight discovery, then a concrete plan; the legacy probe.sh submits a Slurm job and deploy-cluster.sh modifies the cluster, so neither is a read-only first step. Within this conversation, carry the user's authorization forward and avoid asking again for work already in scope; approvals from an earlier conversation, including those recorded in setup reports, do not carry over. If the guide is missing, report that before making setup changes. Ordinary cluster work does not need to load this guide.`;
