import * as oidc from 'openid-client';

/**
 * A step-up's authorization parameters. `prompt=login` is what forces the
 * re-authentication; `max_age` is there so the provider must return
 * `auth_time`, which the callback checks against the start (the real
 * guarantee). It is 1, never 0: Authelia 4.39.28's `RequestFormRequiresLogin`
 * (internal/oidc/util.go) returns `age == 0 || ... ||
 * authenticated.Add(age*time.Second).Before(requested)`, so `max_age=0`
 * demands a login even straight after the one it just did; its consent page
 * then fails with "Failed to confirm your identity" and never calls back.
 */
export const STEP_UP_PARAMS = { prompt: 'login', max_age: '1' } as const;

/**
 * The identity provider as closet's one OIDC client sees it (SSO rule 1):
 * every protocol step goes through openid-client (panva), never
 * hand-written token code. Authorization code + PKCE S256, a nonce and a
 * state, client_secret_basic, scope `openid` alone (the subject is the
 * identity; nothing else is read), and the ID token's `iss`, `aud`, `exp`,
 * `iat`, signature and nonce checked by the library; `azp`, when present,
 * checked here. Logs nothing: the routes log each outcome (routes.tsx).
 */

/** The provider settings, from SSO_ISSUER, SSO_CLIENT_ID and SSO_CLIENT_SECRET. */
export interface SsoSettings {
  issuer: string;
  clientId: string;
  clientSecret: string;
  /** `<SITE_URL origin>/auth/sso/callback`, exactly as registered. */
  redirectUri: string;
}

/** What the browser carries through the round trip (the transaction cookie). */
export interface AuthorizationSecrets {
  state: string;
  nonce: string;
  codeVerifier: string;
}

/**
 * Why a round trip yielded no identity. `unavailable`: the provider could
 * not be reached or answered with a server error; `denied`: it sent the
 * browser back with an error (the person cancelled, or it refused them);
 * `invalid`: anything that failed a check (a state, a code, a signature,
 * a claim).
 */
export type IdpFailure = 'unavailable' | 'denied' | 'invalid';

export type Identified =
  | {
      ok: true;
      subject: string;
      /** The ID token's `auth_time`, when it has one (whole seconds). */
      authTime: number | undefined;
    }
  | { ok: false; failure: IdpFailure; detail: string };

export interface IdentityProvider {
  readonly issuer: string;
  readonly clientId: string;
  /** A fresh state, nonce and PKCE verifier for one round trip. */
  newSecrets(): AuthorizationSecrets;
  /**
   * Where to send the browser. Discovers the provider afresh each time
   * (one small fetch per sign-in), so a provider that is down fails here,
   * on closet's own page, instead of stranding the browser on an error
   * page. `stepUp` asks for a new authentication whatever the provider's
   * session (`STEP_UP_PARAMS`); the callback must then check
   * `auth_time` itself (SSO rule 3: a provider that ignores max_age would
   * otherwise answer from its old session).
   */
  authorizationUrl(
    secrets: AuthorizationSecrets,
    options: { stepUp: boolean },
  ): Promise<URL | IdpFailure>;
  /**
   * The callback's half: the code exchanged at the token endpoint and the
   * ID token checked. `callbackUrl` is the registered redirect URI with the
   * query the browser arrived with.
   */
  identify(
    callbackUrl: URL,
    secrets: AuthorizationSecrets,
  ): Promise<Identified>;
}

/** How long one call to the provider may take before it counts as down. */
const IDP_TIMEOUT_SECONDS = 5;

export interface IdentityProviderOptions {
  /** The specs' stand-in provider (test/support/oidc-provider.ts); production never passes it. */
  fetch?: oidc.CustomFetch;
}

export function createIdentityProvider(
  settings: SsoSettings,
  options: IdentityProviderOptions = {},
): IdentityProvider {
  // The configuration the last discovery returned: the callback reuses it,
  // so a sign-in costs one discovery, and rediscovers only when the
  // process restarted between the two halves.
  let discovered: oidc.Configuration | undefined;

  const discover = async (): Promise<oidc.Configuration> => {
    const config = await oidc.discovery(
      new URL(settings.issuer),
      settings.clientId,
      { client_secret: settings.clientSecret },
      oidc.ClientSecretBasic(settings.clientSecret),
      {
        timeout: IDP_TIMEOUT_SECONDS,
        ...(options.fetch ? { [oidc.customFetch]: options.fetch } : {}),
      },
    );
    if (options.fetch) config[oidc.customFetch] = options.fetch;
    discovered = config;
    return config;
  };

  return {
    issuer: settings.issuer,
    clientId: settings.clientId,
    newSecrets: () => ({
      state: oidc.randomState(),
      nonce: oidc.randomNonce(),
      codeVerifier: oidc.randomPKCECodeVerifier(),
    }),

    async authorizationUrl(secrets, { stepUp }) {
      let config: oidc.Configuration;
      try {
        config = await discover();
      } catch {
        return 'unavailable';
      }
      return oidc.buildAuthorizationUrl(config, {
        redirect_uri: settings.redirectUri,
        scope: 'openid',
        state: secrets.state,
        nonce: secrets.nonce,
        code_challenge: await oidc.calculatePKCECodeChallenge(
          secrets.codeVerifier,
        ),
        code_challenge_method: 'S256',
        ...(stepUp ? STEP_UP_PARAMS : {}),
      });
    },

    async identify(callbackUrl, secrets) {
      try {
        const config = discovered ?? (await discover());
        const tokens = await oidc.authorizationCodeGrant(config, callbackUrl, {
          pkceCodeVerifier: secrets.codeVerifier,
          expectedState: secrets.state,
          expectedNonce: secrets.nonce,
          idTokenExpected: true,
        });
        const claims = tokens.claims();
        if (!claims) {
          return { ok: false, failure: 'invalid', detail: 'no ID token' };
        }
        // oauth4webapi checks azp only beside a multi-valued aud; SSO rule 1
        // checks it whenever it is there.
        if (claims.azp !== undefined && claims.azp !== settings.clientId) {
          return { ok: false, failure: 'invalid', detail: 'azp mismatch' };
        }
        return {
          ok: true,
          subject: claims.sub,
          authTime:
            typeof claims.auth_time === 'number' &&
            Number.isInteger(claims.auth_time)
              ? claims.auth_time
              : undefined,
        };
      } catch (error) {
        return { ok: false, ...describeFailure(error) };
      }
    },
  };
}

/**
 * The provider's error as a failure and a log detail. The detail is the
 * error's class and code (or the provider's `error` value), never its
 * message, which can quote a claim or a parameter.
 */
function describeFailure(error: unknown): {
  failure: IdpFailure;
  detail: string;
} {
  if (error instanceof oidc.AuthorizationResponseError) {
    return { failure: 'denied', detail: `provider error ${error.error}` };
  }
  if (error instanceof oidc.ResponseBodyError) {
    return { failure: 'invalid', detail: `token endpoint ${error.error}` };
  }
  if (error instanceof TypeError) {
    // fetch's own failure: no route, no DNS, refused, TLS.
    return { failure: 'unavailable', detail: 'unreachable' };
  }
  if (error instanceof oidc.ClientError) {
    const code = error.code ?? 'unknown';
    const down =
      code === 'OAUTH_TIMEOUT' ||
      code === 'OAUTH_ABORT' ||
      code === 'OAUTH_RESPONSE_IS_NOT_CONFORM';
    return { failure: down ? 'unavailable' : 'invalid', detail: code };
  }
  return { failure: 'invalid', detail: 'unexpected error' };
}
