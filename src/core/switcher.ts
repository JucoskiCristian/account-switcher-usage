import type { CredentialBackend } from './credentials';
import { SwitcherError } from './errors';
import type { AccountSnapshot } from './globalConfig';
import { compareIdentity, identityToAccount, offlineIdentity, type IdentityCheck, type ProfileFetcher } from './profile';
import {
  accountId,
  applyAccountCredentials,
  pickAccountCredentials,
  sameLogin,
  sharesToken,
  tokenFingerprint,
  type AccountCredentials,
  type OAuthAccount,
  type SavedAccount,
} from './types';
import type { Vault } from './vault';
import type { AccessToken } from './usage';

/** One Claude Code login location: the real one, or an isolated one used to add an account. */
export interface ClaudeStore {
  backend: CredentialBackend;
  config: AccountConfig;
}

/** The part of Claude Code's global config the switcher touches. */
export interface AccountConfig {
  readAccount(): Promise<AccountSnapshot>;
  writeAccount(account: OAuthAccount): Promise<void>;
}

export interface Lock {
  run<T>(fn: () => Promise<T>): Promise<T>;
  tryRun<T>(fn: () => Promise<T>): Promise<T | undefined>;
}

export interface SwitcherDeps {
  /** Opens the active Claude Code login location. May throw (unsupported storage, bad config dir). */
  open(): Promise<ClaudeStore>;
  vault: Vault;
  lock: Lock;
  /** Online identity check; undefined keeps the extension fully offline. */
  fetchProfile?: ProfileFetcher;
  now?: () => number;
  /** How long a token change must stay put before background sync saves it. */
  settleMs?: number;
  log?: (message: string) => void;
}

export interface CurrentState {
  /** The account Claude Code's config names, if any. */
  account: OAuthAccount | null;
  loggedIn: boolean;
  saved?: SavedAccount;
  /** The live tokens belong to this other saved account, although the config names `account`. */
  tokensOwner?: SavedAccount;
  storage: string;
}

export type SyncOutcome =
  | { kind: 'idle' }
  | { kind: 'busy' }
  | { kind: 'unchanged' }
  | { kind: 'updated'; saved: SavedAccount }
  | { kind: 'unsaved'; account: OAuthAccount }
  | { kind: 'pending'; retryInMs: number }
  | { kind: 'inconsistent'; account: OAuthAccount; tokensOwner: SavedAccount }
  | { kind: 'mismatch'; account: OAuthAccount };

export interface SwitchResult {
  previous: OAuthAccount | null;
  target: SavedAccount;
  alreadyActive: boolean;
  /** Whether the previous login was saved before being replaced. */
  previousSaved: boolean;
}

interface Snapshot {
  account: OAuthAccount | null;
  credentials: AccountCredentials | null;
  mtimeMs: number;
}

export class AccountSwitcher {
  private readonly now: () => number;
  private readonly settleMs: number;
  private readonly log: (message: string) => void;
  private pending: { fingerprint: string; id: string; mtimeMs: number; seenAt: number } | undefined;

  constructor(private readonly deps: SwitcherDeps) {
    this.now = deps.now ?? Date.now;
    this.settleMs = deps.settleMs ?? 5000;
    this.log = deps.log ?? (() => undefined);
  }

  async list(): Promise<SavedAccount[]> {
    return this.deps.vault.list();
  }

  async current(): Promise<CurrentState> {
    const store = await this.deps.open();
    const { account } = await store.config.readAccount();
    const credentials = pickAccountCredentials(await store.backend.read());
    const saved = account ? await this.deps.vault.get(accountId(account)) : undefined;
    const tokensOwner = credentials ? await this.findOtherOwner(credentials, saved?.id) : undefined;
    return { account, loggedIn: credentials !== null, saved, tokensOwner, storage: store.backend.description };
  }

  /** Saves (or refreshes) the account Claude Code is logged in with right now. */
  async saveCurrent(label?: string): Promise<SavedAccount> {
    return this.deps.lock.run(async () => {
      const snap = await this.snapshot(await this.deps.open());
      if (!snap.credentials) {
        throw new SwitcherError('NOT_LOGGED_IN', 'Claude Code is not logged in');
      }
      if (!snap.account) {
        throw new SwitcherError('NO_ACCOUNT_INFO', 'Claude Code is logged in but its config names no account');
      }
      const owner = await this.findOtherOwner(snap.credentials, accountId(snap.account));
      if (owner) {
        throw new SwitcherError('IDENTITY_MISMATCH', `These tokens are already saved as another account (${owner.id})`);
      }
      if ((await this.checkOwner(snap.credentials, snap.account)) === 'mismatch') {
        throw new SwitcherError('IDENTITY_MISMATCH', 'The tokens do not belong to the account named in the config');
      }
      return this.upsert(snap.account, snap.credentials, label);
    });
  }

  /**
   * Saves the login found in a separate store (the isolated folder used by "Add Account").
   * Returns undefined while that login is not complete yet.
   */
  async importFrom(store: ClaudeStore, options: { label?: string; allowProfileLookup?: boolean } = {}): Promise<SavedAccount | undefined> {
    return this.deps.lock.run(async () => {
      const snap = await this.snapshot(store);
      if (!snap.credentials) {
        return undefined;
      }
      let account = snap.account;
      if (!account) {
        if (!options.allowProfileLookup || !this.deps.fetchProfile) {
          return undefined;
        }
        const profile = await this.deps.fetchProfile(snap.credentials.claudeAiOauth.accessToken);
        if (profile.kind !== 'ok') {
          return undefined;
        }
        account = identityToAccount(profile.identity);
      } else if ((await this.checkOwner(snap.credentials, account)) === 'mismatch') {
        throw new SwitcherError('IDENTITY_MISMATCH', 'The new login does not belong to the account its config names');
      }
      return this.upsert(account, snap.credentials, options.label);
    });
  }

  async switchTo(id: string, options: { saveCurrent: boolean }): Promise<SwitchResult> {
    return this.deps.lock.run(async () => {
      const target = await this.deps.vault.get(id);
      if (!target) {
        throw new SwitcherError('ACCOUNT_NOT_FOUND', `No saved account ${id}`);
      }
      const store = await this.deps.open();
      const blob = await store.backend.read();
      const live = pickAccountCredentials(blob);
      const { account: previous } = await store.config.readAccount();
      const tokensOwner = live ? await this.findOtherOwner(live, previous ? accountId(previous) : undefined) : undefined;

      if (previous && accountId(previous) === id && live && !tokensOwner) {
        // Already active: keep whatever Claude Code refreshed since the last save.
        if (!sameLogin(live, target.credentials)) {
          await this.upsert(target.account, live, target.label);
        }
        return { previous, target, alreadyActive: true, previousSaved: true };
      }

      const previousSaved = live ? await this.captureBeforeSwitch(live, previous, tokensOwner, options.saveCurrent) : true;

      const fresh = (await this.deps.vault.get(id)) ?? target;
      await store.backend.write(applyAccountCredentials(blob, fresh.credentials));
      try {
        await store.config.writeAccount(fresh.account);
      } catch (err) {
        this.log(`Writing the account to the config failed; restoring the previous login`);
        if (blob) {
          await store.backend.write(blob).catch((restoreErr: unknown) => this.log(`Restore failed: ${String(restoreErr)}`));
        }
        throw err;
      }
      this.pending = undefined;
      this.log(`Switched to ${fresh.id}`);
      return { previous, target: fresh, alreadyActive: false, previousSaved };
    });
  }

  /**
   * Saves tokens Claude Code refreshed for the active account. A change is saved only after it
   * has stayed the same, with the config untouched, for `settleMs`: a `/login` writes the new
   * tokens a moment before the new account, and saving in between would file them under the old one.
   */
  async sync(): Promise<SyncOutcome> {
    const outcome = await this.deps.lock.tryRun(async (): Promise<SyncOutcome> => {
      const store = await this.deps.open();
      const snap = await this.snapshot(store).catch(() => undefined);
      if (!snap) {
        return { kind: 'pending', retryInMs: this.settleMs };
      }
      if (!snap.account || !snap.credentials) {
        this.pending = undefined;
        return { kind: 'idle' };
      }
      const id = accountId(snap.account);
      const saved = await this.deps.vault.get(id);
      const tokensOwner = await this.findOtherOwner(snap.credentials, id);
      if (tokensOwner) {
        this.pending = undefined;
        return { kind: 'inconsistent', account: snap.account, tokensOwner };
      }
      if (!saved) {
        return { kind: 'unsaved', account: snap.account };
      }
      if (sameLogin(snap.credentials, saved.credentials)) {
        this.pending = undefined;
        return { kind: 'unchanged' };
      }

      const fingerprint = tokenFingerprint(snap.credentials)!;
      const now = this.now();
      const p = this.pending;
      if (!p || p.fingerprint !== fingerprint || p.id !== id || p.mtimeMs !== snap.mtimeMs) {
        this.pending = { fingerprint, id, mtimeMs: snap.mtimeMs, seenAt: now };
        return { kind: 'pending', retryInMs: this.settleMs };
      }
      const waited = Math.min(now - p.seenAt, now - snap.mtimeMs);
      if (waited < this.settleMs) {
        return { kind: 'pending', retryInMs: this.settleMs - waited };
      }
      this.pending = undefined;
      if ((await this.checkOwner(snap.credentials, snap.account)) === 'mismatch') {
        this.log(`Live tokens do not belong to ${id}; not saving them`);
        return { kind: 'mismatch', account: snap.account };
      }
      return { kind: 'updated', saved: await this.upsert(snap.account, snap.credentials, saved.label) };
    });
    return outcome ?? { kind: 'busy' };
  }

  /** Points the config at the account that actually owns the live tokens. */
  async repairAccountInfo(ownerId: string): Promise<void> {
    await this.deps.lock.run(async () => {
      const owner = await this.deps.vault.get(ownerId);
      if (!owner) {
        throw new SwitcherError('ACCOUNT_NOT_FOUND', `No saved account ${ownerId}`);
      }
      const store = await this.deps.open();
      await store.config.writeAccount(owner.account);
    });
  }

  async rename(id: string, label: string): Promise<SavedAccount> {
    return this.deps.lock.run(async () => {
      const saved = await this.deps.vault.get(id);
      if (!saved) {
        throw new SwitcherError('ACCOUNT_NOT_FOUND', `No saved account ${id}`);
      }
      const next: SavedAccount = { ...saved, label: label.trim() || undefined };
      await this.deps.vault.put(next);
      return next;
    });
  }

  /** The token to ask the server about an account with: the live one for the active account, else the saved copy. */
  async accessToken(id: string): Promise<AccessToken | undefined> {
    const store = await this.deps.open();
    const snap = await this.snapshot(store);
    const owner = snap.credentials ? await this.findOtherOwner(snap.credentials, snap.account ? accountId(snap.account) : undefined) : undefined;
    const activeId = owner?.id ?? (snap.account ? accountId(snap.account) : undefined);
    const credentials = activeId === id ? snap.credentials : (await this.deps.vault.get(id))?.credentials;
    if (!credentials) {
      return undefined;
    }
    const { accessToken, expiresAt } = credentials.claudeAiOauth;
    return { accessToken, expiresAt: typeof expiresAt === 'number' ? expiresAt : undefined };
  }

  /** Forgets a saved account. Does not log it out of Claude Code. */
  async remove(id: string): Promise<void> {
    await this.deps.lock.run(() => this.deps.vault.delete(id));
  }

  private async captureBeforeSwitch(
    live: AccountCredentials,
    previous: OAuthAccount | null,
    tokensOwner: SavedAccount | undefined,
    saveUnsaved: boolean,
  ): Promise<boolean> {
    if (tokensOwner) {
      await this.upsert(tokensOwner.account, live, tokensOwner.label);
      return true;
    }
    if (!previous) {
      return false;
    }
    const existing = await this.deps.vault.get(accountId(previous));
    if (existing && sameLogin(existing.credentials, live)) {
      return true;
    }
    if (!existing && !saveUnsaved) {
      return false;
    }
    if ((await this.checkOwner(live, previous)) === 'mismatch') {
      this.log(`Not saving the outgoing login: its tokens do not belong to ${accountId(previous)}`);
      return false;
    }
    await this.upsert(previous, live, existing?.label);
    return true;
  }

  /** Reads account and tokens, and fails if the config changed while reading. */
  private async snapshot(store: ClaudeStore): Promise<Snapshot> {
    const before = await store.config.readAccount();
    const credentials = pickAccountCredentials(await store.backend.read());
    const after = await store.config.readAccount();
    if (before.mtimeMs !== after.mtimeMs) {
      throw new SwitcherError('CHANGED_DURING_READ', 'Claude Code changed its config while it was being read');
    }
    return { account: after.account, credentials, mtimeMs: after.mtimeMs };
  }

  private async findOtherOwner(credentials: AccountCredentials, exceptId: string | undefined): Promise<SavedAccount | undefined> {
    for (const other of await this.deps.vault.list()) {
      if (other.id !== exceptId && sharesToken(other.credentials, credentials)) {
        return other;
      }
    }
    return undefined;
  }

  private async checkOwner(credentials: AccountCredentials, account: OAuthAccount): Promise<IdentityCheck> {
    const offline = compareIdentity(offlineIdentity(credentials.claudeAiOauth), account);
    if (offline !== 'unknown' || !this.deps.fetchProfile) {
      return offline;
    }
    const profile = await this.deps.fetchProfile(credentials.claudeAiOauth.accessToken);
    if (profile.kind !== 'ok') {
      this.log(`Identity check skipped (${profile.kind === 'rejected' ? `HTTP ${profile.status}` : profile.reason})`);
      return 'unknown';
    }
    return compareIdentity(profile.identity, account);
  }

  private async upsert(account: OAuthAccount, credentials: AccountCredentials, label: string | undefined): Promise<SavedAccount> {
    const id = accountId(account);
    const existing = await this.deps.vault.get(id);
    const now = this.now();
    const saved: SavedAccount = {
      version: 1,
      id,
      label: label ?? existing?.label,
      account,
      credentials,
      savedAt: existing?.savedAt ?? now,
      updatedAt: now,
    };
    await this.deps.vault.put(saved);
    return saved;
  }
}
