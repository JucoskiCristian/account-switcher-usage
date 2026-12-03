import { createHash } from 'node:crypto';

export type JsonObject = { [key: string]: unknown };

/** The `claudeAiOauth` entry Claude Code keeps in its credentials store. */
export interface OAuthTokens extends JsonObject {
  accessToken: string;
  refreshToken?: string;
  expiresAt?: number;
  subscriptionType?: string | null;
  /** Present on some Claude Code versions: who the token was issued to. */
  tokenAccount?: { uuid?: string; emailAddress?: string; organizationUuid?: string };
}

/** The whole JSON document in the credentials store (keychain item or `.credentials.json`). */
export interface CredentialsBlob extends JsonObject {
  claudeAiOauth?: OAuthTokens;
}

/** The `oauthAccount` entry of Claude Code's global config (`~/.claude.json`). */
export interface OAuthAccount extends JsonObject {
  accountUuid: string;
  emailAddress?: string;
  organizationUuid?: string;
  organizationName?: string;
  displayName?: string;
  billingType?: string;
}

/**
 * Keys of the credentials blob that belong to one account. Everything else in the blob
 * (MCP server OAuth tokens, for example) is shared and left alone when switching.
 */
export const ACCOUNT_SCOPED_CREDENTIAL_KEYS = ['claudeAiOauth', 'organizationUuid'] as const;

export type AccountCredentials = { claudeAiOauth: OAuthTokens } & JsonObject;

export interface SavedAccount {
  version: 1;
  id: string;
  label?: string;
  account: OAuthAccount;
  credentials: AccountCredentials;
  savedAt: number;
  updatedAt: number;
}

export function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isOAuthTokens(value: unknown): value is OAuthTokens {
  return isObject(value) && typeof value.accessToken === 'string' && value.accessToken.length > 0;
}

export function isOAuthAccount(value: unknown): value is OAuthAccount {
  return isObject(value) && typeof value.accountUuid === 'string' && value.accountUuid.length > 0;
}

/** One person can belong to several organizations, each with its own login. */
export function accountId(account: Pick<OAuthAccount, 'accountUuid' | 'organizationUuid'>): string {
  return `${account.accountUuid}:${account.organizationUuid ?? 'none'}`;
}

export function accountName(account: OAuthAccount | undefined, label?: string): string {
  return label || account?.emailAddress || account?.displayName || account?.accountUuid || '?';
}

export function pickAccountCredentials(blob: CredentialsBlob | null | undefined): AccountCredentials | null {
  if (!blob || !isOAuthTokens(blob.claudeAiOauth)) {
    return null;
  }
  const picked: JsonObject = {};
  for (const key of ACCOUNT_SCOPED_CREDENTIAL_KEYS) {
    if (blob[key] !== undefined) {
      picked[key] = blob[key];
    }
  }
  return picked as AccountCredentials;
}

/** Returns a copy of `blob` with the account-scoped keys replaced by `credentials`. */
export function applyAccountCredentials(blob: CredentialsBlob | null, credentials: AccountCredentials): CredentialsBlob {
  const next: JsonObject = { ...(blob ?? {}) };
  for (const key of ACCOUNT_SCOPED_CREDENTIAL_KEYS) {
    if (credentials[key] === undefined) {
      delete next[key];
    } else {
      next[key] = credentials[key];
    }
  }
  return next as CredentialsBlob;
}

/** Fingerprint of a login, safe to keep in memory or compare; never persisted. */
export function tokenFingerprint(credentials: AccountCredentials | null | undefined): string | undefined {
  const tokens = credentials?.claudeAiOauth;
  if (!tokens) {
    return undefined;
  }
  return createHash('sha256')
    .update(tokens.accessToken)
    .update('\0')
    .update(tokens.refreshToken ?? '')
    .update('\0')
    .update(String(credentials.organizationUuid ?? ''))
    .digest('hex');
}

export function sameLogin(a: AccountCredentials | null | undefined, b: AccountCredentials | null | undefined): boolean {
  const fa = tokenFingerprint(a);
  return fa !== undefined && fa === tokenFingerprint(b);
}

/** Two logins are the same token family if they share an access or refresh token. */
export function sharesToken(a: AccountCredentials | null | undefined, b: AccountCredentials | null | undefined): boolean {
  const ta = a?.claudeAiOauth;
  const tb = b?.claudeAiOauth;
  if (!ta || !tb) {
    return false;
  }
  return ta.accessToken === tb.accessToken || (!!ta.refreshToken && ta.refreshToken === tb.refreshToken);
}
