import { type SQL, sql } from 'drizzle-orm';
import type { Queryable } from './client';

/**
 * Sends writes as one statement: each a data-modifying CTE, embedded
 * through Drizzle's getSQL() (which it does not parenthesise), so a writer
 * whose answer is several updates pays one round trip (#156). They must
 * touch disjoint rows: Postgres leaves a row written twice in one
 * statement undefined. Nothing to write sends nothing. decideMany's,
 * reactToOutfits' and transitionSession's.
 */
export async function writeAll(
  tx: Queryable,
  writes: readonly SQL[],
): Promise<void> {
  if (writes.length === 0) return;
  await tx.execute(
    sql`with ${sql.join(
      writes.map((write, index) => sql`${sql.raw(`w${index}`)} as (${write})`),
      sql`, `,
    )} select 1`,
  );
}
