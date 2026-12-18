import { eq, sql } from 'drizzle-orm';
import type { LightMyRequestResponse } from 'fastify';
import jwt from 'jsonwebtoken';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { user, userIdentity } from '../../src/db/schema';
import {
  createIdentityAccountIn,
  linkIdentity,
} from '../../src/web/sso/queries';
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
  uniqueClient,
  userIdOf,
} from './harness';
import { interleave } from './interleave';

/**
 * SSO sign-up (SSO_SIGNUP; src/web/sso/sign-up.ts): an identity no account
 * has gets a new account from the provider's userinfo, keyed on (issuer,
 * subject) alone; an email an account already holds is refused, never
 * linked. SSO's other behaviour, and sign-up off: sso.spec.ts.
 */
const SITE_URL = 'https://closet.example.com';
const SECRET = 'sso-signup-spec-secret-0123456789abcdef-01234';
const AT_SITE = { host: 'closet.example.com', 'x-forwarded-proto': 'https' };
const DEMO_EMAIL = 'demo@closet.invalid';

describe('SSO sign-up', () => {
  let t: TestApp;
  let idp: OidcProvider;

  const start = async () => {
    const res = await t.inject({
      method: 'GET',
      url: '/auth/sso/start?returnTo=%2Fwardrobe',
      anonymous: true,
      headers: { ...uniqueClient(), ...AT_SITE },
    });
    const transaction = res.cookies.find((c) => c.name.startsWith('sso_tx_'));
    return {
      location: String(res.headers.location),
      cookie: transaction ? `${transaction.name}=${transaction.value}` : '',
    };
  };

  const callback = (path: string, cookie: string) =>
    t.inject({
      method: 'GET',
      url: path,
      anonymous: true,
      headers: { ...uniqueClient(), cookie },
    });

  const signInAs = async (as: SignInAs) => {
    const begun = await start();
    return callback(idp.signIn(begun.location, as), begun.cookie);
  };

  const sessionUser = (res: LightMyRequestResponse) => {
    const token = res.cookies.find((c) => c.name === 'access_token')?.value;
    if (!token) return undefined;
    return (jwt.decode(token) as jwt.JwtPayload).userId as number;
  };

  const counts = async () => {
    const [row] = await t.db
      .select({
        users: sql<number>`(select count(*)::int from ${user})`,
        identities: sql<number>`(select count(*)::int from ${userIdentity})`,
      })
      .from(sql`(select 1) as one`);
    return row;
  };

  const identitiesOf = (userId: number) =>
    t.db
      .select({ issuer: userIdentity.issuer, subject: userIdentity.subject })
      .from(userIdentity)
      .where(eq(userIdentity.userId, userId));

  beforeAll(async () => {
    idp = createOidcProvider();
    t = await createTestApp(
      {
        SITE_URL,
        ACCESS_TOKEN_SECRET: SECRET,
        ...idp.env,
        SSO_SIGNUP: 'true',
      },
      { sso: idp.options, signInAccountMax: 1000 },
    );
    await linkIdentity(t.db, {
      userId: t.owner.id,
      issuer: OIDC_ISSUER,
      subject: 'sub-owner-0001',
    });
    await t.register(DEMO_EMAIL);
  });

  afterAll(() => t?.cleanup());

  it('creates the account from userinfo, links it, signs in, and the next sign-in finds it', async () => {
    const begun = await start();
    expect(new URL(begun.location).searchParams.get('scope')).toBe(
      'openid email profile',
    );
    const before = idp.userinfoCalls;
    const res = await callback(
      idp.signIn(begun.location, {
        subject: 'sub-newcomer-0003',
        profile: {
          email: '  Newcomer@Example.com ',
          email_verified: true,
          given_name: 'Robin',
          family_name: 'Ash',
        },
      }),
      begun.cookie,
    );
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe('/wardrobe');
    const id = sessionUser(res);
    expect(id).toBeDefined();
    const [row] = await t.db
      .select({
        email: user.email,
        firstName: user.firstName,
        lastName: user.lastName,
      })
      .from(user)
      .where(eq(user.id, id!));
    expect(row).toEqual({
      email: 'newcomer@example.com',
      firstName: 'Robin',
      lastName: 'Ash',
    });
    expect(await identitiesOf(id!)).toEqual([
      { issuer: OIDC_ISSUER, subject: 'sub-newcomer-0003' },
    ]);
    const log = t.logs.text();
    expect(log).toContain(
      `User ${id} created by SSO sign-up (issuer ${OIDC_ISSUER}, sub sub-newc…, client closet)`,
    );
    expect(log).not.toContain('newcomer@example.com');

    // Nobody knows its password: the password form refuses it.
    const login = await t.inject({
      method: 'POST',
      url: '/auth/login',
      anonymous: true,
      headers: uniqueClient(),
      payload: { email: 'newcomer@example.com', password: TEST_PASSWORD },
    });
    expect(
      login.cookies.find((c) => c.name === 'access_token'),
    ).toBeUndefined();

    // Signing in again is the linked lookup alone: no userinfo, no new row.
    const calls = idp.userinfoCalls;
    expect(calls).toBe(before + 1);
    const again = await signInAs({
      subject: 'sub-newcomer-0003',
      profile: { email: 'other@example.com' },
    });
    expect(sessionUser(again)).toBe(id);
    expect(idp.userinfoCalls).toBe(calls);
  });

  it('takes the whole name as the first name when the provider sends no parts', async () => {
    const res = await signInAs({
      subject: 'sub-named-0004',
      profile: { email: 'named@example.com', name: 'Sam de la Cruz' },
    });
    const [row] = await t.db
      .select({ firstName: user.firstName, lastName: user.lastName })
      .from(user)
      .where(eq(user.id, sessionUser(res)!));
    expect(row).toEqual({ firstName: 'Sam de la Cruz', lastName: null });
  });

  it.each([
    ["the owner's, linked to another identity", OWNER_EMAIL.toUpperCase()],
    ['the demo account, linked to none', DEMO_EMAIL],
  ])(
    'refuses an email an account holds (%s), never linking or changing it',
    async (_label, email) => {
      const demoId = await userIdOf(t, DEMO_EMAIL);
      const [demoBefore] = await t.db
        .select()
        .from(user)
        .where(eq(user.id, demoId));
      const before = await counts();
      const res = await signInAs({
        subject: 'sub-squatter-0005',
        profile: { email, email_verified: true },
      });
      expect(res.headers.location).toBe(
        '/auth/login?sso=email_taken&returnTo=%2Fwardrobe',
      );
      expect(sessionUser(res)).toBeUndefined();
      expect(await counts()).toEqual(before);
      expect(await identitiesOf(demoId)).toEqual([]);
      const [demoAfter] = await t.db
        .select()
        .from(user)
        .where(eq(user.id, demoId));
      expect(demoAfter).toEqual(demoBefore);
      expect(t.logs.text()).toContain(
        'SSO sign-up refused: the email belongs to an account here, never linked by email (issuer https://auth.example.com, sub sub-squa…, client closet)',
      );
    },
  );

  it('words the email refusal on the login page', async () => {
    const page = await t.inject({
      method: 'GET',
      url: '/auth/login?sso=email_taken',
      anonymous: true,
    });
    expect(page.body).toContain('Ask the owner to link your SSO sign-in');
  });

  it.each<[string, Record<string, unknown>]>([
    ['no email claim', { name: 'No Mail' }],
    [
      'an unverified email',
      { email: 'unverified@example.com', email_verified: false },
    ],
    [
      'an email marked unverified as a string',
      { email: 'unverified@example.com', email_verified: 'false' },
    ],
    ['a malformed email', { email: 'not-an-address' }],
  ])('refuses %s as no_email, creating nothing', async (_label, profile) => {
    const before = await counts();
    const res = await signInAs({ subject: 'sub-nomail-0006', profile });
    expect(res.headers.location).toBe(
      '/auth/login?sso=no_email&returnTo=%2Fwardrobe',
    );
    expect(sessionUser(res)).toBeUndefined();
    expect(await counts()).toEqual(before);
  });

  it("refuses a userinfo answer for another subject (the library's check)", async () => {
    const before = await counts();
    const res = await signInAs({
      subject: 'sub-mixed-0007',
      profile: { sub: 'sub-someone-else', email: 'mixed@example.com' },
    });
    expect(res.headers.location).toBe(
      '/auth/login?sso=failed&returnTo=%2Fwardrobe',
    );
    expect(await counts()).toEqual(before);
  });

  it("creates one account when the same person's two first sign-ins race, the second signing in to the first's", async () => {
    const subject = 'sub-racer-0008';
    const second = await start();
    const before = await counts();
    // The first sign-up's write holds its transaction (and the identity's
    // lock) open; the second whole sign-in must wait on it, then find the
    // account the first committed.
    const [first, res] = await interleave(
      t.db,
      (tx) =>
        createIdentityAccountIn(tx, {
          issuer: OIDC_ISSUER,
          subject,
          email: 'racer@example.com',
          passwordHash: 'not-a-hash',
          name: {},
        }),
      () =>
        callback(
          idp.signIn(second.location, {
            subject,
            profile: { email: 'racer@example.com', email_verified: true },
          }),
          second.cookie,
        ),
    );
    expect(first.outcome).toBe('created');
    const winner = first.outcome === 'created' ? first.account.id : -1;
    expect(sessionUser(res)).toBe(winner);
    expect(await counts()).toEqual({
      users: before.users + 1,
      identities: before.identities + 1,
    });
    expect(t.logs.text()).toContain(
      `SSO sign-up found user ${winner} linked meanwhile`,
    );
  });
});
