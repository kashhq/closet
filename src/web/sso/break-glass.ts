import { and, eq, gt, isNull, sql } from 'drizzle-orm';
import { randomBytes } from 'node:crypto';
import { TOKEN_PREFIX } from '../../credential-names';
import type { Db } from '../../db/client';
import { breakGlassCode, user } from '../../db/schema';
import { hashToken } from '../auth/personal-tokens';
import { type AccountRow, accountColumns } from '../auth/queries';
import { BREAK_GLASS_PATH } from './urls';

/**
 * Break-glass (SSO rule 7): the host's way in when the identity provider is
 * down or lost. `make break-glass ACCOUNT=<email>` (the CLI,
 * src/maintenance/break-glass.ts) mints a one-time code and prints
 * `<SITE_URL>/auth/break-glass/<code>`; opened within 10 minutes, its page
 * signs that account in once. Only the code's sha256 is stored. The code
 * has the `closet_` shape, so scrubSecrets keeps it out of any error event
 * or log text, and its page is `secretPath`, so the access line never
 * carries it. It changes no epoch or version: whoever runs it already holds
 * the host, and recovery must not end what the account's agents hold.
 */
export const BREAK_GLASS_PREFIX = `${TOKEN_PREFIX}bg_`;
export const BREAK_GLASS_LIFETIME_SECONDS = 10 * 60;

/** A new code for the account, and the URL that opens it. */
export async function mintBreakGlassCode(
  db: Db,
  userId: number,
  siteUrl: string,
): Promise<{ url: string; expiresAt: Date }> {
  const code = `${BREAK_GLASS_PREFIX}${randomBytes(32).toString('base64url')}`;
  const [row] = await db
    .insert(breakGlassCode)
    .values({
      userId,
      codeHash: hashToken(code),
      expiresAt: sql`now() + make_interval(secs => ${BREAK_GLASS_LIFETIME_SECONDS})`,
    })
    .returning({ expiresAt: breakGlassCode.expiresAt });
  return {
    url: `${new URL(siteUrl).origin}${BREAK_GLASS_PATH}/${code}`,
    expiresAt: row.expiresAt,
  };
}

/**
 * Spends `code` and answers its account as a sign-in reads it, or
 * undefined for a code that is unknown, used or past its 10 minutes (by
 * the database's clock). One statement: the claim (`used_at`) and the
 * account's row, so two redemptions of one code cannot both succeed.
 */
export async function redeemBreakGlassCode(
  db: Db,
  code: string,
): Promise<AccountRow | undefined> {
  if (!code.startsWith(BREAK_GLASS_PREFIX)) return undefined;
  const spent = db.$with('spent').as(
    db
      .update(breakGlassCode)
      .set({ usedAt: sql`now()` })
      .where(
        and(
          eq(breakGlassCode.codeHash, hashToken(code)),
          isNull(breakGlassCode.usedAt),
          gt(breakGlassCode.expiresAt, sql`now()`),
        ),
      )
      .returning({ userId: breakGlassCode.userId }),
  );
  const [row] = await db
    .with(spent)
    .select(accountColumns)
    .from(spent)
    .innerJoin(user, eq(user.id, spent.userId));
  return row;
}
