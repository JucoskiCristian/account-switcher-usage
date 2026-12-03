import { isOAuthAccount, isOAuthTokens, isObject, type SavedAccount } from './types';

/** Minimal key/value secret store; VS Code's SecretStorage satisfies it. */
export interface SecretStore {
  get(key: string): PromiseLike<string | undefined>;
  store(key: string, value: string): PromiseLike<void>;
  delete(key: string): PromiseLike<void>;
}

export interface Vault {
  list(): Promise<SavedAccount[]>;
  get(id: string): Promise<SavedAccount | undefined>;
  put(account: SavedAccount): Promise<void>;
  delete(id: string): Promise<void>;
}

export const VAULT_KEY_PREFIX = 'claudeAccounts.';
const INDEX_KEY = `${VAULT_KEY_PREFIX}index`;
const itemKey = (id: string) => `${VAULT_KEY_PREFIX}account.${id}`;

/**
 * Saved accounts in the OS-backed secret store, one entry per account plus an ordered index.
 * Callers serialize writes with the cross-window lock; corrupt entries are skipped, not fatal.
 */
export class SecretVault implements Vault {
  constructor(
    private readonly secrets: SecretStore,
    private readonly log: (message: string) => void = () => undefined,
  ) {}

  async list(): Promise<SavedAccount[]> {
    const accounts: SavedAccount[] = [];
    for (const id of await this.index()) {
      const account = await this.get(id);
      if (account) {
        accounts.push(account);
      }
    }
    return accounts;
  }

  async get(id: string): Promise<SavedAccount | undefined> {
    const raw = await this.secrets.get(itemKey(id));
    if (raw === undefined) {
      return undefined;
    }
    try {
      const parsed: unknown = JSON.parse(raw);
      if (isSavedAccount(parsed) && parsed.id === id) {
        return parsed;
      }
    } catch {
      // fall through
    }
    this.log(`Ignoring unreadable saved account ${id}`);
    return undefined;
  }

  async put(account: SavedAccount): Promise<void> {
    await this.secrets.store(itemKey(account.id), JSON.stringify(account));
    const ids = await this.index();
    if (!ids.includes(account.id)) {
      await this.secrets.store(INDEX_KEY, JSON.stringify([...ids, account.id]));
    }
  }

  async delete(id: string): Promise<void> {
    await this.secrets.delete(itemKey(id));
    const ids = await this.index();
    if (ids.includes(id)) {
      await this.secrets.store(INDEX_KEY, JSON.stringify(ids.filter((other) => other !== id)));
    }
  }

  private async index(): Promise<string[]> {
    const raw = await this.secrets.get(INDEX_KEY);
    if (raw === undefined) {
      return [];
    }
    try {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return parsed.filter((id): id is string => typeof id === 'string');
      }
    } catch {
      // fall through
    }
    this.log('Saved account index was unreadable; starting a new one');
    return [];
  }
}

export function isSavedAccount(value: unknown): value is SavedAccount {
  return (
    isObject(value) &&
    value.version === 1 &&
    typeof value.id === 'string' &&
    isOAuthAccount(value.account) &&
    isObject(value.credentials) &&
    isOAuthTokens(value.credentials.claudeAiOauth) &&
    typeof value.savedAt === 'number' &&
    typeof value.updatedAt === 'number' &&
    (value.label === undefined || typeof value.label === 'string')
  );
}

export class MemorySecretStore implements SecretStore {
  readonly data = new Map<string, string>();

  async get(key: string): Promise<string | undefined> {
    return this.data.get(key);
  }

  async store(key: string, value: string): Promise<void> {
    this.data.set(key, value);
  }

  async delete(key: string): Promise<void> {
    this.data.delete(key);
  }
}
