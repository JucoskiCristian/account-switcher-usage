import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { SwitcherError } from './errors';

/** Everything about the machine the path rules depend on, injectable for tests. */
export interface HostInfo {
  platform: NodeJS.Platform;
  env: Record<string, string | undefined>;
  homedir: string;
  username(): string;
}

export function nodeHost(): HostInfo {
  return {
    platform: process.platform,
    env: process.env,
    homedir: os.homedir(),
    username: () => os.userInfo().username,
  };
}

export function pathApi(host: Pick<HostInfo, 'platform'>): path.PlatformPath {
  return host.platform === 'win32' ? path.win32 : path.posix;
}

/**
 * Where Claude Code keeps its login. These rules mirror Claude Code itself
 * (checked against 2.1.308 on macOS and 2.1.335 on Windows); see docs/HOW-IT-WORKS.md.
 */
export interface ClaudePaths {
  /** `CLAUDE_CONFIG_DIR`, or `~/.claude`. */
  configDir: string;
  /** The global config holding `oauthAccount` (usually `~/.claude.json`). */
  globalConfigFile: string;
  /** Plaintext credentials file (Windows and Linux, and the macOS fallback). */
  credentialsFile: string;
  /** macOS keychain generic-password service name. */
  keychainService: string;
  /** macOS keychain account name. */
  keychainAccount: string;
}

export interface ResolveOptions {
  /** Takes the place of `CLAUDE_CONFIG_DIR`, for when Claude Code sees a value VS Code does not. */
  configDir?: string;
  statFile?: (file: string) => { isFile: boolean; size: number; mode: number } | undefined;
}

const KEYCHAIN_ACCOUNT_PATTERN = /^[a-zA-Z0-9._-]+$/;

export function resolveClaudePaths(host: HostInfo, options: ResolveOptions = {}): ClaudePaths {
  const p = pathApi(host);
  const statFile = options.statFile ?? defaultStatFile;
  const env = host.env;

  const configDirEnv = nonEmpty(options.configDir) ?? nonEmpty(env.CLAUDE_CONFIG_DIR);
  if (configDirEnv !== undefined && !p.isAbsolute(configDirEnv)) {
    throw new SwitcherError('INVALID_CONFIG_DIR', `CLAUDE_CONFIG_DIR must be an absolute path (got "${configDirEnv}")`);
  }
  const configDir = (configDirEnv ?? p.join(host.homedir, '.claude')).normalize('NFC');

  // Claude Code names its files and keychain entry differently when pointed at a custom OAuth server.
  const oauthSuffix = env.CLAUDE_CODE_CUSTOM_OAUTH_URL ? '-custom-oauth' : '';

  const legacyConfig = p.join(configDir, '.config.json');
  const primaryConfig = p.join(configDirEnv ?? host.homedir, `.claude${oauthSuffix}.json`);
  let globalConfigFile = primaryConfig;
  const legacy = statFile(legacyConfig);
  if (legacy?.isFile && (legacy.size > 0 || ((legacy.mode & 0o222) !== 0 && statFile(primaryConfig) === undefined))) {
    globalConfigFile = legacyConfig;
  }

  // CLAUDE_SECURESTORAGE_CONFIG_DIR, when set (even empty), decides where the login is stored.
  const storageOverride = env.CLAUDE_SECURESTORAGE_CONFIG_DIR;
  let storageDir: string;
  let hashSource: string | undefined;
  if (storageOverride !== undefined) {
    storageDir = (storageOverride || p.join(host.homedir, '.claude')).normalize('NFC');
    hashSource = storageOverride ? storageOverride.normalize('NFC') : undefined;
  } else {
    storageDir = configDir;
    hashSource = configDirEnv !== undefined ? configDir : undefined;
  }
  const hashSuffix = hashSource === undefined ? '' : `-${createHash('sha256').update(hashSource).digest('hex').slice(0, 8)}`;

  return {
    configDir,
    globalConfigFile,
    credentialsFile: p.join(storageDir, '.credentials.json'),
    keychainService: `Claude Code${oauthSuffix}-credentials${hashSuffix}`,
    keychainAccount: keychainAccountName(host),
  };
}

function keychainAccountName(host: HostInfo): string {
  let name: string;
  try {
    name = host.env.USER || host.username();
  } catch {
    name = 'claude-code-user';
  }
  return KEYCHAIN_ACCOUNT_PATTERN.test(name) ? name : 'claude-code-user';
}

function nonEmpty(value: string | undefined): string | undefined {
  return value ? value : undefined;
}

function defaultStatFile(file: string): { isFile: boolean; size: number; mode: number } | undefined {
  try {
    const stat = fs.statSync(file);
    return { isFile: stat.isFile(), size: stat.size, mode: stat.mode };
  } catch {
    return undefined;
  }
}
