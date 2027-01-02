import { and, eq, isNotNull, or, type SQL, sql } from 'drizzle-orm';
import { garment } from '../../db/schema';
import { productUrlKey } from '../../wardrobe/suggestions';
import { inCloset, offeredToStyle } from './status';

/**
 * The garments a new garment form's product link names already (lookalikes.md):
 * the wardrobe's closet garments and wishlist items still to buy whose link
 * is the same product (productUrlKey). A notice, never in Save's way.
 */

/** Matches the form shows: wishlist items first, then the newest. */
const SAME_LINK_SHOWN = 3;

export interface SameLinkMatch {
  id: number;
  name: string | null;
  category: string;
  status: 'closet' | 'wishlist';
}

export type SameLinkCandidate = SameLinkMatch & { sourceUrl: string };

/**
 * Every garment of `ownerId` with a link that a match may name, newest
 * first, as a scalar subquery (a JSON array). Not narrowed by the link:
 * productUrlKey reads a host SQL cannot (punycode, percent escapes), and a
 * household's linked garments are few. offeredToStyle leaves out what was
 * set aside or found, and the options of a need set aside. Without
 * `closet`, wishlist items alone (the order review list).
 */
export function sameLinkSql(
  ownerId: number,
  { closet = true }: { closet?: boolean } = {},
): SQL<SameLinkCandidate[]> {
  return sql<SameLinkCandidate[]>`(
    select coalesce(
      json_agg(
        json_build_object(
          'id', ${garment.id},
          'name', ${garment.name},
          'category', ${garment.category},
          'status', ${garment.status},
          'sourceUrl', ${garment.sourceUrl}
        )
        order by ${garment.id} desc
      ),
      '[]'
    )
    from ${garment}
    where ${and(
      eq(garment.ownerId, ownerId),
      isNotNull(garment.sourceUrl),
      closet ? or(inCloset(), offeredToStyle()) : offeredToStyle(),
    )}
  )`;
}

/**
 * The matches among sameLinkSql's `candidates` for the link `key`
 * (productUrlKey), at most SAME_LINK_SHOWN, leaving out `exceptId` (a
 * garment just saved); without `wishlist`, closet garments alone.
 */
export function readSameLink(
  key: string,
  candidates: readonly SameLinkCandidate[],
  { wishlist, exceptId }: { wishlist: boolean; exceptId?: number },
): SameLinkMatch[] {
  return candidates
    .filter(
      (row) =>
        row.id !== exceptId &&
        (wishlist || row.status === 'closet') &&
        productUrlKey(row.sourceUrl) === key,
    )
    .sort(
      (a, b) =>
        Number(b.status === 'wishlist') - Number(a.status === 'wishlist'),
    )
    .slice(0, SAME_LINK_SHOWN)
    .map(({ id, name, category, status }) => ({ id, name, category, status }));
}
