import type { Item, ToolItem } from "./transcript.js";

const COMMANDS = new Set(["bash", "shell", "exec", "exec_command", "shell_command", "command_execution"]);

function nameOf(tool: Pick<ToolItem, "name">): string {
	return (tool.name.split(".").pop() ?? tool.name).replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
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
			file_change: ["Applying changes", "Applied changes"],
			mcp_tool_call: ["Calling tool", "Called tool"],
			dynamic_tool_call: ["Calling tool", "Called tool"],
			sub_agent_activity: ["Following subagent", "Updated subagent activity"],
			collab_agent_spawn: ["Starting subagent", "Started subagent"],
			collab_agent_send_message: ["Messaging subagent", "Messaged subagent"],
			collab_agent_wait: ["Waiting for subagent", "Finished waiting for subagent"],
			collab_agent_close: ["Closing subagent", "Closed subagent"],
			collab_agent_resume: ["Resuming subagent", "Resumed subagent"],
			collab_agent_tool_call: ["Coordinating agents", "Coordinated agents"],
		};
		const known = labels[name];
		label = known ? known[running ? 0 : 1] : name.replace(/[_-]+/g, " ");
	}
	return label;
}

/** Wall time across a folded run, including gaps and counting concurrent work once. */
export function activityLabel(items: Item[]): string {
	let from = Infinity;
	let through = -Infinity;
	let count = 0;
	let timed = true;
	for (const item of items) {
		if (item.kind !== "steps" && item.kind !== "tool" && item.kind !== "assistant") continue;
		if (item.kind === "steps") count += item.count;
		if (item.kind === "tool") count++;
		const end = item.kind === "assistant" ? item.replyAt : item.endedAt;
		// A missing boundary (older logs or a cut replay) makes the total unknown.
		if (item.recordedAt === undefined || end === undefined || end < item.recordedAt) {
			timed = false;
			continue;
		}
		from = Math.min(from, item.recordedAt);
		through = Math.max(through, end);
	}
	const seconds = Math.floor((through - from) / 1000);
	let label = "Activity";
	if (timed && Number.isFinite(seconds) && seconds >= 1) {
		const hours = Math.floor(seconds / 3600);
		const minutes = Math.floor(seconds / 60) % 60;
		const parts = [hours && `${hours}h`, minutes && `${minutes}m`, seconds % 60 && `${seconds % 60}s`];
		label += ` for ${parts.filter(Boolean).join(" ")}`;
	}
	return count ? `${label} · ${count} ${count === 1 ? "action" : "actions"}` : label;
}
