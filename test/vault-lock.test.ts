import assert from 'node:assert/strict';
import { promises as fsp } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { isSwitcherError } from '../src/core/errors';
import { DirectoryLock } from '../src/core/lock';
import { parseProfile } from '../src/core/profile';
import type { SavedAccount } from '../src/core/types';
import { MemorySecretStore, SecretVault } from '../src/core/vault';
import { ALICE, BOB, login, tempDir } from './helpers';

const saved = (account: typeof ALICE, name: string): SavedAccount => ({
  version: 1,
  id: `${account.accountUuid}:${account.organizationUuid}`,
  account,
  credentials: login(name) as SavedAccount['credentials'],
  savedAt: 1,
  updatedAt: 1,
});

describe('SecretVault', () => {
  it('keeps insertion order and removes cleanly', async () => {
    const vault = new SecretVault(new MemorySecretStore());
    await vault.put(saved(BOB, 'bob'));
    await vault.put(saved(ALICE, 'alice'));
    await vault.put(saved(BOB, 'bob'));
    assert.deepEqual((await vault.list()).map((a) => a.account.accountUuid), ['bob', 'alice']);
    await vault.delete('bob:org-b');
    assert.deepEqual((await vault.list()).map((a) => a.account.accountUuid), ['alice']);
  });

  it('skips corrupt entries instead of failing', async () => {
    const store = new MemorySecretStore();
    const vault = new SecretVault(store);
    await vault.put(saved(ALICE, 'alice'));
    await vault.put(saved(BOB, 'bob'));
    store.data.set('claudeAccounts.account.bob:org-b', '{"version":1');
    assert.deepEqual((await vault.list()).map((a) => a.account.accountUuid), ['alice']);
  });
});

describe('DirectoryLock', () => {
  it('lets only one holder in at a time', async () => {
    const dir = join(tempDir(), 'lock');
    const a = new DirectoryLock(dir);
    const b = new DirectoryLock(dir, { timeoutMs: 200 });
    await a.run(async () => {
      assert.equal(await b.tryRun(async () => 'got it'), undefined);
      await assert.rejects(b.run(async () => undefined), (err) => isSwitcherError(err, 'LOCK_TIMEOUT'));
    });
    assert.equal(await b.tryRun(async () => 'got it'), 'got it');
  });

  it('takes over a lock left by a crashed window', async () => {
    const dir = join(tempDir(), 'lock');
    await fsp.mkdir(dir);
    const old = new Date(Date.now() - 120_000);
    await fsp.utimes(dir, old, old);
    assert.equal(await new DirectoryLock(dir, { timeoutMs: 2000 }).run(async () => 'ok'), 'ok');
  });
});

describe('parseProfile', () => {
  it('reads the fields Claude Code reads', () => {
    const identity = parseProfile({
      account: { uuid: 'u1', email: 'a@b.c', display_name: 'A' },
      organization: { uuid: 'o1', name: 'Org', billing_type: 'stripe' },
    });
    assert.deepEqual(identity, {
      accountUuid: 'u1',
      organizationUuid: 'o1',
      emailAddress: 'a@b.c',
      displayName: 'A',
      organizationName: 'Org',
      billingType: 'stripe',
    });
    assert.equal(parseProfile({ account: {} }), undefined);
  });
});
