import { type AwayReason, type LastWash, washMoves } from './availability';
import type { GarmentStatus } from './status';

/**
 * Merging a duplicate garment into the one kept (#1439): which of the two
 * rows' fields the kept garment ends with. Pure; the writer is
 * src/web/wardrobe/merge.ts, which reads both rows under the owner lock,
 * asks mergeRefusal, then writes mergedFields onto the kept row and
 * deletes the duplicate. The kept garment's own values win; the
 * duplicate only fills what the kept one leaves empty, so a merge never
 * overwrites what the owner set on the garment they chose to keep.
 */

/**
 * Fields the kept garment takes from the duplicate only when its own is
 * null. Both are one category (mergeRefusal), so the type and every
 * role-dependent property of the duplicate is valid on the kept one.
 */
export const FILLED_FIELDS = [
  'name',
  'brand',
  'size',
  'colors',
  'acquiredOn',
  'washingDetails',
  'sourceUrl',
  'retailer',
  'styleCode',
  'colorName',
  'sizeFit',
  'washAfterWears',
  'type',
  'warmth',
  'formality',
  'materials',
  'pattern',
  'fit',
  'sleeve',
  'length',
  'fabricWeight',
  'careWash',
  'careBleach',
  'careDry',
  'careIron',
  'careDryClean',
] as const;

/**
 * Fields that only mean something together (#1441), so the kept garment
 * takes the duplicate's whole group, and only when its own is wholly
 * empty: a price never ends up with the other garment's currency, a
 * listing's check time with another listing, or a rating with another
 * shop's review count.
 */
export const FILLED_GROUPS = [
  ['listedPrice', 'regularPrice', 'currency', 'priceCheckedAt'],
  ['pricePaid', 'paidCurrency'],
  ['rating', 'reviewCount'],
] as const;

/** Every field mergedFields fills from the duplicate, alone or by group. */
export const MERGED_FIELDS = [...FILLED_FIELDS, ...FILLED_GROUPS.flat()];
type FilledField = (typeof MERGED_FIELDS)[number];

/** What the rule reads of each garment beyond the filled fields: a `garment` row has all of it. */
export interface MergeableGarment {
  id: number;
  category: string;
  status: GarmentStatus;
  notes: string | null;
  condition: string;
  conditionNote: string | null;
  quantity: number;
  lastWashedOn: string | null;
  washedAt: Date | null;
  away: AwayReason | null;
  awayNote: string | null;
  replacesGarmentId: number | null;
  photoId: number | null;
}

/** Whose photo the kept garment shows when both have one. */
export const PHOTO_CHOICES = ['keep', 'drop'] as const;
export type PhotoChoice = (typeof PHOTO_CHOICES)[number];

/**
 * What mergeRefusal judges: the rows as the merge locks them, or the
 * garments the confirm step shows (the same answer before the tap).
 */
export type MergeCheck = Pick<MergeableGarment, 'status' | 'category'> & {
  notes?: string | null;
};

/** Why two garments cannot merge. */
export type MergeRefusal = 'wishlist' | 'category' | 'notes-too-long';

/**
 * The merged notes: both kept, the kept garment's first, when both say
 * something different; else whichever there is.
 */
export function mergedNotes(
  keep: string | null,
  drop: string | null,
): string | null {
  if (keep === null || drop === null || keep === drop) return keep ?? drop;
  return `${keep}\n\n${drop}`;
}

/**
 * Why `keep` and `drop` may not merge, or undefined. A wishlist item is not
 * owned (merging one is "Bought it", or deleting it); two categories would
 * leave the duplicate's outfit slots and properties on the wrong kind of
 * garment, so the owner changes one first; `notesMax` is the garment form's
 * cap, which joined notes may not pass (the next edit would refuse them).
 */
export function mergeRefusal(
  keep: MergeCheck,
  drop: MergeCheck,
  notesMax: number,
): MergeRefusal | undefined {
  if (keep.status === 'wishlist' || drop.status === 'wishlist') {
    return 'wishlist';
  }
  if (keep.category !== drop.category) return 'category';
  const notes = mergedNotes(keep.notes ?? null, drop.notes ?? null);
  if ((notes?.length ?? 0) > notesMax) {
    return 'notes-too-long';
  }
  return undefined;
}

/** The fields the merge writes onto the kept garment's row. */
export type MergedFields<G extends Record<FilledField, unknown>> = Pick<
  G,
  FilledField
> &
  Pick<
    MergeableGarment,
    | 'notes'
    | 'conditionNote'
    | 'quantity'
    | 'lastWashedOn'
    | 'washedAt'
    | 'away'
    | 'awayNote'
    | 'replacesGarmentId'
    | 'photoId'
  >;

/**
 * The kept garment's fields after the merge. Beyond the filled fields and
 * groups (FILLED_FIELDS, FILLED_GROUPS):
 * - notes: both (mergedNotes);
 * - condition: the kept garment's always; its note, or the duplicate's when
 *   the kept one has none and a condition that takes one (garment's
 *   condition_note check: a note only off `good`);
 * - quantity: the larger, never the sum: a duplicate entry describes the
 *   same pieces, not more of them ("Add a copy" is for more, #20);
 * - the last wash: the later of the two, as a wash moves (washMoves), its
 *   day and instant together;
 * - away: the kept garment's, else the duplicate's, the reason and its note
 *   together;
 * - what it replaces: the kept garment's, else the duplicate's; never the
 *   duplicate (gone) or itself (garment_replaces_garment_id_check);
 * - the photo: `photo` names whose when both have one, else whichever has.
 * The public link is its own writer's (handOverPublicShare,
 * src/web/share/queries.ts): the kept garment's, else the duplicate's.
 */
export function mergedFields<
  G extends MergeableGarment & Record<FilledField, unknown>,
>(keep: G, drop: G, photo: PhotoChoice): MergedFields<G> {
  const filled = Object.fromEntries([
    ...FILLED_FIELDS.map((field) => [field, keep[field] ?? drop[field]]),
    ...FILLED_GROUPS.flatMap((group) => {
      const from = group.every((field) => keep[field] === null) ? drop : keep;
      return group.map((field) => [field, from[field]]);
    }),
  ]) as Pick<G, FilledField>;
  const keepWash = lastWash(keep);
  const dropWash = lastWash(drop);
  const wash = dropWash !== null && washMoves(keepWash, dropWash) ? drop : keep;
  const away = keep.away === null ? drop : keep;
  const replaces = [keep.replacesGarmentId, drop.replacesGarmentId].find(
    (id) => id !== null && id !== keep.id && id !== drop.id,
  );
  return {
    ...filled,
    notes: mergedNotes(keep.notes, drop.notes),
    conditionNote:
      keep.conditionNote ??
      (keep.condition === 'good' ? null : drop.conditionNote),
    quantity: Math.max(keep.quantity, drop.quantity),
    lastWashedOn: wash.lastWashedOn,
    washedAt: wash.washedAt,
    away: away.away,
    awayNote: away.awayNote,
    replacesGarmentId: replaces ?? null,
    photoId: shownPhoto(keep, drop, photo),
  };
}

/** The photo the merged garment shows: `photo`'s choice when both have one. */
function shownPhoto(
  keep: MergeableGarment,
  drop: MergeableGarment,
  photo: PhotoChoice,
): number | null {
  if (keep.photoId === null) return drop.photoId;
  return photo === 'drop' && drop.photoId !== null
    ? drop.photoId
    : keep.photoId;
}

function lastWash(garment: MergeableGarment): LastWash | null {
  return garment.lastWashedOn === null
    ? null
    : {
        day: garment.lastWashedOn,
        washedAt: garment.washedAt?.getTime() ?? null,
      };
}
