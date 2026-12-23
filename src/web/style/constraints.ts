import { and, eq, inArray, type SQL, sql } from 'drizzle-orm';
import type { Queryable } from '../../db/client';
import { garment } from '../../db/schema';
import { selectScalars } from '../../db/select-scalars';
import {
  type ConstrainedPiece,
  type ConstraintConflict,
  constraintConflicts,
  type StyleProfileFields,
} from '../../wardrobe/style';
import { listingJsonPairs } from '../wardrobe/private-fields';
import { onWishlist } from '../wardrobe/status';
import { styleProfileSql } from './queries';
import { EMPTY_STYLE_PROFILE } from './validation';

/**
 * The style profile's constraints (#1385) checked on what the agent puts
 * before the owner: suggest_garment's and create_garment's options, and
 * the pieces to buy in suggest_outfit's dry run. Only wishlist pieces are
 * judged: a closet garment is the owner's already. goes_with_closet judges
 * its one item in checkGoesWithCloset's own statement (wishlistPiecesSql).
 */

/** A wishlist piece as constraintConflicts reads it, by its id. */
type WishlistPiece = ConstrainedPiece & { id: number };

/** A piece's conflicts, as every tool answers them (none: left out). */
export interface PieceConflicts {
  garmentId: number;
  conflicts: ConstraintConflict[];
}

/**
 * The owner's wishlist pieces among `garmentIds` with what the constraints
 * judge, in id order, as a scalar subquery, so a caller reads them in a
 * statement it already makes (suggest_outfit's dry run, goes_with_closet's
 * one item) or with the profile in one. The one reader of a wishlist
 * piece's price and materials for the constraints.
 */
export function wishlistPiecesSql(
  ownerId: number,
  garmentIds: readonly number[],
): SQL<WishlistPiece[]> {
  // The owner's own read: listingJsonPairs keeps the private fields' one spelling.
  return sql<WishlistPiece[]>`(
    select coalesce(json_agg(json_build_object(
      ${listingJsonPairs('OWN')}
      'id', ${garment.id},
      'category', ${garment.category},
      'materials', ${garment.materials}
    ) order by ${garment.id}), '[]')
    from ${garment}
    where ${and(
      eq(garment.ownerId, ownerId),
      inArray(garment.id, [...garmentIds]),
      onWishlist(),
    )}
  )`;
}

/** Each piece that conflicts with the profile (null: never saved, so none), in id order. */
export function piecesConflicts(
  profile: StyleProfileFields | null,
  pieces: readonly WishlistPiece[],
): PieceConflicts[] {
  return pieces.flatMap((piece) => {
    const conflicts = constraintConflicts(
      profile ?? EMPTY_STYLE_PROFILE,
      piece,
    );
    return conflicts.length > 0 ? [{ garmentId: piece.id, conflicts }] : [];
  });
}

/**
 * The conflicts of the owner's wishlist pieces among `garmentIds`, in one
 * statement with the profile: suggest_garment's and create_garment's
 * options, read once per call whatever the number of options.
 */
export async function readPiecesConflicts(
  db: Queryable,
  ownerId: number,
  garmentIds: readonly number[],
): Promise<PieceConflicts[]> {
  if (garmentIds.length === 0) return [];
  const read = await selectScalars(db, {
    profile: styleProfileSql(ownerId),
    pieces: wishlistPiecesSql(ownerId, garmentIds),
  });
  return piecesConflicts(read.profile, read.pieces);
}
