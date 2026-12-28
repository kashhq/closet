import { and, eq, exists, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { Queryable } from '../../db/client';
import { capsuleGarment, garment, outfitSlot } from '../../db/schema';

/**
 * Where one garment stands in for another: its outfit slots and capsule
 * memberships handed over. The one mover, used by the merge (merge.ts: the
 * duplicate's to the garment kept) and by a purchase that finds a piece the
 * owner was looking for (#1535, decisions.ts: the piece's to the garment
 * bought). The caller holds the owner lock and has checked that both are
 * that owner's; the synced parents' revisions are the triggers' (outfit_slot
 * and capsule_garment are sync children).
 */

/** What moved, for the caller's log line and answer. */
export interface MovedPlaces {
  /** The outfits a slot moved in, each once a slot. */
  outfits: number[];
  /** Those that already held the receiving garment. */
  outfitsHoldingBoth: number[];
  capsules: number[];
}

/**
 * What happens to `fromId`'s slot in an outfit that already holds `toId`,
 * which would otherwise wear it twice: `empty` keeps the slot without a
 * garment, as deleting `fromId` would (the merge); `drop` removes it (a
 * purchase: the outfit is complete, so an empty slot would ask for a piece
 * nobody misses). A dropped slot leaves a gap in the outfit's positions,
 * which only order its slots.
 */
export type HeldBoth = 'empty' | 'drop';

export async function movePlaces(
  tx: Queryable,
  { fromId, toId }: { fromId: number; toId: number },
  heldBoth: HeldBoth,
): Promise<MovedPlaces> {
  const slots =
    heldBoth === 'empty'
      ? await moveOrEmptySlots(tx, fromId, toId)
      : await moveOrDropSlots(tx, fromId, toId);

  // Memberships keyed (capsule, garment): `fromId`'s goes where `toId` is
  // already a member, the rest move.
  const holder = alias(capsuleGarment, 'holder');
  await tx.delete(capsuleGarment).where(
    and(
      eq(capsuleGarment.garmentId, fromId),
      exists(
        tx
          .select({ one: sql`1` })
          .from(holder)
          .where(
            and(
              eq(holder.capsuleId, capsuleGarment.capsuleId),
              eq(holder.garmentId, toId),
            ),
          ),
      ),
    ),
  );
  const capsules = await tx
    .update(capsuleGarment)
    .set({ garmentId: toId })
    .where(eq(capsuleGarment.garmentId, fromId))
    .returning({ capsuleId: capsuleGarment.capsuleId });
  return { ...slots, capsules: capsules.map((row) => row.capsuleId) };
}

type MovedSlots = Pick<MovedPlaces, 'outfits' | 'outfitsHoldingBoth'>;

/** Over `outfitSlot`: its outfit already holds `toId`. */
function outfitHolds(tx: Queryable, toId: number) {
  const holder = alias(outfitSlot, 'holder');
  return exists(
    tx
      .select({ one: sql`1` })
      .from(holder)
      .where(
        and(
          eq(holder.outfitId, outfitSlot.outfitId),
          eq(holder.garmentId, toId),
        ),
      ),
  );
}

/**
 * Judged per outfit, on the slots as they were before this statement: an
 * outfit holding `fromId` twice keeps both slots (both now `toId`); one
 * already holding `toId` has `fromId`'s slot emptied, its category kept.
 */
async function moveOrEmptySlots(
  tx: Queryable,
  fromId: number,
  toId: number,
): Promise<MovedSlots> {
  const slots = await tx
    .update(outfitSlot)
    .set({
      garmentId: sql`case when ${outfitHolds(tx, toId)} then null else ${toId}::integer end`,
    })
    .where(eq(outfitSlot.garmentId, fromId))
    .returning({
      outfitId: outfitSlot.outfitId,
      garmentId: outfitSlot.garmentId,
    });
  const outfitIds = (moved: boolean) =>
    slots
      .filter((slot) => (slot.garmentId !== null) === moved)
      .map((slot) => slot.outfitId);
  return { outfits: outfitIds(true), outfitsHoldingBoth: outfitIds(false) };
}

/**
 * The slots of outfits already holding `toId` removed first, so the second
 * statement moves every one left. A moved slot takes `toId`'s category (a
 * parka bought for "a coat" filed under another category), which is the
 * strip Styling opens it in; the merge never needs it, being refused across
 * two categories.
 */
async function moveOrDropSlots(
  tx: Queryable,
  fromId: number,
  toId: number,
): Promise<MovedSlots> {
  const dropped = await tx
    .delete(outfitSlot)
    .where(and(eq(outfitSlot.garmentId, fromId), outfitHolds(tx, toId)))
    .returning({ outfitId: outfitSlot.outfitId });
  const category = tx
    .select({ category: garment.category })
    .from(garment)
    .where(eq(garment.id, toId));
  const moved = await tx
    .update(outfitSlot)
    .set({ garmentId: toId, category: sql`(${category})` })
    .where(eq(outfitSlot.garmentId, fromId))
    .returning({ outfitId: outfitSlot.outfitId });
  return {
    outfits: moved.map((slot) => slot.outfitId),
    outfitsHoldingBoth: dropped.map((slot) => slot.outfitId),
  };
}
