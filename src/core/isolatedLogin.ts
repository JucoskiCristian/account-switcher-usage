import { randomBytes } from 'node:crypto';
import { promises as fsp } from 'node:fs';
import { createCredentialBackend } from './credentials';
import type { Exec } from './exec';
import { GlobalConfigFile } from './globalConfig';
import { pathApi, resolveClaudePaths, type HostInfo } from './paths';
import type { ClaudeStore } from './switcher';

/**
 * "Add Account" runs `claude auth login` with CLAUDE_CONFIG_DIR pointing at a private, empty
 * folder. The new login lands there, never touching (or revoking) the active one; the extension
 * imports it into the vault and then deletes the folder and its keychain entry.
 */
export interface IsolatedLogin {
  dir: string;
  /** Environment for the login terminal. `null` removes a variable inherited from VS Code. */
  env: Record<string, string | null>;
  open(): Promise<ClaudeStore>;
  dispose(): Promise<void>;
}

const LOGIN_DIR_PREFIX = 'login-';

export async function createIsolatedLogin(baseDir: string, host: HostInfo, exec: Exec): Promise<IsolatedLogin> {
  const p = pathApi(host);
  await fsp.mkdir(baseDir, { recursive: true, mode: 0o700 });
  const dir = p.join(baseDir, `${LOGIN_DIR_PREFIX}${Date.now()}-${randomBytes(4).toString('hex')}`);
  await fsp.mkdir(dir, { mode: 0o700 });
  return isolatedLoginAt(dir, host, exec);
}

function isolatedLoginAt(dir: string, host: HostInfo, exec: Exec): IsolatedLogin {
  // Without these overrides the login could be stored in the user's real location.
  const isolatedHost: HostInfo = {
    ...host,
    env: { ...host.env, CLAUDE_CONFIG_DIR: dir, CLAUDE_SECURESTORAGE_CONFIG_DIR: undefined },
  };
  const paths = resolveClaudePaths(isolatedHost);
  const config = new GlobalConfigFile(paths.globalConfigFile);

  const open = async (): Promise<ClaudeStore> => {
    const { data } = await config.read();
    return { backend: createCredentialBackend(paths, isolatedHost, data, exec), config };
  };

  return {
    dir,
    env: {
      CLAUDE_CONFIG_DIR: dir,
      CLAUDE_SECURESTORAGE_CONFIG_DIR: null,
      // These would make Claude Code skip the login it is being asked to do.
      CLAUDE_CODE_OAUTH_TOKEN: null,
      ANTHROPIC_API_KEY: null,
      ANTHROPIC_AUTH_TOKEN: null,
    },
    open,
    dispose: async () => {
      try {
        await (await open()).backend.remove();
      } catch {
        // The folder is removed below either way; a leftover keychain entry is cleaned on the next start.
      }
      await fsp.rm(dir, { recursive: true, force: true });
    },
  };
}

/** Removes isolated logins left behind by a crash or a closed window. */
export async function cleanupStaleLogins(baseDir: string, host: HostInfo, exec: Exec, olderThanMs: number): Promise<number> {
  const p = pathApi(host);
  let names: string[];
  try {
    names = await fsp.readdir(baseDir);
  } catch {
    return 0;
  }
  let removed = 0;
  for (const name of names) {
    if (!name.startsWith(LOGIN_DIR_PREFIX)) {
      continue;
    }
    const dir = p.join(baseDir, name);
    const stat = await fsp.stat(dir).catch(() => undefined);
    if (stat?.isDirectory() && Date.now() - stat.mtimeMs > olderThanMs) {
      await isolatedLoginAt(dir, host, exec).dispose().catch(() => undefined);
      removed++;
    }
  }
  return removed;
}

/** Finds the `claude` executable: PATH first, then the places its installers use. */
export async function findClaudeExecutable(host: HostInfo): Promise<string | undefined> {
  const p = pathApi(host);
  const isWindows = host.platform === 'win32';
  const names = isWindows ? ['claude.exe', 'claude.cmd', 'claude.bat'] : ['claude'];
  const pathDirs = (host.env.PATH ?? host.env.Path ?? '').split(isWindows ? ';' : ':').filter(Boolean);
  const extraDirs = isWindows
    ? [p.join(host.homedir, '.local', 'bin'), host.env.APPDATA ? p.join(host.env.APPDATA, 'npm') : '']
    : [
        p.join(host.homedir, '.local', 'bin'),
        p.join(host.homedir, '.claude', 'local'),
        '/opt/homebrew/bin',
        '/usr/local/bin',
      ];
  for (const dir of [...pathDirs, ...extraDirs]) {
    if (!dir || !p.isAbsolute(dir.replace(/^"|"$/g, ''))) {
      continue;
    }
    for (const name of names) {
      const candidate = p.join(dir.replace(/^"|"$/g, ''), name);
      if (await isExecutableFile(candidate, isWindows)) {
        return candidate;
      }
    }
  }
  return undefined;
}

async function isExecutableFile(file: string, isWindows: boolean): Promise<boolean> {
  try {
    const stat = await fsp.stat(file);
    if (!stat.isFile()) {
      return false;
    }
    if (!isWindows) {
      await fsp.access(file, 1 /* X_OK */);
    }
    return true;
  } catch {
    return false;
  }
}
