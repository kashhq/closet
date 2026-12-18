import type { FastifyRequest } from 'fastify';

/**
 * A session that ran out, rather than one that was ended: its token is
 * ours, its account still there and every stamp still the account's (no
 * new password, no Sign out everywhere, no restore since), only its life
 * is over (SESSION_LIFETIME_SECONDS). The device is the same person's, so
 * nothing of theirs is dropped (no Clear-Site-Data, no X-Session-Ended: the
 * worker keeps its caches, the outbox its writes), and the session gate
 * sends a session opened through SSO back there (createSessionHook; SSO
 * rule 8).
 */
export interface ExpiredSession {
  userId: number;
  /** Opened through the identity provider (the token's `sso` claim). */
  viaSso: boolean;
}

/** The expired session a request's cookie carried, by request (ExpiredSession). */
const expiredSessions = new WeakMap<FastifyRequest, ExpiredSession>();

/**
 * The session this request's cookie held until it ran out, if that is why
 * it has none: the session gate's choice of where to sign in again, the
 * login page's "Signed out" notice, and startSession's test of whose
 * session a sign-in replaces.
 */
export function expiredSession(
  request: FastifyRequest,
): ExpiredSession | undefined {
  return expiredSessions.get(request);
}

/** The resolver's record of an expired session (createSessionResolver, session.ts). */
export function rememberExpiredSession(
  request: FastifyRequest,
  expired: ExpiredSession,
): void {
  expiredSessions.set(request, expired);
}
