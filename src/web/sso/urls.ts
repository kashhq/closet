/**
 * SSO's paths (src/web/sso/AGENTS.md). A module of its own, free of
 * Fastify, because the worker's bundle imports it (bypassesWorker,
 * src/web/page-cache.ts: the worker never handles a sign-in round trip).
 */

/** Every SSO path is under it: the worker leaves them all alone. */
export const SSO_PATH_PREFIX = '/auth/sso/';

/** Starts a sign-in at the identity provider (GET, `?returnTo=`). */
export const SSO_START_PATH = '/auth/sso/start';

/**
 * Where the provider sends the browser back, and the path of the
 * transaction cookie. Registered at the provider as
 * `<SITE_URL origin>/auth/sso/callback`, exactly.
 */
export const SSO_CALLBACK_PATH = '/auth/sso/callback';

/** Links the signed-in account to its identity (opened by hand, never linked from a page). */
export const SSO_LINK_PATH = '/auth/sso/link';

/** A `make break-glass` code's page (`/auth/break-glass/<code>`) and its POST. */
export const BREAK_GLASS_PATH = '/auth/break-glass';

/**
 * The login page's parameter naming why an SSO sign-in came back
 * refused (SsoRefusal), worded there.
 */
export const SSO_REFUSAL_PARAM = 'sso';

/** The redirect URI the provider must have registered for this client, exactly. */
export function ssoRedirectUri(siteUrl: string): string {
  return `${new URL(siteUrl).origin}${SSO_CALLBACK_PATH}`;
}
