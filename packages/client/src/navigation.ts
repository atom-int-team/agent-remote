import type { SessionSummary } from "./transport.js";

/** Display names are cosmetic; configuration keys remain the agent identity. */
export function agentLabel(name: string): string {
	return ({ pi: "Pi", codex: "Codex", "claude-code": "Claude Code", claude: "Claude Code", opencode: "OpenCode", gemini: "Gemini", "atom-cli": "Atom" } as Record<string, string>)[name] ?? name;
}

export function matchesConversation(query: string, ...fields: Array<string | undefined>): boolean {
	const text = fields.filter(Boolean).join(" ").toLocaleLowerCase();
	return query.trim().toLocaleLowerCase().split(/\s+/).every((word) => text.includes(word));
}

/** Filter before building the forest, so a matching child is independently reachable. */
export function filterSessions(sessions: SessionSummary[], query: string, agent: string, host: string): SessionSummary[] {
	return sessions.filter((session) =>
		(!agent || session.agent === agent) && (!host || (session.publicHost ?? session.targetCluster ?? session.host) === host) &&
		matchesConversation(query, session.title, session.cwd, session.host, session.publicHost, session.targetCluster, session.agent, agentLabel(session.agent ?? "")),
	);
}

/** Calendar days, including daylight-saving changes, rather than 24-hour windows. */
export function dateGroup(timestamp: number, now = Date.now()): string {
	const today = new Date(now);
	today.setHours(0, 0, 0, 0);
	const yesterday = new Date(today);
	yesterday.setDate(yesterday.getDate() - 1);
	if (timestamp >= today.getTime()) return "Today";
	if (timestamp >= yesterday.getTime()) return "Yesterday";
	return "Earlier";
}
