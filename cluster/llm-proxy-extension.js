/**
 * agent-remote — route the agent's LLM traffic back through the hub.
 *
 * Deployed to the cluster at ~/.pi/agent/extensions/agent-remote-llm-proxy.js
 * by scripts/deploy-cluster.sh.
 *
 * The hub reverse-forwards its LLM proxy onto the compute node's loopback with
 * `ssh -R`, and this points the provider at it. Two things follow:
 *
 *   1. The real API key never lands on cluster storage. The agent's environment
 *      holds a placeholder; the hub substitutes the real key on the way out.
 *      `grep -r sk-ant- $HOME` on the cluster finds nothing.
 *   2. Compute nodes with no outbound internet still work.
 *
 * Pi has no ANTHROPIC_BASE_URL environment override (checked against 0.85.1),
 * so a provider override is the supported way to do this — see Pi's
 * docs/custom-provider.md.
 *
 * If AGENT_REMOTE_LLM_PROXY is unset, this does nothing at all: the extension
 * lives in the user's global extensions directory and must stay inert for
 * ordinary interactive Pi use on the same account.
 */

export default function (pi) {
	const proxy = process.env.AGENT_REMOTE_LLM_PROXY;
	if (!proxy) return;

	// Only baseUrl is supplied, so every existing model for the provider is kept
	// and only the endpoint changes. Passing `models` would replace them.
	pi.registerProvider("anthropic", { baseUrl: proxy });
}
