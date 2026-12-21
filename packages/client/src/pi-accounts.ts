import type { ConnectionState, PiAccountAction, PiAccountsState, PiAuthNotice, PiSavedAccount, ServerMessage, Transport } from "./transport.js";

export interface PiAccountContext { provider: string; accountId?: string; models?: Array<{ id: string; name: string; provider: string }>; onSelect: (id: string, model?: string) => void; }
export class PiAccountsDialog {
 private mode: "accounts" | "add" | "picker" | "rename" | "remove" | "models" = "accounts";
 private selected?: PiSavedAccount;
 private context?: PiAccountContext;
 private previousFocus?: HTMLElement;
 private successId?: string;
 private completedOperation?: string;
 private view(mode: typeof this.mode): void { this.mode = mode; this.providerKey = ""; this.paint(); }
 choose(context: PiAccountContext): void { this.context = context; this.open(context); this.view("picker"); }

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
            const completed = message.state.operation;
            if (completed && !completed.running && completed.id !== this.completedOperation) {
                this.completedOperation = completed.id;
                if (completed.accountId && completed.message.startsWith("Account saved.")) this.successId = completed.accountId;
            }
			this.error = "";
			this.paint();
			this.onChange();
			return true;
		}
		if (message.type === "error" && message.requestId?.startsWith("pi-accounts-")) {
			if (!this.dialog?.open) this.open(this.context);
            this.error = message.message;
			this.paint();
			return true;
		}
		return false;
	}

	open(context?: PiAccountContext): void {
        this.context = context; this.mode = "accounts"; this.previousFocus = document.activeElement as HTMLElement;
		if (this.dialog?.open) return;
		const dialog = document.createElement("dialog");
		this.dialog = dialog;
		this.providerKey = "";
		this.noticeKey = "";
		this.promptId = undefined;
		dialog.className = "pi-accounts-dialog";
		dialog.setAttribute("aria-labelledby", "pi-accounts-title");
		dialog.innerHTML = `<header><h2 id="pi-accounts-title">Pi accounts</h2><button type="button" class="pi-text-button" data-add>Add account</button><button type="button" class="icon" data-close aria-label="Close Pi accounts">×</button></header>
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
            this.previousFocus?.focus();
		});
		dialog.querySelector("[data-add]")!.addEventListener("click", () => this.view("add"));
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
			: operation && !operation.running && !this.successId && this.mode !== "picker" && this.mode !== "models" ? operation.message : "Save accounts once, then choose which account each chat uses.";
		const error = this.error || state?.error || "";
		this.element("[data-error]").textContent = error;
		this.element("[data-error]").hidden = !error;

		// A sign-in in progress is the only thing to look at; the list comes back when it ends.
		const list = this.element("[data-providers]");
		list.hidden = Boolean(operation?.running);
        const providerKey = JSON.stringify([state?.providers, state?.accounts, state?.defaults, this.mode, this.successId, this.context?.accountId]);
        if (providerKey !== this.providerKey) {
            this.providerKey = providerKey;
            list.replaceChildren();
            this.renderAccounts(list);
        }
        this.element<HTMLButtonElement>("[data-add]").hidden = Boolean(operation?.running) || this.mode === "add";

		for (const button of this.dialog.querySelectorAll<HTMLButtonElement>("[data-providers] button")) button.disabled = !this.online || Boolean(operation?.running);

		this.element("[data-operation]").hidden = !operation?.running;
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
 private button(label: string, action: () => void, primary = false): HTMLButtonElement {
  const button = document.createElement("button"); button.type = "button"; button.textContent = label;
  if (primary) button.className = "primary";
  button.disabled = !this.online; button.addEventListener("click", action); return button;
 }
 private renderAccounts(list: HTMLElement): void {
  const state = this.state;
  if (!state?.available) return;
  if (!state.capabilities?.savedAccounts) { list.append(this.text("This hub needs an update to support saved accounts.")); return; }
  const back = () => this.view(this.context ? "picker" : "accounts");
  if (this.mode === "models" && this.selected && this.context) {
   const account = this.selected;
   list.append(this.button("Back", back), this.text(`Choose a model for ${account.label}. The account and model will change together after the current response finishes.`));
   const models = this.context.models?.filter(m => m.provider === account.provider) ?? [];
   for (const model of models) list.append(this.button(model.name, () => { this.context?.onSelect(account.id, model.id); this.dialog?.close(); }));
   if (!models.length) list.append(this.text("No models are loaded for this provider. Close this dialog and refresh the model list, then try again."));
   return;
  }
  if (this.mode === "add") {
   list.append(this.button("Back", back), this.text("Choose a provider, then sign in or save an API key. Your other accounts will stay connected."));
   for (const provider of state.providers.filter(p => !this.context || this.context.models || p.id === this.context.provider)) {
    if (!provider.methods.length) continue;
    const row = document.createElement("div"); row.className = "pi-provider";
    const name = document.createElement("strong"); name.textContent = provider.name; row.append(name);
    const actions = document.createElement("div"); actions.className = "pi-account-actions";
    for (const method of provider.methods) actions.append(this.button(method.label, () => {
     this.successId = undefined; this.mode = "accounts";
     this.act({ action: "add", provider: provider.id, method: method.id });
    }));
    row.append(actions); list.append(row);
   }
   return;
  }
  if ((this.mode === "rename" || this.mode === "remove") && this.selected) {
   const account = this.selected;
   list.append(this.button("Back", back));
   if (this.mode === "rename") {
    const form = document.createElement("form"), label = document.createElement("label"), input = document.createElement("input");
    label.textContent = "Account name"; input.value = account.label; input.required = true; input.maxLength = 80; label.append(input);
    const save = document.createElement("button"); save.type = "submit"; save.className = "primary"; save.textContent = "Save name";
    form.append(label, save); form.addEventListener("submit", e => { e.preventDefault(); this.act({ action: "rename", accountId: account.id, label: input.value }); back(); });
    list.append(form); setTimeout(() => input.focus(), 0);
   } else {
    list.append(this.text(`Remove ${account.label}? Its saved sign-in will be deleted from this hub. Your conversations will remain in history.`));
    if (account.inUse?.length) {
     list.append(this.text("Switch or archive these chats first:"));
     for (const chat of account.inUse) {
      const link = document.createElement("a"); link.textContent = chat.title;
      link.href = `#/s/${encodeURIComponent(chat.sessionId)}`; link.addEventListener("click", () => this.dialog?.close()); list.append(link, document.createElement("br"));
     }
    } else list.append(this.button("Remove account", () => { this.act({ action: "remove", accountId: account.id }); this.successId = undefined; back(); }, true));
   }
   return;
  }
  const success = state.accounts?.find(a => a.id === this.successId);
  if (success) {
   const panel = document.createElement("section"); panel.className = "pi-saved-success";
   panel.append(this.text(`${success.label} is saved.`), this.button("Name this account", () => { this.selected = success; this.view("rename"); }));
   if (this.context && success.provider === this.context.provider) panel.append(this.button("Use in this chat", () => this.use(success.id), true));
   if (state.defaults?.[success.provider] !== success.id) panel.append(this.button("Make default for new chats", () => { this.act({ action: "default", accountId: success.id }); this.successId = undefined; }));
   panel.append(this.button("Done", () => { this.successId = undefined; this.providerKey = ""; this.paint(); })); list.append(panel);
  }
  if (this.mode === "picker") {
   list.append(this.text("Choose an account for this chat. Other chats and your defaults will stay the same."));
   list.append(this.button("Manage accounts", () => this.view("accounts")));
  }
  let count = 0;
  for (const provider of state.providers) {
   if (this.mode === "picker" && !this.context?.models && this.context?.provider !== provider.id) continue;
   const accounts = state.accounts?.filter(a => a.provider === provider.id) ?? [];
   if (!accounts.length) continue;
   count += accounts.length;
   const heading = document.createElement("h3"); heading.textContent = provider.name; list.append(heading);
   for (const account of accounts) {
    const row = document.createElement("div"); row.className = "pi-provider pi-saved-account";
    const copy = document.createElement("div"); copy.className = "pi-account-copy";
    const name = document.createElement("strong"); name.textContent = account.label; copy.append(name);
    if (account.identity) { const identity = document.createElement("small"); identity.textContent = account.identity; copy.append(identity); }
    const status = document.createElement("small"); status.className = "pi-provider-status";
    status.textContent = account.status === "needs_signin" ? "Needs sign-in" : account.status === "connection_error" ? "Connection problem — try again" : account.method === "api_key" ? "Saved API key" : "Connected";
    if (account.status !== "needs_signin" && account.status !== "connection_error") status.classList.add("is-signed-in");
    copy.append(status);
    if (provider.id === "anthropic" && account.method === "oauth") { const billing = document.createElement("small"); billing.textContent = "Third-party usage may use separately billed usage credits."; copy.append(billing); }
    if (state.defaults?.[provider.id] === account.id) { const badge = document.createElement("small"); badge.textContent = "Default for new chats"; badge.className = "pi-default-badge"; copy.append(badge); }
    row.append(copy);
    const actions = document.createElement("div"); actions.className = "pi-account-actions";
    if (this.mode === "picker") {
     const current = this.context?.accountId === account.id;
     const choose = this.button(current ? "Selected" : account.status === "needs_signin" ? "Sign in again…" : "Use account", () => account.status === "needs_signin" ? this.act({ action: "reconnect", accountId: account.id }) : this.use(account.id), !current);
     choose.disabled ||= current; actions.append(choose);
    } else {
     const menu = document.createElement("details"); menu.className = "pi-account-menu";
     const summary = document.createElement("summary"); summary.textContent = "•••"; summary.setAttribute("aria-label", `Manage ${account.label}`); menu.append(summary);
     menu.append(this.button("Rename", () => { this.selected = account; this.view("rename"); }));
     if (state.defaults?.[provider.id] !== account.id) menu.append(this.button("Make default for new chats", () => { this.successId = undefined; this.act({ action: "default", accountId: account.id }); }));
     menu.append(this.button("Sign in again…", () => { this.successId = undefined; this.act({ action: "reconnect", accountId: account.id }); }));
     menu.append(this.button("Remove", () => { this.selected = account; this.view("remove"); })); actions.append(menu);
    }
    row.append(actions); list.append(row);
   }
  }
  if (this.context && state.externalProviders?.includes(this.context.provider)) {
   list.append(this.text("Externally managed credentials are also available on this hub."), this.button("Use externally managed account", () => this.use(`external:${this.context!.provider}`)));
  }
  if (!count) list.append(this.text("No saved accounts yet. Add an account to get started."));
 }
 private use(id: string): void {
  const account = this.state?.accounts?.find(a => a.id === id);
  if (account && this.context?.models && account.provider !== this.context.provider) {
   this.selected = account; this.view("models"); return;
  }
  this.context?.onSelect(id); this.dialog?.close();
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
