import { Type } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { sql } from 'drizzle-orm';
import jwt from 'jsonwebtoken';
import { user } from '../../db/schema';

/**
 * The session token's claims. The format is the one @nestjs/jwt issued
 * before the port (HS256, the same claims), so cookies set before a deploy
 * stay valid after it, within SESSION_LIFETIME_SECONDS of their `iat`.
 */
interface SessionClaims {
  userId: number;
  email: string | null;
  /**
   * Password fingerprint: the last 8 characters of the user's bcrypt hash.
   * The session resolver compares it on every request, so changing the
   * password ends every session issued before the change.
   */
  pwf: string;
  /**
   * The database's restore epoch the token was issued under
   * (restoreEpochSql), absent while it was never restored. The session
   * resolver compares it on every request, so the post-restore command's
   * bump ends every session issued before the restore (#908), which the
   * fingerprint cannot: the restore brings back the old hashes too.
   */
  sep?: string;
  /**
   * The user's session version the token was issued under (the
   * `session_version` column). Absent in tokens issued before #700, which
   * verify() reads as 0, the column's default, so the deploy signed nobody
   * out. "Sign out everywhere" and a new password bump it, so the resolver
   * refuses every token issued before, without a session table.
   */
  sv: number;
  /**
   * Opened through the identity provider (src/web/sso). Once expired, such
   * a session is sent back there to sign in again, rather than to the login
   * page (createSessionHook): the provider's own session usually answers
   * without a prompt, and the device keeps its caches (expiredSession).
   */
  sso?: true;
}

/**
 * A session's absolute life (SSO rule 3: 30 days), counted from its `iat`
 * and never extended: nothing reissues a cookie but a sign-in, a new
 * password or Sign out everywhere, each of which proved the person. Tokens
 * issued before 2026-12-18 carry a 365-day `exp`; verify() caps them by
 * `iat` too, so the cap holds for every session from the deploy on.
 */
export const SESSION_LIFETIME_SECONDS = 30 * 24 * 60 * 60;

/**
 * How long the cookie outlives its token: an expired session is still
 * recognised for this long (whose it was, and how it was opened), so the
 * device keeps its caches and outbox and is sent to sign in again as the
 * same person (expiredSession, session.ts; SSO rule 8). Past it the
 * browser drops the cookie and the device is simply signed out.
 */
export const EXPIRED_SESSION_GRACE_SECONDS = 30 * 24 * 60 * 60;

/**
 * How many trailing characters of the bcrypt hash a token carries as `pwf`.
 * The session lookup computes the same suffix in SQL (passwordFingerprintSql),
 * so the hash itself never leaves the database on a request.
 */
const PASSWORD_FINGERPRINT_LENGTH = 8;

export function passwordFingerprint(passwordHash: string): string {
  return passwordHash.slice(-PASSWORD_FINGERPRINT_LENGTH);
}

/**
 * passwordFingerprint in SQL, over the `user` row in scope: what the session
 * lookup reads (findSessionAccount) and what a write that must not outlive
 * its session rechecks under the user's row lock (upsertDevice).
 */
export const passwordFingerprintSql = sql<string>`right(${user.password}, ${PASSWORD_FINGERPRINT_LENGTH})`;

/**
 * What a session was opened with, for a write that must not outlive it: its
 * token's password fingerprint and session version. sessionStillOpenSql
 * rechecks both against the `user` row it locked.
 */
export interface SessionStamp {
  fingerprint: string;
  version: number;
}

/**
 * Whether the `user` row in scope still opens a session stamped `stamp`:
 * the password and the session version unchanged since it was issued. The
 * writes that recheck their session under the user's row lock take it
 * (upsertDevice, createInvite), so a bump committed while they waited
 * stores nothing.
 */
export function sessionStillOpenSql(stamp: SessionStamp) {
  return sql`(${passwordFingerprintSql} = ${stamp.fingerprint} and ${user.sessionVersion} = ${stamp.version})`;
}

/**
 * A session token's payload, as signed. An audience is never one: our
 * other HS256 tokens on the same secret (the OAuth consent's field, SSO's
 * transaction) carry one; a session never does. `iat` and `exp` are
 * required: the lifetime is judged from them (verify).
 */
const SessionPayload = Type.Object({
  userId: Type.Number(),
  email: Type.Optional(Type.Unknown()),
  pwf: Type.String(),
  sep: Type.Optional(Type.String()),
  sv: Type.Optional(Type.Integer()),
  sso: Type.Optional(Type.Literal(true)),
  iat: Type.Number(),
  exp: Type.Number(),
  aud: Type.Optional(Type.Never()),
});

/** A verified payload's session claims, or undefined for one that is not a session's. */
function claimsOf(
  decoded: jwt.JwtPayload,
): { claims: SessionClaims; iat: number; exp: number } | undefined {
  if (!Value.Check(SessionPayload, decoded)) return undefined;
  const { userId, email, pwf, sep, sv = 0, sso, iat, exp } = decoded;
  return {
    claims: {
      userId,
      email: typeof email === 'string' ? email : null,
      pwf,
      ...(sep === undefined ? {} : { sep }),
      sv,
      ...(sso === true ? { sso } : {}),
    },
    iat,
    exp,
  };
}

/**
 * A token signed with our secret, and whether its life is over. An expired
 * one is still read (its account and stamps are judged as a live one's), so
 * the resolver can tell a session that ran out from one that was ended.
 */
export interface VerifiedSession {
  claims: SessionClaims;
  expired: boolean;
}

export interface SessionTokens {
  /**
   * `user` is a row its caller read or wrote in the statement that decided
   * the session (a sign-in's lookup, the insert, a bump's RETURNING), so a
   * token always carries the version current at that statement. `via`
   * says how the person proved themselves: `sso` marks the token (the
   * `sso` claim); a reissue after a new password or Sign out everywhere
   * is `password`.
   */
  issue(
    user: {
      id: number;
      email: string | null;
      password: string;
      sessionEpoch: string | null;
      sessionVersion: number;
    },
    via?: 'password' | 'sso',
  ): string;
  /**
   * The claims of a well-formed token signed with our secret, expired or
   * not; else undefined (a forged, garbled or foreign token).
   */
  verify(token: string, now?: Date): VerifiedSession | undefined;
}

/**
 * Signs and verifies session tokens with ACCESS_TOKEN_SECRET. Built once by
 * createApp() and shared by the session resolver (every request) and the
 * routes that sign someone in.
 */
export function createSessionTokens(secret: string): SessionTokens {
  return {
    issue(user, via = 'password') {
      const claims: SessionClaims = {
        userId: user.id,
        email: user.email,
        pwf: passwordFingerprint(user.password),
        ...(user.sessionEpoch === null ? {} : { sep: user.sessionEpoch }),
        sv: user.sessionVersion,
        ...(via === 'sso' ? { sso: true } : {}),
      };
      return jwt.sign(claims, secret, {
        algorithm: 'HS256',
        expiresIn: SESSION_LIFETIME_SECONDS,
      });
    },
    verify(token, now = new Date()) {
      let decoded: string | jwt.JwtPayload;
      try {
        // Pinned to the one algorithm we sign with, so a token cannot pick
        // its own verification. Expiry is judged below, so an expired
        // token still says whose it was.
        decoded = jwt.verify(token, secret, {
          algorithms: ['HS256'],
          ignoreExpiration: true,
        });
      } catch {
        return undefined;
      }
      const read = typeof decoded === 'string' ? undefined : claimsOf(decoded);
      if (!read) return undefined;
      const { claims, iat, exp } = read;
      const end = Math.min(exp, iat + SESSION_LIFETIME_SECONDS);
      return { claims, expired: now.getTime() / 1000 >= end };
    },
  };
}
