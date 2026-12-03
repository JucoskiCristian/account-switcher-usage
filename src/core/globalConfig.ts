import { SwitcherError } from './errors';
import { atomicWriteFile, readFileNoFollow } from './fsutil';
import { isOAuthAccount, isObject, type JsonObject, type OAuthAccount } from './types';

export interface AccountSnapshot {
  account: OAuthAccount | null;
  /** Modification time of the config file, used to notice concurrent writes. 0 when missing. */
  mtimeMs: number;
}

/**
 * Claude Code's global config (`~/.claude.json`). It holds much more than the account,
 * and Claude Code writes it often, so only `oauthAccount` is ever touched.
 */
export class GlobalConfigFile {
  constructor(readonly file: string) {}

  async read(): Promise<{ data: JsonObject | null; mtimeMs: number; mode: number }> {
    const found = await readFileNoFollow(this.file);
    if (found === undefined || found.text.trim() === '') {
      return { data: null, mtimeMs: found?.mtimeMs ?? 0, mode: found?.mode ?? 0o600 };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(found.text);
    } catch (err) {
      throw new SwitcherError('CONFIG_UNREADABLE', `${this.file} is not valid JSON`, { cause: err });
    }
    if (!isObject(parsed)) {
      throw new SwitcherError('CONFIG_UNREADABLE', `${this.file} is not a JSON object`);
    }
    return { data: parsed, mtimeMs: found.mtimeMs, mode: found.mode };
  }

  async readAccount(): Promise<AccountSnapshot> {
    const { data, mtimeMs } = await this.read();
    const account = data?.oauthAccount;
    return { account: isOAuthAccount(account) ? account : null, mtimeMs };
  }

  async writeAccount(account: OAuthAccount): Promise<void> {
    // Re-read right before writing so changes Claude Code made a moment ago are kept.
    const { data, mode } = await this.read();
    const next: JsonObject = { ...(data ?? {}), oauthAccount: account };
    await atomicWriteFile(this.file, `${JSON.stringify(next, null, 2)}\n`, mode);
  }
}
