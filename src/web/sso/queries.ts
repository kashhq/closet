import { and, asc, eq, or } from 'drizzle-orm';
import type { Db, Queryable } from '../../db/client';
import { user, userIdentity } from '../../db/schema';
import {
  type AccountRow,
  accountColumns,
  endSessionsIn,
} from '../auth/queries';

/**
 * Linked identities (SSO rule 2): an account's identities at identity
 * providers, keyed by (issuer, subject), never by email. An unknown
 * identity opens nothing (findIdentityAccount is the sign-in's only
 * lookup, and nothing inserts at sign-in); a link is made by the CLI
 * (`npm run user:sso`) or by its own account at a fresh step-up
 * (routes.tsx), one identity per account per issuer.
 */

/**
 * The account `subject` at `issuer` is linked to, as a sign-in reads it
 * (accountColumns: the token's hash fingerprint and versions), or
 * undefined for an identity no account has.
 */
export async function findIdentityAccount(
  db: Db,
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
    const inserted = await tx
      .insert(userIdentity)
      .values(link)
      .onConflictDoNothing()
      .returning({ id: userIdentity.id });
    if (inserted.length > 0) return 'linked';
    return classifyClash(tx, link);
  });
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
