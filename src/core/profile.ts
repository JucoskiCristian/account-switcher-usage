import { isObject, type OAuthAccount, type OAuthTokens } from './types';

export interface ProfileIdentity {
  accountUuid: string;
  organizationUuid?: string;
  emailAddress?: string;
  displayName?: string;
  organizationName?: string;
  billingType?: string;
}

export type ProfileResult =
  | { kind: 'ok'; identity: ProfileIdentity }
  /** The server rejected the token (expired, revoked). */
  | { kind: 'rejected'; status: number }
  /** Offline, timed out, or an unexpected answer: says nothing about the token. */
  | { kind: 'unavailable'; reason: string };

export type ProfileFetcher = (accessToken: string) => Promise<ProfileResult>;

const PROFILE_URL = 'https://api.anthropic.com/api/oauth/profile';

/**
 * Asks Anthropic who a token belongs to: the same request Claude Code makes after login.
 * The token is sent only to api.anthropic.com, over HTTPS.
 */
export function createProfileFetcher(options: { timeoutMs?: number; fetchImpl?: typeof fetch } = {}): ProfileFetcher {
  const fetchImpl = options.fetchImpl ?? fetch;
  return async (accessToken) => {
    let response: Response;
    try {
      response = await fetchImpl(PROFILE_URL, {
        headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json', 'Cache-Control': 'no-cache' },
        signal: AbortSignal.timeout(options.timeoutMs ?? 8000),
        redirect: 'error',
      });
    } catch (err) {
      return { kind: 'unavailable', reason: err instanceof Error ? err.name : 'network error' };
    }
    if (response.status === 401 || response.status === 403) {
      return { kind: 'rejected', status: response.status };
    }
    if (!response.ok) {
      return { kind: 'unavailable', reason: `HTTP ${response.status}` };
    }
    const identity = parseProfile(await response.json().catch(() => undefined));
    return identity ? { kind: 'ok', identity } : { kind: 'unavailable', reason: 'unexpected response' };
  };
}

export function parseProfile(body: unknown): ProfileIdentity | undefined {
  if (!isObject(body) || !isObject(body.account) || typeof body.account.uuid !== 'string') {
    return undefined;
  }
  const org = isObject(body.organization) ? body.organization : {};
  return {
    accountUuid: body.account.uuid,
    organizationUuid: str(org.uuid),
    emailAddress: str(body.account.email),
    displayName: str(body.account.display_name),
    organizationName: str(org.name),
    billingType: str(org.billing_type),
  };
}

export function identityToAccount(identity: ProfileIdentity): OAuthAccount {
  const account: OAuthAccount = { accountUuid: identity.accountUuid };
  for (const key of ['organizationUuid', 'emailAddress', 'displayName', 'organizationName', 'billingType'] as const) {
    if (identity[key] !== undefined) {
      account[key] = identity[key];
    }
  }
  return account;
}

export type IdentityCheck = 'match' | 'mismatch' | 'unknown';

/** Same person in the same organization. A missing organization on either side is not a conflict. */
export function compareIdentity(
  identity: { accountUuid?: string; organizationUuid?: string },
  account: OAuthAccount,
): IdentityCheck {
  if (!identity.accountUuid) {
    return 'unknown';
  }
  if (identity.accountUuid !== account.accountUuid) {
    return 'mismatch';
  }
  if (identity.organizationUuid && account.organizationUuid && identity.organizationUuid !== account.organizationUuid) {
    return 'mismatch';
  }
  return 'match';
}

/** Identity recorded inside the token itself, when Claude Code stored it. No network needed. */
export function offlineIdentity(tokens: OAuthTokens): { accountUuid?: string; organizationUuid?: string } {
  const owner = tokens.tokenAccount;
  return isObject(owner) ? { accountUuid: str(owner.uuid), organizationUuid: str(owner.organizationUuid) } : {};
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}
