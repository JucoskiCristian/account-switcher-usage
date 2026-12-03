import { promises as fsp } from 'node:fs';
import { SwitcherError, errorCode } from './errors';
import type { Exec } from './exec';
import { atomicWriteFile, readFileNoFollow } from './fsutil';
import type { ClaudePaths, HostInfo } from './paths';
import { isObject, type CredentialsBlob, type JsonObject } from './types';

/** Reads and writes the whole credentials document wherever Claude Code keeps it. */
export interface CredentialBackend {
  readonly description: string;
  read(): Promise<CredentialsBlob | null>;
  /** Writes and reads back; throws WRITE_NOT_VERIFIED if the store returns something else. */
  write(blob: CredentialsBlob): Promise<void>;
  remove(): Promise<void>;
}

export function parseCredentials(text: string, source: string): CredentialsBlob {
  let json = text.trim();
  // `security -w` prints the value as hex when it holds non-printable bytes.
  if (!json.startsWith('{') && /^(?:[0-9a-fA-F]{2})+$/.test(json)) {
    json = Buffer.from(json, 'hex').toString('utf8');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch (err) {
    throw new SwitcherError('CREDENTIALS_UNREADABLE', `Credentials in ${source} are not valid JSON`, { cause: err });
  }
  if (!isObject(parsed)) {
    throw new SwitcherError('CREDENTIALS_UNREADABLE', `Credentials in ${source} are not a JSON object`);
  }
  return parsed as CredentialsBlob;
}

function sameJson(a: JsonObject | null, b: JsonObject): boolean {
  return a !== null && JSON.stringify(a) === JSON.stringify(b);
}

/** `.credentials.json`: the default on Windows and Linux, and Claude Code's fallback on macOS. */
export class FileCredentialBackend implements CredentialBackend {
  readonly description: string;

  constructor(private readonly file: string) {
    this.description = `file ${file}`;
  }

  async read(): Promise<CredentialsBlob | null> {
    const found = await readFileNoFollow(this.file);
    return found === undefined || found.text.trim() === '' ? null : parseCredentials(found.text, this.file);
  }

  async write(blob: CredentialsBlob): Promise<void> {
    await atomicWriteFile(this.file, JSON.stringify(blob), 0o600);
    if (!sameJson(await this.read(), blob)) {
      throw new SwitcherError('WRITE_NOT_VERIFIED', `Read-back of ${this.file} did not match what was written`);
    }
  }

  async remove(): Promise<void> {
    await fsp.rm(this.file, { force: true });
  }
}

// Exit codes of /usr/bin/security.
const SECURITY_ITEM_NOT_FOUND = 44;
const SECURITY_INTERACTION_NOT_ALLOWED = 36;
// `security -i` reads one command per line and rejects longer lines; Claude Code uses the same limit.
const SECURITY_STDIN_LINE_LIMIT = 4032;
const SAFE_KEYCHAIN_NAME = /^[A-Za-z0-9 ._-]+$/;

/** The macOS login keychain entry, accessed through /usr/bin/security exactly like Claude Code does. */
export class KeychainCredentialBackend implements CredentialBackend {
  readonly description: string;

  constructor(
    private readonly service: string,
    private readonly account: string,
    private readonly exec: Exec,
    private readonly log: (message: string) => void = () => undefined,
  ) {
    // Both values are interpolated into a `security -i` command line, so they must not contain quotes.
    if (!SAFE_KEYCHAIN_NAME.test(service) || !SAFE_KEYCHAIN_NAME.test(account)) {
      throw new SwitcherError('KEYCHAIN_FAILED', 'Unexpected characters in keychain service or account name');
    }
    this.description = `macOS keychain "${service}"`;
  }

  async read(): Promise<CredentialsBlob | null> {
    const result = await this.exec('security', ['find-generic-password', '-a', this.account, '-s', this.service, '-w'], {
      timeoutMs: 10_000,
    });
    if (result.code === 0) {
      return result.stdout.trim() === '' ? null : parseCredentials(result.stdout, this.description);
    }
    if (result.code === SECURITY_ITEM_NOT_FOUND) {
      return null;
    }
    throw this.failure('read', result.code, result.timedOut, result.error);
  }

  async write(blob: CredentialsBlob): Promise<void> {
    const hex = Buffer.from(JSON.stringify(blob), 'utf8').toString('hex');
    const line = `add-generic-password -U -a "${this.account}" -s "${this.service}" -X "${hex}"\n`;
    let result;
    if (line.length <= SECURITY_STDIN_LINE_LIMIT) {
      // Through stdin so the secret never appears in the process list.
      result = await this.exec('security', ['-i'], { input: line, timeoutMs: 10_000 });
    } else {
      // Same fallback Claude Code uses for oversized entries; briefly visible to `ps` for this user.
      this.log(`Keychain entry is ${hex.length / 2} bytes, too large for stdin; passing it as an argument`);
      result = await this.exec(
        'security',
        ['add-generic-password', '-U', '-a', this.account, '-s', this.service, '-X', hex],
        { timeoutMs: 10_000 },
      );
    }
    if (result.code !== 0) {
      throw this.failure('write', result.code, result.timedOut, result.error);
    }
    if (!sameJson(await this.read(), blob)) {
      throw new SwitcherError('WRITE_NOT_VERIFIED', `Read-back of ${this.description} did not match what was written`);
    }
  }

  async remove(): Promise<void> {
    const result = await this.exec('security', ['delete-generic-password', '-a', this.account, '-s', this.service], {
      timeoutMs: 10_000,
    });
    if (result.code !== 0 && result.code !== SECURITY_ITEM_NOT_FOUND) {
      throw this.failure('delete', result.code, result.timedOut, result.error);
    }
  }

  private failure(action: string, code: number | null, timedOut: boolean, error?: Error): SwitcherError {
    if (timedOut) {
      return new SwitcherError('KEYCHAIN_TIMEOUT', `Keychain ${action} timed out`);
    }
    if (code === SECURITY_INTERACTION_NOT_ALLOWED) {
      return new SwitcherError('KEYCHAIN_LOCKED', `Keychain ${action} refused: the keychain is locked or access was denied`);
    }
    return new SwitcherError('KEYCHAIN_FAILED', `Keychain ${action} failed (exit ${code ?? errorCode(error) ?? '?'})`, {
      cause: error,
    });
  }
}

/** macOS: the keychain first, then the plaintext file Claude Code falls back to when the keychain fails. */
export class MacCredentialBackend implements CredentialBackend {
  private location: 'keychain' | 'file' | undefined;

  constructor(
    private readonly keychain: KeychainCredentialBackend,
    private readonly file: FileCredentialBackend,
  ) {}

  get description(): string {
    return this.location === 'file' ? this.file.description : this.keychain.description;
  }

  async read(): Promise<CredentialsBlob | null> {
    const fromKeychain = await this.keychain.read();
    if (fromKeychain) {
      this.location = 'keychain';
      return fromKeychain;
    }
    const fromFile = await this.file.read();
    this.location = fromFile ? 'file' : undefined;
    return fromFile;
  }

  async write(blob: CredentialsBlob): Promise<void> {
    if (this.location === undefined) {
      await this.read();
    }
    // Write where Claude Code will look first, so it reads what we wrote.
    await (this.location === 'file' ? this.file.write(blob) : this.keychain.write(blob));
  }

  async remove(): Promise<void> {
    await this.keychain.remove();
    await this.file.remove();
  }
}

/** Claude Code is moving Windows logins into Credential Manager in an internal, chunked format. */
export function usesWindowsCredentialManager(host: HostInfo, globalConfig: JsonObject | null): boolean {
  if (host.platform !== 'win32') {
    return false;
  }
  if (host.env.CLAUDE_CODE_FORCE_WINDOWS_CREDMAN === '1') {
    return true;
  }
  const features = globalConfig?.cachedGrowthBookFeatures;
  return isObject(features) && features.tengu_windows_credman === true;
}

export function createCredentialBackend(
  paths: ClaudePaths,
  host: HostInfo,
  globalConfig: JsonObject | null,
  exec: Exec,
  log?: (message: string) => void,
): CredentialBackend {
  if (usesWindowsCredentialManager(host, globalConfig)) {
    throw new SwitcherError(
      'UNSUPPORTED_STORAGE',
      'This Claude Code keeps its login in Windows Credential Manager, which is not supported yet',
    );
  }
  const file = new FileCredentialBackend(paths.credentialsFile);
  if (host.platform === 'darwin') {
    return new MacCredentialBackend(new KeychainCredentialBackend(paths.keychainService, paths.keychainAccount, exec, log), file);
  }
  return file;
}
