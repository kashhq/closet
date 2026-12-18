import { and, asc, eq, or, sql } from 'drizzle-orm';
import type { Db, Queryable } from '../../db/client';
import { user, userIdentity } from '../../db/schema';
import {
  type AccountRow,
  accountColumns,
  endSessionsIn,
  insertUser,
} from '../auth/queries';

/**
 * Linked identities (SSO rule 2): an account's identities at identity
 * providers, keyed by (issuer, subject), never by email. An unknown
 * identity opens nothing unless SSO_SIGNUP creates its account
 * (createIdentityAccount, a new account only: never one found by email);
 * otherwise a link is made by the CLI (`npm run user:sso`) or by its own
 * account at a fresh step-up (routes.tsx), one identity per account per
 * issuer. Every writer of an identity takes lockIdentity first.
 */

/**
 * The account `subject` at `issuer` is linked to, as a sign-in reads it
 * (accountColumns: the token's hash fingerprint and versions), or
 * undefined for an identity no account has.
 */
export async function findIdentityAccount(
  db: Queryable,
  issuer: string,
  subject: string,
): Promise<AccountRow | undefined> {
  const [row] = await db
    .select(accountColumns)
    .from(userIdentity)
    .innerJoin(user, eq(user.id, userIdentity.userId))
    .where(
      and(eq(userIdentity.issuer, issuer), eq(userIdentity.subject, subject)),
    );
  return row;
}

/** Whether the account has an identity at `issuer` (the link page's question). */
export async function hasIdentity(
  db: Db,
  userId: number,
  issuer: string,
): Promise<boolean> {
  const [row] = await db
    .select({ id: userIdentity.id })
    .from(userIdentity)
    .where(
      and(eq(userIdentity.userId, userId), eq(userIdentity.issuer, issuer)),
    );
  return row !== undefined;
}

/**
 * A link's outcome. `linked` and `already-linked` (this very identity on
 * this account) leave the account linked; the rest refuse: the identity is
 * another account's (`identity-taken`), the account has another identity
 * at this issuer (`account-has-identity`: unlink it first, by the CLI), or
 * the account is gone.
 */
export type LinkOutcome =
  | 'linked'
  | 'already-linked'
  | 'identity-taken'
  | 'account-has-identity'
  | 'no-account';

/**
 * Links `subject` at `issuer` to the account. Under the account's row lock,
 * so two links of one account take turns; the insert skips on either
 * unique constraint, and a skip (a link of the same identity to another
 * account committed in between) is read again and classified, never a 500.
 */
export function linkIdentity(
  db: Db,
  link: { userId: number; issuer: string; subject: string },
): Promise<LinkOutcome> {
  return db.transaction(async (tx) => {
    const [locked] = await tx
      .select({ id: user.id })
      .from(user)
      .where(eq(user.id, link.userId))
      .for('no key update');
    if (!locked) return 'no-account';
    await lockIdentity(tx, link.issuer, link.subject);
    const inserted = await tx
      .insert(userIdentity)
      .values(link)
      .onConflictDoNothing()
      .returning({ id: userIdentity.id });
    if (inserted.length > 0) return 'linked';
    return classifyClash(tx, link);
  });
}

/**
 * The advisory lock every writer of the identity (issuer, subject) takes
 * turns on, held to the transaction's end: two first sign-ins of one
 * person, or a sign-up beside a CLI link, never both insert it. Taken
 * after any account row lock (linkIdentity), never before one.
 */
function lockIdentity(tx: Queryable, issuer: string, subject: string) {
  return tx.execute(
    sql`select pg_advisory_xact_lock(hashtext(${`closet:sso-identity:${issuer}\n${subject}`}))`,
  );
}

/**
 * What a sign-up's write came to. `created`: a new account with this
 * identity; `linked-meanwhile`: the identity found an account after all
 * (another first sign-in of the same person, or a link, committed while
 * this one waited), which the sign-in then opens; `email-taken`: an
 * account holds the address, so nothing was written (an email is never
 * a link key).
 */
export type SignUpOutcome =
  | { outcome: 'created' | 'linked-meanwhile'; account: AccountRow }
  | { outcome: 'email-taken' };

/**
 * A new account for an identity no account has (SSO_SIGNUP, sign-up.ts),
 * and its link, in one transaction: lockIdentity, the lookup again, then
 * insertUser (whose not-exists check refuses a taken address) and the
 * identity. **Never fold the lookup into the lock's statement**: a
 * statement's snapshot predates its lock wait (#189), so the loser of a
 * race would not see the winner's identity. `email` must already be
 * normalized. A taken address that only the unique index caught aborts the
 * transaction (insertUser answers undefined), so its commit is a rollback,
 * as wanted: nothing follows it here.
 */
export function createIdentityAccount(
  db: Db,
  account: NewIdentityAccount,
): Promise<SignUpOutcome> {
  return db.transaction((tx) => createIdentityAccountIn(tx, account));
}

export interface NewIdentityAccount {
  issuer: string;
  subject: string;
  email: string;
  passwordHash: string;
  name: { firstName?: string; lastName?: string };
}

/**
 * createIdentityAccount's statements in the caller's transaction:
 * exported for the race's spec, which holds it open (interleave).
 */
export async function createIdentityAccountIn(
  tx: Queryable,
  account: NewIdentityAccount,
): Promise<SignUpOutcome> {
  const { issuer, subject } = account;
  await lockIdentity(tx, issuer, subject);
  const existing = await findIdentityAccount(tx, issuer, subject);
  if (existing) return { outcome: 'linked-meanwhile', account: existing };
  const created = await insertUser(
    tx,
    account.email,
    account.passwordHash,
    account.name,
  );
  if (!created) return { outcome: 'email-taken' };
  await tx.insert(userIdentity).values({ userId: created.id, issuer, subject });
  return { outcome: 'created', account: created };
}

/** Why linkIdentity's insert found a row in its way. */
async function classifyClash(
  tx: Queryable,
  link: { userId: number; issuer: string; subject: string },
): Promise<LinkOutcome> {
  const rows = await tx
    .select({ userId: userIdentity.userId, subject: userIdentity.subject })
    .from(userIdentity)
    .where(
      and(
        eq(userIdentity.issuer, link.issuer),
        or(
          eq(userIdentity.subject, link.subject),
          eq(userIdentity.userId, link.userId),
        ),
      ),
    );
  const same = rows.find(
    (row) => row.userId === link.userId && row.subject === link.subject,
  );
  if (same) return 'already-linked';
  if (rows.some((row) => row.subject === link.subject)) {
    return 'identity-taken';
  }
  return 'account-has-identity';
}

/**
 * Removes the account's identity at `issuer`, and with it every session it
 * may have opened: the session version is bumped and the device tokens and
 * push subscriptions go, as Sign out everywhere (endSessionsIn), in the
 * same transaction. False when there was none.
 */
export function unlinkIdentity(
  db: Db,
  userId: number,
  issuer: string,
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const removed = await tx
      .delete(userIdentity)
      .where(
        and(eq(userIdentity.userId, userId), eq(userIdentity.issuer, issuer)),
      )
      .returning({ id: userIdentity.id });
    if (removed.length === 0) return false;
    await endSessionsIn(tx, userId);
    return true;
  });
}

/** Every link, for the CLI's `list`: the account's email beside each. */
export function listIdentities(db: Db) {
  return db
    .select({
      userId: user.id,
      email: user.email,
      issuer: userIdentity.issuer,
      subject: userIdentity.subject,
      createdAt: userIdentity.createdAt,
    })
    .from(userIdentity)
    .innerJoin(user, eq(user.id, userIdentity.userId))
    .orderBy(asc(user.email), asc(userIdentity.issuer));
}

/**
 * A subject as a log line shows it (SSO's logging rule): its first 8
 * characters, enough to tell two people apart in a household, never the
 * whole identifier.
 */
export function subjectPrefix(subject: string): string {
  return `${subject.slice(0, 8)}…`;
}
