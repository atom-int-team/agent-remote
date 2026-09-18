import type { ToolItem } from "./transcript.js";

const COMMANDS = new Set(["bash", "shell", "exec", "exec_command", "shell_command"]);

function nameOf(tool: Pick<ToolItem, "name">): string {
	return tool.name.split(".").pop() ?? tool.name;
}

export function isCommand(tool: Pick<ToolItem, "name">): boolean {
	return COMMANDS.has(nameOf(tool));
}

/** Labels describe the action; successful execution alone does not prove its outcome. */
export function toolLabel(tool: ToolItem): string {
	const name = nameOf(tool);
	const ended = tool.isError ? "failed" : tool.state === "stopped" ? "stopped" : undefined;
	if (ended) {
		if (name === "session_start") return `Session creation ${ended}`;
		if (isCommand(tool)) return `Command ${ended}`;
		const action = name.replace(/[_-]+/g, " ");
		return `${action.charAt(0).toUpperCase()}${action.slice(1)} ${ended}`;
	}
	const running = tool.state === "running";
	let label: string;
	if (isCommand(tool)) label = running ? "Running command" : "Ran command";
	else {
		const labels: Record<string, [string, string]> = {
			session_start: ["Starting session", "Created session"],
			session_read: ["Reading session", "Read session"],
			session_send: ["Sending message", "Sent message"],
			sessions_list: ["Listing sessions", "Listed sessions"],
			read: ["Reading file", "Read file"],
			read_file: ["Reading file", "Read file"],
			write: ["Writing file", "Wrote file"],
			write_file: ["Writing file", "Wrote file"],
			edit: ["Editing file", "Edited file"],
			multi_edit: ["Editing files", "Edited files"],
			apply_patch: ["Applying changes", "Applied changes"],
			grep: ["Searching files", "Searched files"],
			find: ["Finding files", "Found files"],
			glob: ["Finding files", "Found files"],
			web_search: ["Searching the web", "Searched the web"],
		};
		const known = labels[name];
		label = known ? known[running ? 0 : 1] : name.replace(/[_-]+/g, " ");
	}
	return label;
}

/** Block boundaries are a transport detail, so only actions are counted. */
export function activityLabel(count: number): string {
	return count ? `Activity · ${count} ${count === 1 ? "action" : "actions"}` : "Activity";
}
