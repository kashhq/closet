import { and, eq, type SQL, sql } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import { capsule } from '../../db/schema';

/**
 * A capsule named, and its lookup by id: apart from queries.ts, which reads
 * the styling sessions that name a capsule, so sessions.ts can name it
 * without importing its reader back.
 */

export interface CapsuleRef {
  id: number;
  name: string;
}

/**
 * The capsule `id` in `ownerId`'s wardrobe, by name, as a scalar subquery
 * (null when it is not one), for a route that checks `?capsule=` in the
 * statement that reads with it (Styling, #163): its reads through
 * inCapsule match nothing for another's, so reading before the check
 * shows nothing. Given columns, it is correlated with the caller's row (a
 * styling session's capsule, sessionJsonSql).
 */
export function capsuleRefSql(
  id: number | AnyPgColumn,
  ownerId: number | AnyPgColumn,
): SQL<CapsuleRef | null> {
  return sql<CapsuleRef | null>`(
    select json_build_object('id', ${capsule.id}, 'name', ${capsule.name})
    from ${capsule}
    where ${and(eq(capsule.id, id), eq(capsule.ownerId, ownerId))}
  )`;
}
