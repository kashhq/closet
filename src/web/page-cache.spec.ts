import { describe, expect, it } from 'vitest';
import {
  backoffAfter,
  bypassesWorker,
  CACHED_AT_HEADER,
  cachedAt,
  CACHED_AT_TIMING_NAME,
  conditionalVerdict,
  confirmedHeaders,
  confirmsCopy,
  endedSession,
  forbidsStorage,
  isBackingOff,
  isRenderedPage,
  navigationPostAnswer,
  nextRefreshBackoff,
  PAGE_ACCOUNT_HEADER,
  pageAccount,
  parseRefreshBackoff,
  pastStaleCopy,
  parseRefreshedRecord,
  planRefresh,
  type RefreshBackoff,
  refreshDue,
  refreshedRecord,
  refetchInTurn,
  type RefetchStep,
  expiredSignInUrl,
  refetchVerdict,
  renderedAccount,
  revalidationOutcome,
  revalidationTag,
  sentToLogin,
  servesStaleWhileRevalidate,
  SESSION_ENDED_HEADER,
  SESSION_EXPIRED_HEADER,
  stampedServerTiming,
  walkRecord,
} from './page-cache';
import { PROFILE_PATH } from './auth/urls';

const ORIGIN = 'https://closet.test';

describe('bypassesWorker', () => {
  it.each([
    '/mcp',
    '/mcp/',
    '/mcp/anything',
    '/api',
    '/api/v1/me',
    '/api/v1/auth/token',
    '/API/v1/me',
    '/wardrobe/export.csv',
    '/wardrobe/export.json',
    '/oauth/authorize?client_id=https%3A%2F%2Fclaude.ai%2Fx&state=s',
    '/oauth/token',
  ])('leaves %s alone', (path) => {
    expect(bypassesWorker(new URL(`${ORIGIN}${path}`))).toBe(true);
  });

  it.each([
    '/wardrobe',
    '/wardrobe/export',
    '/mcpx',
    '/apix',
    '/oauthx',
    '/auth/tokens',
    '/',
  ])('handles %s as the app', (path) => {
    expect(bypassesWorker(new URL(`${ORIGIN}${path}`))).toBe(false);
  });
});

describe('navigationPostAnswer', () => {
  const nav = (method: string, path: string, mode = 'navigate') => ({
    method,
    mode,
    url: `${ORIGIN}${path}`,
  });

  // The worker never sends a navigation post to the server (#542): every
  // one is stopped before any route, and the only one it answers itself is
  // the share target, on the device (receiveShare fetches nothing:
  // share-target.spec.ts). Everything else is the browser's own post.
  it('answers only the share target itself', () => {
    expect(
      navigationPostAnswer(nav('POST', '/inspiration/share'), ORIGIN),
    ).toBe('share-target');
  });

  it.each([
    ['POST', '/auth/login'],
    ['POST', '/auth/logout'],
    ['POST', '/inspiration'],
    ['POST', '/inspiration/share/confirm'],
    ['POST', '/inspiration/share/'],
    ['PUT', '/inspiration/share'],
    ['DELETE', '/inspiration/share'],
    ['PATCH', '/wardrobe/1'],
  ])('leaves a %s navigation to %s to the browser', (method, path) => {
    expect(navigationPostAnswer(nav(method, path), ORIGIN)).toBe('browser');
  });

  it('leaves a share-target navigation to another origin to the browser', () => {
    expect(
      navigationPostAnswer(
        {
          method: 'POST',
          mode: 'navigate',
          url: 'https://evil.example/inspiration/share',
        },
        ORIGIN,
      ),
    ).toBe('browser');
  });

  it('leaves the worker a GET navigation (its page routes)', () => {
    expect(navigationPostAnswer(nav('GET', '/inspiration/share'), ORIGIN)).toBe(
      undefined,
    );
  });

  it.each(['cors', 'same-origin', 'no-cors'])(
    'leaves the worker a %s POST (only our own pages’ fetches reach it)',
    (mode) => {
      expect(
        navigationPostAnswer(nav('POST', '/inspiration/share', mode), ORIGIN),
      ).toBe(undefined);
    },
  );
});

describe('servesStaleWhileRevalidate', () => {
  it.each(['/wardrobe', '/styling', '/outfits', '/calendar'])(
    'opens the tab root %s from the cache',
    (path) => {
      expect(
        servesStaleWhileRevalidate(
          { mode: 'navigate', url: `${ORIGIN}${path}` },
          ORIGIN,
        ),
      ).toBe(true);
    },
  );

  it('leaves htmx requests to the network (they follow the user’s writes)', () => {
    expect(
      servesStaleWhileRevalidate(
        { mode: 'cors', url: `${ORIGIN}/wardrobe` },
        ORIGIN,
      ),
    ).toBe(false);
  });

  it.each([
    '/wardrobe?category=tops',
    '/calendar?week=2026-09-20',
    '/wardrobe/12',
    '/styling?with=12',
    '/',
    '/auth/login',
  ])('leaves %s to the network', (path) => {
    expect(
      servesStaleWhileRevalidate(
        { mode: 'navigate', url: `${ORIGIN}${path}` },
        ORIGIN,
      ),
    ).toBe(false);
  });

  it('opens Today (/), a dock tab, network first: all of it is the day’s (#15)', () => {
    expect(
      servesStaleWhileRevalidate(
        { mode: 'navigate', url: `${ORIGIN}/` },
        ORIGIN,
      ),
    ).toBe(false);
  });

  // Signing in or registering lands on Profile (routes.tsx). A landing the
  // worker answered from its cache could show the previous account's copy;
  // fetched first, its answer for the new account claims the cache, which
  // drops the old one before anything is stored (claimPageCache).
  it('fetches Profile, no tab root, from the server', () => {
    expect(
      servesStaleWhileRevalidate(
        { mode: 'navigate', url: `${ORIGIN}${PROFILE_PATH}` },
        ORIGIN,
      ),
    ).toBe(false);
  });

  it('never serves another origin', () => {
    expect(
      servesStaleWhileRevalidate(
        { mode: 'navigate', url: 'https://elsewhere.test/wardrobe' },
        ORIGIN,
      ),
    ).toBe(false);
  });
});

describe('cachedAt and pageAccount', () => {
  it('read the stamp and the account', () => {
    const headers = new Headers({
      [CACHED_AT_HEADER]: '1727300000000',
      [PAGE_ACCOUNT_HEADER]: '7',
    });
    expect(cachedAt(headers)).toBe(1727300000000);
    expect(pageAccount(headers)).toBe('7');
  });

  it('treat a missing or broken stamp as never cached, and no account as signed out', () => {
    expect(cachedAt(new Headers())).toBe(0);
    expect(cachedAt(new Headers({ [CACHED_AT_HEADER]: 'soon' }))).toBe(0);
    expect(pageAccount(new Headers())).toBe('');
  });
});

// A copy confirmed by a 304 is stored again with a new stamp (#708):
// freshness.js reads the first `cache` entry, so there must be one.
describe('stampedServerTiming', () => {
  it('keeps the server’s entries and leaves exactly one stamp, the new one', () => {
    const served = 'route;desc="/wardrobe/:id", db;dur=4.1';
    const first = stampedServerTiming(served, '100');
    const again = stampedServerTiming(first, '200');
    expect(again).toBe(`${served}, ${CACHED_AT_TIMING_NAME};desc="200"`);
    expect(again.match(/(^|, )cache;/g)).toHaveLength(1);
    expect(stampedServerTiming(null, '5')).toBe('cache;desc="5"');
  });
});

describe('the conditional refetch', () => {
  const page = (account: string, etag = 'W/"a"', status = 200) => ({
    status,
    headers: new Headers({ [PAGE_ACCOUNT_HEADER]: account, ETag: etag }),
  });

  it('sends the tag of a copy the cache’s owner holds, never another account’s', () => {
    expect(revalidationTag(page('7'), '7')).toBe('W/"a"');
    // After a switch to account 8, account 7's copy is no validator.
    expect(revalidationTag(page('7'), '8')).toBeUndefined();
    expect(revalidationTag(page('7'), undefined)).toBeUndefined();
    expect(revalidationTag(undefined, '7')).toBeUndefined();
    const untagged = {
      status: 200,
      headers: new Headers({ [PAGE_ACCOUNT_HEADER]: '7' }),
    };
    expect(revalidationTag(untagged, '7')).toBeUndefined();
  });

  it('re-stamps only a copy a 304 confirms for the account owning the cache', () => {
    const copy = page('7');
    expect(confirmsCopy(page('7', 'W/"a"', 304), copy, '7')).toBe(true);
    expect(confirmsCopy(page('7', 'W/"a"', 200), copy, '7')).toBe(false);
    expect(confirmsCopy(page('7', 'W/"b"', 304), copy, '7')).toBe(false);
    expect(confirmsCopy(page('8', 'W/"a"', 304), copy, '7')).toBe(false);
    // The cache changed hands while the 304 was in flight.
    expect(confirmsCopy(page('7', 'W/"a"', 304), copy, '8')).toBe(false);
    expect(confirmsCopy(page('7', 'W/"a"', 304), copy, undefined)).toBe(false);
  });

  it('asks again unconditionally after a 304 it may not keep, never passing it on', () => {
    const copy = page('7');
    expect(conditionalVerdict(page('7', 'W/"a"', 304), copy, '7')).toBe(
      'confirmed',
    );
    expect(conditionalVerdict(page('7', 'W/"b"', 200), copy, '7')).toBe(
      'answer',
    );
    expect(conditionalVerdict(page('7', 'W/"a"', 503), copy, '7')).toBe(
      'answer',
    );
    // The cache changed hands while the 304 was in flight (#991).
    expect(conditionalVerdict(page('7', 'W/"a"', 304), copy, '8')).toBe(
      'unconditional',
    );
    expect(conditionalVerdict(page('7', 'W/"b"', 304), copy, '7')).toBe(
      'unconditional',
    );
  });
});

describe('confirmedHeaders', () => {
  it('takes the 304’s headers and keeps the body’s own', () => {
    const stored = new Headers({
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Encoding': 'br',
      'Cache-Control': 'private, no-cache',
      'X-Asset-Version': 'old1234',
      'X-Page-Account': '7',
      ETag: 'W/"a"',
    });
    const updated = confirmedHeaders(
      stored,
      new Headers({
        'Cache-Control': 'no-store',
        'X-Asset-Version': 'new5678',
        'X-Page-Account': '7',
        ETag: 'W/"a"',
        'Content-Length': '0',
      }),
    );
    expect(updated.get('X-Asset-Version')).toBe('new5678');
    expect(updated.get('Content-Type')).toBe('text/html; charset=utf-8');
    expect(updated.get('Content-Encoding')).toBe('br');
    expect(updated.get('Content-Length')).toBeNull();
    // A route moved to no-store: its copy goes rather than being kept.
    expect(forbidsStorage(updated)).toBe(true);
    expect(stored.get('Cache-Control')).toBe('private, no-cache');
  });
});

describe('isRenderedPage', () => {
  it.each(['text/html; charset=utf-8', 'text/html', 'Text/HTML ; charset=x'])(
    'is a page answered as %s',
    (type) => {
      expect(isRenderedPage(new Headers({ 'Content-Type': type }))).toBe(true);
    },
  );

  it.each(['image/webp', 'image/jpeg', 'text/csv', 'application/json'])(
    'is not an answer of %s (an image or a download opened as a document)',
    (type) => {
      expect(isRenderedPage(new Headers({ 'Content-Type': type }))).toBe(false);
    },
  );

  it('is not an answer without a type', () => {
    expect(isRenderedPage(new Headers())).toBe(false);
  });
});

// The server's busy page (#643) is HTML rendered signed out: read as an
// account, it would drop the session caches before their copy answers.
describe('renderedAccount', () => {
  const html = (account?: string) =>
    new Headers({
      'Content-Type': 'text/html; charset=utf-8',
      ...(account && { [PAGE_ACCOUNT_HEADER]: account }),
    });

  it('reads the account of a rendered page, signed out included', () => {
    expect(renderedAccount({ status: 200, headers: html('7') })).toBe('7');
    expect(renderedAccount({ status: 200, headers: html() })).toBe('');
  });

  it.each([503, 502, 500, 404])(
    'reads none from a %i, signed-out HTML though it is',
    (status) => {
      expect(renderedAccount({ status, headers: html() })).toBeUndefined();
    },
  );

  it('reads none from an answer that is no page', () => {
    expect(
      renderedAccount({
        status: 200,
        headers: new Headers({ 'Content-Type': 'image/webp' }),
      }),
    ).toBeUndefined();
  });
});

// The sign-in pages are no-store (their returnTo can carry an invite token,
// #661): the worker's pageStore claims the cache from them but never stores
// them under a page key.
describe('forbidsStorage', () => {
  it.each(['no-store', 'private, no-store', 'No-Store , max-age=0'])(
    'refuses an answer of %s',
    (value) => {
      expect(forbidsStorage(new Headers({ 'Cache-Control': value }))).toBe(
        true,
      );
    },
  );

  it.each(['private, no-cache', 'no-cache', 'public, max-age=60'])(
    'stores an answer of %s',
    (value) => {
      expect(forbidsStorage(new Headers({ 'Cache-Control': value }))).toBe(
        false,
      );
    },
  );

  it('stores an answer without the header', () => {
    expect(forbidsStorage(new Headers())).toBe(false);
  });
});

describe('sentToLogin', () => {
  const signedOut = new Headers();

  it('is a page request redirected to the login page, rendered for nobody', () => {
    expect(
      sentToLogin({
        redirected: true,
        url: `${ORIGIN}/auth/login`,
        headers: signedOut,
      }),
    ).toBe(true);
  });

  it('is one still when the login page carries a returnTo (#661)', () => {
    expect(
      sentToLogin({
        redirected: true,
        url: `${ORIGIN}/auth/login?returnTo=%2Fcalendar`,
        headers: signedOut,
      }),
    ).toBe(true);
  });

  it.each([
    ['not redirected (the login page opened itself)', false, '/auth/login'],
    [
      'redirected elsewhere (an archive landing on the grid)',
      true,
      '/wardrobe',
    ],
    ['redirected to a page under the login path', true, '/auth/login/x'],
  ])('is not a page %s', (_label, redirected, path) => {
    expect(
      sentToLogin({ redirected, url: `${ORIGIN}${path}`, headers: signedOut }),
    ).toBe(false);
  });

  it('is not a redirect to a login page rendered for a signed-in account (a closed registration)', () => {
    expect(
      sentToLogin({
        redirected: true,
        url: `${ORIGIN}/auth/login`,
        headers: new Headers({ [PAGE_ACCOUNT_HEADER]: '7' }),
      }),
    ).toBe(false);
  });
});

describe('endedSession', () => {
  it('is an answer that says the session ended (endSession)', () => {
    expect(endedSession(new Headers({ [SESSION_ENDED_HEADER]: '1' }))).toBe(
      true,
    );
  });

  it('is not an answer without it (a plain refusal)', () => {
    expect(endedSession(new Headers())).toBe(false);
  });
});

describe('revalidationOutcome', () => {
  const cached = { account: '7', body: '<html>a</html>' };
  const fresh = (
    overrides: Partial<Parameters<typeof revalidationOutcome>[1]> = {},
  ) => ({
    status: 200,
    redirected: false,
    account: '7',
    signInUrl: undefined,
    body: '<html>a</html>',
    ...overrides,
  });

  it('is current when the server renders the same page', () => {
    expect(revalidationOutcome(cached, fresh())).toBe('current');
  });

  it('is updated when the page changed', () => {
    expect(revalidationOutcome(cached, fresh({ body: '<html>b</html>' }))).toBe(
      'updated',
    );
  });

  it('fails without an answer or on a server error, keeping the copy', () => {
    expect(revalidationOutcome(cached, undefined)).toBe('failed');
    expect(
      revalidationOutcome(
        cached,
        fresh({ status: 502, account: undefined, body: '' }),
      ),
    ).toBe('failed');
  });

  it("keeps the copy on the server's signed-out busy page, never a sign-out (#643)", () => {
    const busy = renderedAccount({
      status: 503,
      headers: new Headers({ 'Content-Type': 'text/html' }),
    });
    expect(
      revalidationOutcome(
        cached,
        fresh({ status: 503, account: busy, body: '' }),
      ),
    ).toBe('failed');
  });

  it('is signed out on a redirect, a 401 or a signed-out render', () => {
    expect(
      revalidationOutcome(
        cached,
        fresh({ status: 0, redirected: true, account: undefined, body: '' }),
      ),
    ).toBe('signed-out');
    expect(
      revalidationOutcome(
        cached,
        fresh({ status: 401, account: undefined, body: '' }),
      ),
    ).toBe('signed-out');
    expect(revalidationOutcome(cached, fresh({ account: '' }))).toBe(
      'signed-out',
    );
  });

  const refusal = (headers: Record<string, string>) =>
    fresh({
      status: 401,
      account: undefined,
      signInUrl: expiredSignInUrl({
        status: 401,
        headers: new Headers({ 'HX-Redirect': '/auth/login', ...headers }),
      }),
      body: '',
    });

  it.each([
    ['ran out', { [SESSION_EXPIRED_HEADER]: '1' }, 'expired'],
    ['ended', { [SESSION_ENDED_HEADER]: '1' }, 'signed-out'],
    [
      'ended and ran out',
      { [SESSION_ENDED_HEADER]: '1', [SESSION_EXPIRED_HEADER]: '1' },
      'signed-out',
    ],
    ['said nothing (an older server)', {}, 'signed-out'],
  ])('a 401 whose session %s', (_case, headers, outcome) => {
    expect(revalidationOutcome(cached, refusal(headers))).toBe(outcome);
  });

  it('reports another account even when the markup matches', () => {
    expect(revalidationOutcome(cached, fresh({ account: '8' }))).toBe(
      'account-changed',
    );
  });
});

describe('pastStaleCopy', () => {
  it.each(['/wardrobe', '/wardrobe?', '/calendar#today'])(
    'lands on %s past the copy the worker may hold',
    (path) => {
      const request = { mode: 'navigate', url: `${ORIGIN}${path}` };
      expect(servesStaleWhileRevalidate(request, ORIGIN)).toBe(true);
      const url = `${ORIGIN}${pastStaleCopy(path)}`;
      expect(servesStaleWhileRevalidate({ ...request, url }, ORIGIN)).toBe(
        false,
      );
    },
  );

  it.each(['/', '/wardrobe/12', '/calendar?week=2026-12-28'])(
    'leaves %s, network first already',
    (path) => {
      expect(pastStaleCopy(path)).toBe(path);
    },
  );
});

describe('expiredSignInUrl', () => {
  it.each([
    ['/auth/sso/start?returnTo=%2Fwardrobe', undefined],
    ['https://elsewhere.test/', '/auth/login'],
    ['//elsewhere.test/', '/auth/login'],
    [undefined, '/auth/login'],
  ])('takes a path of this site only: %s', (redirect, otherwise) => {
    const headers = new Headers({ [SESSION_EXPIRED_HEADER]: '1' });
    if (redirect) headers.set('HX-Redirect', redirect);
    expect(expiredSignInUrl({ status: 401, headers })).toBe(
      otherwise ?? redirect,
    );
  });
});

describe('refetchVerdict', () => {
  const answer = ({
    status = 200,
    redirected = false,
    path = '/wardrobe/12',
    headers = { [PAGE_ACCOUNT_HEADER]: '7' },
  }: {
    status?: number;
    redirected?: boolean;
    path?: string;
    headers?: Record<string, string>;
  } = {}) => ({
    status,
    redirected,
    url: `${ORIGIN}${path}`,
    headers: new Headers(headers),
  });

  it('stores a 200', () => {
    expect(refetchVerdict(answer())).toBe('stored');
  });

  it.each([404, 403])('deletes the copy on a %i', (status) => {
    expect(refetchVerdict(answer({ status }))).toBe('deleted');
  });

  it.each([429, 502, 503, 504])(
    'stops the run on a %i, the server unavailable or throttling',
    (status) => {
      expect(refetchVerdict(answer({ status }))).toBe('stop');
    },
  );

  it.each([500, 501])('passes over one page failing with a %i', (status) => {
    expect(refetchVerdict(answer({ status }))).toBe('failed');
  });

  it('keeps the copy on a redirect to another page, never storing it under this key', () => {
    expect(
      refetchVerdict(answer({ redirected: true, path: '/wardrobe' })),
    ).toBe('kept');
  });

  it.each([
    ['a 401', answer({ status: 401, headers: {} })],
    [
      'a 401 both ended and expired',
      answer({
        status: 401,
        headers: { [SESSION_ENDED_HEADER]: '1', [SESSION_EXPIRED_HEADER]: '1' },
      }),
    ],
    [
      'X-Session-Ended on a 200',
      answer({ headers: { [SESSION_ENDED_HEADER]: '1' } }),
    ],
    [
      'a redirect to the login page',
      answer({ redirected: true, path: '/auth/login', headers: {} }),
    ],
  ])('ends the session on %s', (_case, fetched) => {
    expect(refetchVerdict(fetched)).toBe('session-ended');
  });

  it('stops without ending the session on a 401 saying it only ran out', () => {
    expect(
      refetchVerdict(
        answer({ status: 401, headers: { [SESSION_EXPIRED_HEADER]: '1' } }),
      ),
    ).toBe('session-expired');
  });
});

describe('refetchInTurn', () => {
  // Each key answered as the server would, through the real answer table:
  // what refetchCachedPage hands the walk.
  const server = (statuses: Record<string, number>) => {
    const asked: string[] = [];
    const step = (key: string): RefetchStep => {
      const verdict = refetchVerdict({
        status: statuses[key] ?? 200,
        redirected: false,
        url: `${ORIGIN}${key}`,
        headers: new Headers({ [PAGE_ACCOUNT_HEADER]: '7' }),
      });
      if (verdict === 'deleted') return { verdict, removed: 2 };
      if (
        verdict === 'stop' ||
        verdict === 'session-expired' ||
        verdict === 'session-ended'
      ) {
        return { verdict, stop: verdict };
      }
      return { verdict };
    };
    const refetch = (key: string): Promise<RefetchStep> => {
      asked.push(key);
      return Promise.resolve(step(key));
    };
    return { asked, refetch };
  };
  const keys = ['/wardrobe/1', '/wardrobe/2', '/wardrobe/3'];

  it('asks the keys after one page answering 500', async () => {
    const { asked, refetch } = server({ '/wardrobe/2': 500 });
    const run = await refetchInTurn(keys, refetch, () => false);
    expect(asked).toEqual(keys);
    expect(run).toEqual({ stored: 2, removed: 0, kept: 0, failed: 1 });
  });

  it('counts a gone page as its copies removed and goes on', async () => {
    const { asked, refetch } = server({ '/wardrobe/1': 404 });
    const run = await refetchInTurn(keys, refetch, () => false);
    expect(asked).toEqual(keys);
    expect(run).toEqual({ stored: 2, removed: 2, kept: 0, failed: 0 });
  });

  it('stops at the server unavailable, asking nothing after it', async () => {
    const { asked, refetch } = server({ '/wardrobe/2': 503 });
    const run = await refetchInTurn(keys, refetch, () => false);
    expect(asked).toEqual(['/wardrobe/1', '/wardrobe/2']);
    expect(run).toMatchObject({ stored: 1, stop: 'stop' });
  });

  it('stops before the next key once the session changed', async () => {
    const { asked, refetch } = server({});
    const run = await refetchInTurn(keys, refetch, () => asked.length === 1);
    expect(asked).toEqual(['/wardrobe/1']);
    expect(run.stop).toBe('the session changed');
  });
});

// #782: a page answering 500 no longer makes every WARM_PAGES rescan and ask it.
describe('the refresh backoff', () => {
  const MINUTE = 60_000;
  const activated = 1_000;

  it('waits 5 min after a failure, doubling to a day', () => {
    let backoff: RefreshBackoff | undefined;
    const waits: number[] = [];
    let now = activated;
    for (let failure = 0; failure < 11; failure++) {
      backoff = nextRefreshBackoff(backoff, now, activated);
      waits.push((backoff.retryAt - now) / MINUTE);
      now = backoff.retryAt;
    }
    expect(waits).toEqual([5, 10, 20, 40, 80, 160, 320, 640, 1280, 1440, 1440]);
    expect(backoff?.failures).toBe(11);
  });

  it('passes a key over until its wait ends, then asks it again', () => {
    const backoff = nextRefreshBackoff(undefined, activated, activated);
    expect(isBackingOff(backoff, activated + 5 * MINUTE - 1)).toBe(true);
    expect(isBackingOff(backoff, activated + 5 * MINUTE)).toBe(false);
    expect(isBackingOff(undefined, activated)).toBe(false);
  });

  it('skips the scan while every left key backs off, and is due once one ends', () => {
    const now = activated + MINUTE;
    const waiting = [
      nextRefreshBackoff(undefined, now, activated),
      nextRefreshBackoff(
        { failures: 2, retryAt: now, activatedAt: activated },
        now,
        activated,
      ),
    ];
    const record = parseRefreshedRecord(
      JSON.stringify(refreshedRecord(now, waiting)),
    );
    expect(record).toEqual({ at: now, retryAt: now + 5 * MINUTE });
    expect(refreshDue(record, activated, now + 5 * MINUTE - 1)).toBe(false);
    expect(refreshDue(record, activated, now + 5 * MINUTE)).toBe(true);
    // A later deploy makes everything due again, backoff or not.
    expect(refreshDue(record, now + 2 * MINUTE, now + 2 * MINUTE)).toBe(true);
  });

  it('is not due again after a walk that left nothing waiting', () => {
    const now = activated + MINUTE;
    const record = parseRefreshedRecord(
      JSON.stringify(refreshedRecord(now, [])),
    );
    expect(refreshDue(record, activated, now + 365 * 24 * 60 * MINUTE)).toBe(
      false,
    );
    expect(refreshDue(undefined, activated, now)).toBe(true);
  });

  // A refreshed-at written before #782 is a bare number.
  it('reads the older record and treats unreadable ones as none', () => {
    expect(parseRefreshedRecord('12345')).toEqual({ at: 12345 });
    expect(parseRefreshedRecord('{')).toBeUndefined();
    expect(
      parseRefreshBackoff('{"failures":2,"retryAt":9,"activatedAt":1}', 1),
    ).toEqual({ failures: 2, retryAt: 9, activatedAt: 1 });
    expect(parseRefreshBackoff('{"failures":"2"}', 1)).toBeUndefined();
    expect(parseRefreshBackoff(undefined, 1)).toBeUndefined();
  });

  // A deploy may fix the failing page: its backoff must not outlive the
  // activation that wrote it.
  it('expires a backoff once another build activates', () => {
    const buildA = activated;
    let now = buildA + MINUTE;
    let backoff: RefreshBackoff | undefined;
    for (let failure = 0; failure < 10; failure++) {
      backoff = nextRefreshBackoff(backoff, now, buildA);
    }
    const stored = JSON.stringify(backoff);
    expect(backoff?.retryAt).toBe(now + 24 * 60 * MINUTE);
    expect(isBackingOff(parseRefreshBackoff(stored, buildA), now)).toBe(true);

    now += 2 * MINUTE;
    const buildB = now;
    const refreshed = refreshedRecord(
      buildA + MINUTE,
      backoff ? [backoff] : [],
    );
    // The next WARM_PAGES scans, and asks the key as if it never failed.
    expect(refreshDue(refreshed, buildB, now)).toBe(true);
    const underB = parseRefreshBackoff(stored, buildB);
    expect(underB).toBeUndefined();
    expect(isBackingOff(underB, now)).toBe(false);
    expect(nextRefreshBackoff(underB, now, buildB)).toEqual({
      failures: 1,
      retryAt: now + 5 * MINUTE,
      activatedAt: buildB,
    });
  });

  // The worker's bookkeeping around the walk (refreshOlderBuildPages, #786).
  describe('the run around the walk', () => {
    const now = activated + 10 * MINUTE;
    const waitingOne = nextRefreshBackoff(undefined, now, activated);
    const elapsed: RefreshBackoff = {
      failures: 2,
      retryAt: now - 1,
      activatedAt: activated,
    };

    it('asks the keys not backing off, carrying the backoff they had', () => {
      const plan = planRefresh(
        [
          { key: 'waits', url: '/a', recorded: true, backoff: waitingOne },
          { key: 'due again', url: '/b', recorded: true, backoff: elapsed },
          { key: 'fresh', url: '/c', recorded: false, backoff: undefined },
          // An expired or unreadable record: asked, with no failure count.
          { key: 'expired', url: '/d', recorded: true, backoff: undefined },
        ],
        now,
      );
      expect(plan.asked).toEqual(['due again', 'fresh', 'expired']);
      expect(plan.waiting).toEqual([waitingOne]);
      expect([...plan.previous]).toEqual([['/b', elapsed]]);
    });

    it('doubles a failed key’s backoff and clears any other answer’s', () => {
      expect(
        backoffAfter({ verdict: 'failed' }, elapsed, true, now, activated),
      ).toEqual({
        backoff: {
          failures: 3,
          retryAt: now + 20 * MINUTE,
          activatedAt: activated,
        },
      });
      expect(
        backoffAfter({ verdict: 'failed' }, undefined, false, now, activated),
      ).toEqual({ backoff: nextRefreshBackoff(undefined, now, activated) });
      for (const step of [
        { verdict: 'stored' },
        { verdict: 'kept' },
        { verdict: 'deleted', removed: 1 },
      ] satisfies RefetchStep[]) {
        expect(backoffAfter(step, elapsed, true, now, activated)).toEqual({
          backoff: undefined,
        });
        // No record to delete: nothing to write.
        expect(
          backoffAfter(step, undefined, false, now, activated),
        ).toBeUndefined();
      }
    });

    it('leaves a record alone when the key ended the walk', () => {
      for (const verdict of ['stop', 'session-ended', 'unreachable'] as const) {
        expect(
          backoffAfter(
            { verdict, stop: verdict },
            elapsed,
            true,
            now,
            activated,
          ),
        ).toBeUndefined();
      }
    });

    it('records the walk only when it asked every key, with the earliest backoff left', () => {
      const failed = nextRefreshBackoff(undefined, now, activated);
      const after = new Map<string, RefreshBackoff | undefined>([
        ['/b', failed],
        ['/c', undefined],
      ]);
      expect(walkRecord(true, now, [waitingOne], after)).toBeUndefined();
      expect(walkRecord(false, now, [], new Map())).toEqual({ at: now });
      // A cleared key waits for nothing; the earliest of the rest rules.
      expect(walkRecord(false, now, [waitingOne], after)).toEqual({
        at: now,
        retryAt: waitingOne.retryAt,
      });
      expect(walkRecord(false, now, [], after)?.retryAt).toBe(failed.retryAt);
    });
  });
});
