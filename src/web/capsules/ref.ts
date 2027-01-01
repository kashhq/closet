import { and, eq, type SQL, sql } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import { capsule, capsuleGarment, garment } from '../../db/schema';
import { inCloset, onWishlist } from '../wardrobe/status';

/**
 * A capsule named, its lookup by id and its membership: apart from queries.ts, which reads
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

/**
 * "The garment is in capsule `capsuleId`", for a query over `garment`: the
 * wardrobe grid's `?capsule=`, Styling's strips, and the outfit
 * gallery's pool (#9) when it comes. Safe on any wardrobe without checking
 * whose capsule it is: a capsule only ever holds its owner's garments
 * (changeMembership), so on another wardrobe it matches nothing. A route
 * that shows the capsule's name still looks it up (findCapsule). Given the
 * `capsule.id` column, it is correlated with an outer capsule row (the list
 * page's cards).
 */
export function inCapsule(capsuleId: number | typeof capsule.id): SQL {
  return sql`${garment.id} in (select ${capsuleGarment.garmentId} from ${capsuleGarment} where ${capsuleGarment.capsuleId} = ${capsuleId})`;
}

/** How far a capsule a styling session builds has come. */
export interface CapsuleProgress extends CapsuleRef {
  /** Members in the closet (inCloset). */
  owned: number;
  /** Members still on the wishlist (onWishlist), the capsule page's To buy. */
  toBuy: number;
  /** The session's needs still open, with options or still looked for. */
  openNeeds: number;
}

/**
 * capsuleRefSql with the capsule's progress, for a session's read alone
 * (sessionJsonSql): every other reader of a capsule's name pays for no
 * count. `openNeeds` is the session's own count.
 */
export function capsuleProgressSql(
  id: AnyPgColumn,
  ownerId: AnyPgColumn,
  openNeeds: SQL,
): SQL<CapsuleProgress | null> {
  const members = (status: SQL) =>
    sql`(select count(*)::int from ${garment} where ${and(eq(garment.ownerId, capsule.ownerId), inCapsule(capsule.id), status)})`;
  return sql<CapsuleProgress | null>`(
    select json_build_object(
      'id', ${capsule.id},
      'name', ${capsule.name},
      'owned', ${members(inCloset())},
      'toBuy', ${members(onWishlist())},
      'openNeeds', ${openNeeds}
    )
    from ${capsule}
    where ${and(eq(capsule.id, id), eq(capsule.ownerId, ownerId))}
  )`;
}
