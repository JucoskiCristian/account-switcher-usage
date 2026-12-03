export type ErrorCode =
  | 'NOT_LOGGED_IN'
  | 'NO_ACCOUNT_INFO'
  | 'ACCOUNT_NOT_FOUND'
  | 'IDENTITY_MISMATCH'
  | 'CHANGED_DURING_READ'
  | 'KEYCHAIN_LOCKED'
  | 'KEYCHAIN_TIMEOUT'
  | 'KEYCHAIN_FAILED'
  | 'WRITE_NOT_VERIFIED'
  | 'REFUSED_SYMLINK'
  | 'CONFIG_UNREADABLE'
  | 'CREDENTIALS_UNREADABLE'
  | 'UNSUPPORTED_STORAGE'
  | 'INVALID_CONFIG_DIR'
  | 'LOCK_TIMEOUT';

/**
 * An expected failure with a stable code the UI can translate.
 * Messages are for the log and must never contain tokens.
 */
export class SwitcherError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = 'SwitcherError';
  }
}

export function isSwitcherError(err: unknown, code?: ErrorCode): err is SwitcherError {
  return err instanceof SwitcherError && (code === undefined || err.code === code);
}

export function errorCode(err: unknown): string | undefined {
  return typeof err === 'object' && err !== null && 'code' in err ? String((err as { code: unknown }).code) : undefined;
}
