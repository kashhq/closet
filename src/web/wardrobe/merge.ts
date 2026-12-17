import {
  and,
  desc,
  eq,
  exists,
  inArray,
  isNull,
  ne,
  or,
  sql,
} from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { Queryable } from '../../db/client';
import { selectScalars } from '../../db/select-scalars';
import {
  agentRequest,
  capsuleGarment,
  file,
  garment,
  garmentRepair,
  garmentWear,
  generatorAvoid,
  inspirationPiece,
  optionGroup,
  orderItem,
  outfitRule,
  outfitSlot,
  tripGarmentPacked,
} from '../../db/schema';
import {
  mergedFields,
  type MergeRefusal,
  mergeRefusal,
  type PhotoChoice,
} from '../../wardrobe/merge';
import type { GarmentColor } from '../../wardrobe/properties';
import type { GarmentStatus } from '../../wardrobe/status';
import { ownerTransaction } from '../auth/queries';
import type { SignablePhotoRef } from '../files/image-url';
import type { StoredPhoto } from '../files/image-variant';
import { photoRefJson } from '../files/queries';
import { handOverPublicShare } from '../share/queries';
import { TEXT_MAX } from './garment-input';
import { privateColumns } from './private-fields';
import { deleteGarment, replacePhotoRow } from './queries';
import { inCloset, ownedGarment } from './status';

/**
 * The merge's writer (#1439; the rule is src/wardrobe/merge.ts): the
 * duplicate's references moved onto the kept garment, the kept row given
 * the merged fields, then the duplicate deleted through deleteGarment, in
 * one transaction under the owner lock. The caller (mergeGarments,
 * garment-actions.ts) has authorized the wardrobe and unlinks `photos`
 * after commit.
 *
 * Every table that names a garment is handled here; a new one joins
 * `repoint` (or its foreign key's ON DELETE is what a merge does to it).
 */

/** How many rows of each reference moved to the kept garment (the log line's). */
export interface MovedReferences {
  slots: number;
  /** Slots of an outfit that already held the kept garment: emptied, as a delete empties them. */
  slotsEmptied: number;
  wears: number;
  /** The duplicate's wears on an entry or day the kept garment already has: that day counts once. */
  wearsFolded: number;
  repairs: number;
  capsules: number;
  packed: number;
  lookPieces: number;
  avoidedPairs: number;
  rules: number;
  needs: number;
  orderItems: number;
  requests: number;
  replacedBy: number;
}

export type MergeOutcome =
  | {
      ok: true;
      /** Whose photo the kept garment shows now (none: neither had one). */
      photo: 'keep' | 'drop' | 'none';
      moved: MovedReferences;
      /** The photos whose rows went: their bytes, to unlink after commit. */
      unlink: StoredPhoto[];
    }
  /** Either garment is not in `ownerId`'s wardrobe (any more). */
  | { ok: false; reason: 'not-found' }
  | { ok: false; reason: MergeRefusal }
  /** The caller's gate stopped it (MergeGate): nothing of the merge written. */
  | { ok: false; reason: 'held' };

/**
 * A caller's part of the merge's transaction (#1384: a housekeeping
 * proposal's pair records its decision): called once both rows are locked
 * and judged, before anything of the merge is written, with the rule's
 * refusal (undefined: it may merge) and the duplicate as it is. Answers
 * whether the merge goes ahead (a refused one does not either way). What
 * it writes commits with the merge, or alone when the merge is refused or
 * held; it runs before the duplicate's delete, which cascades a proposal's
 * item away. Never called when either garment is gone.
 */
export type MergeGate = (
  tx: Queryable,
  judged: {
    refusal: MergeRefusal | undefined;
    drop: { id: number; name: string | null };
  },
) => Promise<boolean>;

/**
 * What the merge reads of both garments: every column mergedFields and
 * mergeRefusal read (src/wardrobe/merge.ts), the owner's private notes
 * among them (an owner-only path: privateColumns('OWN')).
 */
const MERGE_COLUMNS = {
  id: garment.id,
  category: garment.category,
  status: garment.status,
  condition: garment.condition,
  conditionNote: garment.conditionNote,
  quantity: garment.quantity,
  lastWashedOn: garment.lastWashedOn,
  washedAt: garment.washedAt,
  away: garment.away,
  awayNote: garment.awayNote,
  replacesGarmentId: garment.replacesGarmentId,
  photoId: garment.photoId,
  ...privateColumns('OWN'),
  name: garment.name,
  brand: garment.brand,
  size: garment.size,
  colors: garment.colors,
  acquiredOn: garment.acquiredOn,
  washingDetails: garment.washingDetails,
  sourceUrl: garment.sourceUrl,
  retailer: garment.retailer,
  styleCode: garment.styleCode,
  colorName: garment.colorName,
  sizeFit: garment.sizeFit,
  rating: garment.rating,
  reviewCount: garment.reviewCount,
  washAfterWears: garment.washAfterWears,
  type: garment.type,
  warmth: garment.warmth,
  formality: garment.formality,
  materials: garment.materials,
  pattern: garment.pattern,
  fit: garment.fit,
  sleeve: garment.sleeve,
  length: garment.length,
  fabricWeight: garment.fabricWeight,
  careWash: garment.careWash,
  careBleach: garment.careBleach,
  careDry: garment.careDry,
  careIron: garment.careIron,
  careDryClean: garment.careDryClean,
};

/** Both garments, locked in id order (as every multi-garment locker takes them). */
function lockPair(tx: Queryable, ownerId: number, ids: number[]) {
  return tx
    .select(MERGE_COLUMNS)
    .from(garment)
    .where(and(inArray(garment.id, ids), eq(garment.ownerId, ownerId)))
    .orderBy(garment.id)
    .for('update');
}

type MergedRow = Awaited<ReturnType<typeof lockPair>>[number];

/**
 * Merges `dropId` into `keepId`, both of `ownerId`'s wardrobe. The two rows
 * are read in the statement after the owner lock (a writer the lock queued
 * behind has committed, so they are judged as it left them) and locked in
 * id order, as every multi-garment locker takes them.
 */
export function mergeGarmentRows(
  db: Queryable,
  ownerId: number,
  keepId: number,
  dropId: number,
  photo: PhotoChoice,
  gate?: MergeGate,
): Promise<MergeOutcome> {
  return ownerTransaction(
    db,
    ownerId,
    'mergeGarments',
    async (tx): Promise<MergeOutcome> => {
      const rows = await lockPair(tx, ownerId, [keepId, dropId]);
      const keep = rows.find((row) => row.id === keepId);
      const drop = rows.find((row) => row.id === dropId);
      if (!keep || !drop) return { ok: false, reason: 'not-found' };
      const refusal = mergeRefusal(keep, drop, TEXT_MAX);
      const goes =
        !gate ||
        (await gate(tx, { refusal, drop: { id: drop.id, name: drop.name } }));
      if (refusal) return { ok: false, reason: refusal };
      if (!goes) return { ok: false, reason: 'held' };
      return writeMerge(tx, ownerId, keep, drop, photo);
    },
  );
}

/** The merge's writes, on the two rows its caller locked and judged. */
async function writeMerge(
  tx: Queryable,
  ownerId: number,
  keep: MergedRow,
  drop: MergedRow,
  photo: PhotoChoice,
): Promise<MergeOutcome & { ok: true }> {
  const { photoId, ...fields } = mergedFields(keep, drop, photo);
  const takesPhoto = photoId !== null && photoId !== keep.photoId;
  // The duplicate lets go of what moves to the kept row first: its public
  // link, through the link's writer (garment_shareable_id_unique), and,
  // when the kept garment takes it, its photo (garment_photo_id_unique).
  // A photo it keeps goes with it below.
  await handOverPublicShare(tx, ownerId, drop.id, keep.id);
  if (takesPhoto) {
    await tx
      .update(garment)
      .set({ photoId: null })
      .where(eq(garment.id, drop.id));
  }
  await tx.update(garment).set(fields).where(eq(garment.id, keep.id));
  const unlink: StoredPhoto[] = [];
  if (takesPhoto) {
    // The kept garment's own photo, if any, goes: its row now, its bytes
    // after commit.
    const replaced = await replacePhotoRow(tx, keep.id, photoId, keep.photoId);
    if (replaced) unlink.push(replaced);
  }
  const moved = await repoint(tx, ownerId, keep.id, drop.id);
  // The duplicate's photo row goes with it (deleteGarment) unless the kept
  // garment took it; what still names it goes by its foreign keys.
  const deleted = await deleteGarment(tx, drop.id, ownerId);
  if (!deleted.ok) {
    throw new Error(
      `Merge: garment ${drop.id} locked for the merge could not be deleted (${deleted.reason})`,
    );
  }
  if (deleted.photo) unlink.push(deleted.photo);
  return { ok: true, photo: photoSource(photoId, takesPhoto), moved, unlink };
}

function photoSource(
  photoId: number | null,
  takesPhoto: boolean,
): 'keep' | 'drop' | 'none' {
  if (photoId === null) return 'none';
  return takesPhoto ? 'drop' : 'keep';
}

/**
 * Every reference to `dropId` moved to `keepId`. Where the kept garment is
 * already there (a unique key, or a collision only a reader would see: an
 * outfit wearing it twice), the duplicate's row goes instead and nothing
 * the kept garment had changes.
 */
async function repoint(
  tx: Queryable,
  ownerId: number,
  keepId: number,
  dropId: number,
): Promise<MovedReferences> {
  // Judged per outfit, on the slots as they were before this statement: an
  // outfit holding the duplicate twice keeps both slots (both now the kept
  // garment); one already holding the kept garment has the duplicate's
  // slot emptied (its category kept), as deleting the duplicate would.
  const holder = alias(outfitSlot, 'holder');
  const slots = await tx
    .update(outfitSlot)
    .set({
      garmentId: sql`case when ${exists(
        tx
          .select({ one: sql`1` })
          .from(holder)
          .where(
            and(
              eq(holder.outfitId, outfitSlot.outfitId),
              eq(holder.garmentId, keepId),
            ),
          ),
      )} then null else ${keepId}::integer end`,
    })
    .where(eq(outfitSlot.garmentId, dropId))
    .returning({ garmentId: outfitSlot.garmentId });

  const wears = await repointWears(tx, keepId, dropId);

  const repairs = await tx
    .update(garmentRepair)
    .set({ garmentId: keepId })
    .where(eq(garmentRepair.garmentId, dropId))
    .returning({ id: garmentRepair.id });

  // Memberships keyed (parent, garment): the duplicate's row goes where the
  // kept garment is already a member, the rest move.
  const capsuleHolder = alias(capsuleGarment, 'holder');
  await tx.delete(capsuleGarment).where(
    and(
      eq(capsuleGarment.garmentId, dropId),
      exists(
        tx
          .select({ one: sql`1` })
          .from(capsuleHolder)
          .where(
            and(
              eq(capsuleHolder.capsuleId, capsuleGarment.capsuleId),
              eq(capsuleHolder.garmentId, keepId),
            ),
          ),
      ),
    ),
  );
  const capsules = await tx
    .update(capsuleGarment)
    .set({ garmentId: keepId })
    .where(eq(capsuleGarment.garmentId, dropId))
    .returning({ capsuleId: capsuleGarment.capsuleId });

  const packedHolder = alias(tripGarmentPacked, 'holder');
  await tx.delete(tripGarmentPacked).where(
    and(
      eq(tripGarmentPacked.garmentId, dropId),
      exists(
        tx
          .select({ one: sql`1` })
          .from(packedHolder)
          .where(
            and(
              eq(packedHolder.tripId, tripGarmentPacked.tripId),
              eq(packedHolder.garmentId, keepId),
            ),
          ),
      ),
    ),
  );
  const packed = await tx
    .update(tripGarmentPacked)
    .set({ garmentId: keepId })
    .where(eq(tripGarmentPacked.garmentId, dropId))
    .returning({ tripId: tripGarmentPacked.tripId });

  const lookPieces = await tx
    .update(inspirationPiece)
    .set({ matchedGarmentId: keepId })
    .where(eq(inspirationPiece.matchedGarmentId, dropId))
    .returning({ inspirationId: inspirationPiece.inspirationId });

  const avoidedPairs = await repointAvoidedPairs(tx, ownerId, keepId, dropId);
  const rules = await repointRules(tx, ownerId, keepId, dropId);

  const needs = await tx
    .update(optionGroup)
    .set({ resolvedGarmentId: keepId })
    .where(eq(optionGroup.resolvedGarmentId, dropId))
    .returning({ id: optionGroup.id });
  const orderItems = await tx
    .update(orderItem)
    .set({ garmentId: keepId })
    .where(eq(orderItem.garmentId, dropId))
    .returning({ id: orderItem.id });
  // The owner's own requests only: a grantee's request about the garment
  // is their synced row, under a lock this merge does not hold. It is left
  // as a delete leaves it (a soft key every read checks is still there).
  const requests = await tx
    .update(agentRequest)
    .set({ garmentId: keepId })
    .where(
      and(
        eq(agentRequest.garmentId, dropId),
        eq(agentRequest.ownerId, ownerId),
      ),
    )
    .returning({ id: agentRequest.id });
  // Wishlist items replacing the duplicate now replace the kept garment;
  // the kept garment's own pointer was settled by mergedFields (never
  // itself: garment_replaces_garment_id_check).
  const replacedBy = await tx
    .update(garment)
    .set({ replacesGarmentId: keepId })
    .where(
      and(
        eq(garment.replacesGarmentId, dropId),
        eq(garment.ownerId, ownerId),
        ne(garment.id, keepId),
      ),
    )
    .returning({ id: garment.id });

  return {
    slots: slots.filter((slot) => slot.garmentId !== null).length,
    slotsEmptied: slots.filter((slot) => slot.garmentId === null).length,
    ...wears,
    repairs: repairs.length,
    capsules: capsules.length,
    packed: packed.length,
    lookPieces: lookPieces.length,
    avoidedPairs,
    rules,
    needs: needs.length,
    orderItems: orderItems.length,
    requests: requests.length,
    replacedBy: replacedBy.length,
  };
}

/**
 * The duplicate's wears, moved without losing a day. A wear collides only
 * on the kept garment's same entry (garment_wear_outfit_calendar_id_
 * garment_id_unique) or its same day-level day (garment_wear_garment_id_
 * day_single_unique); an entry has one day, so both are the same day the
 * kept garment already counts, and the duplicate's row goes. A day-level
 * wear met that way keeps the later known instant, as every meeting of two
 * day-level wears does (ON_DAY_WEAR_KEEP_LATER_INSTANT, wears/queries.ts).
 * Deleted wears leave tombstones; moved ones keep their ids and client ids.
 */
async function repointWears(
  tx: Queryable,
  keepId: number,
  dropId: number,
): Promise<{ wears: number; wearsFolded: number }> {
  await tx.execute(sql`
    update ${garmentWear} as kept
    set worn_at = folded.worn_at
    from ${garmentWear} as folded
    where kept.garment_id = ${keepId} and kept.outfit_calendar_id is null
      and folded.garment_id = ${dropId} and folded.outfit_calendar_id is null
      and folded.day = kept.day
      and folded.worn_at is not null
      and (kept.worn_at is null or folded.worn_at > kept.worn_at)`);
  const kept = alias(garmentWear, 'kept');
  const sameDayLevel = and(
    isNull(kept.outfitCalendarId),
    isNull(garmentWear.outfitCalendarId),
    eq(kept.day, garmentWear.day),
  );
  const sameEntry = eq(kept.outfitCalendarId, garmentWear.outfitCalendarId);
  const folded = await tx
    .delete(garmentWear)
    .where(
      and(
        eq(garmentWear.garmentId, dropId),
        exists(
          tx
            .select({ one: sql`1` })
            .from(kept)
            .where(
              and(eq(kept.garmentId, keepId), or(sameDayLevel, sameEntry)),
            ),
        ),
      ),
    )
    .returning({ id: garmentWear.id });
  const moved = await tx
    .update(garmentWear)
    .set({ garmentId: keepId })
    .where(eq(garmentWear.garmentId, dropId))
    .returning({ id: garmentWear.id });
  return { wears: moved.length, wearsFolded: folded.length };
}

/**
 * "Never together" pairs (generator_avoid, stored smaller id first): each
 * of the duplicate's becomes the kept garment's with the same other
 * garment, unless the kept garment has that pair already or the other is
 * the kept garment itself (a pair with itself means nothing); those go.
 */
async function repointAvoidedPairs(
  tx: Queryable,
  ownerId: number,
  keepId: number,
  dropId: number,
): Promise<number> {
  const other = sql`case when ${generatorAvoid.garmentAId} = ${dropId} then ${generatorAvoid.garmentBId} else ${generatorAvoid.garmentAId} end`;
  const ofDrop = and(
    eq(generatorAvoid.ownerId, ownerId),
    or(
      eq(generatorAvoid.garmentAId, dropId),
      eq(generatorAvoid.garmentBId, dropId),
    ),
  );
  const existing = alias(generatorAvoid, 'existing');
  await tx.delete(generatorAvoid).where(
    and(
      ofDrop,
      or(
        sql`${other} = ${keepId}`,
        exists(
          tx
            .select({ one: sql`1` })
            .from(existing)
            .where(
              and(
                eq(existing.ownerId, ownerId),
                sql`${existing.garmentAId} = least(${keepId}::integer, ${other})`,
                sql`${existing.garmentBId} = greatest(${keepId}::integer, ${other})`,
              ),
            ),
        ),
      ),
    ),
  );
  const moved = await tx
    .update(generatorAvoid)
    .set({
      garmentAId: sql`least(${keepId}::integer, ${other})`,
      garmentBId: sql`greatest(${keepId}::integer, ${other})`,
    })
    .where(ofDrop)
    .returning({ a: generatorAvoid.garmentAId });
  return moved.length;
}

/**
 * The owner's outfit rules naming the duplicate as a side: that side names
 * the kept garment, unless the rule was between the two (it would name
 * one garment twice: outfit_rule_garments_check) or the same rule already
 * names the kept garment (outfit_rule_owner_id_kind_a_b_unique compares
 * the sides' columns, which `is not distinct from` matches); those go.
 * Moved rules keep their ids.
 */
async function repointRules(
  tx: Queryable,
  ownerId: number,
  keepId: number,
  dropId: number,
): Promise<number> {
  const same = alias(outfitRule, 'same');
  const sameSide = (side: 'a' | 'b') =>
    side === 'a'
      ? sql`${same.aCategory} is not distinct from ${outfitRule.aCategory}
          and ${same.aType} is not distinct from ${outfitRule.aType}
          and ${same.aColor} is not distinct from ${outfitRule.aColor}
          and ${same.aPattern} is not distinct from ${outfitRule.aPattern}`
      : sql`${same.bCategory} is not distinct from ${outfitRule.bCategory}
          and ${same.bType} is not distinct from ${outfitRule.bType}
          and ${same.bColor} is not distinct from ${outfitRule.bColor}
          and ${same.bPattern} is not distinct from ${outfitRule.bPattern}`;
  const duplicateOf = (side: 'a' | 'b') =>
    exists(
      tx
        .select({ one: sql`1` })
        .from(same)
        .where(
          and(
            eq(same.ownerId, outfitRule.ownerId),
            eq(same.kind, outfitRule.kind),
            side === 'a'
              ? and(
                  eq(same.aGarmentId, keepId),
                  sql`${same.bGarmentId} is not distinct from ${outfitRule.bGarmentId}`,
                  sameSide('b'),
                  sameSide('a'),
                )
              : and(
                  eq(same.bGarmentId, keepId),
                  sql`${same.aGarmentId} is not distinct from ${outfitRule.aGarmentId}`,
                  sameSide('a'),
                  sameSide('b'),
                ),
          ),
        ),
    );
  const ofDrop = and(
    eq(outfitRule.ownerId, ownerId),
    or(eq(outfitRule.aGarmentId, dropId), eq(outfitRule.bGarmentId, dropId)),
  );
  await tx
    .delete(outfitRule)
    .where(
      and(
        ofDrop,
        or(
          and(
            eq(outfitRule.aGarmentId, dropId),
            eq(outfitRule.bGarmentId, keepId),
          ),
          and(
            eq(outfitRule.aGarmentId, keepId),
            eq(outfitRule.bGarmentId, dropId),
          ),
          and(eq(outfitRule.aGarmentId, dropId), duplicateOf('a')),
          and(eq(outfitRule.bGarmentId, dropId), duplicateOf('b')),
        ),
      ),
    );
  const moved = await tx
    .update(outfitRule)
    .set({
      aGarmentId: sql`case when ${outfitRule.aGarmentId} = ${dropId} then ${keepId}::integer else ${outfitRule.aGarmentId} end`,
      bGarmentId: sql`case when ${outfitRule.bGarmentId} = ${dropId} then ${keepId}::integer else ${outfitRule.bGarmentId} end`,
    })
    .where(ofDrop)
    .returning({ id: outfitRule.id });
  return moved.length;
}

/** A garment the duplicate may merge into, as the picker lists it. */
export interface MergeCandidate {
  id: number;
  name: string | null;
  category: string;
  type: string | null;
  colors: GarmentColor[] | null;
  brand: string | null;
  size: string | null;
  status: GarmentStatus;
  photo: SignablePhotoRef | null;
}

/**
 * The owner's garments the duplicate may merge into: its category (a merge
 * is refused across two), owned now or once, never itself; the closet
 * first, then the archive, newest first in each. One statement
 * (garment_owner_id_category_id_index).
 */
export function mergeCandidates(
  db: Queryable,
  ownerId: number,
  drop: { id: number; category: string },
): Promise<MergeCandidate[]> {
  return db
    .select({
      id: garment.id,
      name: garment.name,
      category: garment.category,
      type: garment.type,
      colors: garment.colors,
      brand: garment.brand,
      size: garment.size,
      status: garment.status,
      photo: photoRefJson,
    })
    .from(garment)
    .leftJoin(file, eq(file.id, garment.photoId))
    .where(
      and(
        eq(garment.ownerId, ownerId),
        eq(garment.category, drop.category),
        ownedGarment(),
        ne(garment.id, drop.id),
      ),
    )
    .orderBy(desc(inCloset()), desc(garment.id));
}

/** What of the duplicate the confirm step says moves (the owner's records). */
export interface MergeReach {
  outfits: number;
  wornDays: number;
  capsules: number;
}

/** MergeReach of garment `id`, in one statement of scalar subqueries. */
export function mergeReach(db: Queryable, id: number): Promise<MergeReach> {
  return selectScalars(db, {
    outfits: sql<number>`(select count(distinct ${outfitSlot.outfitId})::int from ${outfitSlot} where ${eq(outfitSlot.garmentId, id)})`,
    wornDays: sql<number>`(select count(distinct ${garmentWear.day})::int from ${garmentWear} where ${eq(garmentWear.garmentId, id)})`,
    capsules: sql<number>`(select count(*)::int from ${capsuleGarment} where ${eq(capsuleGarment.garmentId, id)})`,
  });
}
