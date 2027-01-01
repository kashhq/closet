import { and, eq, sql } from 'drizzle-orm';
import type { LightMyRequestResponse } from 'fastify';
import jwt from 'jsonwebtoken';
import { PassThrough } from 'node:stream';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { breakGlassCode, user, userIdentity } from '../../src/db/schema';
import { runBreakGlass } from '../../src/maintenance/break-glass';
import { runSsoLink } from '../../src/maintenance/sso-link';
import { passwordFingerprint } from '../../src/web/auth/tokens';
import { servesStaleWhileRevalidate } from '../../src/web/page-cache';
import { linkIdentity } from '../../src/web/sso/queries';
import {
  createOidcProvider,
  OIDC_ISSUER,
  type OidcProvider,
  type SignInAs,
} from '../support/oidc-provider';
import {
  createTestApp,
  OWNER_EMAIL,
  TEST_PASSWORD,
  type TestApp,
  unescapeHtml,
  uniqueClient,
  userIdOf,
} from './harness';

/**
 * SSO (src/web/sso/AGENTS.md; standardization sso-design.md rules 1-3, 7,
 * 8): sign-in through the identity provider (a stand-in in memory,
 * test/support/oidc-provider.ts), identities by (issuer, subject) with the
 * unknown refused, the step-up link, the expired session's way back, and
 * break-glass.
 */
const SITE_URL = 'https://closet.example.com';
const SECRET = 'sso-spec-secret-0123456789abcdef-0123456789';
/** A request as the browser sends it to SITE_URL through the proxy. */
const AT_SITE = { host: 'closet.example.com', 'x-forwarded-proto': 'https' };
const JESSIE = 'jessie@example.com';

const cookieOf = (res: LightMyRequestResponse, name: string) =>
  res.cookies.find((cookie) => cookie.name === name);
/** The transaction cookie a start or link post set (`sso_tx_<state>`). */
const transactionOf = (res: LightMyRequestResponse) =>
  res.cookies.find((cookie) => cookie.name.startsWith('sso_tx_'));
/** A set cookie as a request's `name=value`. */
const sent = (cookie: { name: string; value: string } | undefined) =>
  cookie ? `${cookie.name}=${cookie.value}` : '';

describe('SSO', () => {
  let t: TestApp;
  let idp: OidcProvider;
  let ownerId: number;

  /** GET /auth/sso/start on SITE_URL; the transaction cookie and where it sends the browser. */
  const start = async (returnTo?: string) => {
    const res = await t.inject({
      method: 'GET',
      url: `/auth/sso/start${returnTo ? `?returnTo=${encodeURIComponent(returnTo)}` : ''}`,
      anonymous: true,
      headers: { ...uniqueClient(), ...AT_SITE },
    });
    return {
      res,
      location: String(res.headers.location),
      transaction: transactionOf(res),
    };
  };

  /** The provider's redirect back, carrying the transaction (and a session, for a link). */
  const callback = (path: string, cookies: string[]) =>
    t.inject({
      method: 'GET',
      url: path,
      anonymous: true,
      headers: { ...uniqueClient(), cookie: cookies.join('; ') },
    });

  /** A whole sign-in as `as`: start, the provider, the callback. */
  const signInAs = async (as: SignInAs, returnTo?: string) => {
    const begun = await start(returnTo);
    expect(begun.res.statusCode).toBe(302);
    return callback(idp.signIn(begun.location, as), [sent(begun.transaction)]);
  };

  const sessionOf = (res: LightMyRequestResponse) => {
    const token = cookieOf(res, 'access_token')?.value;
    return token ? `access_token=${token}` : undefined;
  };

  beforeAll(async () => {
    idp = createOidcProvider();
    t = await createTestApp(
      { SITE_URL, ACCESS_TOKEN_SECRET: SECRET, ...idp.env },
      { sso: idp.options, signInAccountMax: 1000 },
    );
    ownerId = t.owner.id;
    await t.register(JESSIE);
    await linkIdentity(t.db, {
      userId: ownerId,
      issuer: OIDC_ISSUER,
      subject: 'sub-aakash-0001',
    });
    await linkIdentity(t.db, {
      userId: await userIdOf(t, JESSIE),
      issuer: OIDC_ISSUER,
      subject: 'sub-jessie-0002',
    });
  });

  afterAll(() => t?.cleanup());

  beforeEach(() => {
    idp.down = false;
  });

  describe('the login page', () => {
    it('offers SSO first and the password collapsed beneath, never naming the provider', async () => {
      const res = await t.inject({
        method: 'GET',
        url: '/auth/login?returnTo=%2Fwardrobe',
        anonymous: true,
      });
      expect(res.statusCode).toBe(200);
      const html = unescapeHtml(res.body);
      expect(html).toContain('Sign in with SSO');
      expect(html).toContain('href="/auth/sso/start?returnTo=%2Fwardrobe"');
      expect(html).toMatch(
        /<details[^>]*>\s*<summary[^>]*>\s*Use password instead/,
      );
      expect(html).not.toContain('auth.example.com');
    });

    it('words a refusal from ?sso=, and ignores an unknown value', async () => {
      const refused = await t.inject({
        method: 'GET',
        url: '/auth/login?sso=unknown_identity',
        anonymous: true,
      });
      expect(unescapeHtml(refused.body)).toContain(
        "isn't linked to an account here",
      );
      const odd = await t.inject({
        method: 'GET',
        url: '/auth/login?sso=%3Cscript%3E',
        anonymous: true,
      });
      expect(odd.statusCode).toBe(200);
    });
  });

  describe('sign-in', () => {
    it('signs a linked identity in to its account, with PKCE, a nonce and a path-scoped transaction cookie', async () => {
      const begun = await start('/wardrobe');
      expect(begun.res.statusCode).toBe(302);
      expect(begun.res.headers['cache-control']).toBe('no-store');
      const url = new URL(begun.location);
      expect(url.origin).toBe(OIDC_ISSUER);
      expect(url.searchParams.get('client_id')).toBe('closet');
      expect(url.searchParams.get('redirect_uri')).toBe(
        `${SITE_URL}/auth/sso/callback`,
      );
      expect(url.searchParams.get('scope')).toBe('openid');
      expect(url.searchParams.get('code_challenge_method')).toBe('S256');
      expect(url.searchParams.get('nonce')).toBeTruthy();
      expect(url.searchParams.get('max_age')).toBeNull();
      expect(begun.transaction).toMatchObject({
        path: '/auth/sso/callback',
        httpOnly: true,
        sameSite: 'Lax',
        secure: true,
        maxAge: 600,
      });

      const back = await callback(
        idp.signIn(begun.location, { subject: 'sub-aakash-0001' }),
        [sent(begun.transaction)],
      );
      expect(back.statusCode).toBe(302);
      expect(back.headers.location).toBe('/wardrobe');
      expect(transactionOf(back)?.value).toBe('');
      const session = sessionOf(back);
      expect(session).toBeDefined();
      const claims = jwt.decode(session!.split('=')[1]) as jwt.JwtPayload;
      expect(claims).toMatchObject({ userId: ownerId, sso: true });
      expect(claims.exp! - claims.iat!).toBe(30 * 24 * 60 * 60);
      const today = await t.inject({
        method: 'GET',
        url: '/',
        headers: { cookie: session! },
      });
      expect(today.statusCode).toBe(200);
      expect(t.logs.text()).toContain(
        `User ${ownerId} signed in by SSO (issuer ${OIDC_ISSUER}, sub sub-aaka…, client closet)`,
      );
    });

    it('signs each household member in to their own account, and refuses an identity nobody linked', async () => {
      const jessie = await signInAs({ subject: 'sub-jessie-0002' });
      const claims = jwt.decode(
        sessionOf(jessie)!.split('=')[1],
      ) as jwt.JwtPayload;
      expect(claims.userId).toBe(await userIdOf(t, JESSIE));

      const before = await t.db.select().from(userIdentity);
      const stranger = await signInAs({ subject: 'sub-stranger-0003' });
      expect(stranger.headers.location).toBe(
        '/auth/login?sso=unknown_identity',
      );
      expect(sessionOf(stranger)).toBeUndefined();
      // Refused, never provisioned: no account, no identity.
      expect(await t.db.select().from(userIdentity)).toEqual(before);
    });

    it.each<[string, SignInAs]>([
      ['a wrong nonce', { subject: 'sub-aakash-0001', nonce: 'forged' }],
      ['another audience', { subject: 'sub-aakash-0001', audience: 'other' }],
      [
        'another authorized party',
        { subject: 'sub-aakash-0001', azp: 'other' },
      ],
    ])('refuses an ID token with %s', async (_label, as) => {
      const res = await signInAs(as, '/wardrobe');
      expect(res.headers.location).toBe(
        '/auth/login?sso=failed&returnTo=%2Fwardrobe',
      );
      expect(sessionOf(res)).toBeUndefined();
    });

    it('says a cancelled sign-in was cancelled', async () => {
      const res = await signInAs({ subject: 'x', error: 'access_denied' });
      expect(res.headers.location).toBe('/auth/login?sso=denied');
    });

    it("refuses a callback without its transaction, with another round trip's, or replayed", async () => {
      const begun = await start();
      const path = idp.signIn(begun.location, { subject: 'sub-aakash-0001' });
      const bare = await callback(path, []);
      expect(bare.headers.location).toBe('/auth/login?sso=failed');
      // Another round trip's transaction: its state is not this callback's.
      const other = await start();
      const crossed = await callback(path, [sent(other.transaction)]);
      expect(crossed.headers.location).toBe('/auth/login?sso=failed');
      expect(sessionOf(crossed)).toBeUndefined();
      // The whole callback again, cookie included: the provider's code is spent.
      const fresh = await start();
      const once = idp.signIn(fresh.location, { subject: 'sub-aakash-0001' });
      expect(
        sessionOf(await callback(once, [sent(fresh.transaction)])),
      ).toBeDefined();
      const replayed = await callback(once, [sent(fresh.transaction)]);
      expect(replayed.headers.location).toBe('/auth/login?sso=failed');
      expect(sessionOf(replayed)).toBeUndefined();
    });

    it('keeps two round trips in one browser apart (two windows signing in again)', async () => {
      const first = await start();
      const second = await start();
      const both = [sent(first.transaction), sent(second.transaction)];
      const back = await callback(
        idp.signIn(first.location, { subject: 'sub-aakash-0001' }),
        both,
      );
      expect(sessionOf(back)).toBeDefined();
      const other = await callback(
        idp.signIn(second.location, { subject: 'sub-aakash-0001' }),
        both,
      );
      expect(sessionOf(other)).toBeDefined();
    });

    it('stays on closet when the provider is down', async () => {
      idp.down = true;
      const begun = await start('/wardrobe');
      expect(begun.location).toBe(
        '/auth/login?sso=unavailable&returnTo=%2Fwardrobe',
      );
      expect(begun.transaction).toBeUndefined();
    });

    it('moves a start on another name (the HTTP twin) to SITE_URL first', async () => {
      const res = await t.inject({
        method: 'GET',
        url: '/auth/sso/start?returnTo=%2Fwardrobe',
        anonymous: true,
      });
      expect(res.statusCode).toBe(302);
      expect(res.headers.location).toBe(
        `${SITE_URL}/auth/sso/start?returnTo=%2Fwardrobe`,
      );
    });
  });

  describe('an expired session (rule 8)', () => {
    const expiredToken = async (
      sso: boolean,
      claims: { sv?: number; exp?: number } = {},
    ) => {
      const [row] = await t.db.select().from(user).where(eq(user.id, ownerId));
      const iat = Math.floor(Date.now() / 1000) - 31 * 24 * 60 * 60;
      return jwt.sign(
        {
          userId: row.id,
          email: row.email,
          pwf: passwordFingerprint(row.password),
          sv: row.sessionVersion,
          iat,
          exp: iat + 30 * 24 * 60 * 60,
          ...(sso ? { sso: true } : {}),
          ...claims,
        },
        SECRET,
        { algorithm: 'HS256' },
      );
    };

    it('opened by SSO, goes back to SSO for the page it was on, keeping its caches', async () => {
      const cookie = `access_token=${await expiredToken(true)}`;
      const page = await t.inject({
        method: 'GET',
        url: '/wardrobe',
        headers: { cookie, 'sec-fetch-mode': 'navigate' },
      });
      expect(page.statusCode).toBe(302);
      expect(page.headers.location).toBe(
        '/auth/sso/start?returnTo=%2Fwardrobe',
      );
      expect(page.headers['clear-site-data']).toBeUndefined();
      expect(page.headers['x-session-ended']).toBeUndefined();
      expect(cookieOf(page, 'access_token')).toBeUndefined();
      const fragment = await t.inject({
        method: 'GET',
        url: '/wardrobe',
        headers: {
          cookie,
          'hx-request': 'true',
          'hx-current-url': `${SITE_URL}/calendar`,
        },
      });
      expect(fragment.statusCode).toBe(401);
      expect(fragment.headers['hx-redirect']).toBe(
        '/auth/sso/start?returnTo=%2Fcalendar',
      );
      expect(fragment.headers['x-session-expired']).toBe('1');
    });

    it('opened by password, goes to the login page, which says it was signed out', async () => {
      const cookie = `access_token=${await expiredToken(false)}`;
      const page = await t.inject({
        method: 'GET',
        url: '/wardrobe',
        headers: { cookie, 'sec-fetch-mode': 'navigate' },
      });
      expect(page.headers.location).toBe('/auth/login?returnTo=%2Fwardrobe');
      const login = await t.inject({
        method: 'GET',
        url: '/auth/login',
        headers: { cookie },
      });
      expect(unescapeHtml(login.body)).toContain(
        'Signed out: your session ended.',
      );
    });

    it("says so on the worker's 401, returning to the page it asked for; any other 401 does not", async () => {
      // As views/assets/src-sw.ts asks for a cached page again.
      const ask = (cookie?: string) =>
        t.inject({
          method: 'GET',
          url: '/wardrobe',
          anonymous: cookie === undefined,
          headers: {
            ...AT_SITE,
            'sec-fetch-mode': 'cors',
            referer: `${SITE_URL}/wardrobe`,
            ...(cookie ? { cookie } : {}),
          },
        });
      const ranOut = await ask(`access_token=${await expiredToken(false)}`);
      expect(ranOut.statusCode).toBe(401);
      expect(ranOut.headers['x-session-expired']).toBe('1');
      expect(ranOut.headers['x-session-ended']).toBeUndefined();
      expect(ranOut.headers['hx-redirect']).toBe(
        '/auth/login?returnTo=%2Fwardrobe',
      );

      // The worker renews its copy of a public page (the offline page) the same
      // way; the page asked for by anyone else still renders, signed out.
      const offlinePage = async (headers: Record<string, string>) =>
        t.inject({
          method: 'GET',
          url: '/offline.html',
          headers: {
            cookie: `access_token=${await expiredToken(false)}`,
            'sec-fetch-mode': 'cors',
            ...headers,
          },
        });
      const renewed = await offlinePage({ 'x-closet-warm': '1' });
      expect(renewed.statusCode).toBe(401);
      expect(renewed.headers['x-session-expired']).toBe('1');
      expect((await offlinePage({})).statusCode).toBe(200);

      const revoked = { sv: -1 };
      const ended = await Promise.all([
        ask(`access_token=${await expiredToken(false, revoked)}`),
        ask(
          `access_token=${await expiredToken(false, { ...revoked, exp: Math.floor(Date.now() / 1000) + 60 })}`,
        ),
      ]);
      for (const answer of ended) {
        expect(answer.statusCode).toBe(401);
        expect(answer.headers['x-session-ended']).toBe('1');
        expect(answer.headers['x-session-expired']).toBeUndefined();
      }
      const missing = await ask();
      expect(missing.statusCode).toBe(401);
      expect(missing.headers['x-session-expired']).toBeUndefined();
    });

    it("signing in again as another account over it drops the previous account's cache", async () => {
      const cookie = `access_token=${await expiredToken(true)}`;
      const begun = await start('/wardrobe');
      const back = await callback(
        idp.signIn(begun.location, { subject: 'sub-jessie-0002' }),
        [sent(begun.transaction), cookie],
      );
      expect(back.headers['clear-site-data']).toBe('"cache"');
      // The worker never saw this sign-in and still holds the first account's
      // /wardrobe: the landing is one it asks the server for.
      const landing = String(back.headers.location);
      expect(new URL(landing, SITE_URL).pathname).toBe('/wardrobe');
      expect(
        servesStaleWhileRevalidate(
          { mode: 'navigate', url: `${SITE_URL}${landing}` },
          SITE_URL,
        ),
      ).toBe(false);
      const landed = await t.inject({
        method: 'GET',
        url: landing,
        headers: { cookie: sessionOf(back) ?? '' },
      });
      expect(landed.statusCode).toBe(200);
      expect(landed.headers['x-page-account']).toBe(
        String(await userIdOf(t, JESSIE)),
      );
      const same = await start('/wardrobe');
      const again = await callback(
        idp.signIn(same.location, { subject: 'sub-aakash-0001' }),
        [sent(same.transaction), cookie],
      );
      expect(again.headers['clear-site-data']).toBeUndefined();
      expect(again.headers.location).toBe('/wardrobe');
    });
  });

  describe('the step-up link (rule 2)', () => {
    let cookie: string;
    let userId: number;
    const email = 'linker@example.com';

    beforeAll(async () => {
      cookie = await t.register(email);
      userId = await userIdOf(t, email);
    });

    const post = (password: string) =>
      t.inject({
        method: 'POST',
        url: '/auth/sso/link',
        payload: { currentPassword: password },
        headers: { cookie },
      });

    /** The link's round trip as `as`, from the password post to the page it lands on. */
    const link = async (as: SignInAs, sessionCookie = cookie) => {
      const begun = await post(TEST_PASSWORD);
      expect(begun.statusCode).toBe(303);
      const location = String(begun.headers.location);
      const params = new URL(location).searchParams;
      // 1, never 0: Authelia 4.39.28 loops on max_age=0 (idp.ts STEP_UP_PARAMS).
      expect(params.get('max_age')).toBe('1');
      expect(params.get('prompt')).toBe('login');
      const transaction = sent(transactionOf(begun));
      const back = await callback(idp.signIn(location, as), [
        transaction,
        sessionCookie,
      ]);
      return String(back.headers.location);
    };

    const identityOf = async () =>
      t.db
        .select({ subject: userIdentity.subject })
        .from(userIdentity)
        .where(
          and(
            eq(userIdentity.userId, userId),
            eq(userIdentity.issuer, OIDC_ISSUER),
          ),
        );

    it("allows the provider in the page's form-action, and asks for the password first", async () => {
      const page = await t.inject({
        method: 'GET',
        url: '/auth/sso/link',
        headers: { cookie },
      });
      expect(page.statusCode).toBe(200);
      expect(page.headers['content-security-policy']).toContain(
        `form-action 'self' ${OIDC_ISSUER}`,
      );
      const wrong = await post('not-the-password');
      expect(wrong.statusCode).toBe(400);
      expect(transactionOf(wrong)).toBeUndefined();
    });

    it.each<[string, number | null]>([
      [
        'an auth_time from before the step-up',
        Math.floor(Date.now() / 1000) - 600,
      ],
      ['no auth_time', null],
    ])(
      'refuses %s: the provider did not ask again',
      async (_label, authTime) => {
        expect(await link({ subject: 'sub-linker-0004', authTime })).toBe(
          '/auth/sso/link?outcome=stale',
        );
        expect(await identityOf()).toEqual([]);
      },
    );

    it('refuses a callback carrying another session than the one that began it', async () => {
      expect(await link({ subject: 'sub-linker-0004' }, t.owner.cookie)).toBe(
        '/auth/sso/link?outcome=failed',
      );
      expect(await identityOf()).toEqual([]);
    });

    it("refuses another account's identity", async () => {
      expect(await link({ subject: 'sub-jessie-0002' })).toBe(
        '/auth/sso/link?outcome=identity-taken',
      );
    });

    // A fresh account: ACCOUNT_LIMIT (5 a minute) counts the posts above.
    it('links a fresh sign-in, once: the account then has its one identity at the issuer', async () => {
      cookie = await t.register('linker2@example.com');
      userId = await userIdOf(t, 'linker2@example.com');
      expect(await link({ subject: 'sub-linker-0004' })).toBe(
        '/auth/sso/link?outcome=linked',
      );
      expect(await identityOf()).toEqual([{ subject: 'sub-linker-0004' }]);
      // A second link starts no round trip: changing it is the CLI's.
      const again = await post(TEST_PASSWORD);
      expect(again.statusCode).toBe(200);
      expect(transactionOf(again)).toBeUndefined();
      expect(unescapeHtml(again.body)).toContain('already has an SSO sign-in');
    });
  });

  describe('the CLIs', () => {
    const run = async (
      command: typeof runSsoLink | typeof runBreakGlass,
      args: string[],
    ) => {
      const output = new PassThrough();
      const errors = new PassThrough();
      let out = '';
      let err = '';
      output.on('data', (chunk) => (out += String(chunk)));
      errors.on('data', (chunk) => (err += String(chunk)));
      const status = await command({
        args,
        db: t.db,
        issuer: OIDC_ISSUER,
        siteUrl: SITE_URL,
        output,
        errors,
        logger: t.logger,
      });
      return { status, out, err };
    };

    it("links, lists and unlinks; unlinking ends the account's sessions", async () => {
      const email = 'cli@example.com';
      const session = await t.register(email);
      expect(
        (await run(runSsoLink, ['link', email, 'sub-cli-0005'])).status,
      ).toBe(0);
      expect((await run(runSsoLink, ['link', email, 'sub-other'])).status).toBe(
        1,
      );
      expect((await run(runSsoLink, ['list'])).out).toContain(
        `${email}\t${OIDC_ISSUER}\tsub-cli-0005`,
      );
      expect((await run(runSsoLink, ['unlink', email])).status).toBe(0);
      const after = await t.inject({
        method: 'GET',
        url: '/wardrobe',
        headers: { cookie: session },
      });
      expect(after.headers['clear-site-data']).toBe('"cache"');
      expect((await run(runSsoLink, ['bogus'])).status).toBe(2);
    });

    it('break-glass: a one-time 10-minute URL, spent by its POST alone, changing no version', async () => {
      const [before] = await t.db
        .select({ version: user.sessionVersion })
        .from(user)
        .where(eq(user.id, ownerId));
      const minted = await run(runBreakGlass, [OWNER_EMAIL]);
      expect(minted.status).toBe(0);
      const url = /https:\S+/.exec(minted.out)?.[0] ?? '';
      expect(url).toMatch(
        /^https:\/\/closet\.example\.com\/auth\/break-glass\/closet_bg_/,
      );
      const path = new URL(url).pathname;
      const code = path.split('/').pop()!;

      const page = await t.inject({
        method: 'GET',
        url: path,
        anonymous: true,
      });
      expect(page.statusCode).toBe(200);
      expect(page.headers['cache-control']).toBe('no-store');
      const spend = () =>
        t.inject({
          method: 'POST',
          url: '/auth/break-glass',
          anonymous: true,
          payload: { code },
          headers: uniqueClient(),
        });
      const first = await spend();
      expect(first.statusCode).toBe(303);
      const session = sessionOf(first);
      expect(
        (jwt.decode(session!.split('=')[1]) as jwt.JwtPayload).userId,
      ).toBe(ownerId);
      expect((await spend()).statusCode).toBe(410);

      const [after] = await t.db
        .select({ version: user.sessionVersion })
        .from(user)
        .where(eq(user.id, ownerId));
      expect(after.version).toBe(before.version);
      // Minted, shown, spent and refused: the code reached no log line.
      expect(t.logs.text()).not.toContain(code);
      expect(t.logs.text()).not.toContain(code.slice(10));

      // Past its ten minutes, by the database's clock.
      const stale = await run(runBreakGlass, [OWNER_EMAIL]);
      const staleCode = /closet_bg_\S+/.exec(stale.out)![0];
      // The database's clock, which the Vitest tiers' clock shift never moves.
      await t.db
        .update(breakGlassCode)
        .set({ expiresAt: sql`now() - interval '1 second'` });
      const late = await t.inject({
        method: 'POST',
        url: '/auth/break-glass',
        anonymous: true,
        payload: { code: staleCode },
        headers: uniqueClient(),
      });
      expect(late.statusCode).toBe(410);
      expect((await run(runBreakGlass, ['nobody@example.com'])).status).toBe(1);
    });
  });
});

describe('SSO off', () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await createTestApp();
  });
  afterAll(() => t?.cleanup());

  it('shows the password form alone and serves no SSO route', async () => {
    const login = await t.inject({
      method: 'GET',
      url: '/auth/login',
      anonymous: true,
    });
    expect(login.body).not.toContain('Sign in with SSO');
    expect(login.body).not.toContain('<details');
    const startRes = await t.inject({
      method: 'GET',
      url: '/auth/sso/start',
      anonymous: true,
    });
    expect(startRes.statusCode).toBe(404);
  });
});
