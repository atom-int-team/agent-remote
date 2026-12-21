/** Native requests retain their server supplied decision values verbatim. */
export interface NativeRequest {
 id: string | number;
 method: string;
 params: unknown;
 generation?: string;
 turnId?: string | null;
 responded?: boolean;
 responseError?: string;
 supported?: boolean;
 restored?: boolean;
 explanation?: string;
}
export interface NativeState {
 inheritedTurnIds?: string[];
 threadId: string;
 subagent?: { parentThreadId: string; agentPath: string; readOnly: boolean; reason?: string };
 handoffAvailable?: boolean;
 handoff?: { id: string; source: string; target: string; phase: 'preparing' | 'activating'; error?: string };
 node?: string;
 daemonVersion?: string;
 approvalPolicy?: unknown;
 sandboxPolicy?: unknown;
 model?: string;
 effort?: string;
 turnId?: string;
 queue?: unknown[];
 requests?: NativeRequest[];
 denials?: unknown[];
 interrupted?: boolean;
 canContinue?: boolean;
 approvalsReviewer?: unknown;
 review?: unknown;
 guardianOverrideSupported?: boolean;
 guardianOverrideExplanation?: string;
}
export function nativeReadOnlyReason(state: NativeState | undefined): string | undefined {
 return state?.subagent?.readOnly ? state.subagent.reason || 'This Codex subagent is read-only. Follow its progress here; control it from the parent conversation.' : undefined;
}
export function object(value: unknown): Record<string, unknown> {
 return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
export function decisionChoices(request: NativeRequest): Array<{ label: string; value: unknown }> {
 if (!/\/(?:requestApproval)$/.test(request.method)) return [];
 const params = object(request.params);
 const decisions = params.availableDecisions ?? (["item/commandExecution/requestApproval", "item/fileChange/requestApproval"].includes(request.method) ? ["accept", "acceptForSession", "decline", "cancel"] : undefined);
 if (!Array.isArray(decisions)) return [];
 return decisions.filter(value => typeof value === 'string' || (value !== null && typeof value === 'object')).map(value => ({
  label: typeof value === 'string' ? value : JSON.stringify(value), value,
 }));
}
export function declineResult(request: NativeRequest): unknown {
 if (/elicitation/.test(request.method)) return { action: 'decline' };
 if (/requestUserInput/.test(request.method)) return { answers: {} };
 if (request.method === 'item/permissions/requestApproval') return { permissions: {}, scope: 'turn' };
 return { decision: 'decline' };
}
export function applyNativeEvent(state: NativeState | undefined, event: Record<string, unknown>): NativeState | undefined {
 if (event.type === 'native_state') {
  const next = object(event.data);
  // Completion snapshots omit undefined fields after JSON serialization.
  return { ...state, ...next, handoff: next.handoff } as NativeState;
 }
 if (!state) return state;
 if (event.type === 'native_request') {
  const request = object(event.request) as unknown as NativeRequest;
  if ((typeof request.id !== 'string' && typeof request.id !== 'number') || typeof request.method !== 'string') return state;
  return { ...state, requests: [...(state.requests ?? []).filter(item => item.id !== request.id), request] };
 }
 if (event.type === 'native_resolved') return { ...state, requests: (state.requests ?? []).filter(item => item.id !== event.requestId) };
 if (event.type === 'native_review') {
  const review = object(object(event.params).review);
  const denied = ['denied', 'rejected'].includes(String(review.status)) || ['deny','denied'].includes(String(review.decision));
  return {...state, review: {method:event.method,params:event.params}, ...(denied ? {denials:[...(state.denials??[]),{method:event.method,params:event.params}]} : {})};
 }
 return state;
}

function element<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string): HTMLElementTagNameMap[K] {
 const node = document.createElement(tag);
 if (text !== undefined) node.textContent = text;
 return node;
}
function describe(value: unknown): string {
 return typeof value === 'string' ? value : JSON.stringify(value, null, 2) ?? '';
}
function details(parent: HTMLElement, title: string, value: unknown): void {
 const disclosure = element('details');
 disclosure.append(element('summary', title), element('pre', describe(value)));
 parent.append(disclosure);
}
function button(parent: HTMLElement, label: string, action: () => void): HTMLButtonElement {
 const node = element('button', label);
 node.type = 'button';
 node.addEventListener('click', action);
 parent.append(node);
 return node;
}

export interface NativePanelActions {
 reply(request: NativeRequest, result: unknown): void;
 action(action: 'guardian_override' | 'continue', event?: unknown): void;
 handoff?(action: 'retry' | 'cancel'): void;
}
export interface NativeHandoffActions {
 busy?: boolean;
 handoff(action: 'move' | 'retry' | 'cancel'): void;
}
export function canMoveNative(state: NativeState | undefined, busy = false): boolean {
 return !nativeReadOnlyReason(state) && state?.handoffAvailable === true && !!state.threadId && !state.handoff && !busy && !state.turnId && !state.requests?.length && !state.queue?.length;
}
function sandboxSummary(value: unknown): string | undefined {
 if (value === undefined || value === null) return undefined;
 const policy = object(value);
 const kind = policy.type;
 if (kind === 'workspaceWrite' || kind === 'workspace-write') return `Workspace writes · Network ${policy.networkAccess === true ? 'enabled' : 'disabled'}`;
 if (kind === 'readOnly' || kind === 'read-only') return 'Read only';
 if (kind === 'dangerFullAccess' || kind === 'danger-full-access') return 'Full access';
 return describe(value);
}
/** Runtime metadata lives in the existing chat Details, outside the transcript. */
export function renderNativeDetails(root: HTMLElement, state: NativeState | undefined, actions?: NativeHandoffActions): void {
 const signature = JSON.stringify([state, actions?.busy]);
 if (root.dataset.signature === signature) return;
 root.dataset.signature = signature;
 root.hidden = !state;
 root.replaceChildren();
 if (!state) return;
 const fields = element('dl');
 for (const [label, value] of [
  ['Thread', state.threadId], ['Node', state.node], ['Daemon', state.daemonVersion], ['Model', state.model], ['Reasoning', state.effort],
  ['Approval policy', state.approvalPolicy], ['Reviewer', state.approvalsReviewer], ['Sandbox', sandboxSummary(state.sandboxPolicy)], ['Active turn', state.turnId],
 ] as const) {
  if (value === undefined || value === null) continue;
  fields.append(element('dt', label), element('dd', describe(value)));
 }
 root.append(fields);
 if (state.sandboxPolicy) details(root, 'Raw sandbox policy', state.sandboxPolicy);
 if (state.review) details(root, 'Latest approval review', state.review);
 if (actions && canMoveNative(state, actions.busy)) button(root, 'Move to active mcodex node', () => {
  if (!window.confirm('Move this conversation to another running mcodex node? Close terminal Codex clients first. The move checks that all work is idle, then reconnects Codex services. No message is sent automatically.')) return;
  actions.handoff('move');
 });
}

/** Only repaint when native state changes, preserving in-progress form answers. */
export function renderNativePanel(root: HTMLElement, state: NativeState | undefined, actions: NativePanelActions): void {
 const signature = JSON.stringify(state);
 if (root.dataset.signature === signature) return;
 root.dataset.signature = signature;
 root.hidden = !state;
 if (!state || nativeReadOnlyReason(state)) { root.replaceChildren(); root.hidden = true; return; }
 const desired: HTMLElement[] = [];
 if (state.handoff) {
  const handoff = state.handoff;
  const card = element('section'); card.className = 'native-request';
  card.setAttribute('role', 'status');
  card.append(element('h3', 'Moving conversation'), element('p', handoff.phase === 'preparing' ? 'Preparing the complete history for the destination node…' : 'Activating the conversation on the destination node…'));
  card.append(element('p', 'Sending is paused until the move completes.'));
  if (handoff.error) {
   card.append(element('p', handoff.error));
   if (actions.handoff) button(card, 'Retry', () => actions.handoff!('retry'));
  }
  if (handoff.phase === 'preparing' && actions.handoff) button(card, 'Keep on original node', () => actions.handoff!('cancel'));
  desired.push(card);
 }
 const previousRequests = new Map([...root.querySelectorAll<HTMLElement>('[data-native-request-key]')].map(card => [card.dataset.nativeRequestKey!, card]));
 if (state.queue?.length) {
  const queue = element('section');
  queue.className = 'native-request';
  details(queue, `Queued in Codex (${state.queue.length})`, state.queue);
  desired.push(queue);
 }
 for (const request of state.requests ?? []) {
  const requestKey = JSON.stringify([request.generation, request.turnId, request.id]);
  const requestSignature = JSON.stringify(request);
  const previous = previousRequests.get(requestKey);
  if (previous?.dataset.requestSignature === requestSignature) { desired.push(previous); continue; }
  const card = element('section');
  card.className = 'native-request';
  card.dataset.nativeRequestKey = requestKey;
  card.dataset.requestSignature = requestSignature;
  card.setAttribute('aria-label', 'Codex needs a response');
  card.append(element('h3', request.method.includes('requestUserInput') ? 'Codex has a question' : 'Codex needs a decision'));
  details(card, request.method, request.params);
  if (request.responseError) card.append(element('p', 'Response failed: ' + request.responseError));
  const controls = element('div');
  controls.className = 'native-request-actions';
  const reply = (result: unknown) => {
   for (const input of card.querySelectorAll<HTMLInputElement | HTMLButtonElement | HTMLTextAreaElement | HTMLSelectElement>('button,input,textarea,select')) input.disabled = true;
   card.append(element('p', 'Response sent. Waiting for Codex…'));
   actions.reply(request, result);
  };
  const params = object(request.params);
  const supportedMethods = ['item/commandExecution/requestApproval','item/fileChange/requestApproval','item/permissions/requestApproval','item/tool/requestUserInput','mcpServer/elicitation/request'];
  const actionable = request.supported !== false && !request.restored && supportedMethods.includes(request.method);
  if (!actionable) {
   card.append(element('p', request.explanation ?? (request.restored ? 'This request was restored after reconnect. Its native response channel is not confirmed. Answer in mcodex, or wait for Codex to reissue it.' : 'This request cannot be answered here. Answer in mcodex.')));
   desired.push(card); continue;
  }
  const questions = params.questions;
  if (request.method.endsWith('/requestUserInput') && Array.isArray(questions)) {
   const answers = new Map<string, HTMLTextAreaElement | HTMLSelectElement>();
   let valid = true;
   for (const raw of questions) {
    const question = object(raw);
    if (typeof question.id !== 'string') { valid = false; continue; }
    const label = element('label', describe(question.question ?? question.header ?? question.id));
    let input: HTMLTextAreaElement | HTMLSelectElement;
    if (Array.isArray(question.options) && question.options.length) {
     input = element('select');
     const placeholder = element('option', 'Choose an answer…'); placeholder.value = ''; input.append(placeholder);
     for (const rawOption of question.options) {
      const option = object(rawOption);
      if (typeof option.label !== 'string') continue;
      const choice = element('option', option.label + (typeof option.description === 'string' ? ` — ${option.description}` : ''));
      choice.value = option.label;
      input.append(choice);
     }
    } else input = element('textarea');
    input.required = true;
    label.append(input); card.append(label); answers.set(question.id, input);
   }
   if (valid && answers.size) button(controls, 'Send answers', () => {
    if ([...answers.values()].some(input => !input.reportValidity())) return;
    reply({ answers: Object.fromEntries([...answers].map(([id, input]) => [id, { answers: [input.value] }])) });
   });
  } else if (request.method === 'item/permissions/requestApproval') {
   if (params.permissions && typeof params.permissions === 'object') button(controls, 'Grant requested permissions for this turn', () => reply({permissions:params.permissions,scope:'turn'}));
  } else {
   const choices = decisionChoices(request);
   for (const choice of choices) button(controls, choice.label, () => reply({ decision: choice.value }));
   if (!choices.length) card.append(element('p', 'This request cannot be approved here. Review it in the terminal, or decline below.'));
  }
  if (!['item/commandExecution/requestApproval','item/fileChange/requestApproval'].includes(request.method)) button(controls, 'Decline', () => reply(declineResult(request)));
  card.append(controls);
  if (request.responded) {
   for (const input of card.querySelectorAll<HTMLInputElement | HTMLButtonElement | HTMLTextAreaElement | HTMLSelectElement>('button,input,textarea,select')) input.disabled = true;
   card.append(element('p', 'Response sent. Waiting for Codex…'));
  }
  desired.push(card);
 }
 for (const denial of state.denials ?? []) {
  const card = element('section'); card.className = 'native-request native-denial';
  card.append(element('h3', 'Guardian blocked an action'));
  details(card, 'Review blocked action', denial);
  const override = button(card, 'Override this decision…', () => {
   if (!window.confirm('Override this guardian decision? Review the blocked action before continuing. This authorizes Codex to retry it in the shared terminal thread.')) return;
   actions.action('guardian_override', denial);
  });
  override.disabled = state.guardianOverrideSupported !== true;
  if (override.disabled) card.append(element('p', state.guardianOverrideExplanation ?? 'Guardian overrides are unavailable for this daemon. Review the denied action in mcodex.'));
  desired.push(card);
 }
 if (!state.handoff && state.interrupted && state.canContinue !== false) {
  const card = element('section'); card.className = 'native-request';
  card.append(element('p', 'The native turn was interrupted.'));
  button(card, 'Continue response', () => actions.action('continue'));
  desired.push(card);
 }
 let previous: HTMLElement | undefined;
 for (const node of desired) {
  const expected = previous ? previous.nextSibling : root.firstChild;
  if (node !== expected) root.insertBefore(node, expected);
  previous = node;
 }
 for (const node of [...root.children]) if (!desired.includes(node as HTMLElement)) node.remove();
 root.hidden = desired.length === 0;

}
