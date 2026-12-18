import jwt from 'jsonwebtoken';
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import type { CustomFetchOptions } from 'openid-client';
import type { IdentityProviderOptions } from '../../src/web/sso/idp';

/**
 * An OIDC identity provider in memory, for the SSO specs: discovery, JWKS
 * and the token and userinfo endpoints answered through openid-client's customFetch
 * (AppOptions.sso), so no request leaves the process. `signIn` plays the
 * person at the provider: it reads the authorization URL closet built and
 * answers the callback URL the provider would redirect to. What the ID
 * token says (subject, auth_time, a wrong nonce or audience) is the
 * spec's to choose, so each check has a case.
 */
export const OIDC_ISSUER = 'https://auth.example.com';
export const OIDC_CLIENT_ID = 'closet';
export const OIDC_CLIENT_SECRET = 'oidc-client-secret-for-the-specs';

export interface SignInAs {
  subject: string;
  /** `auth_time`; the provider's clock by default, `null` for none. */
  authTime?: number | null;
  nonce?: string;
  audience?: string;
  azp?: string;
  /** The provider sends the browser back with this error instead. */
  error?: string;
  /**
   * What the userinfo endpoint answers for this sign-in's access token
   * besides `sub` (email, email_verified, names); `sub` itself may be
   * overridden to play a provider answering for someone else.
   */
  profile?: Record<string, unknown>;
}

interface IssuedCode {
  clientId: string;
  redirectUri: string;
  challenge: string;
  claims: Record<string, unknown>;
  userinfo: Record<string, unknown>;
}

export interface OidcProvider {
  options: IdentityProviderOptions;
  /** SSO_ISSUER, SSO_CLIENT_ID and SSO_CLIENT_SECRET for createTestApp. */
  env: Record<string, string>;
  /** The provider is unreachable while true (every fetch fails, as with no route). */
  down: boolean;
  /** Each authorization request closet sent, as its parameters. */
  requests: URLSearchParams[];
  /** How many userinfo requests closet made (only a sign-up reads it). */
  userinfoCalls: number;
  /** The callback path and query the browser comes back with. */
  signIn(authorizationUrl: string, as: SignInAs): string;
}

export function createOidcProvider(): OidcProvider {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
  });
  const kid = 'spec-key';
  const jwk = {
    ...publicKey.export({ format: 'jwk' }),
    kid,
    alg: 'RS256',
    use: 'sig',
  };
  const codes = new Map<string, IssuedCode>();
  /** Each access token the token endpoint issued, to its userinfo claims. */
  const accessTokens = new Map<string, Record<string, unknown>>();
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    });

  const provider: OidcProvider = {
    down: false,
    requests: [],
    userinfoCalls: 0,
    env: {
      SSO_ISSUER: OIDC_ISSUER,
      SSO_CLIENT_ID: OIDC_CLIENT_ID,
      SSO_CLIENT_SECRET: OIDC_CLIENT_SECRET,
    },
    options: {
      fetch: (url, init) => {
        if (provider.down) return Promise.reject(new TypeError('fetch failed'));
        return Promise.resolve(answer(url, init));
      },
    },
    signIn(authorizationUrl, as) {
      const params = new URL(authorizationUrl).searchParams;
      provider.requests.push(params);
      const back = new URL(params.get('redirect_uri') ?? '');
      back.searchParams.set('state', params.get('state') ?? '');
      if (as.error) {
        back.searchParams.set('error', as.error);
        return `${back.pathname}${back.search}`;
      }
      const code = randomBytes(16).toString('hex');
      const now = Math.floor(Date.now() / 1000);
      codes.set(code, {
        clientId: params.get('client_id') ?? '',
        redirectUri: params.get('redirect_uri') ?? '',
        challenge: params.get('code_challenge') ?? '',
        claims: {
          sub: as.subject,
          aud: as.audience ?? OIDC_CLIENT_ID,
          nonce: as.nonce ?? params.get('nonce'),
          ...(as.authTime === null ? {} : { auth_time: as.authTime ?? now }),
          ...(as.azp === undefined ? {} : { azp: as.azp }),
        },
        userinfo: { sub: as.subject, ...as.profile },
      });
      back.searchParams.set('code', code);
      back.searchParams.set('iss', OIDC_ISSUER);
      return `${back.pathname}${back.search}`;
    },
  };

  /** What the provider answers at `url`: discovery, the keys, the token endpoint. */
  function answer(url: string, init: CustomFetchOptions): Response {
    const { pathname } = new URL(url);
    if (pathname === '/.well-known/openid-configuration') {
      return json({
        issuer: OIDC_ISSUER,
        authorization_endpoint: `${OIDC_ISSUER}/api/oidc/authorization`,
        token_endpoint: `${OIDC_ISSUER}/api/oidc/token`,
        userinfo_endpoint: `${OIDC_ISSUER}/api/oidc/userinfo`,
        jwks_uri: `${OIDC_ISSUER}/jwks.json`,
        response_types_supported: ['code'],
        subject_types_supported: ['public'],
        id_token_signing_alg_values_supported: ['RS256'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['client_secret_basic'],
      });
    }
    if (pathname === '/jwks.json') return json({ keys: [jwk] });
    if (pathname === '/api/oidc/token') return token(init);
    if (pathname === '/api/oidc/userinfo') return userinfo(init);
    return json({ error: 'not_found' }, 404);
  }

  /** The token endpoint: client_secret_basic, the code once, PKCE S256. */
  function token(init: CustomFetchOptions) {
    if (!basicCredentialsMatch(new Headers(init.headers))) {
      return json({ error: 'invalid_client' }, 401);
    }
    const raw = typeof init.body === 'string' ? init.body : '';
    const body =
      init.body instanceof URLSearchParams
        ? init.body
        : new URLSearchParams(raw);
    const issued = codes.get(body.get('code') ?? '');
    codes.delete(body.get('code') ?? '');
    const verifier = body.get('code_verifier') ?? '';
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    if (
      !issued ||
      issued.redirectUri !== body.get('redirect_uri') ||
      issued.challenge !== challenge
    ) {
      return json({ error: 'invalid_grant' }, 400);
    }
    const idToken = jwt.sign(issued.claims, privateKey, {
      algorithm: 'RS256',
      keyid: kid,
      issuer: OIDC_ISSUER,
      expiresIn: 300,
    });
    const accessToken = randomBytes(16).toString('hex');
    accessTokens.set(accessToken, issued.userinfo);
    return json({
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: 300,
      id_token: idToken,
    });
  }

  /** The userinfo endpoint: the bearer access token's claims, as JSON. */
  function userinfo(init: CustomFetchOptions) {
    provider.userinfoCalls += 1;
    const value = new Headers(init.headers).get('authorization') ?? '';
    const claims = accessTokens.get(value.replace(/^Bearer /, ''));
    if (!claims) return json({ error: 'invalid_token' }, 401);
    return json(claims);
  }

  return provider;
}

/**
 * client_secret_basic as RFC 6749 2.3.1 has it: each half form-urlencoded,
 * then base64 (openid-client encodes `-` as `%2D`), so the server decodes.
 */
function basicCredentialsMatch(headers: Headers): boolean {
  const value = headers.get('authorization') ?? '';
  if (!value.startsWith('Basic ')) return false;
  const [id, secret] = Buffer.from(value.slice(6), 'base64')
    .toString('utf8')
    .split(':')
    .map((half) => decodeURIComponent(half.replace(/\+/g, ' ')));
  return id === OIDC_CLIENT_ID && secret === OIDC_CLIENT_SECRET;
}
