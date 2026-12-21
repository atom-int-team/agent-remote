// Private canonical credential stores shared by the login bridge and RPC runtime.
import { mkdirSync, readFileSync, writeFileSync, renameSync, existsSync, lstatSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

export function privatePath(path, directory = false) {
  if (directory) mkdirSync(path, { recursive: true, mode: 0o700 });
  if (!existsSync(path)) return;
  const stat = lstatSync(path);
  if (stat.isSymbolicLink() || stat.uid !== process.getuid() || stat.mode & 0o077)
    throw new Error('Pi account storage must be owned by you and private.');
}
export class AccountStore {
  constructor(stateDir, legacyDir, AuthStorage) {
    this.root = join(stateDir, 'pi-accounts');
    this.path = join(this.root, 'index.json');
    this.legacyPath = join(legacyDir, 'auth.json');
    this.AuthStorage = AuthStorage;
    privatePath(legacyDir, true); privatePath(this.legacyPath);
    privatePath(this.root, true); privatePath(this.path);
    this.reload();
  }
  reload() {
    this.data = existsSync(this.path) ? JSON.parse(readFileSync(this.path, 'utf8'))
      : { version: 1, accounts: [], defaults: {}, legacy: {} };
    if (this.data.version !== 1 || !Array.isArray(this.data.accounts)) throw new Error('Unsupported Pi account index.');
  }
  save() {
    const temp = `${this.path}.${randomUUID()}.tmp`;
    writeFileSync(temp, JSON.stringify(this.data, null, 2), { mode: 0o600 });
    renameSync(temp, this.path);
  }
  file(account) {
    if (account.legacy) return this.legacyPath;
    if (!/^[a-f0-9-]{36}$/.test(account.id)) throw new Error('Invalid account ID.');
    return join(this.root, `${account.id}.json`);
  }
  storage(account) { const file = this.file(account); privatePath(file); return this.AuthStorage.create(file); }
  account(id) {
    const account = this.data.accounts.find(a => a.id === id);
    if (!account) throw new Error('This saved account was removed. Choose another account.');
    return account;
  }
  async migrate() {
    const legacy = this.AuthStorage.create(this.legacyPath);
    let changed = false;
    for (const item of await legacy.list()) {
      const identity = identityOf(await legacy.read(item.providerId));
      const existing = this.data.accounts.find(a => a.legacy && a.provider === item.providerId && (!a.identityKey || !identity?.key || a.identityKey === identity.key));
      if (existing) {
        if (identity && !existing.identityKey) { existing.identityKey = identity.key; existing.identity = identity.display; changed = true; }
        continue;
      }
      const account = { id: randomUUID(), provider: item.providerId, label: identity?.display || 'Personal', method: item.type, legacy: true,
        identityKey: identity?.key, identity: identity?.display };
      this.data.accounts.push(account);
      this.data.defaults[account.provider] ??= account.id;
      this.data.legacy[account.provider] ??= account.id;
      changed = true;
    }
    if (!existsSync(this.path)) {
      const backup = join(this.root, 'migration.json');
      if (!existsSync(backup)) writeFileSync(backup, JSON.stringify(this.data, null, 2), { mode: 0o600 });
    }
    if (changed || !existsSync(this.path)) this.save();
  }
  async snapshot() {
    return Promise.all(this.data.accounts.map(async account => {
      const credential = await this.storage(account).read(account.provider);
      return { id: account.id, provider: account.provider, label: account.label,
        method: account.method, identity: account.identity,
        status: !credential || (account.identityKey && identityOf(credential)?.key !== account.identityKey) ? 'needs_signin' : this.health(account.id)?.status ?? (account.method === 'api_key' ? 'api_key' : 'connected') };
    }));
  }
  health(id) {
    try { return JSON.parse(readFileSync(join(this.root, `${id}.status.json`), 'utf8')); } catch { return undefined; }
  }
  recordHealth(id, status) {
    if (!/^[a-f0-9-]{36}$/.test(id)) return;
    const file = join(this.root, `${id}.status.json`), temp = `${file}.${randomUUID()}.tmp`;
    writeFileSync(temp, JSON.stringify({ status, checkedAt: Date.now() }), { mode: 0o600 }); renameSync(temp, file);
  }
  async commit(staging, provider, method, label, accountId) {
    const credential = await staging.read(provider);
    if (!credential) throw new Error('No credential was returned.');
    const identity = identityOf(credential);
    let account = accountId ? this.account(accountId) : this.data.accounts.find(a => a.provider === provider && identity?.key && a.identityKey === identity.key);
    if (account && account.provider !== provider) throw new Error('Account provider mismatch.');
    if (accountId && account.identityKey && identity?.key && account.identityKey !== identity.key)
      throw new Error('This is a different account. Use Add account instead.');
    const isNew = !account;
    if (!account) account = { id: randomUUID(), provider, label: label?.trim().slice(0, 80) || identity?.display || `Account ${this.data.accounts.filter(a => a.provider === provider).length + 1}`, method };
    // A terminal login may have replaced the legacy slot. Reconnecting an older
    // saved identity must not overwrite that other identity's terminal login.
    if (account.legacy && account.identityKey && identityOf(await this.storage(account).read(provider))?.key !== account.identityKey) account.legacy = false;
    await this.storage(account).modify(provider, async () => credential);
    if (isNew) this.data.accounts.push(account);
    account.method = method;
    this.recordHealth(account.id, method === 'api_key' ? 'api_key' : 'connected');
    if (identity) { account.identity = identity.display; account.identityKey = identity.key; }
    this.data.defaults[provider] ??= account.id;
    this.save();
    return account.id;
  }
  async remove(id) {
    const account = this.account(id);
    const current = await this.storage(account).read(account.provider);
    if (!account.identityKey || !current || identityOf(current)?.key === account.identityKey) await this.storage(account).delete(account.provider);
    if (!account.legacy) rmSync(this.file(account), { force: true });
    this.data.accounts = this.data.accounts.filter(a => a.id !== id);
    if (this.data.defaults[account.provider] === id) {
      const next = this.data.accounts.find(a => a.provider === account.provider);
      if (next) this.data.defaults[account.provider] = next.id;
      else delete this.data.defaults[account.provider];
    }
    this.save();
  }
  routed(bindings) {
    const resolve = provider => {
      const id = bindings[provider];
      if (!id || id.startsWith('external:')) return undefined;
      const account = this.account(id);
      if (account.provider !== provider) throw new Error('Account provider mismatch.');
      return this.storage(account);
    };
    return {
      read: async (provider, options) => {
        const storage = resolve(provider);
        if (!storage) return undefined;
        const credential = await storage.read(provider, options);
        const account = this.account(bindings[provider]);
        if (!credential || (account.identityKey && identityOf(credential)?.key !== account.identityKey)) throw new Error('The selected account needs sign-in.');
        return credential;
      },
      list: async () => Object.entries(bindings).filter(([, id]) => !id.startsWith('external:')).map(([providerId, id]) => ({ providerId, type: this.account(id).method })),
      modify: async (provider, fn, options) => {
        const storage = resolve(provider);
        if (!storage) throw new Error('Add a saved account in Pi accounts first.');
        try {
          const result = await storage.modify(provider, fn, options);
          this.recordHealth(bindings[provider], result?.type === 'api_key' ? 'api_key' : 'connected');
          return result;
        } catch (error) {
          let cause = error, authFailure = false;
          for (let depth = 0; cause && depth < 8; depth++, cause = cause.cause) {
            authFailure ||= /invalid_grant|revoked|refresh token.{0,30}(expired|invalid)|unauthorized|401/i.test(String(cause.message));
          }
          this.recordHealth(bindings[provider], authFailure ? 'needs_signin' : 'connection_error');
          throw error;
        }
      },
      delete: async () => { throw new Error('Manage saved accounts in Settings → Pi accounts.'); },
    };
  }
}
function identityOf(credential) {
  if (!credential) return undefined;
  // Display metadata only; decoded provider claims never authorize an operation.
  let claims = {};
  try {
    const token = credential.idToken ?? credential.id_token ?? credential.access;
    if (typeof token === 'string' && token.split('.').length === 3) claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
  } catch { /* Some providers use opaque access tokens. */ }
  const email = credential.email ?? claims.email ?? claims['https://api.openai.com/profile']?.email;
  const tenant = credential.accountId ?? credential.account_id ?? claims['https://api.openai.com/auth']?.chatgpt_account_id ?? '';
  const subject = claims.sub ?? email;
  if (typeof subject !== 'string') return undefined;
  return { key: `${tenant}:${subject}`, display: typeof email === 'string' ? email.slice(0, 200) : undefined };
}
