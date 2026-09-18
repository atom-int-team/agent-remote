import type { ConnectionState, PiAccountAction, PiAccountsState, PiAuthNotice, ServerMessage, Transport } from "./transport.js";

export class PiAccountsDialog {
	private dialog?: HTMLDialogElement;
	private online = false;
	private state?: PiAccountsState;
	private promptId?: string;
	private providerKey = "";
	/** Notices are rebuilt only when they change, so a "Copied" button keeps saying so. */
	private noticeKey = "";
	private error = "";
	/** `onChange` hears every snapshot, dialog open or not: New chat reads whether Pi can answer. */
	constructor(private transport: Transport, private onChange: () => void = () => {}) {}
	snapshot(): PiAccountsState | undefined { return this.state; }

	connection(state: ConnectionState): void {
		this.online = state === "online";
		if (this.dialog?.open && this.online) this.transport.sendEphemeral({ type: "pi_accounts" });
		if (!this.online) this.clearInput();
		this.paint();
	}
	receive(message: ServerMessage): boolean {
		if (message.type === "pi_accounts") {
			this.state = message.state;
			this.error = "";
			this.paint();
			this.onChange();
			return true;
		}
		if (message.type === "error" && message.requestId?.startsWith("pi-accounts-")) {
			this.error = message.message;
			this.paint();
			return true;
		}
		return false;
	}

	open(): void {
		if (this.dialog?.open) return;
		const dialog = document.createElement("dialog");
		this.dialog = dialog;
		this.providerKey = "";
		this.noticeKey = "";
		this.promptId = undefined;
		dialog.className = "pi-accounts-dialog";
		dialog.setAttribute("aria-labelledby", "pi-accounts-title");
		dialog.innerHTML = `<header><h2 id="pi-accounts-title">Pi accounts</h2><button type="button" class="icon" data-close aria-label="Close Pi accounts">×</button></header>
			<p data-status role="status"></p><p data-error role="alert" hidden></p>
			<section class="pi-operation" data-operation hidden aria-live="polite">
				<div class="pi-operation-heading"><strong data-operation-provider></strong><span data-progress></span></div>
				<div class="pi-notices" data-notices></div>
				<form class="pi-prompt" id="pi-prompt-form" data-prompt autocomplete="off"></form>
				<div class="pi-operation-actions">
					<button type="button" class="pi-text-button" data-cancel>Cancel sign-in</button>
					<button type="submit" class="primary" form="pi-prompt-form" data-continue hidden>Continue</button>
				</div>
			</section>
			<div class="pi-providers" data-providers></div>
			<footer><button type="button" class="pi-text-button" data-refresh>Refresh accounts</button></footer>`;
		document.body.append(dialog);
		dialog.querySelector("[data-close]")!.addEventListener("click", () => dialog.close());
		dialog.addEventListener("close", () => {
			this.clearInput();
			dialog.remove();
			this.dialog = undefined;
		});
		dialog.querySelector("[data-refresh]")!.addEventListener("click", () => this.transport.sendEphemeral({ type: "pi_accounts" }));
		dialog.querySelector("[data-cancel]")!.addEventListener("click", () => {
			if (this.state?.operation) this.act({ action: "cancel", id: this.state.operation.id });
		});
		dialog.querySelector("[data-prompt]")!.addEventListener("submit", event => {
			event.preventDefault();
			const operation = this.state?.operation;
			const input = dialog.querySelector<HTMLInputElement | HTMLSelectElement>("[data-reply]");
			if (!operation?.prompt || !input || !input.value) return;
			const value = input.value;
			this.clearInput();
			this.act({ action: "input", id: operation.id, promptId: operation.prompt.id, value });
		});
		dialog.showModal();
		this.paint();
		this.transport.sendEphemeral({ type: "pi_accounts" });
	}

	private act(action: PiAccountAction): void {
		this.error = this.transport.sendEphemeral({ type: "pi_account_action", requestId: `pi-accounts-${crypto.randomUUID()}`, action })
			? "" : "Connection lost. Reconnect and enter your reply again.";
		this.paint();
	}
	private clearInput(): void {
		const input = this.dialog?.querySelector<HTMLInputElement>("input[data-reply]");
		if (input) input.value = "";
	}
	private element<T extends HTMLElement = HTMLElement>(selector: string): T { return this.dialog!.querySelector<T>(selector)!; }
	private paint(): void {
		if (!this.dialog?.open) return;
		const state = this.state;
		const operation = state?.operation;
		this.element("[data-status]").textContent = !this.online ? "Reconnecting… Login replies are never queued."
			: !state ? "Loading accounts…" : !state.available ? state.unavailableReason ?? "Pi was not available when this hub started. If it was just installed, restart your hub."
			: `Pi ${state.version ?? ""} runs on this hub. Sign-ins are saved for your account on this machine.`;
		const error = this.error || state?.error || "";
		this.element("[data-error]").textContent = error;
		this.element("[data-error]").hidden = !error;

		// A sign-in in progress is the only thing to look at; the list comes back when it ends.
		const list = this.element("[data-providers]");
		list.hidden = Boolean(operation?.running);
		const providerKey = JSON.stringify(state?.providers);
		if (providerKey !== this.providerKey) {
			this.providerKey = providerKey;
			list.replaceChildren();
			for (const provider of state?.providers ?? []) {
				const row = document.createElement("div"); row.className = "pi-provider";
				const label = document.createElement("div");
				const name = document.createElement("strong"); name.textContent = provider.name;
				const status = document.createElement("small");
				status.className = provider.credential ? "pi-provider-status is-signed-in" : "pi-provider-status";
				status.textContent = provider.credential === "oauth" ? "Signed in" : provider.credential === "api_key" ? "API key saved" : "Not signed in";
				label.append(name, status);
				const actions = document.createElement("div"); actions.className = "pi-account-actions";
				for (const method of provider.methods) {
					const button = document.createElement("button"); button.type = "button";
					button.textContent = method.label;
					button.addEventListener("click", () => {
						if (provider.credential && !confirm(`Replace the saved ${provider.name} credential?`)) return;
						this.act({ action: "login", provider: provider.id, method: method.id });
					});
					actions.append(button);
				}
				if (provider.credential) {
					const button = document.createElement("button"); button.type = "button"; button.className = "pi-text-button"; button.textContent = "Sign out";
					button.addEventListener("click", () => {
						if (confirm(`Remove your saved ${provider.name} credential? Close running Pi chats to end their access. Environment API keys are managed separately.`)) this.act({ action: "logout", provider: provider.id });
					});
					actions.append(button);
				}
				row.append(label, actions); list.append(row);
			}
		}
		for (const button of this.dialog.querySelectorAll<HTMLButtonElement>("[data-providers] button")) button.disabled = !this.online || Boolean(operation?.running);

		this.element("[data-operation]").hidden = !operation;
		this.element("[data-operation-provider]").textContent = state?.providers.find(p => p.id === operation?.provider)?.name ?? "";
		this.element("[data-progress]").textContent = operation?.message ?? "";
		const noticeKey = JSON.stringify(operation?.notices ?? []);
		if (noticeKey !== this.noticeKey) {
			this.noticeKey = noticeKey;
			this.renderNotices(operation?.notices ?? []);
		}

		const prompt = operation?.prompt;
		const form = this.element<HTMLFormElement>("[data-prompt]"); form.hidden = !prompt;
		if (this.promptId !== prompt?.id) {
			this.promptId = prompt?.id; form.replaceChildren();
			if (prompt) {
				// Pi's own wording for the paste step repeats its sign-in notice. One label
				// and one hint say it once.
				const label = document.createElement("label"); label.textContent = prompt.type === "manual_code" ? "Address of the page you land on" : prompt.message;
				let input: HTMLInputElement | HTMLSelectElement;
				if (prompt.type === "select") {
					input = document.createElement("select");
					for (const option of prompt.options ?? []) {
						const element = document.createElement("option"); element.value = option.id; element.textContent = option.label;
						if (/headless|device code/i.test(option.label)) element.selected = true;
						input.append(element);
					}
				} else {
					input = document.createElement("input"); input.type = prompt.type === "text" ? "text" : "password";
					input.placeholder = prompt.placeholder ?? ""; input.maxLength = 16_384;
					input.autocomplete = "off"; input.spellcheck = false; input.setAttribute("autocapitalize", "off");
				}
				input.required = true; input.dataset.reply = ""; label.append(input); form.append(label);
				if (prompt.type === "manual_code") {
					const hint = document.createElement("p"); hint.className = "dim";
					hint.textContent = "After you sign in, the provider sends you to a page that may not load. That is expected: copy its full address from the address bar and paste it here.";
					form.append(hint);
				}
				input.focus();
			}
		}
		for (const control of form.querySelectorAll<HTMLInputElement | HTMLSelectElement>("input, select")) control.disabled = !this.online;
		const proceed = this.element<HTMLButtonElement>("[data-continue]");
		proceed.hidden = !prompt;
		proceed.disabled = !this.online;
		this.element<HTMLButtonElement>("[data-cancel]").hidden = !operation?.running;
		this.element<HTMLButtonElement>("[data-cancel]").disabled = !this.online;
		this.element<HTMLButtonElement>("[data-refresh]").disabled = !this.online;
		this.element("footer").hidden = Boolean(operation?.running);
	}
	private renderNotices(notices: PiAuthNotice[]): void {
		const box = this.element("[data-notices]");
		box.replaceChildren();
		for (const notice of notices) {
			if (notice.type === "device_code") {
				box.append(this.text("Open the sign-in page on any device, then enter this code."));
				const row = document.createElement("div"); row.className = "pi-code-row";
				const code = document.createElement("code"); code.className = "pi-code"; code.textContent = notice.userCode;
				const copy = document.createElement("button"); copy.type = "button"; copy.textContent = "Copy code";
				copy.addEventListener("click", () => {
					void navigator.clipboard?.writeText(notice.userCode).then(() => { copy.textContent = "Copied"; }, () => {});
				});
				row.append(code, copy);
				box.append(row, this.link(notice.verificationUri, "Open sign-in page"));
			} else if (notice.type === "auth_url") {
				box.append(this.text("Sign in on the provider's page."), this.link(notice.url, "Open sign-in page"));
			} else {
				box.append(this.text(notice.message));
				if (notice.type === "info") for (const link of notice.links ?? []) box.append(this.link(link.url, link.label ?? "Open provider page"));
			}
		}
	}
	private text(value: string): HTMLElement {
		const element = document.createElement("p"); element.textContent = value;
		return element;
	}
	private link(url: string, label: string): HTMLElement {
		const element = document.createElement("a"); element.className = "pi-link-button"; element.textContent = label;
		try {
			const parsed = new URL(url);
			if (parsed.protocol === "https:" && !parsed.username && !parsed.password) {
				element.href = url; element.target = "_blank"; element.rel = "noopener noreferrer";
			}
		} catch { /* Never render executable URLs. */ }
		return element;
	}
}
