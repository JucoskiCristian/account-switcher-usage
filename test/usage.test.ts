import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { accountId, type OAuthAccount } from '../src/core/types';
import {
  createUsageFetcher, parseUsage, readCachedUsage, usageBar, usageLevel, UsageTracker, windowNow,
  type Usage, type UsageResult,
} from '../src/core/usage';
import { ALICE, BOB, login, setup } from './helpers';

const BODY = {
  five_hour: { utilization: 25, resets_at: '2026-12-03T21:30:00.246509+00:00' },
  seven_day: { utilization: 4, resets_at: '2026-12-10T15:00:00.246554+00:00' },
};
const RESET = Date.parse('2026-12-03T21:30:00Z');

describe('parseUsage', () => {
  it('reads both windows and rounds the reset time to the minute', () => {
    const usage = parseUsage(BODY, 7);
    assert.deepEqual(usage, {
      fiveHour: { percent: 25, resetsAt: RESET },
      sevenDay: { percent: 4, resetsAt: Date.parse('2026-12-10T15:00:00Z') },
      fetchedAt: 7,
    });
  });

  it('falls back to the limits list', () => {
    const usage = parseUsage({ limits: [{ kind: 'session', percent: 12, resets_at: null }, { kind: 'weekly_all', percent: 63 }] }, 1);
    assert.equal(usage?.fiveHour?.percent, 12);
    assert.equal(usage?.fiveHour?.resetsAt, undefined);
    assert.equal(usage?.sevenDay?.percent, 63);
  });

  it('keeps percentages within 0 and 100 and rejects anything unexpected', () => {
    assert.equal(parseUsage({ five_hour: { utilization: 130 } }, 1)?.fiveHour?.percent, 100);
    for (const bad of [null, 'x', [], {}, { five_hour: null }, { five_hour: { utilization: '25' } }, { limits: [null, 3] }]) {
      assert.equal(parseUsage(bad, 1), undefined);
    }
  });
});

describe('readCachedUsage', () => {
  const cache = (accountUuid: string, fetchedAtMs: unknown = 50) => ({ cachedUsageUtilization: { accountUuid, fetchedAtMs, utilization: BODY } });

  it('matches the cache to its account', () => {
    const found = readCachedUsage(cache('bob'), [ALICE, BOB], 100);
    assert.equal(found?.id, accountId(BOB));
    assert.equal(found?.usage.fetchedAt, 50);
  });

  it('ignores it for unknown accounts and for one person in two organizations', () => {
    const other: OAuthAccount = { ...BOB, organizationUuid: 'org-z' };
    assert.equal(readCachedUsage(cache('carol'), [ALICE, BOB], 100), undefined);
    assert.equal(readCachedUsage(cache('bob'), [BOB, other], 100), undefined);
    assert.equal(readCachedUsage(cache('bob'), [BOB, { ...BOB }], 100)?.id, accountId(BOB));
  });

  it('survives missing or malformed caches and clocks in the future', () => {
    for (const bad of [null, {}, { cachedUsageUtilization: 1 }, cache('bob', 'x'), { cachedUsageUtilization: { accountUuid: 'bob', fetchedAtMs: 1, utilization: null } }]) {
      assert.equal(readCachedUsage(bad, [BOB], 100), undefined);
    }
    assert.equal(readCachedUsage(cache('bob', 900), [BOB], 100)?.usage.fetchedAt, 100);
  });
});

describe('usage display', () => {
  it('turns yellow at 60 and red at 80', () => {
    assert.deepEqual([0, 59, 60, 79, 80, 100].map(usageLevel), ['normal', 'normal', 'warning', 'warning', 'critical', 'critical']);
  });

  it('draws a bar of fixed length', () => {
    assert.equal(usageBar(0), '▱▱▱▱▱▱▱▱');
    assert.equal(usageBar(4), '▰▱▱▱▱▱▱▱');
    assert.equal(usageBar(26), '▰▰▱▱▱▱▱▱');
    assert.equal(usageBar(100), '▰▰▰▰▰▰▰▰');
  });

  it('treats a window past its reset as empty', () => {
    assert.deepEqual(windowNow({ percent: 90, resetsAt: 10 }, 10), { percent: 0, renewed: true });
    assert.deepEqual(windowNow({ percent: 90, resetsAt: 10 }, 9), { percent: 90, resetsAt: 10, renewed: false });
    assert.equal(windowNow({ percent: 90 }, 9).percent, 90);
  });
});

describe('createUsageFetcher', () => {
  const fetcher = (response: () => Response) => {
    const calls: { url: string; init: RequestInit }[] = [];
    const fetchImpl = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return response();
    }) as unknown as typeof fetch;
    return { calls, run: createUsageFetcher({ fetchImpl, now: () => 9 }) };
  };

  it('sends the token only to Anthropic and refuses redirects', async () => {
    const f = fetcher(() => Response.json(BODY));
    const result = await f.run('secret');
    assert.equal(result.kind === 'ok' && result.usage.fiveHour?.percent, 25);
    assert.equal(f.calls[0].url, 'https://api.anthropic.com/api/oauth/usage');
    assert.equal(f.calls[0].init.redirect, 'error');
    assert.equal((f.calls[0].init.headers as Record<string, string>).Authorization, 'Bearer secret');
  });

  it('reports rejections, rate limits and odd answers', async () => {
    assert.deepEqual(await fetcher(() => new Response('', { status: 401 })).run('t'), { kind: 'rejected', status: 401 });
    assert.deepEqual(await fetcher(() => new Response('', { status: 429, headers: { 'retry-after': '90' } })).run('t'), { kind: 'limited', retryAfterMs: 90_000 });
    assert.deepEqual(await fetcher(() => new Response('', { status: 429 })).run('t'), { kind: 'limited', retryAfterMs: undefined });
    assert.equal((await fetcher(() => new Response('', { status: 500 })).run('t')).kind, 'unavailable');
    assert.equal((await fetcher(() => new Response('<html>')).run('t')).kind, 'unavailable');
    assert.equal((await fetcher(() => { throw new TypeError('offline'); }).run('t')).kind, 'unavailable');
  });
});

describe('UsageTracker', () => {
  const make = (result: UsageResult | (() => UsageResult)) => {
    let clock = 1_000_000;
    let stored: Record<string, Usage> = {};
    let calls = 0;
    const tracker = new UsageTracker({ get: () => stored, set: (all) => { stored = all; } }, () => clock);
    return {
      tracker,
      stored: () => stored,
      calls: () => calls,
      advance: (ms: number) => { clock += ms; },
      refresh: (expiresAt?: number) =>
        tracker.refresh('a', async () => ({ accessToken: 't', expiresAt }), async () => { calls++; return typeof result === 'function' ? result() : result; }),
    };
  };
  const usage = (fetchedAt: number): Usage => ({ fiveHour: { percent: 10 }, fetchedAt });

  it('keeps the newest reading and stores it', () => {
    const t = make({ kind: 'unavailable', reason: '' });
    t.tracker.record('a', usage(5));
    t.tracker.record('a', usage(3));
    assert.equal(t.stored().a.fetchedAt, 5);
    t.tracker.forget('a');
    assert.deepEqual(t.stored(), {});
  });

  it('asks once per five minutes, and once when called twice at the same time', async () => {
    const t = make({ kind: 'ok', usage: usage(1_000_000) });
    await Promise.all([t.refresh(), t.refresh()]);
    await t.refresh();
    assert.equal(t.calls(), 1);
    t.advance(5 * 60_000);
    await t.refresh();
    assert.equal(t.calls(), 2);
  });

  it('never sends an expired token and keeps the last reading', async () => {
    const t = make({ kind: 'ok', usage: usage(1_000_000) });
    t.tracker.record('a', usage(5));
    await t.refresh(999_999);
    assert.equal(t.calls(), 0);
    assert.deepEqual(t.tracker.entry('a'), { usage: usage(5), problem: 'expired', loading: false });
    t.tracker.loginChanged('a');
    await t.refresh();
    assert.equal(t.calls(), 1);
    assert.equal(t.tracker.entry('a').problem, undefined);
  });

  it('waits as long as the server asks', async () => {
    const t = make({ kind: 'limited', retryAfterMs: 20 * 60_000 });
    await t.refresh();
    assert.equal(t.tracker.entry('a').problem, 'limited');
    t.tracker.loginChanged('a');
    t.advance(19 * 60_000);
    await t.refresh();
    assert.equal(t.calls(), 1);
    t.advance(60_000);
    await t.refresh();
    assert.equal(t.calls(), 2);
  });

  it('reports a rejected token and an unreachable server', async () => {
    const rejected = make({ kind: 'rejected', status: 401 });
    await rejected.refresh();
    assert.equal(rejected.tracker.entry('a').problem, 'expired');
    const offline = make({ kind: 'unavailable', reason: 'offline' });
    await offline.refresh();
    assert.equal(offline.tracker.entry('a').problem, 'unavailable');
  });
});

describe('accessToken', () => {
  it('uses the live token for the active account and the saved one for others', async () => {
    const t = setup({ blob: login('alice'), account: ALICE });
    await t.switcher.saveCurrent();
    t.backend.blob = login('bob');
    t.config.set(BOB);
    await t.switcher.saveCurrent();
    t.backend.blob = login('bob', 2);
    assert.equal((await t.switcher.accessToken(accountId(BOB)))?.accessToken, 'bob-access-2');
    assert.equal((await t.switcher.accessToken(accountId(ALICE)))?.accessToken, 'alice-access-1');
    assert.equal(await t.switcher.accessToken('nobody:none'), undefined);
    assert.equal(t.backend.writes, 0);
  });

  it('never hands out another account\'s live token when the config is out of step', async () => {
    const t = setup({ blob: login('alice'), account: ALICE });
    await t.switcher.saveCurrent();
    t.config.set(BOB);
    assert.equal(await t.switcher.accessToken(accountId(BOB)), undefined);
    assert.equal((await t.switcher.accessToken(accountId(ALICE)))?.accessToken, 'alice-access-1');
  });
});
