import { type Static, Type } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import type { FastifyReply, FastifyRequest } from 'fastify';
import jwt from 'jsonwebtoken';
import type { AuthorizationSecrets } from './idp';
import { SSO_CALLBACK_PATH } from './urls';

/**
 * The transaction cookie (SSO rule 1): what one round trip to the identity
 * provider must find again at the callback, signed and bound to this
 * browser. An HS256 JWT on ACCESS_TOKEN_SECRET with its own audience (as
 * the OAuth consent's field, src/web/oauth/consent-token.ts): a session
 * token has no `aud` and the session's verify refuses any token that has
 * one, and this carries no `userId` or `pwf`. Signed, not encrypted: the
 * PKCE verifier is readable by the browser that holds it, which is the
 * browser it belongs to.
 *
 * The cookie is httpOnly, `SameSite=Lax` (the provider's redirect back is a
 * top-level GET, which Lax sends it on), Secure on https, and scoped to the
 * callback's path, so no other request carries it; 10 minutes. The
 * callback clears it whatever the outcome, so it is one attempt. Its name
 * carries the start of the state (`sso_tx_<12 characters>`), so two round
 * trips in one browser (two windows whose sessions ran out together) each
 * find their own; the signed state inside must still equal the callback's.
 */
const TRANSACTION_COOKIE_PREFIX = 'sso_tx_';
const STATE_NAME_LENGTH = 12;

/** The transaction cookie's name for a round trip's `state` (base64url: cookie-name safe). */
export function transactionCookieName(state: string): string {
  return `${TRANSACTION_COOKIE_PREFIX}${state.slice(0, STATE_NAME_LENGTH)}`;
}
const TRANSACTION_AUDIENCE = 'sso-transaction';
export const TRANSACTION_LIFETIME_SECONDS = 10 * 60;

/**
 * What the round trip is for: `sign-in`, or `link` (a signed-in account
 * adding its identity at a fresh step-up, which `userId` names).
 */
export type SsoPurpose =
  | { kind: 'sign-in'; returnTo: string }
  | { kind: 'link'; userId: number };

export interface SsoTransaction {
  secrets: AuthorizationSecrets;
  purpose: SsoPurpose;
  /** When the round trip began, in whole seconds: a step-up's `auth_time` must not be older (rules 3, 5). */
  requestedAt: number;
}

// Short names: the cookie rides every callback.
const TransactionClaims = Type.Object({
  st: Type.String(),
  no: Type.String(),
  cv: Type.String(),
  at: Type.Integer(),
  rt: Type.Optional(Type.String()),
  uid: Type.Optional(Type.Integer()),
});
type TransactionClaims = Static<typeof TransactionClaims>;

export interface SsoTransactions {
  /** Seals `transaction` into the cookie on `reply`. */
  begin(reply: FastifyReply, transaction: SsoTransaction): void;
  /**
   * The transaction of the callback's `state`, or undefined (none, expired,
   * forged, another round trip's); its cookie is cleared on `reply` either
   * way.
   */
  end(
    request: FastifyRequest,
    reply: FastifyReply,
    state: string | undefined,
  ): SsoTransaction | undefined;
}

/** Built once by createApp (WebOptions.ssoTransactions); `issuer` is SITE_URL's origin. */
export function createSsoTransactions(
  secret: string,
  issuer: string,
): SsoTransactions {
  const cookieOptions = (request: FastifyRequest) =>
    ({
      path: SSO_CALLBACK_PATH,
      httpOnly: true,
      sameSite: 'lax',
      // As sessionCookieOptions (src/web/auth/session.ts): Secure exactly
      // when this request arrived over https, through TRUSTED_PROXIES.
      secure: request.protocol === 'https',
    }) as const;

  return {
    begin(reply, { secrets, purpose, requestedAt }) {
      const claims: TransactionClaims = {
        st: secrets.state,
        no: secrets.nonce,
        cv: secrets.codeVerifier,
        at: requestedAt,
        ...(purpose.kind === 'sign-in'
          ? { rt: purpose.returnTo }
          : { uid: purpose.userId }),
      };
      const sealed = jwt.sign(claims, secret, {
        algorithm: 'HS256',
        audience: TRANSACTION_AUDIENCE,
        issuer,
        expiresIn: TRANSACTION_LIFETIME_SECONDS,
      });
      reply.setCookie(transactionCookieName(secrets.state), sealed, {
        ...cookieOptions(reply.request),
        maxAge: TRANSACTION_LIFETIME_SECONDS,
      });
    },

    end(request, reply, state) {
      if (!state) return undefined;
      const name = transactionCookieName(state);
      const sealed = request.cookies?.[name];
      if (sealed === undefined) return undefined;
      reply.clearCookie(name, cookieOptions(request));
      let decoded: string | jwt.JwtPayload;
      try {
        decoded = jwt.verify(sealed, secret, {
          algorithms: ['HS256'],
          audience: TRANSACTION_AUDIENCE,
          issuer,
        });
      } catch {
        return undefined;
      }
      if (typeof decoded === 'string') return undefined;
      const transaction = transactionOf(decoded);
      return transaction?.secrets.state === state ? transaction : undefined;
    },
  };
}

/** The claims as a transaction, or undefined for a garbled (or forged) set. */
function transactionOf(claims: jwt.JwtPayload): SsoTransaction | undefined {
  if (!Value.Check(TransactionClaims, claims)) return undefined;
  const { st, no, cv, at, rt, uid } = claims;
  // Exactly one purpose.
  if ((rt === undefined) === (uid === undefined)) return undefined;
  return {
    secrets: { state: st, nonce: no, codeVerifier: cv },
    requestedAt: at,
    purpose:
      uid === undefined
        ? { kind: 'sign-in', returnTo: rt ?? '/' }
        : { kind: 'link', userId: uid },
  };
}
