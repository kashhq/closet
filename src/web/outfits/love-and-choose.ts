import { eq, sql, type SQL } from 'drizzle-orm';
import type { Queryable } from '../../db/client';
import { garment, optionGroup, outfitSlot } from '../../db/schema';
import { selectScalars } from '../../db/select-scalars';
import { writeAll } from '../../db/write-all';
import {
  choosePieces,
  type OutfitPieceToChoose,
} from '../../wardrobe/suggestions';
import { ownerTransaction } from '../auth/queries';
import { decideMany } from '../wishlist/decisions';
import { onWishlist } from '../wardrobe/status';
import {
  judgeReaction,
  type JudgedReaction,
  type ReactRefusal,
  reactionRowsSql,
  reactionWrites,
} from './reactions';

/**
 * "Love and choose its pieces" (#1395, docs/plans/2026-12-15-session-
 * review.md section 5): one owner write that loves one of the agent's
 * outfits and chooses, for each piece to buy, its option while that need is
 * still open (choosePieces, pure), naming and skipping a piece whose need
 * another piece resolves, and refusing an outfit with a piece gone (#1411).
 * Its own module: it joins the reaction writer
 * (reactions.ts) and the decisions' (decideMany, src/web/wishlist/
 * decisions.ts), which imports reactions.ts.
 */

/** The outfit's pieces to buy with their need, slot order (choosePieces' input). */
function piecesToChooseSql(
  ownerId: number,
  outfitId: number,
): SQL<OutfitPieceToChoose[]> {
  return sql<OutfitPieceToChoose[]>`(
    select coalesce(json_agg(json_build_object(
      'garmentId', ${garment.id},
      'name', ${garment.name},
      'category', ${garment.category},
      'needId', ${optionGroup.id},
      'needStatus', ${optionGroup.status},
      'resolvedGarmentId', ${optionGroup.resolvedGarmentId},
      'wanted', ${garment.dismissedAt} is null
    ) order by ${outfitSlot.position}), '[]')
    from ${outfitSlot}
    inner join ${garment} on ${eq(garment.id, outfitSlot.garmentId)}
    left join ${optionGroup} on ${optionGroup.id} = ${garment.suggestionGroupId}
      and ${optionGroup.ownerId} = ${ownerId}
    where ${outfitSlot.outfitId} = ${outfitId}::int
      and ${garment.ownerId} = ${ownerId} and ${onWishlist()}
  )`;
}

/** A piece as the answer names it. */
export interface NamedPiece {
  garmentId: number;
  name: string | null;
  needId: number;
}

/** A piece gone (set aside, withdrawn, or its need set aside), as a refusal names it. */
export interface GonePiece {
  garmentId: number;
  name: string | null;
  category: string;
}

/**
 * The outfit needs a replacement (#1411): a piece to buy is gone, so loving
 * it would keep an outfit that cannot be worn. A 409 naming the pieces; the
 * card offers no Love and choose for it (agent-cards' primaryOf).
 */
export interface NeedsReplacement {
  ok: false;
  reason: 'needs-replacement';
  pieces: GonePiece[];
}

export type LoveAndChooseOutcome =
  | {
      ok: true;
      reaction: JudgedReaction;
      /** The pieces this write chose. */
      chosen: NamedPiece[];
      /** The pieces whose need another piece resolves: left as they are. */
      skipped: NamedPiece[];
    }
  | ReactRefusal
  | NeedsReplacement;

const named = (piece: OutfitPieceToChoose): NamedPiece => ({
  garmentId: piece.garmentId,
  name: piece.name,
  needId: piece.needId!,
});

/**
 * Under the owner lock: the outfit locked with its pieces read (one
 * statement), Love judged by the machine (a refusal writes nothing), an
 * outfit with a piece gone refused (writes nothing), the open needs' choices through decideMany (its read and write), then the
 * love (one write). Five statements after the session's for any count of
 * pieces. A choice decideMany refuses after this read under the same lock
 * is a bug to surface, never to skip.
 */
export function loveAndChoose(
  db: Queryable,
  ownerId: number,
  outfitId: number,
): Promise<LoveAndChooseOutcome> {
  return ownerTransaction(db, ownerId, 'loveAndChoose', async (tx) => {
    const read = await selectScalars(tx, {
      rows: reactionRowsSql(ownerId, sql`${outfitId}::int`),
      pieces: piecesToChooseSql(ownerId, outfitId),
    });
    const judged = judgeReaction(read.rows[0], { event: 'love' });
    if ('ok' in judged) return judged;
    const { choose, skipped, gone } = choosePieces(read.pieces);
    if (gone.length > 0) {
      return {
        ok: false,
        reason: 'needs-replacement',
        pieces: gone.map(({ garmentId, name, category }) => ({
          garmentId,
          name,
          category,
        })),
      };
    }
    if (choose.length > 0) {
      const decided = await decideMany(
        tx,
        ownerId,
        choose.map((piece) => ({ kind: 'choose', garmentId: piece.garmentId })),
      );
      if (!decided.ok) {
        throw new Error(
          `Love and choose: outfit ${outfitId} piece ${choose[decided.index].garmentId} refused (${decided.reason})`,
        );
      }
    }
    await writeAll(tx, reactionWrites(tx, ownerId, [judged]));
    return {
      ok: true,
      reaction: judged,
      chosen: choose.map(named),
      skipped: skipped.map(named),
    };
  });
}
