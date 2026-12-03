import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CredentialBackend } from '../src/core/credentials';
import type { AccountSnapshot } from '../src/core/globalConfig';
import type { ProfileFetcher } from '../src/core/profile';
import { AccountSwitcher, type AccountConfig, type Lock } from '../src/core/switcher';
import type { CredentialsBlob, OAuthAccount } from '../src/core/types';
import { MemorySecretStore, SecretVault } from '../src/core/vault';

export function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'cas-test-'));
}

export class MemoryBackend implements CredentialBackend {
  readonly description = 'memory';
  writes = 0;
  failWrites = false;

  constructor(public blob: CredentialsBlob | null = null) {}

  async read(): Promise<CredentialsBlob | null> {
    return this.blob === null ? null : structuredClone(this.blob);
  }

  async write(blob: CredentialsBlob): Promise<void> {
    if (this.failWrites) {
      throw new Error('write failed');
    }
    this.writes++;
    this.blob = structuredClone(blob);
  }

  async remove(): Promise<void> {
    this.blob = null;
  }
}

export class MemoryConfig implements AccountConfig {
  mtimeMs = 1;
  failWrites = false;

  constructor(public account: OAuthAccount | null = null) {}

  async readAccount(): Promise<AccountSnapshot> {
    return { account: this.account === null ? null : structuredClone(this.account), mtimeMs: this.mtimeMs };
  }

  async writeAccount(account: OAuthAccount): Promise<void> {
    if (this.failWrites) {
      throw new Error('config write failed');
    }
    this.set(account);
  }

  set(account: OAuthAccount | null): void {
    this.account = structuredClone(account);
    this.mtimeMs++;
  }
}

export const noLock: Lock = {
  run: (fn) => fn(),
  tryRun: (fn) => fn(),
};

export const ALICE: OAuthAccount = { accountUuid: 'alice', organizationUuid: 'org-a', emailAddress: 'alice@example.com' };
export const BOB: OAuthAccount = { accountUuid: 'bob', organizationUuid: 'org-b', emailAddress: 'bob@example.com' };

export function login(name: string, generation = 1): CredentialsBlob {
  return {
    claudeAiOauth: { accessToken: `${name}-access-${generation}`, refreshToken: `${name}-refresh-${generation}`, expiresAt: 1 },
    organizationUuid: `org-${name[0]}`,
  };
}

export function setup(options: { blob?: CredentialsBlob | null; account?: OAuthAccount | null; fetchProfile?: ProfileFetcher } = {}) {
  const backend = new MemoryBackend(options.blob ?? null);
  const config = new MemoryConfig(options.account ?? null);
  const secrets = new MemorySecretStore();
  const vault = new SecretVault(secrets);
  let clock = 1_000_000;
  const switcher = new AccountSwitcher({
    open: async () => ({ backend, config }),
    vault,
    lock: noLock,
    fetchProfile: options.fetchProfile,
    now: () => clock,
    settleMs: 5000,
  });
  return {
    backend,
    config,
    vault,
    secrets,
    switcher,
    advance(ms: number) {
      clock += ms;
    },
    /** Make the config look untouched for longer than the settle window. */
    ageConfig() {
      config.mtimeMs = clock - 60_000;
    },
  };
}
