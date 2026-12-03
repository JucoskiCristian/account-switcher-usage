import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { isSwitcherError } from '../src/core/errors';
import type { ProfileFetcher } from '../src/core/profile';
import { accountId } from '../src/core/types';
import { ALICE, BOB, login, setup } from './helpers';

const profileOf =
  (owner: typeof ALICE): ProfileFetcher =>
  async () => ({ kind: 'ok', identity: { accountUuid: owner.accountUuid, organizationUuid: owner.organizationUuid } });

describe('saveCurrent', () => {
  it('saves the active login and keeps its label on later saves', async () => {
    const t = setup({ blob: login('alice'), account: ALICE });
    const first = await t.switcher.saveCurrent('Work');
    assert.equal(first.id, accountId(ALICE));
    assert.equal(first.credentials.claudeAiOauth.accessToken, 'alice-access-1');

    t.backend.blob = login('alice', 2);
    const second = await t.switcher.saveCurrent();
    assert.equal(second.label, 'Work');
    assert.equal(second.credentials.claudeAiOauth.accessToken, 'alice-access-2');
    assert.equal(second.savedAt, first.savedAt);
  });

  it('refuses when Claude Code is not logged in', async () => {
    const t = setup({ account: ALICE });
    await assert.rejects(t.switcher.saveCurrent(), (err) => isSwitcherError(err, 'NOT_LOGGED_IN'));
  });

  it('refuses tokens the server says belong to someone else', async () => {
    const t = setup({ blob: login('bob'), account: ALICE, fetchProfile: profileOf(BOB) });
    await assert.rejects(t.switcher.saveCurrent(), (err) => isSwitcherError(err, 'IDENTITY_MISMATCH'));
    assert.equal((await t.vault.list()).length, 0);
  });

  it('saves when the identity check is unavailable', async () => {
    const t = setup({ blob: login('alice'), account: ALICE, fetchProfile: async () => ({ kind: 'unavailable', reason: 'offline' }) });
    await t.switcher.saveCurrent();
    assert.equal((await t.vault.list()).length, 1);
  });
});

describe('switchTo', () => {
  it('swaps only the account keys and keeps shared ones such as MCP tokens', async () => {
    const t = setup({ blob: { ...login('alice'), mcpOAuth: { server: 'x' } }, account: ALICE });
    await t.switcher.saveCurrent();
    t.backend.blob = { ...login('bob'), mcpOAuth: { server: 'x' } };
    t.config.set(BOB);
    await t.switcher.saveCurrent();

    const result = await t.switcher.switchTo(accountId(ALICE), { saveCurrent: false });
    assert.equal(result.alreadyActive, false);
    assert.deepEqual(t.backend.blob, { ...login('alice'), mcpOAuth: { server: 'x' } });
    assert.deepEqual(t.config.account, ALICE);
  });

  it('captures tokens Claude Code refreshed before switching away', async () => {
    const t = setup({ blob: login('alice'), account: ALICE });
    await t.switcher.saveCurrent();
    t.backend.blob = login('bob');
    t.config.set(BOB);
    await t.switcher.saveCurrent();
    await t.switcher.switchTo(accountId(ALICE), { saveCurrent: false });

    t.backend.blob = login('alice', 7); // refreshed while active
    await t.switcher.switchTo(accountId(BOB), { saveCurrent: false });
    const alice = await t.vault.get(accountId(ALICE));
    assert.equal(alice?.credentials.claudeAiOauth.refreshToken, 'alice-refresh-7');
  });

  it('saves an unsaved current login only when asked to', async () => {
    const t = setup({ blob: login('bob'), account: BOB });
    await t.switcher.saveCurrent();
    t.backend.blob = login('alice');
    t.config.set(ALICE);

    const result = await t.switcher.switchTo(accountId(BOB), { saveCurrent: false });
    assert.equal(result.previousSaved, false);
    assert.equal(await t.vault.get(accountId(ALICE)), undefined);

    t.backend.blob = login('alice');
    t.config.set(ALICE);
    const again = await t.switcher.switchTo(accountId(BOB), { saveCurrent: true });
    assert.equal(again.previousSaved, true);
    assert.ok(await t.vault.get(accountId(ALICE)));
  });

  it('restores the previous login when the config cannot be written', async () => {
    const t = setup({ blob: login('bob'), account: BOB });
    await t.switcher.saveCurrent();
    t.backend.blob = login('alice');
    t.config.set(ALICE);
    await t.switcher.saveCurrent();

    t.config.failWrites = true;
    await assert.rejects(t.switcher.switchTo(accountId(BOB), { saveCurrent: false }));
    assert.deepEqual(t.backend.blob, login('alice'));
    assert.deepEqual(t.config.account, ALICE);
  });

  it('does not write anything when the target is already active', async () => {
    const t = setup({ blob: login('alice'), account: ALICE });
    await t.switcher.saveCurrent();
    const writes = t.backend.writes;
    const result = await t.switcher.switchTo(accountId(ALICE), { saveCurrent: false });
    assert.equal(result.alreadyActive, true);
    assert.equal(t.backend.writes, writes);
  });

  it('fails cleanly for an unknown account', async () => {
    const t = setup({ blob: login('alice'), account: ALICE });
    await assert.rejects(t.switcher.switchTo('nobody:none', { saveCurrent: false }), (err) => isSwitcherError(err, 'ACCOUNT_NOT_FOUND'));
  });
});

describe('sync', () => {
  it('saves refreshed tokens only after they settle', async () => {
    const t = setup({ blob: login('alice'), account: ALICE });
    await t.switcher.saveCurrent();
    t.ageConfig();
    t.backend.blob = login('alice', 2);

    assert.equal((await t.switcher.sync()).kind, 'pending');
    t.advance(2000);
    assert.equal((await t.switcher.sync()).kind, 'pending');
    t.advance(4000);
    const outcome = await t.switcher.sync();
    assert.equal(outcome.kind, 'updated');
    assert.equal((await t.vault.get(accountId(ALICE)))?.credentials.claudeAiOauth.accessToken, 'alice-access-2');
  });

  it('never files a new /login under the previous account', async () => {
    const t = setup({ blob: login('alice'), account: ALICE });
    await t.switcher.saveCurrent();
    t.ageConfig();

    // /login as Bob: Claude Code writes the tokens first and the account a moment later.
    t.backend.blob = login('bob');
    assert.equal((await t.switcher.sync()).kind, 'pending');
    t.advance(1000);
    t.config.set(BOB);
    t.config.mtimeMs = 1_001_000;
    t.advance(10_000);

    const outcome = await t.switcher.sync();
    assert.equal(outcome.kind, 'unsaved');
    assert.equal((await t.vault.get(accountId(ALICE)))?.credentials.claudeAiOauth.accessToken, 'alice-access-1');
  });

  it('reports when the live tokens belong to another saved account', async () => {
    const t = setup({ blob: login('alice'), account: ALICE });
    await t.switcher.saveCurrent();
    t.backend.blob = login('bob');
    t.config.set(BOB);
    await t.switcher.saveCurrent();

    t.backend.blob = login('alice');
    const outcome = await t.switcher.sync();
    assert.equal(outcome.kind, 'inconsistent');
    assert.equal(outcome.kind === 'inconsistent' && outcome.tokensOwner.id, accountId(ALICE));

    await t.switcher.repairAccountInfo(accountId(ALICE));
    assert.deepEqual(t.config.account, ALICE);
  });

  it('does not save tokens the server attributes to someone else', async () => {
    let owner = ALICE;
    const t = setup({ blob: login('alice'), account: ALICE, fetchProfile: async () => profileOf(owner)('') });
    await t.switcher.saveCurrent();
    t.ageConfig();
    owner = BOB;
    t.backend.blob = login('mallory');
    await t.switcher.sync();
    t.advance(6000);
    assert.equal((await t.switcher.sync()).kind, 'mismatch');
  });
});

describe('importFrom', () => {
  it('waits until the isolated login is complete', async () => {
    const t = setup({ blob: login('alice'), account: ALICE });
    const isolated = setup();
    assert.equal(await t.switcher.importFrom({ backend: isolated.backend, config: isolated.config }), undefined);

    isolated.backend.blob = login('bob');
    assert.equal(await t.switcher.importFrom({ backend: isolated.backend, config: isolated.config }), undefined);

    isolated.config.set(BOB);
    const saved = await t.switcher.importFrom({ backend: isolated.backend, config: isolated.config });
    assert.equal(saved?.id, accountId(BOB));
    assert.deepEqual(t.config.account, ALICE, 'the active account is untouched');
  });

  it('can identify a login through the profile when the config has no account', async () => {
    const t = setup({ fetchProfile: profileOf(BOB) });
    const isolated = setup({ blob: login('bob') });
    const store = { backend: isolated.backend, config: isolated.config };
    assert.equal(await t.switcher.importFrom(store), undefined);
    const saved = await t.switcher.importFrom(store, { allowProfileLookup: true });
    assert.equal(saved?.account.accountUuid, 'bob');
  });
});

describe('rename and remove', () => {
  it('renames and forgets accounts', async () => {
    const t = setup({ blob: login('alice'), account: ALICE });
    const saved = await t.switcher.saveCurrent();
    assert.equal((await t.switcher.rename(saved.id, '  Personal ')).label, 'Personal');
    assert.equal((await t.switcher.rename(saved.id, '')).label, undefined);
    await t.switcher.remove(saved.id);
    assert.deepEqual(await t.switcher.list(), []);
  });
});
