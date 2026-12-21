// Private JSONL bridge to the pinned Pi SDK. Never emit credentials,
// submitted input, SDK errors, or logs. Only UI metadata crosses stdout.
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync } from 'node:fs';

import { AccountStore } from './pi-account-store.mjs';
import { homedir } from 'node:os';
process.umask(0o077);
const root = process.argv[2];
const requirePi = createRequire(join(root, 'package.json'));
const moduleAt = path => import(pathToFileURL(path).href);
const { AuthStorage } = await moduleAt(join(root, 'dist/core/auth-storage.js'));
const { getAgentDir } = await moduleAt(join(root, 'dist/config.js'));
const { ModelRuntime } = await moduleAt(join(root, 'dist/core/model-runtime.js'));
const { InMemoryCodingAgentModelsStore } = await moduleAt(join(root, 'dist/core/models-store.js'));
// Pi's ESM-only exports intentionally have no `require` condition. Resolve
// the installed dependency directory, then import the pinned SDK's ESM files.
const aiRoot = requirePi.resolve.paths('@earendil-works/pi-ai')
  .map(path => join(path, '@earendil-works/pi-ai')).find(path => existsSync(join(path, 'package.json')));
if (!aiRoot) throw new Error('Pi SDK dependency is missing');
const { createModels } = await moduleAt(join(aiRoot, 'dist/models.js'));
const { builtinProviders } = await moduleAt(join(aiRoot, 'dist/providers/all.js'));
const emit = event => process.stdout.write(JSON.stringify(event) + '\n');
const authDir = getAgentDir();
mkdirSync(authDir, { recursive: true, mode: 0o700 });
for (const path of [authDir, join(authDir, 'auth.json')]) {
  if (!existsSync(path)) continue;
  const info = lstatSync(path);
  if (info.isSymbolicLink() || info.uid !== process.getuid() || info.mode & 0o077) {
    emit({ type: 'fatal', message: 'Pi authentication needs an owned private agent directory (0700) and auth.json (0600).' });
    process.exit(1);
  }
}
const accounts = new AccountStore(process.argv[3] || join(homedir(), '.agent-remote'), authDir, AuthStorage);
await accounts.migrate();
const storage = AuthStorage.create(join(authDir, 'auth.json'));
const models = createModels({ credentials: storage });
for (const provider of builtinProviders()) models.setProvider(provider);
// Pi's own answer to "can it answer at all": the models it would offer, counting
// saved logins, provider keys in the environment and models.json alike. This is
// the runtime `pi auth check` builds, kept off the network.
const runtime = await ModelRuntime.create({ credentials: storage, modelsStore: new InMemoryCodingAgentModelsStore(), allowModelNetwork: false })
  .catch(() => undefined);
async function ready() {
  try {
    await runtime.refresh({ allowModelNetwork: false });
    return runtime.getAvailableSnapshot().length > 0;
  } catch {
    return undefined;
  }
}
let operation;
let pending;

async function status() {
  await accounts.migrate();
  const saved = new Map((await storage.list()).map(item => [item.providerId, item.type]));
  const savedAccounts = await accounts.snapshot();
  await ready();
  const externalProviders = [...new Set(runtime?.getAvailableSnapshot().map(m => m.provider) ?? [])].filter(p => !saved.has(p));
  emit({ type: 'providers', accounts: savedAccounts, externalProviders, defaults: { ...Object.fromEntries(externalProviders.map(p => [p, `external:${p}`])), ...accounts.data.defaults }, legacy: accounts.data.legacy, ready: savedAccounts.some(a => a.status !== 'needs_signin') || await ready(), providers: models.getProviders().map(provider => ({
    id: provider.id, name: provider.name, credential: saved.get(provider.id),
    methods: [
      ...(provider.auth.oauth?.login ? [{ id: 'oauth', label: provider.auth.oauth.loginLabel || 'Sign in' }] : []),
      ...(provider.auth.apiKey?.login ? [{ id: 'api_key', label: 'Use API key' }] : []),
    ],
  })).filter(provider => provider.methods.length || provider.credential).sort((a, b) =>
    Number(Boolean(b.credential)) - Number(Boolean(a.credential))
    || Number(b.methods.some(m => m.id === 'oauth')) - Number(a.methods.some(m => m.id === 'oauth'))
    || a.name.localeCompare(b.name)) });
}

// Somebody signing in to a hub is rarely at the hub's own screen. A browser
// sign-in that calls back to this machine's localhost cannot finish by itself,
// while a device code works from any device. When a provider offers both,
// take the device code without asking.
const HEADLESS = /device[\s_-]?code|headless/i;

function prompt(input) {
  const headless = input.type === 'select' && input.options?.find(option => HEADLESS.test(`${option.id} ${option.label}`));
  if (headless) return Promise.resolve(headless.id);
  return new Promise((resolve, reject) => {
    if (pending) return reject(new Error('overlapping prompt'));
    const promptId = randomUUID();
    const signal = input.signal ?? operation.controller.signal;
    const finish = (value, error) => {
      signal.removeEventListener('abort', abort);
      if (pending?.id === promptId) pending = undefined;
      emit({ type: 'prompt_clear', id: operation.id, promptId });
      if (error) reject(error); else resolve(value);
    };
    const abort = () => finish(undefined, new Error('cancelled'));
    if (signal.aborted) return abort();
    pending = { id: promptId, finish, options: input.type === 'select' ? input.options.map(option => option.id) : undefined };
    signal.addEventListener('abort', abort, { once: true });
    emit({ type: 'prompt', id: operation.id, prompt: { id: promptId, type: input.type,
      message: input.message, placeholder: input.placeholder,
      ...(input.type === 'select' ? { options: input.options } : {}),
    } });
  });
}

async function authenticate(message) {
  const current = { id: message.id, controller: new AbortController() };
  operation = current;
  const timeout = setTimeout(() => current.controller.abort(), 10 * 60_000);
  try {
    if (['rename', 'default', 'remove'].includes(message.action)) {
      const account = message.accountId?.startsWith('external:') && message.action === 'default' ? { id: message.accountId, provider: message.provider } : accounts.account(message.accountId);
      if (message.action === 'rename') { account.label = message.label.trim().slice(0, 80); accounts.save(); }
      if (message.action === 'default') { accounts.data.defaults[account.provider] = account.id; accounts.save(); }
      if (message.action === 'remove') await accounts.remove(account.id);
      await status();
      emit({ type: 'done', id: current.id, message: 'Account updated.' });
    } else {
      const staging = AuthStorage.inMemory();
      const login = createModels({ credentials: staging });
      for (const provider of builtinProviders()) login.setProvider(provider);
      await login.login(message.provider, message.method, {
        signal: current.controller.signal, prompt,
        notify: event => emit({ type: 'notice', id: current.id, event }),
      });
      current.controller.signal.throwIfAborted();
      const accountId = await accounts.commit(staging, message.provider, message.method, message.label, message.accountId);
      await status();
      emit({ type: 'done', id: current.id, accountId, message: 'Account saved. You can now select it without signing in again.' });
    }
  } catch {
    emit({ type: 'done', id: current.id, failed: !current.controller.signal.aborted,
      message: current.controller.signal.aborted ? 'Sign-in cancelled or timed out.'
        : 'Authentication did not complete. Check the provider login or key and try again.' });
  } finally {
    clearTimeout(timeout);
    pending?.finish(undefined, new Error('finished'));
    operation = undefined;
  }
}

const input = createInterface({ input: process.stdin, terminal: false });
input.on('line', line => {
  try {
    if (line.length > 32_768) return;
    const message = JSON.parse(line);
    if (message.action === 'status') void status().catch(() => emit({ type: 'fatal', message: 'Cannot read Pi credentials. Check auth.json permissions and JSON format.' }));
    else if (['add', 'reconnect', 'rename', 'default', 'remove'].includes(message.action) && !operation) void authenticate(message);
    else if (message.id === operation?.id && message.action === 'cancel') operation.controller.abort();
    else if (message.id === operation?.id && message.action === 'input' && message.promptId === pending?.id
      && typeof message.value === 'string' && (!pending.options || pending.options.includes(message.value))) {
      pending.finish(message.value);
    }
  } catch { /* Invalid input must never be reflected in errors. */ }
});
input.on('close', () => { operation?.controller.abort(); setTimeout(() => process.exit(0), 250).unref(); });
process.on('SIGTERM', () => { operation?.controller.abort(); setTimeout(() => process.exit(0), 250).unref(); });
await status();
