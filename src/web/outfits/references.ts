import {
  and,
  eq,
  gte,
  inArray,
  isNotNull,
  isNull,
  not,
  type SQL,
  sql,
} from 'drizzle-orm';
import { alias, type AnyPgColumn } from 'drizzle-orm/pg-core';
import type { Queryable } from '../../db/client';
import {
  garment,
  optionGroup,
  outfit,
  outfitCalendar,
  outfitSlot,
  trip,
  tripOutfit,
} from '../../db/schema';
import type { IsoDate } from '../../calendar-date';
import { KEPT_ORIGINS, ONE_OFF_ORIGINS } from '../../wardrobe/outfit-origin';
import type { GarmentStatus } from '../../wardrobe/status';
import { offeredToStyle, onWishlist } from '../wardrobe/status';

/**
 * What holds an outfit: a calendar entry (any day, worn or not) and a trip
 * (#10). The one list, like photoIsReferenced (src/web/files/references.ts)
 * for photos. "Delete an outfit once nothing holds it" (the planner's
 * outfits, removeUnheldOutfits: Undo, the re-plan's swap, Change) asks
 * this, because deleteOutfit cascades every holder: a holder missing here
 * is a row silently deleted with the outfit (a trip lost its outfit and
 * its packing list that way). A new table with an `outfit_id` must be
 * added here (were its column nullable, it would need `is not null` here,
 * or `not in` is null and nothing is ever removed). Its slots
 * (outfit_slot) are its own parts, not holders.
 *
 * Uncorrelated on purpose, for the reason photoIsReferenced gives: in a
 * single-table select drizzle writes a SQL field's columns without their
 * table, so a correlated `outfit_calendar.outfit_id = outfit.id` would
 * compare outfit_calendar's own columns. Both columns are not null, so
 * `not in` is never null.
 */
export function outfitIsHeld(outfitId: AnyPgColumn | SQL): SQL<boolean> {
  return sql<boolean>`(${outfitId} in (select ${outfitCalendar.outfitId} from ${outfitCalendar} union all select ${tripOutfit.outfitId} from ${tripOutfit}))`;
}

/**
 * The only outfits ever pruned once unheld: a one-off (ONE_OFF_ORIGINS)
 * with no public link, which someone may have been given. Remove's
 * confirmation asks it too, so it never announces a delete that will not
 * happen. Takes the columns, so an alias of `outfit` works.
 */
export function prunableOneOff(row: {
  origin: AnyPgColumn;
  shareableId: AnyPgColumn;
}): SQL<boolean> {
  return sql<boolean>`(${inArray(row.origin, [...ONE_OFF_ORIGINS])} and ${isNull(row.shareableId)})`;
}

/**
 * Whether the calendar, or a trip not over before `since`, has the outfit
 * on `since` or later. `outfitId` must render qualified (piecesToBuyFrom).
 */
export function outfitIsOutSince(
  outfitId: AnyPgColumn | SQL,
  since: IsoDate,
): SQL<boolean> {
  return sql<boolean>`(${outfitId} in (select ${outfitCalendar.outfitId} from ${outfitCalendar} where ${gte(outfitCalendar.day, since)} union all select ${tripOutfit.outfitId} from ${tripOutfit} inner join ${trip} on ${eq(trip.id, tripOutfit.tripId)} where ${gte(trip.endsOn, since)}))`;
}

/**
 * A one-off (ONE_OFF_ORIGINS) with a slot emptied since it was made: a
 * garment of it was deleted. A one-off is made whole, so what is left is
 * history, not an outfit a later pick of those garments already is
 * (sameGarmentsOutfit), which would plan it with the gap. `outfit` must be
 * the caller's own table.
 */
export function oneOffLostAGarment(): SQL {
  const gap = alias(outfitSlot, 'gap');
  return sql`(${inArray(outfit.origin, [...ONE_OFF_ORIGINS])} and exists (select 1 from ${outfitSlot} as ${sql.identifier('gap')} where ${and(eq(gap.outfitId, outfit.id), isNull(gap.garmentId))}))`;
}

/**
 * Deletes each of `outfitIds` (outfits the planner created, which the
 * caller has just taken off their entries) that nothing holds any more
 * (outfitIsHeld: no calendar entry, no trip). One held elsewhere, or one
 * the planner found already saved (never passed here), is the person's and
 * stays. The one rule for Undo, the re-plan's swap (removeAutoEntries) and
 * changing an auto entry's outfit (replaceEntryOutfit, #69). Returns how
 * many went.
 *
 * The outfits are locked (FOR UPDATE, in id order) before the question is
 * asked: a trip or calendar row being added for one meanwhile needs the
 * outfit's key lock for its foreign key, so it either committed before the
 * lock (and is seen here) or waits and then fails on the deleted outfit,
 * never silently cascaded away. So two statements, never one: a delete
 * whose own WHERE asks outfitIsHeld would wait on that row lock and then
 * judge by the snapshot it started with.
 *
 * A plain delete, not deleteOutfit per outfit (#165: four statements
 * each): an unheld outfit has no calendar entry (so no wears or selfies of
 * its entries to keep) and no trip (so no packing list to prune), which is
 * everything deleteOutfit's rules keep; its slots cascade.
 */
export async function removeUnheldOutfits(
  tx: Queryable,
  ownerId: number,
  outfitIds: readonly number[],
): Promise<number> {
  const candidates = [...new Set(outfitIds)];
  if (candidates.length === 0) return 0;
  const locked = await tx
    .select({ id: outfit.id })
    .from(outfit)
    .where(and(inArray(outfit.id, candidates), eq(outfit.ownerId, ownerId)))
    .orderBy(outfit.id)
    .for('update');
  if (locked.length === 0) return 0;
  const deleted = await tx
    .delete(outfit)
    .where(
      and(
        inArray(
          outfit.id,
          locked.map((row) => row.id),
        ),
        not(outfitIsHeld(outfit.id)),
        prunableOneOff(outfit),
      ),
    )
    .returning({ id: outfit.id });
  return deleted.length;
}

/**
 * **An outfit may hold a garment not owned yet (a wishlist item, the agent's
 * pick) only while nothing holds it** (#335, docs/plans/2026-10-05-agent-
 * suggestions.md section 3). Such an outfit is incomplete: it cannot be
 * planned, packed or worn, so a held outfit is always complete. The rule's
 * two halves, each enforced by the writers of its side:
 * - a slot write holds a wishlist garment only into an outfit nothing
 *   holds (slotMayNameSql, src/web/outfits/gone-garments.ts: insertSlots);
 * - a write that makes an outfit held refuses an incomplete one
 *   (OutfitIncomplete): the calendar's upsertEntry, planToWear and
 *   setEntryOutfit (src/web/calendar/queries.ts), and addTripOutfit
 *   (src/web/trips/queries.ts).
 * Wearing needs an entry, and Today, Ideas and the week planner pick only
 * closet garments (pickIdea), so nothing else can reach one; the
 * generator's memory leaves incomplete outfits out (savedSlotsSql), or a
 * pick its drawn roles share with one would never be suggested.
 *
 * Bought it completes an outfit (the garment leaves the wishlist); nothing
 * in the outfit is written. Derived on every read, never stored. Deleting
 * an own wishlist item (Remove) nulls its
 * slot through the foreign key, so the outfit becomes complete with a gap,
 * as a deleted closet garment leaves one (a suggestion is never deleted on
 * the wishlist: a dismissed pick keeps its slot).
 */

/** A piece an outfit holds that is not owned yet, as a refusal or a page names it. */
export interface PieceToBuy {
  id: number;
  name: string | null;
}

/**
 * The outfit's slots holding a piece not owned yet: the one join both
 * readers below share. `outfitId` must render qualified (a parameter, or a
 * column inside a raw `sql` template): in a single-table drizzle select an
 * unqualified `id` would name this subquery's garment.
 */
function piecesToBuyFrom(outfitId: SQL | AnyPgColumn): SQL {
  return sql`from ${outfitSlot}
    inner join ${garment} on ${eq(garment.id, outfitSlot.garmentId)}
    where ${and(eq(outfitSlot.outfitId, outfitId), onWishlist())}`;
}

/** The outfit's pieces not owned yet, in slot order, as a JSON list; empty when it is complete. */
function piecesToBuySql(outfitId: SQL | AnyPgColumn): SQL<PieceToBuy[]> {
  return sql<PieceToBuy[]>`(
    select coalesce(json_agg(json_build_object(
      'id', ${garment.id}, 'name', ${garment.name}
    ) order by ${outfitSlot.position}), '[]')
    ${piecesToBuyFrom(outfitId)}
  )`;
}

/** Whether the outfit holds only owned garments (piecesToBuyFrom's caveat on `outfitId`). */
export function outfitIsComplete(outfitId: SQL | AnyPgColumn): SQL<boolean> {
  return sql<boolean>`not exists (select 1 ${piecesToBuyFrom(outfitId)})`;
}

/**
 * piecesToBuySql over garments a page already read with their status (the
 * outfit's garments, slot order): the same rule, for the views and the MCP
 * tools.
 */
export function piecesToBuy<T extends { status: GarmentStatus }>(
  garments: readonly T[],
): T[] {
  return garments.filter(isPieceToBuy);
}

/** One garment of an outfit by piecesToBuy's rule: not owned yet. */
export function isPieceToBuy(garment: { status: GarmentStatus }): boolean {
  return garment.status === 'wishlist';
}

/**
 * The owner's own outfits, as the Saved grid, the pickers (a day's, a
 * trip's), the garment page's strip and MCP's list_outfits list them:
 * never proposed, or one of the agent's proposals loved while complete ("Save"
 * is Love on a complete outfit, #335; src/web/outfits/proposals.ts).
 * The agent's others are the Outfits tab's own section. `outfitId` defaults to
 * the `outfit` row's own id, rendered qualified (a raw `sql` template's);
 * a single-table select passes it as a parameter (piecesToBuyFrom).
 */
export function ownersOutfit(
  outfitId: SQL | AnyPgColumn = outfit.id,
): SQL<boolean> {
  return sql<boolean>`(${outfit.proposedAt} is null or (${outfit.reaction} = 'loved' and ${outfitIsComplete(outfitId)}))`;
}

/**
 * An outfit someone chose to keep (#659, src/wardrobe/outfit-origin.ts):
 * the one rule of what the Saved tab and the pickers (a day's, a trip's)
 * list by default; `not` it is their "Worn and planned" one-offs. Read
 * only by savedOutfitsSql and listOutfitsPage, so the surfaces never
 * disagree.
 */
export function keptOutfit(): SQL {
  return inArray(outfit.origin, KEPT_ORIGINS);
}

/** The agent's proposals still waiting on the owner, and those set aside: not the owner's. */
export function agentOutfit(): SQL {
  return sql`(${isNotNull(outfit.proposedAt)} and not ${ownersOutfit()})`;
}

/**
 * One of the agent's outfits not settled: not the owner's yet and not set
 * aside (proposed, sent back, or loved with pieces to buy). Waiting on the
 * owner (agentOutfitWaiting), or on the agent (agentOutfitSentBack,
 * agentOutfitNeedsReplacement).
 * What a session's Set aside takes (transitionSession), and the complement
 * of what a session counts as decided (sessionJsonSql).
 */
export function agentOutfitPending(): SQL {
  return sql`(${agentOutfit()} and ${outfit.reaction} <> 'declined')`;
}

/**
 * The outfit (the `outfit` row of the caller's statement, rendered
 * qualified) holds a piece to buy the owner can no longer take: set aside
 * (theirs, or chose_another), withdrawn by the agent, or under a need set
 * aside (`offeredToStyle`'s rule, Styling's). As proposed it cannot be worn.
 */
function holdsPieceGone(): SQL<boolean> {
  return sql<boolean>`exists (
    select 1 from ${outfitSlot}
    inner join ${garment} on ${eq(garment.id, outfitSlot.garmentId)}
    where ${outfitSlot.outfitId} = ${outfit.id}
      and ${onWishlist()} and not ${offeredToStyle()}
  )`;
}

/**
 * A pending outfit the owner sent back ("Change this"): the agent's turn
 * (suggest_outfit with outfitId), listed apart on the session page and out
 * of every count agentOutfitWaiting keeps. The owner may still love it or
 * turn it down.
 */
export function agentOutfitSentBack(): SQL {
  return sql`(${agentOutfitPending()} and ${outfit.reaction} = 'revise')`;
}

/**
 * **Waiting means the owner can act** (#1395, docs/plans/2026-12-15-
 * session-review.md section 5): one of the agent's pending outfits not
 * sent back and holding no piece gone (holdsPieceGone). The one predicate
 * of every "to look at" count: a session's `outfitsWaiting` and whether it
 * waits (Done's gate, sessionWaitingSql), a round's and Today's card
 * (src/web/wishlist/rounds.ts), the Outfits tab's session lines and GET
 * /api/v1/outfits?proposed=true.
 */
export function agentOutfitWaiting(): SQL {
  return sql`(${agentOutfitPending()} and ${outfit.reaction} <> 'revise' and not ${holdsPieceGone()})`;
}

/**
 * A pending outfit holding a piece gone, not sent back: "Needs a
 * replacement", the agent's to fix (list_suggestions tells it), listed
 * apart on the session page and out of every count agentOutfitWaiting
 * keeps.
 */
export function agentOutfitNeedsReplacement(): SQL {
  return sql`(${agentOutfitPending()} and ${outfit.reaction} <> 'revise' and ${holdsPieceGone()})`;
}

/**
 * A stale proposal (#1395's one-off cleanup, `maintenance:delete-stale-
 * proposals`): still `proposed` (the owner never reacted, so deleting it
 * loses no feedback), never held (a proposal is never planned or packed;
 * asked anyway, as deleteOutfit's cascade would take a holder), and every
 * piece to buy it holds, at least one, withdrawn by the agent (the piece,
 * or its need): what #1387's cascade would have withdrawn had it run.
 * One holding a piece the owner set aside is not stale: it needs a
 * replacement, the agent's to make (agentOutfitNeedsReplacement). Its
 * pieces carry their own dismissal.
 */
export function staleProposal(): SQL {
  const slotsToBuy = sql`from ${outfitSlot}
    inner join ${garment} on ${eq(garment.id, outfitSlot.garmentId)}
    where ${outfitSlot.outfitId} = ${outfit.id} and ${onWishlist()}`;
  return sql`(${outfit.proposedAt} is not null
    and ${outfit.reaction} = 'proposed'
    and not ${outfitIsHeld(outfit.id)}
    and exists (select 1 ${slotsToBuy})
    and not exists (
      select 1 ${slotsToBuy}
        and ${garment.dismissedReason} is distinct from 'withdrawn'
        and not exists (
          select 1 from ${optionGroup}
          where ${optionGroup.id} = ${garment.suggestionGroupId}
            and ${optionGroup.dismissedReason} = 'withdrawn'
        )
    ))`;
}

/**
 * outfitIsPendingProposal's rule as a column of the `outfit` row a statement
 * already reads: what a person's save may adopt (adoptProposal).
 */
export function pendingProposalColumn(): SQL<boolean> {
  return sql<boolean>`(${outfit.proposedAt} is not null and ${outfit.reaction} <> 'loved')`;
}

/**
 * One of the agent's proposals not the owner's yet (proposed, sent back, set
 * aside): never planned, packed or worn, complete or not (#335). By id, a
 * parameter.
 */
function outfitIsPendingProposal(outfitId: SQL): SQL<boolean> {
  return sql<boolean>`exists (
    select 1 from ${outfit} as pending
    where pending.id = ${outfitId} and pending.proposed_at is not null
      and pending.reaction <> 'loved'
  )`;
}

/**
 * **THE rule for what may be held** (a calendar entry, a trip, a wear):
 * complete, and the owner's (#335). Every write that makes an outfit held
 * writes only where it holds (the calendar's upsertEntry, planToWear and
 * setEntryOutfit; addTripOutfit) and reads why not in the same statement
 * (holdRefusalColumns), refusing with refuseUnholdable
 * (src/web/outfits/gone-garments.ts). By id, a parameter.
 */
export function outfitMayBeHeld(outfitId: SQL): SQL<boolean> {
  return sql<boolean>`(${outfitIsComplete(outfitId)} and not ${outfitIsPendingProposal(outfitId)})`;
}

/** Why outfitMayBeHeld is false, as select columns: `toBuy` (piecesToBuySql) and `pending`. */
export function holdRefusalColumns(outfitId: SQL): SQL {
  return sql`${piecesToBuySql(outfitId)} as "toBuy", ${outfitIsPendingProposal(outfitId)} as "pending"`;
}
