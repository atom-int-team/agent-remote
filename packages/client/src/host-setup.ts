import type { ConnectionState, ServerMessage, SshSetupState, SshTarget, Transport } from "./transport.js";
import { keyAppendCommand } from "./ssh-key-command.js";

const escape = (text: string): string => text.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));

export class HostSetupDialog {
	private dialog?: HTMLDialogElement;
	private targets: SshTarget[] = [];
	private operation?: SshSetupState;
	private online = false;
	private submitting = false;
	private hasSshAgent = false;
	private manualReply = false;
	private requestSequence = 0;
	constructor(private transport: Transport, private select: (alias: string) => void) {}

	connection(state: ConnectionState): void {
		this.online = state === "online";
		if (!this.online && this.dialog) {
			const field = this.dialog.querySelector<HTMLInputElement>("#host-response");
			if (field) field.value = "";
		}
		this.paint();
	}

	receive(msg: ServerMessage): boolean {
		if (msg.type === "ssh_hosts") {
			const removalPrompt = msg.operation?.kind === "remove" && msg.operation.prompt === "confirm"
				&& (this.operation?.id !== msg.operation.id || this.operation.prompt !== "confirm");
			if (this.operation?.id !== msg.operation?.id) this.manualReply = false;
			this.targets = msg.targets;
			this.hasSshAgent = msg.sshAgentHosts.length > 0;
			this.operation = msg.operation;
			this.submitting = false;
			this.paint();
			if (removalPrompt && this.dialog?.open) this.element("host-confirm-no").focus();
		} else if (msg.type === "error" && msg.requestId?.startsWith("host-setup-")) {
			this.submitting = false;
			this.error(msg.message);
			this.paint();
			return true;
		}
		return false;
	}

	open(): void {
		if (this.dialog?.open) return;
		const dialog = document.createElement("dialog");
		dialog.className = "host-setup-dialog";
		dialog.id = "host-setup-dialog";
		dialog.setAttribute("aria-labelledby", "host-setup-title");
		dialog.innerHTML = `
			<header><h2 id="host-setup-title">Add Host</h2><button class="icon" type="button" id="host-setup-close" aria-label="Close Add Host">×</button></header>
			<p class="dim">Connect a cluster to Pi on your VPS. Cluster agents can be installed separately later.</p>
			<div id="ssh-target-list" aria-label="SSH connections"></div>
			<details id="host-details"${this.operation ? "" : " open"}><summary>New connection</summary><form id="host-setup-form">
				<label>Alias<input id="host-alias" required maxlength="100" pattern="[a-zA-Z0-9][a-zA-Z0-9._\\-]*" placeholder="lab" autocomplete="off"></label>
				<label>Connection details<select id="host-input-mode"><option value="paste">Paste SSH config</option><option value="form">Enter connection details</option><option value="existing">Use an alias already on the hub</option></select></label>
				<label id="host-config-label">SSH config<textarea id="host-config" rows="5" maxlength="16384" spellcheck="false" placeholder="Host lab&#10;    HostName login.example.edu&#10;    User your-account"></textarea></label>
				<div id="host-fields" hidden>
					<label>Hostname<input id="host-hostname" placeholder="login.example.edu" autocomplete="off"></label>
					<label>Username<input id="host-user" placeholder="your-account" autocomplete="off"></label>
					<label>Port<input id="host-port" type="number" min="1" max="65535" value="22"></label>
					<label>Jump host (optional)<input id="host-jump" placeholder="bastion" autocomplete="off"></label>
				</div>
				<button type="submit" class="primary" id="host-connect">Connect host</button>
			</form></details>
			<p id="host-setup-error" role="alert" hidden></p>
			<section id="host-setup-progress" hidden>
				<h3 id="host-setup-status" role="status"></h3>
				<p id="host-setup-result" class="dim" hidden></p>
				<pre id="host-setup-output" tabindex="0" aria-label="Connection setup output"></pre>
				<div id="host-confirm" class="host-actions" hidden><button type="button" id="host-confirm-yes">Confirm</button><button type="button" id="host-confirm-no">Decline</button></div>
				<div id="host-access" hidden>
					<h3>Choose how to add your SSH key</h3>
					<p class="dim">If your cluster does not accept passwords, add the public key through its portal or administrator. Password / OTP login is optional and must be supported by the cluster.</p>
					<div class="host-actions"><button type="button" id="host-key-only" class="primary">Show public key</button><button type="button" id="host-password">Use password / OTP</button></div>
				</div>
				<p id="host-wait" class="dim" role="status" hidden>Waiting for SSH… A password is requested only if the cluster supports that login method.</p>
				<button type="button" id="host-manual-reply" hidden>SSH asked for another reply</button>
				<form id="host-response-form" autocomplete="off">
					<label><span id="host-response-label">Reply to SSH</span><input id="host-response" type="password" autocomplete="off" spellcheck="false" autocapitalize="off" aria-describedby="host-response-hint"></label>
					<p id="host-response-hint" class="dim">Passwords and one-time codes are sent directly to SSH and are not saved.</p>
					<button type="submit" id="host-response-send">Send reply</button>
				</form>
				<div id="host-public-key" hidden>
					<label>Public key<textarea id="host-public-key-value" readonly rows="4" spellcheck="false"></textarea></label>
					<p class="dim">Copy this public key into your cluster's portal or send it to its administrator. If you already have SSH access, use the append command from your own computer.</p>
					<div class="host-actions"><button type="button" id="host-key-copy">Copy public key</button><button type="button" id="host-command-copy">Copy append command</button><button type="button" id="host-key-verify">Check connection</button></div>
					<details id="host-command-details"><summary>Preview append command</summary><p class="dim" id="host-command-hint"></p><label>Run this entire block in Bash/zsh on your own computer<textarea id="host-command-value" readonly rows="10" spellcheck="false"></textarea></label></details>
				</div>
				<div id="host-running-actions" class="host-actions"><button type="button" id="host-cancel">Cancel setup</button></div>
				<button type="button" id="host-use" class="primary" hidden>Use with Pi</button>
			</section>`;
		this.dialog = dialog;
		document.body.appendChild(dialog);
		dialog.querySelector("#host-setup-close")!.addEventListener("click", () => dialog.close());
		dialog.addEventListener("close", () => { dialog.remove(); this.dialog = undefined; });
		dialog.querySelector("#host-input-mode")!.addEventListener("change", () => {
			const mode = this.value("host-input-mode");
			this.element("host-config-label").hidden = mode !== "paste";
			this.element("host-fields").hidden = mode !== "form";
		});
		dialog.querySelector("#host-setup-form")!.addEventListener("submit", event => {
			event.preventDefault();
			const mode = this.value("host-input-mode");
			const alias = this.value("host-alias").trim();
			if (mode === "paste" && !this.value("host-config").trim()) { this.error("Paste the SSH config, or choose another input method."); return; }
			if (mode === "form" && !this.value("host-hostname").trim()) { this.error("Enter the cluster's hostname."); return; }
			this.start({ alias, ...(mode === "paste" ? { config: this.value("host-config") } : mode === "form" ? { hostname: this.value("host-hostname").trim(), user: this.value("host-user").trim(), port: this.value("host-port"), jump: this.value("host-jump").trim() } : {}) });
		});
		dialog.querySelector("#host-response-form")!.addEventListener("submit", event => {
			event.preventDefault();
			const input = this.value("host-response");
			(dialog.querySelector("#host-response") as HTMLInputElement).value = "";
			this.reply(input + "\n");
		});
		dialog.querySelector("#host-confirm-yes")!.addEventListener("click", () => this.reply(this.operation?.kind !== "remove" && /continue connecting/i.test(this.operation?.output.slice(-400) ?? "") ? "yes\n" : "y\n"));
		dialog.querySelector("#host-confirm-no")!.addEventListener("click", () => this.reply("n\n"));
		dialog.querySelector("#host-key-only")!.addEventListener("click", () => this.reply("n\n"));
		dialog.querySelector("#host-password")!.addEventListener("click", () => this.reply("y\n"));
		dialog.querySelector("#host-manual-reply")!.addEventListener("click", () => {
			this.manualReply = true;
			this.paint();
			this.element("host-response").focus();
		});
		dialog.querySelector("#host-key-copy")!.addEventListener("click", () => void this.copy("host-public-key-value"));
		dialog.querySelector("#host-command-copy")!.addEventListener("click", () => void this.copy("host-command-value"));
		dialog.querySelector("#host-key-verify")!.addEventListener("click", () => this.start({ alias: this.operation?.alias, verify: true }));
		dialog.querySelector("#host-cancel")!.addEventListener("click", () => this.send("ssh_setup_cancel", { id: this.operation?.id }));
		dialog.querySelector("#host-use")!.addEventListener("click", () => {
			if (this.operation) this.select(this.operation.alias);
			dialog.close();
		});
		dialog.showModal();
		this.transport.send({ type: "ssh_hosts" });
		this.paint();
	}

	private element(id: string): HTMLElement { return this.dialog!.querySelector<HTMLElement>(`#${id}`)!; }
	private value(id: string): string { return (this.element(id) as HTMLInputElement).value; }
	private async copy(id: string): Promise<void> {
		const field = this.element(id) as HTMLTextAreaElement;
		try {
			await navigator.clipboard.writeText(field.value);
		} catch {
			if (id === "host-command-value") (this.element("host-command-details") as HTMLDetailsElement).open = true;
			field.focus(); field.select();
			if (!document.execCommand("copy")) this.error("Select and copy the text above.");
		}
	}
	private error(message: string): void { if (this.dialog) { this.element("host-setup-error").textContent = message; this.element("host-setup-error").hidden = false; } }
	private send(type: string, fields: Record<string, unknown>): boolean {
		if (!this.online || !this.transport.sendEphemeral({ type, requestId: `host-setup-${Date.now()}-${++this.requestSequence}`, ...fields })) {
			this.error("Reconnect to the hub before continuing. Your reply was not queued.");
			return false;
		}
		return true;
	}
	private start(input: Record<string, unknown>): void {
		this.element("host-setup-error").hidden = true;
		this.submitting = this.send("ssh_setup", { input });
		if (this.submitting) (this.element("host-details") as HTMLDetailsElement).open = false;
		this.paint();
	}
	private reply(input: string): void {
		if (this.operation?.running && this.send("ssh_setup_input", { id: this.operation.id, input })) {
			this.operation.prompt = undefined;
			this.manualReply = false;
			this.paint();
		}
	}
	private remove(alias: string): void {
		this.element("host-setup-error").hidden = true;
		this.submitting = this.send("ssh_remove", { alias });
		if (this.submitting) (this.element("host-details") as HTMLDetailsElement).open = false;
		this.paint();
	}

	private paint(): void {
		if (!this.dialog) return;
		const busy = this.submitting || this.operation?.running === true;
		const list = this.element("ssh-target-list");
		list.innerHTML = this.targets.map(target => {
			const ready = target.status === "reachable";
			const disabled = busy || !this.online ? " disabled" : "";
			// A host that is not reachable needs the rest of setup, not another check:
			// only setup can trust a new host key or install a login key.
			const action = ready
				? `<button type="button" data-verify="${escape(target.alias)}" aria-label="Check connection to ${escape(target.alias)}"${disabled}>Check connection</button>`
				: `<button type="button" class="primary" data-finish="${escape(target.alias)}" aria-label="Finish setting up ${escape(target.alias)}"${disabled}>Finish setup</button>`;
			const detail = !ready && target.detail ? `<p class="ssh-target-detail${target.status === "error" ? " is-error" : ""}">${escape(target.detail)}</p>` : "";
			return `<div class="ssh-target-row"><div><strong>${escape(target.alias)}</strong><span class="ssh-target-status">${ready ? "Reachable" : target.status === "pending" ? "Pending" : "Needs attention"}</span><p class="dim">${escape([target.user, target.hostname].filter(Boolean).join("@"))}</p>${detail}</div><div class="ssh-target-actions">${action}<button type="button" class="danger" data-remove="${escape(target.alias)}" aria-label="Remove ${escape(target.alias)}"${disabled}>Remove</button></div></div>`;
		}).join("");
		for (const button of list.querySelectorAll<HTMLButtonElement>("[data-verify]")) button.addEventListener("click", () => this.start({ alias: button.dataset.verify, verify: true }));
		for (const button of list.querySelectorAll<HTMLButtonElement>("[data-finish]")) button.addEventListener("click", () => this.start({ alias: button.dataset.finish }));
		for (const button of list.querySelectorAll<HTMLButtonElement>("[data-remove]")) button.addEventListener("click", () => this.remove(button.dataset.remove!));
		(this.element("host-connect") as HTMLButtonElement).disabled = busy || !this.online;
		const operation = this.operation;
		this.element("host-setup-progress").hidden = !operation;
		if (!operation) return;
		const target = this.targets.find(target => target.alias === operation.alias);
		const removing = operation.kind === "remove";
		const status = removing
			? operation.running ? operation.prompt === "confirm" ? "Confirm removal" : "Removing host…" : operation.exitCode === 0 ? operation.removalResult === "removed" ? "Removed" : "Removal cancelled" : operation.exitCode === 130 ? "Removal cancelled" : "Removal needs attention"
			: operation.running ? "Setting up connection…" : operation.exitCode === 0 ? "Reachable" : operation.exitCode === 3 ? "Pending — finish access setup, then check again" : operation.exitCode === 130 ? "Setup cancelled" : "Setup needs attention";
		this.element("host-setup-status").textContent = `${operation.alias} · ${status}`;
		this.element("host-setup-result").textContent = target?.detail ?? "";
		this.element("host-setup-result").hidden = removing || operation.running || !target?.detail || operation.exitCode === 130;
		const output = this.element("host-setup-output");
		const atBottom = output.scrollTop + output.clientHeight >= output.scrollHeight - 40;
		if (output.textContent !== operation.output) { output.textContent = operation.output; if (atBottom || !operation.running) output.scrollTop = output.scrollHeight; }
		const prompt = operation.prompt;
		this.element("host-response-form").hidden = removing || !operation.running || !(prompt === "ssh" || this.manualReply);
		for (const el of this.element("host-response-form").querySelectorAll<HTMLInputElement | HTMLButtonElement>("input, button")) el.disabled = !this.online;
		const passphrase = /passphrase/i.test(operation.output.split("\n").pop() ?? "");
		this.element("host-response-label").textContent = passphrase ? "SSH key passphrase" : "Reply to SSH";
		this.element("host-response-hint").textContent = passphrase
			? "This unlocks your private key; it is different from a cluster password. For later non-interactive access, unlock the key in the hub's SSH agent. Your reply is not saved."
			: "Passwords and one-time codes are sent directly to SSH and are not saved.";
		this.element("host-confirm").hidden = !operation.running || prompt !== "confirm";
		// Trusting a server is the one answer here that needs comparing, so the buttons say what is being confirmed.
		const fingerprint = !removing && /Does the fingerprint match\?/.test(operation.output.slice(-200));
		this.element("host-confirm-yes").textContent = removing ? "Remove host" : fingerprint ? "Fingerprint matches" : "Confirm";
		this.element("host-confirm-yes").classList.toggle("danger", removing);
		this.element("host-confirm-no").textContent = removing ? "Keep host" : fingerprint ? "It doesn't match" : "Decline";
		this.element("host-access").hidden = removing || !operation.running || prompt !== "access";
		this.element("host-wait").hidden = removing || !operation.running || !!prompt || this.manualReply;
		this.element("host-manual-reply").hidden = removing || !operation.running || !!prompt || this.manualReply;
		this.element("host-running-actions").hidden = !operation.running || (removing && prompt === "confirm");
		this.element("host-cancel").textContent = removing ? "Cancel removal" : "Cancel setup";
		const publicKey = operation.output.match(/^(?:ssh-(?:ed25519|rsa|dss)|ecdsa-sha2-\S+|sk-\S+) [A-Za-z0-9+/]+={0,3}(?:[ \t].*)?$/m)?.[0];
		this.element("host-public-key").hidden = removing || operation.running || !publicKey || target?.status === "reachable";
		(this.element("host-public-key-value") as HTMLTextAreaElement).value = publicKey ?? "";
		const command = publicKey ? keyAppendCommand(operation.alias, publicKey) : undefined;
		(this.element("host-command-value") as HTMLTextAreaElement).value = command ?? "";
		this.element("host-command-copy").hidden = !command;
		this.element("host-command-details").hidden = !command;
		this.element("host-command-hint").textContent = `Use a computer where ssh ${operation.alias} already works. Change the alias if that computer uses a different name. This appends the hub's public key, preserves existing entries and skips an already-registered key. Then click Check connection here. No VPS terminal is needed.`;
		for (const button of this.dialog.querySelectorAll<HTMLButtonElement>("#host-confirm button, #host-access button, #host-running-actions button, #host-key-verify, #host-manual-reply")) button.disabled = !this.online;
		this.element("host-use").hidden = removing || operation.running || target?.status !== "reachable" || !this.hasSshAgent;
	}
}
