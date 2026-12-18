import type { FastifyReply } from 'fastify';
import type { IdentityProvider } from './idp';
import { subjectPrefix } from './queries';
import type { SsoPurpose, SsoTransactions } from './transaction';

/**
 * One round trip to the identity provider, as every caller begins it (the
 * sign-in, the step-up link, the OAuth consent's Allow: src/web/oauth) and
 * judges a step-up's freshness at its callback.
 */

/**
 * A step-up's `auth_time` may be this much older than the round trip's
 * start (whole seconds on both sides, and two hosts' clocks): SSO rule 3's
 * check, as finplat's oidc_login.
 */
export const AUTH_TIME_SKEW_SECONDS = 5;

/**
 * Whether the provider authenticated the person after the step-up began
 * (rules 3 and 5): a missing `auth_time` is refused, since a provider that
 * ignores `max_age=0` would otherwise answer from its old session.
 */
export function freshStepUp(
  authTime: number | undefined,
  requestedAt: number,
): boolean {
  return (
    authTime !== undefined && authTime >= requestedAt - AUTH_TIME_SKEW_SECONDS
  );
}

/**
 * Where to send the browser for `purpose`, its transaction sealed on
 * `reply`; `unavailable` when the provider cannot be reached, `too-large`
 * when the transaction would not fit a cookie (only a consent's can).
 */
export async function startRoundTrip(
  idp: IdentityProvider,
  transactions: SsoTransactions,
  reply: FastifyReply,
  purpose: SsoPurpose,
  stepUp: boolean,
): Promise<URL | 'unavailable' | 'too-large'> {
  const secrets = idp.newSecrets();
  const url = await idp.authorizationUrl(secrets, { stepUp });
  if (!(url instanceof URL)) return 'unavailable';
  const sealed = transactions.begin(reply, {
    secrets,
    purpose,
    requestedAt: Math.floor(Date.now() / 1000),
  });
  return sealed ? url : 'too-large';
}

/** An identity as a log line names it: issuer, the subject's first 8 characters, the client. */
export function identityLabel(idp: IdentityProvider, subject: string): string {
  return `issuer ${idp.issuer}, sub ${subjectPrefix(subject)}, client ${idp.clientId}`;
}
