import { icon } from "./render/icons.js";

export function copyButton(kind: "command" | "output" | "code" | "reply"): string {
	return `<button type="button" class="copy-content" data-copy="${kind}" aria-label="Copy ${kind}" title="Copy ${kind}">${icon("copy")}</button>`;
}

async function writeClipboard(text: string): Promise<void> {
	try {
		await navigator.clipboard.writeText(text);
		return;
	} catch {
		// Plain HTTP on a LAN can still support copying from a selected field.
	}
	const focus = document.activeElement;
	const field = document.createElement("textarea");
	field.className = "clipboard-source";
	field.readOnly = true;
	field.value = text;
	document.body.append(field);
	try {
		field.select();
		if (!document.execCommand("copy")) throw new Error("Copy failed");
	} finally {
		field.remove();
		if (focus instanceof HTMLElement) focus.focus({ preventScroll: true });
	}
}

export async function copyContent(button: HTMLButtonElement, text: string, status: HTMLElement): Promise<void> {
	const label = `Copy ${button.dataset.copy}`;
	let feedback: string;
	try {
		await writeClipboard(text);
		feedback = "Copied";
		button.innerHTML = icon("check");
	} catch {
		feedback = "Copy failed";
		button.textContent = "Retry";
	}
	button.title = feedback;
	status.textContent = feedback;
	window.setTimeout(() => {
		button.innerHTML = icon("copy");
		button.title = label;
	}, 1600);
}
