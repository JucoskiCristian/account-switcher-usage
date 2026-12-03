import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, it } from 'node:test';
import { isSwitcherError } from '../src/core/errors';
import { resolveClaudePaths, type HostInfo } from '../src/core/paths';

const mac = (env: Record<string, string | undefined> = {}): HostInfo => ({
  platform: 'darwin',
  env: { USER: 'cris', ...env },
  homedir: '/Users/cris',
  username: () => 'cris',
});

const noFiles = { statFile: () => undefined };

describe('resolveClaudePaths', () => {
  it('uses the defaults Claude Code uses', () => {
    const paths = resolveClaudePaths(mac(), noFiles);
    assert.deepEqual(paths, {
      configDir: '/Users/cris/.claude',
      globalConfigFile: '/Users/cris/.claude.json',
      credentialsFile: '/Users/cris/.claude/.credentials.json',
      keychainService: 'Claude Code-credentials',
      keychainAccount: 'cris',
    });
  });

  it('suffixes the keychain service with a hash of CLAUDE_CONFIG_DIR', () => {
    const dir = '/Users/cris/claude-work';
    const paths = resolveClaudePaths(mac({ CLAUDE_CONFIG_DIR: dir }), noFiles);
    const hash = createHash('sha256').update(dir).digest('hex').slice(0, 8);
    assert.equal(paths.keychainService, `Claude Code-credentials-${hash}`);
    assert.equal(paths.globalConfigFile, `${dir}/.claude.json`);
    assert.equal(paths.credentialsFile, `${dir}/.credentials.json`);
  });

  it('lets the setting stand in for CLAUDE_CONFIG_DIR', () => {
    const fromSetting = resolveClaudePaths(mac(), { ...noFiles, configDir: '/x/y' });
    const fromEnv = resolveClaudePaths(mac({ CLAUDE_CONFIG_DIR: '/x/y' }), noFiles);
    assert.deepEqual(fromSetting, fromEnv);
  });

  it('rejects a relative CLAUDE_CONFIG_DIR', () => {
    assert.throws(() => resolveClaudePaths(mac({ CLAUDE_CONFIG_DIR: 'relative/dir' }), noFiles), (err) =>
      isSwitcherError(err, 'INVALID_CONFIG_DIR'),
    );
  });

  it('prefers a non-empty legacy .config.json', () => {
    const paths = resolveClaudePaths(mac(), {
      statFile: (file) => (file.endsWith('.config.json') ? { isFile: true, size: 10, mode: 0o600 } : undefined),
    });
    assert.equal(paths.globalConfigFile, '/Users/cris/.claude/.config.json');
  });

  it('honors CLAUDE_SECURESTORAGE_CONFIG_DIR for the login only', () => {
    const paths = resolveClaudePaths(mac({ CLAUDE_SECURESTORAGE_CONFIG_DIR: '/secure' }), noFiles);
    const hash = createHash('sha256').update('/secure').digest('hex').slice(0, 8);
    assert.equal(paths.keychainService, `Claude Code-credentials-${hash}`);
    assert.equal(paths.credentialsFile, '/secure/.credentials.json');
    assert.equal(paths.globalConfigFile, '/Users/cris/.claude.json');

    const empty = resolveClaudePaths(mac({ CLAUDE_SECURESTORAGE_CONFIG_DIR: '', CLAUDE_CONFIG_DIR: '/cfg' }), noFiles);
    assert.equal(empty.keychainService, 'Claude Code-credentials');
  });

  it('follows the custom OAuth naming', () => {
    const paths = resolveClaudePaths(mac({ CLAUDE_CODE_CUSTOM_OAUTH_URL: 'https://example.com' }), noFiles);
    assert.equal(paths.keychainService, 'Claude Code-custom-oauth-credentials');
    assert.equal(paths.globalConfigFile, '/Users/cris/.claude-custom-oauth.json');
  });

  it('falls back to a fixed keychain account for unusual user names', () => {
    assert.equal(resolveClaudePaths(mac({ USER: 'josé silva' }), noFiles).keychainAccount, 'claude-code-user');
  });

  it('builds Windows paths', () => {
    const host: HostInfo = { platform: 'win32', env: {}, homedir: 'C:\\Users\\Cris', username: () => 'Cris' };
    const paths = resolveClaudePaths(host, noFiles);
    assert.equal(paths.credentialsFile, 'C:\\Users\\Cris\\.claude\\.credentials.json');
    assert.equal(paths.globalConfigFile, 'C:\\Users\\Cris\\.claude.json');
  });
});
