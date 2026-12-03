import assert from 'node:assert/strict';
import { promises as fsp } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  FileCredentialBackend,
  KeychainCredentialBackend,
  createCredentialBackend,
  parseCredentials,
  usesWindowsCredentialManager,
} from '../src/core/credentials';
import { isSwitcherError } from '../src/core/errors';
import type { Exec, ExecOptions } from '../src/core/exec';
import { GlobalConfigFile } from '../src/core/globalConfig';
import { resolveClaudePaths, type HostInfo } from '../src/core/paths';
import { applyAccountCredentials, pickAccountCredentials } from '../src/core/types';
import { ALICE, BOB, login, tempDir } from './helpers';

const posix = process.platform !== 'win32';

describe('account credentials', () => {
  it('picks and applies only the account keys', () => {
    const blob = { ...login('alice'), mcpOAuth: { a: 1 } };
    const picked = pickAccountCredentials(blob);
    assert.deepEqual(Object.keys(picked ?? {}).sort(), ['claudeAiOauth', 'organizationUuid']);

    const { organizationUuid: _ignored, ...withoutOrg } = login('bob');
    const applied = applyAccountCredentials(blob, withoutOrg as never);
    assert.equal(applied.organizationUuid, undefined);
    assert.deepEqual(applied.mcpOAuth, { a: 1 });
  });

  it('reads JSON or the hex form `security -w` prints', () => {
    const json = JSON.stringify(login('alice'));
    assert.deepEqual(parseCredentials(json, 'x'), login('alice'));
    assert.deepEqual(parseCredentials(Buffer.from(json).toString('hex'), 'x'), login('alice'));
    assert.throws(() => parseCredentials('not json', 'x'), (err) => isSwitcherError(err, 'CREDENTIALS_UNREADABLE'));
  });
});

describe('FileCredentialBackend', () => {
  it('round-trips with owner-only permissions', async () => {
    const file = join(tempDir(), 'sub', '.credentials.json');
    const backend = new FileCredentialBackend(file);
    assert.equal(await backend.read(), null);
    await backend.write(login('alice'));
    assert.deepEqual(await backend.read(), login('alice'));
    if (posix) {
      assert.equal((await fsp.stat(file)).mode & 0o777, 0o600);
    }
  });

  it('refuses to read or replace a symlink', { skip: !posix }, async () => {
    const dir = tempDir();
    await fsp.writeFile(join(dir, 'target'), JSON.stringify(login('alice')));
    await fsp.symlink(join(dir, 'target'), join(dir, '.credentials.json'));
    const backend = new FileCredentialBackend(join(dir, '.credentials.json'));
    await assert.rejects(backend.read(), (err) => isSwitcherError(err, 'REFUSED_SYMLINK'));
    await assert.rejects(backend.write(login('bob')), (err) => isSwitcherError(err, 'REFUSED_SYMLINK'));
  });
});

/** A fake /usr/bin/security that keeps one item in memory. */
function fakeSecurity(options: { locked?: boolean } = {}) {
  let stored: string | undefined;
  const calls: { args: readonly string[]; input?: string }[] = [];
  const exec: Exec = async (_command, args, opts: ExecOptions = {}) => {
    calls.push({ args, input: opts.input });
    if (options.locked) {
      return { code: 36, stdout: '', stderr: 'locked', timedOut: false };
    }
    if (args[0] === 'find-generic-password') {
      return stored === undefined ? { code: 44, stdout: '', stderr: '', timedOut: false } : { code: 0, stdout: `${stored}\n`, stderr: '', timedOut: false };
    }
    const hex = args[0] === '-i' ? /-X "([0-9a-f]+)"/.exec(opts.input ?? '')?.[1] : args[args.indexOf('-X') + 1];
    stored = Buffer.from(hex ?? '', 'hex').toString('utf8');
    return { code: 0, stdout: '', stderr: '', timedOut: false };
  };
  return { exec, calls };
}

describe('KeychainCredentialBackend', () => {
  it('writes through stdin so tokens never appear in arguments', async () => {
    const security = fakeSecurity();
    const backend = new KeychainCredentialBackend('Claude Code-credentials', 'cris', security.exec);
    assert.equal(await backend.read(), null);
    await backend.write(login('alice'));
    assert.deepEqual(await backend.read(), login('alice'));

    const write = security.calls.find((c) => c.args[0] === '-i');
    assert.ok(write?.input?.startsWith('add-generic-password -U -a "cris" -s "Claude Code-credentials" -X "'));
    for (const call of security.calls) {
      assert.ok(!call.args.join(' ').includes('alice-access'), 'token leaked into arguments');
    }
  });

  it('falls back to arguments only for oversized entries', async () => {
    const security = fakeSecurity();
    const backend = new KeychainCredentialBackend('Claude Code-credentials', 'cris', security.exec);
    const big = { ...login('alice'), mcpOAuth: { blob: 'x'.repeat(3000) } };
    await backend.write(big);
    assert.ok(security.calls.some((c) => c.args[0] === 'add-generic-password'));
    assert.deepEqual(await backend.read(), big);
  });

  it('reports a locked keychain', async () => {
    const backend = new KeychainCredentialBackend('Claude Code-credentials', 'cris', fakeSecurity({ locked: true }).exec);
    await assert.rejects(backend.read(), (err) => isSwitcherError(err, 'KEYCHAIN_LOCKED'));
  });

  it('rejects names that could break the security command line', () => {
    assert.throws(() => new KeychainCredentialBackend('evil" -X "00', 'cris', fakeSecurity().exec));
  });
});

describe('backend selection', () => {
  const win: HostInfo = { platform: 'win32', env: {}, homedir: 'C:\\Users\\Cris', username: () => 'Cris' };

  it('detects Windows Credential Manager and refuses to touch it', () => {
    assert.equal(usesWindowsCredentialManager(win, null), false);
    const flagged = { cachedGrowthBookFeatures: { tengu_windows_credman: true } };
    assert.equal(usesWindowsCredentialManager(win, flagged), true);
    assert.equal(usesWindowsCredentialManager({ ...win, env: { CLAUDE_CODE_FORCE_WINDOWS_CREDMAN: '1' } }, null), true);
    const paths = resolveClaudePaths(win, { statFile: () => undefined });
    assert.throws(() => createCredentialBackend(paths, win, flagged, fakeSecurity().exec), (err) =>
      isSwitcherError(err, 'UNSUPPORTED_STORAGE'),
    );
    assert.ok(createCredentialBackend(paths, win, null, fakeSecurity().exec) instanceof FileCredentialBackend);
  });
});

describe('GlobalConfigFile', () => {
  it('changes only oauthAccount and keeps everything else in place', async () => {
    const file = join(tempDir(), '.claude.json');
    await fsp.writeFile(file, JSON.stringify({ numStartups: 3, oauthAccount: ALICE, projects: { a: 1 } }));
    const config = new GlobalConfigFile(file);
    await config.writeAccount(BOB);
    const raw = JSON.parse(await fsp.readFile(file, 'utf8'));
    assert.deepEqual(Object.keys(raw), ['numStartups', 'oauthAccount', 'projects']);
    assert.deepEqual(raw.oauthAccount, BOB);
    assert.deepEqual((await config.readAccount()).account, BOB);
  });

  it('never overwrites a config it cannot parse', async () => {
    const file = join(tempDir(), '.claude.json');
    await fsp.writeFile(file, '{ broken');
    await assert.rejects(new GlobalConfigFile(file).writeAccount(BOB), (err) => isSwitcherError(err, 'CONFIG_UNREADABLE'));
    assert.equal(await fsp.readFile(file, 'utf8'), '{ broken');
  });
});
