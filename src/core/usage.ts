import { accountId, isObject, type OAuthAccount } from './types';

export interface UsageWindow {
  /** Share of the limit already used, 0 to 100. */
  percent: number;
  /** When the window starts over, in milliseconds. Missing when no window is open. */
  resetsAt?: number;
}

export interface Usage {
  fiveHour?: UsageWindow;
  sevenDay?: UsageWindow;
  fetchedAt: number;
}

export type UsageLevel = 'normal' | 'warning' | 'critical';

const WARNING_PERCENT = 60;
const CRITICAL_PERCENT = 80;

export function usageLevel(percent: number): UsageLevel {
  return percent >= CRITICAL_PERCENT ? 'critical' : percent >= WARNING_PERCENT ? 'warning' : 'normal';
}

/** A bar made of text, for places that cannot draw one. Any use at all fills one block. */
export function usageBar(percent: number, blocks = 8): string {
  const filled = percent <= 0 ? 0 : Math.max(1, Math.min(blocks, Math.round((percent / 100) * blocks)));
  return '▰'.repeat(filled) + '▱'.repeat(blocks - filled);
}

/** A window whose reset time has passed is empty again, whatever was last read. */
export function windowNow(window: UsageWindow, now: number): UsageWindow & { renewed: boolean } {
  if (window.resetsAt !== undefined && window.resetsAt <= now) {
    return { percent: 0, renewed: true };
  }
  return { ...window, renewed: false };
}

/** Reads the usage document Claude Code gets from the server (and caches in its config). */
export function parseUsage(body: unknown, fetchedAt: number): Usage | undefined {
  if (!isObject(body)) {
    return undefined;
  }
  const limits = Array.isArray(body.limits) ? body.limits : [];
  const limit = (kind: string) => parseWindow(limits.find((l) => isObject(l) && l.kind === kind), 'percent');
  const fiveHour = parseWindow(body.five_hour, 'utilization') ?? limit('session');
  const sevenDay = parseWindow(body.seven_day, 'utilization') ?? limit('weekly_all');
  return fiveHour || sevenDay ? { fiveHour, sevenDay, fetchedAt } : undefined;
}

function parseWindow(value: unknown, percentKey: string): UsageWindow | undefined {
  if (!isObject(value)) {
    return undefined;
  }
  const percent = value[percentKey];
  if (typeof percent !== 'number' || !Number.isFinite(percent)) {
    return undefined;
  }
  const reset = typeof value.resets_at === 'string' ? Date.parse(value.resets_at) : NaN;
  return {
    percent: Math.round(Math.min(100, Math.max(0, percent))),
    // The server's reset time wobbles by about a second between answers.
    resetsAt: Number.isFinite(reset) ? Math.round(reset / 60_000) * 60_000 : undefined,
  };
}

/**
 * The usage Claude Code last saw, kept in its global config, and which of `accounts` it is for.
 * The cache names a person but not an organization, so it is ignored when two accounts share the person.
 */
export function readCachedUsage(
  config: unknown,
  accounts: readonly OAuthAccount[],
  now: number,
): { id: string; usage: Usage } | undefined {
  const cached = isObject(config) ? config.cachedUsageUtilization : undefined;
  if (!isObject(cached) || typeof cached.accountUuid !== 'string' || typeof cached.fetchedAtMs !== 'number') {
    return undefined;
  }
  const ids = new Set(accounts.filter((a) => a.accountUuid === cached.accountUuid).map(accountId));
  const [id] = ids;
  if (id === undefined || ids.size !== 1) {
    return undefined;
  }
  const usage = parseUsage(cached.utilization, Math.min(cached.fetchedAtMs, now));
  return usage && { id, usage };
}

export type UsageResult =
  | { kind: 'ok'; usage: Usage }
  | { kind: 'rejected'; status: number }
  | { kind: 'limited'; retryAfterMs?: number }
  | { kind: 'unavailable'; reason: string };

export type UsageFetcher = (accessToken: string) => Promise<UsageResult>;

const USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';

/** Asks Anthropic how much of its limits an account has used: the request behind Claude Code's `/usage`. */
export function createUsageFetcher(
  options: { timeoutMs?: number; fetchImpl?: typeof fetch; now?: () => number } = {},
): UsageFetcher {
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? Date.now;
  return async (accessToken) => {
    let response: Response;
    try {
      response = await fetchImpl(USAGE_URL, {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'anthropic-beta': 'oauth-2025-04-20',
          'Content-Type': 'application/json',
          'Cache-Control': 'no-cache',
        },
        signal: AbortSignal.timeout(options.timeoutMs ?? 8000),
        redirect: 'error',
      });
    } catch (err) {
      return { kind: 'unavailable', reason: err instanceof Error ? err.name : 'network error' };
    }
    if (response.status === 401 || response.status === 403) {
      return { kind: 'rejected', status: response.status };
    }
    if (response.status === 429) {
      const seconds = Number(response.headers.get('retry-after'));
      return { kind: 'limited', retryAfterMs: seconds > 0 ? seconds * 1000 : undefined };
    }
    if (!response.ok) {
      return { kind: 'unavailable', reason: `HTTP ${response.status}` };
    }
    const usage = parseUsage(await response.json().catch(() => undefined), now());
    return usage ? { kind: 'ok', usage } : { kind: 'unavailable', reason: 'unexpected response' };
  };
}

/** Why the usage shown could not be brought up to date. */
export type UsageProblem = 'expired' | 'limited' | 'unavailable';

export interface UsageEntry {
  usage?: Usage;
  problem?: UsageProblem;
  loading?: boolean;
}

export interface UsageStorage {
  get(): Record<string, Usage>;
  set(all: Record<string, Usage>): void;
}

const MIN_INTERVAL_MS = 5 * 60_000;

/** The last usage seen for each account, and the rules for asking the server again. */
export class UsageTracker {
  private readonly all: Record<string, Usage>;
  private readonly problems = new Map<string, UsageProblem>();
  private readonly nextAllowed = new Map<string, number>();
  private readonly running = new Map<string, Promise<void>>();

  constructor(
    private readonly storage: UsageStorage,
    private readonly now: () => number = Date.now,
  ) {
    this.all = { ...storage.get() };
  }

  entry(id: string): UsageEntry {
    return { usage: this.all[id], problem: this.problems.get(id), loading: this.running.has(id) };
  }

  /** Keeps a reading unless a newer one is already known. */
  record(id: string, usage: Usage): void {
    const known = this.all[id];
    if (known && known.fetchedAt >= usage.fetchedAt) {
      return;
    }
    this.all[id] = usage;
    this.problems.delete(id);
    this.storage.set({ ...this.all });
  }

  forget(id: string): void {
    this.problems.delete(id);
    this.nextAllowed.delete(id);
    if (id in this.all) {
      delete this.all[id];
      this.storage.set({ ...this.all });
    }
  }

  /** Lets the next refresh through, after the account's login changed. Server back-off still applies. */
  loginChanged(id: string): void {
    if (this.problems.get(id) === 'expired') {
      this.problems.delete(id);
      this.nextAllowed.delete(id);
    }
  }

  /** True when asking the server now is worth it and allowed. */
  due(id: string): boolean {
    const now = this.now();
    const usage = this.all[id];
    return now >= (this.nextAllowed.get(id) ?? 0) && (!usage || now - usage.fetchedAt >= MIN_INTERVAL_MS);
  }

  /** Asks the server about one account, at most once per interval. Never renews a token. */
  async refresh(id: string, token: () => Promise<AccessToken | undefined>, fetchUsage: UsageFetcher): Promise<void> {
    const running = this.running.get(id);
    if (running) {
      return running;
    }
    if (!this.due(id)) {
      return;
    }
    const task = this.fetchInto(id, token, fetchUsage).finally(() => this.running.delete(id));
    this.running.set(id, task);
    return task;
  }

  private async fetchInto(id: string, token: () => Promise<AccessToken | undefined>, fetchUsage: UsageFetcher): Promise<void> {
    this.nextAllowed.set(id, this.now() + MIN_INTERVAL_MS);
    let access: AccessToken | undefined;
    try {
      access = await token();
    } catch (err) {
      // Nothing was asked, so trying again soon is fine.
      this.nextAllowed.delete(id);
      throw err;
    }
    if (!access || (access.expiresAt !== undefined && access.expiresAt <= this.now())) {
      this.problems.set(id, 'expired');
      return;
    }
    const result = await fetchUsage(access.accessToken);
    switch (result.kind) {
      case 'ok':
        this.problems.delete(id);
        this.record(id, result.usage);
        break;
      case 'rejected':
        this.problems.set(id, 'expired');
        break;
      case 'limited':
        this.problems.set(id, 'limited');
        this.nextAllowed.set(id, this.now() + Math.max(MIN_INTERVAL_MS, result.retryAfterMs ?? 0));
        break;
      case 'unavailable':
        this.problems.set(id, 'unavailable');
        break;
    }
  }
}

export interface AccessToken {
  accessToken: string;
  expiresAt?: number;
}
