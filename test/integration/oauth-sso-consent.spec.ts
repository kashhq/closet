import { eq } from 'drizzle-orm';
import type { LightMyRequestResponse } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  oauthAuthorizationCode,
  personalAccessToken,
  user,
} from '../../src/db/schema';
import { mintBreakGlassCode } from '../../src/web/sso/break-glass';
import { linkIdentity, unlinkIdentity } from '../../src/web/sso/queries';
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
} from './harness';
import { type LinkSites, startLinkSites } from './link-sites';

/**
 * The MCP consent under SSO (#1484; draft PD-0026, sso-design.md rule 5):
 * the consent page first, Allow then a fresh sign-in at the identity
 * provider (max_age=0, prompt=login, auth_time checked) as an identity
 * linked to an account, the code stamped with the credential epoch, and the
 * one redirect to the client from the callback. The provider is the
 * in-memory stand-in (test/support/oidc-provider.ts), the client's
 * document the link-sites stand-in, as oauth-consent.spec.ts.
 */
const SITE_URL = 'https://closet.example.com';
const MCP_HOST = 'closet-mcp.example.com';
const RESOURCE = `https://${MCP_HOST}/mcp`;
const ISSUER = `https://${MCP_HOST}`;
const CALLBACK = 'https://claude.ai/api/mcp/auth_callback';
const VERIFIER = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
const CHALLENGE = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM';
const STATE = 'state-sso-consent';
const OWNER_SUBJECT = 'sub-owner-consent-01';
const UNLINKED = 'unlinked@example.com';

const transactionOf = (res: LightMyRequestResponse) =>
  res.cookies.find((cookie) => cookie.name.startsWith('sso_tx_'));

describe('MCP consent with SSO', () => {
  let t: TestApp;
  let sites: LinkSites;
  let idp: OidcProvider;
  let clientId: string;

  const authorizeUrl = () => {
    const query = new URLSearchParams({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: CALLBACK,
      code_challenge: CHALLENGE,
      code_challenge_method: 'S256',
      state: STATE,
      scope: 'closet:read closet:write',
      resource: RESOURCE,
    });
    return `/oauth/authorize?${query}`;
  };

  const consentPage = async () => {
    const res = await t.inject({
      method: 'GET',
      url: authorizeUrl(),
      anonymous: true,
      headers: uniqueClient(),
    });
    expect(res.statusCode, res.body).toBe(200);
    const field = /name="consent" value="([^"]+)"/.exec(res.body)?.[1];
    if (!field) throw new Error('no consent field');
    return { res, field };
  };

  const post = (payload: Record<string, string>) =>
    t.inject({
      method: 'POST',
      url: '/oauth/authorize',
      anonymous: true,
      payload,
      headers: uniqueClient(),
    });

  /** Allow with SSO, then the provider as `as`; the callback's answer. */
  const allowWithSso = async (as: SignInAs) => {
    const { field } = await consentPage();
    const allowed = await post({
      consent: field,
      decision: 'allow-sso',
      name: 'Claude at work',
      writes: 'on',
    });
    expect(allowed.statusCode, allowed.body).toBe(303);
    const transaction = transactionOf(allowed);
    const back = idp.signIn(String(allowed.headers.location), as);
    return t.inject({
      method: 'GET',
      url: back,
      anonymous: true,
      headers: {
        ...uniqueClient(),
        cookie: `${transaction?.name}=${transaction?.value}`,
      },
    });
  };

  const codeRows = () => t.db.select().from(oauthAuthorizationCode);

  const exchange = (code: string) =>
    t.inject({
      method: 'POST',
      url: '/oauth/token',
      anonymous: true,
      sameOrigin: false,
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        host: MCP_HOST,
        ...uniqueClient(),
      },
      payload: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        code_verifier: VERIFIER,
        redirect_uri: CALLBACK,
        client_id: clientId,
        resource: RESOURCE,
      }).toString(),
    });

  /** A tools/list at /mcp on the public host with `accessToken`. */
  const mcpList = (accessToken: string) =>
    t.inject({
      method: 'POST',
      url: '/mcp',
      anonymous: true,
      sameOrigin: false,
      headers: {
        host: MCP_HOST,
        authorization: `Bearer ${accessToken}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    });

  const codeOf = (res: LightMyRequestResponse) => {
    const location = new URL(String(res.headers.location));
    return location.searchParams.get('code') ?? '';
  };

  beforeAll(async () => {
    sites = await startLinkSites({ protocol: 'http/1.1' });
    idp = createOidcProvider();
    t = await createTestApp(
      {
        SITE_URL,
        ALLOWED_HOSTS: MCP_HOST,
        MCP_PUBLIC_URL: RESOURCE,
        ...idp.env,
      },
      {
        outboundFetch: sites.outboundFetch,
        signInAccountMax: 1000,
        sso: idp.options,
      },
    );
    await t.register(UNLINKED);
    await linkIdentity(t.db, {
      userId: t.owner.id,
      issuer: OIDC_ISSUER,
      subject: OWNER_SUBJECT,
    });
  });

  afterAll(async () => {
    await t?.cleanup();
    await sites?.close();
  });

  beforeEach(async () => {
    idp.down = false;
    await t.db.delete(oauthAuthorizationCode);
    const id = sites.secureUrl('/client.json');
    sites.serve('/client.json', {
      type: 'application/json; charset=utf-8',
      body: JSON.stringify({
        client_id: id,
        client_name: 'Claude',
        redirect_uris: [CALLBACK],
      }),
    });
    clientId = id;
  });

  it('shows the consent first: Allow with SSO, the password collapsed, the provider allowed as a form target', async () => {
    const { res } = await consentPage();
    const html = unescapeHtml(res.body);
    expect(html).toContain("Allow: you'll confirm with SSO");
    expect(html).toContain('value="allow-sso"');
    expect(html).toMatch(
      /<details[^>]*>\s*<summary[^>]*>\s*Use password instead/,
    );
    expect(res.headers['content-security-policy']).toContain(
      `form-action 'self' https://claude.ai ${OIDC_ISSUER}`,
    );
  });

  it('Allow goes to the provider with max_age=0 and prompt=login, writing no code yet', async () => {
    const { field } = await consentPage();
    const allowed = await post({ consent: field, decision: 'allow-sso' });
    expect(allowed.statusCode).toBe(303);
    const params = new URL(String(allowed.headers.location)).searchParams;
    expect(params.get('max_age')).toBe('0');
    expect(params.get('prompt')).toBe('login');
    expect(transactionOf(allowed)?.path).toBe('/auth/sso/callback');
    expect(await codeRows()).toEqual([]);
  });

  it('a fresh sign-in as a linked identity writes an epoch-stamped code and redirects to the client, signing nobody in', async () => {
    const back = await allowWithSso({ subject: OWNER_SUBJECT });
    expect(back.statusCode, back.body).toBe(303);
    const location = new URL(String(back.headers.location));
    expect(`${location.origin}${location.pathname}`).toBe(CALLBACK);
    expect(location.searchParams.get('state')).toBe(STATE);
    expect(location.searchParams.get('iss')).toBe(ISSUER);
    expect(back.cookies.find((c) => c.name === 'access_token')).toBeUndefined();
    const [row] = await codeRows();
    const [owner] = await t.db
      .select({ epoch: user.credentialEpoch })
      .from(user)
      .where(eq(user.id, t.owner.id));
    expect(row).toMatchObject({
      userId: t.owner.id,
      name: 'Claude at work',
      readOnly: false,
      ownWardrobeOnly: false,
      credentialEpoch: owner.epoch,
    });
    const token = await exchange(codeOf(back));
    expect(token.statusCode, token.body).toBe(200);
  });

  it.each<[string, number | null]>([
    ['an auth_time from before the Allow', Math.floor(Date.now() / 1000) - 600],
    ['no auth_time', null],
  ])(
    'refuses %s with the consent page, never a redirect, and no code',
    async (_label, authTime) => {
      const back = await allowWithSso({ subject: OWNER_SUBJECT, authTime });
      expect(back.statusCode).toBe(400);
      const html = unescapeHtml(back.body);
      expect(html).toContain("SSO didn't ask you to sign in again");
      expect(html).toContain('error=access_denied');
      expect(await codeRows()).toEqual([]);
    },
  );

  it('refuses an identity no account is linked to', async () => {
    const back = await allowWithSso({ subject: 'sub-nobody' });
    expect(back.statusCode).toBe(400);
    expect(unescapeHtml(back.body)).toContain(
      "isn't linked to an account here",
    );
    expect(await codeRows()).toEqual([]);
  });

  it('refuses the password of an account linked to SSO; an unlinked one keeps it', async () => {
    const { field } = await consentPage();
    const linked = await post({
      consent: field,
      decision: 'allow',
      email: OWNER_EMAIL,
      password: TEST_PASSWORD,
      name: 'Claude',
    });
    expect(linked.statusCode).toBe(400);
    expect(unescapeHtml(linked.body)).toContain(
      'This account confirms with SSO',
    );
    expect(await codeRows()).toEqual([]);
    const unlinked = await post({
      consent: field,
      decision: 'allow',
      email: UNLINKED,
      password: TEST_PASSWORD,
      name: 'Claude',
    });
    expect(unlinked.statusCode).toBe(303);
  });

  it('fails closed with the provider down: the page again, a 503, no code', async () => {
    idp.down = true;
    const { field } = await consentPage();
    const allowed = await post({ consent: field, decision: 'allow-sso' });
    expect(allowed.statusCode).toBe(503);
    expect(unescapeHtml(allowed.body)).toContain("SSO can't be reached");
    expect(transactionOf(allowed)).toBeUndefined();
    expect(await codeRows()).toEqual([]);
  });

  it('an unlink between the consent and the exchange ends the code, then the grant', async () => {
    const back = await allowWithSso({ subject: OWNER_SUBJECT });
    // The code was stamped before the bump: it mints nothing after.
    await unlinkIdentity(t.db, t.owner.id, OIDC_ISSUER);
    const refused = await exchange(codeOf(back));
    expect(refused.statusCode).toBe(400);
    expect(JSON.parse(refused.body)).toMatchObject({ error: 'invalid_grant' });
    await linkIdentity(t.db, {
      userId: t.owner.id,
      issuer: OIDC_ISSUER,
      subject: OWNER_SUBJECT,
    });
    // A grant minted now is ended by the next unlink.
    const again = await allowWithSso({ subject: OWNER_SUBJECT });
    const granted = await exchange(codeOf(again));
    expect(granted.statusCode, granted.body).toBe(200);
    const { access_token: accessToken } = JSON.parse(granted.body) as {
      access_token: string;
    };
    await unlinkIdentity(t.db, t.owner.id, OIDC_ISSUER);
    expect((await mcpList(accessToken)).statusCode).toBe(401);
    const rows = await t.db
      .select({ revokedAt: personalAccessToken.revokedAt })
      .from(personalAccessToken)
      .where(eq(personalAccessToken.userId, t.owner.id));
    // Out of force by its stamp: no row was revoked by the bump.
    expect(rows.every((row) => row.revokedAt === null)).toBe(true);
    await linkIdentity(t.db, {
      userId: t.owner.id,
      issuer: OIDC_ISSUER,
      subject: OWNER_SUBJECT,
    });
  });

  it('break-glass changes no epoch: a live grant keeps working', async () => {
    const back = await allowWithSso({ subject: OWNER_SUBJECT });
    const granted = await exchange(codeOf(back));
    expect(granted.statusCode).toBe(200);
    const [before] = await t.db
      .select({ epoch: user.credentialEpoch })
      .from(user)
      .where(eq(user.id, t.owner.id));
    const { url } = await mintBreakGlassCode(t.db, t.owner.id, SITE_URL);
    const spent = await t.inject({
      method: 'POST',
      url: '/auth/break-glass',
      anonymous: true,
      payload: { code: url.split('/').pop() ?? '' },
      headers: uniqueClient(),
    });
    expect(spent.statusCode).toBe(303);
    const [after] = await t.db
      .select({ epoch: user.credentialEpoch })
      .from(user)
      .where(eq(user.id, t.owner.id));
    expect(after.epoch).toBe(before.epoch);
    const { access_token: accessToken } = JSON.parse(granted.body) as {
      access_token: string;
    };
    expect((await mcpList(accessToken)).statusCode).toBe(200);
  });

  it('the callback and the consent are a 404 on the public MCP host', async () => {
    const res = await t.inject({
      method: 'GET',
      url: '/auth/sso/callback?state=x&code=y',
      anonymous: true,
      headers: { host: MCP_HOST },
    });
    expect(res.statusCode).toBe(404);
    const consent = await t.inject({
      method: 'GET',
      url: authorizeUrl(),
      anonymous: true,
      headers: { host: MCP_HOST },
    });
    expect(consent.statusCode).toBe(404);
  });
});
