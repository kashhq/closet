import type { IsoDate } from '../calendar-date';
import {
  isActivewearFor,
  weatherBand,
  type WeatherNeeds,
} from '../weather/match';
import { generateIdeas, type Idea, type IdeaGarment } from './generator';
import { nearDuplicates } from './goes-with';
import {
  compareOccasions,
  lacksActivewear,
  type Occasion,
  occasionDemands,
} from './occasions';
import type { OutfitRule } from './outfit-rules';
import type { Condition, Formality, GarmentColor, Warmth } from './properties';

/**
 * What the closet covers (get_closet_coverage, #337): targets an agent
 * states in the garment model's own terms, judged against the garments in
 * the closet (only inCloset: the wishlist and the archive are not owned
 * clothes), owned, partly or missing, and why. Pure: no database, web or
 * strings. The wardrobe plans' gap analysis (#34), kept when plans went,
 * which is why its names still say plan.
 *
 * Nothing here is stored: which garments fulfil a target is derived on
 * every call, like wear counts, so buying, archiving or retagging a garment
 * moves the answer with no write to keep in step.
 */

/** How much a target matters: a tie-break in matching. */
export const PLAN_PRIORITIES = ['high', 'medium', 'low'] as const;
type PlanPriority = (typeof PLAN_PRIORITIES)[number];

/** Both ends inclusive, as OCCASION_HINTS' formality (src/wardrobe/occasions.ts). */
export interface Range<T extends number> {
  min: T;
  max: T;
}

/**
 * A target as matching reads it. Every constraint is optional but the
 * category: an empty colour or material list, a null type or range, means
 * any.
 */
export interface PlanTarget {
  id: number;
  category: string;
  type: string | null;
  /** The garment must have every one of these (and may have others). */
  colors: readonly GarmentColor[];
  /** The same rule as colours. */
  materials: readonly string[];
  warmth: Range<Warmth> | null;
  formality: Range<Formality> | null;
  /** Copies wanted (1 to QUANTITY_MAX). */
  quantity: number;
  priority: PlanPriority;
}

/** A garment in the closet (inCloset) as matching reads it. */
export interface ClosetPiece {
  id: number;
  category: string;
  type: string | null;
  colors: readonly GarmentColor[];
  materials: readonly string[];
  warmth: Warmth | null;
  formality: Formality | null;
  /** Identical copies (src/wardrobe/availability.ts): a ×3 tee is 3 toward a target. */
  quantity: number;
  condition: Condition;
}

type ItemStatus = 'owned' | 'partly' | 'missing';

/**
 * Why a target is not owned (null when it is), the first that applies:
 * - replace-soon: garments that match are marked replace_soon (#7's
 *   condition): worn out, so they are the gap to refill, not a fulfilment.
 * - too-few-copies: partly owned: what matches fulfils it, short of the
 *   quantity.
 * - taken-by-other-items: missing, though garments match: each fulfils
 *   another target (takenBy names them).
 * - nothing-matches: nothing in the closet fits the target at all.
 */
type GapReason =
  | 'replace-soon'
  | 'taken-by-other-items'
  | 'too-few-copies'
  | 'nothing-matches';

export interface ItemMatch {
  itemId: number;
  status: ItemStatus;
  /** Copies of the fulfilling garments (may pass `need`: a ×6 garment for ×4). */
  have: number;
  need: number;
  /** The garments counted for it, closest first. needs_repair counts, flagged. */
  fulfilledBy: { garmentId: number; copies: number; needsRepair: boolean }[];
  /** Matching garments marked replace_soon: not counted, the gap to refill. */
  replaceSoon: number[];
  /** Matching garments counted for another target instead. */
  takenBy: { garmentId: number; itemId: number }[];
  reason: GapReason | null;
}

function within<T extends number>(
  value: T | null,
  range: Range<T> | null,
): boolean {
  return (
    range === null ||
    (value !== null && value >= range.min && value <= range.max)
  );
}

function hasAll(have: readonly string[], wanted: readonly string[]): boolean {
  return wanted.every((value) => have.includes(value));
}

/**
 * Whether `garment` is the kind of thing `item` asks for: the same
 * category, the item's type if it names one, every colour and material it
 * names (a Breton stripe is a blue top), and warmth and formality inside
 * its ranges (a garment without the value is outside one). Condition aside.
 */
export function matchesTarget(item: PlanTarget, garment: ClosetPiece): boolean {
  return isKindOf(item, garment) && hasPropertiesOf(item, garment);
}

/** The target's category, and its type when it names one. */
function isKindOf(item: PlanTarget, garment: ClosetPiece): boolean {
  return (
    garment.category === item.category &&
    (item.type === null || garment.type === item.type)
  );
}

/** Every colour and material the target names, its warmth and formality within its ranges. */
function hasPropertiesOf(item: PlanTarget, garment: ClosetPiece): boolean {
  return (
    hasAll(garment.colors, item.colors) &&
    hasAll(garment.materials, item.materials) &&
    within(garment.warmth, item.warmth) &&
    within(garment.formality, item.formality)
  );
}

/** How far a match is from exact: colours and materials beyond the item's. */
function distance(item: PlanTarget, garment: ClosetPiece): number {
  const extra = (have: readonly string[], wanted: readonly string[]) =>
    wanted.length === 0 ? 0 : have.filter((v) => !wanted.includes(v)).length;
  return (
    extra(garment.colors, item.colors) +
    extra(garment.materials, item.materials)
  );
}

const PRIORITY_RANK: Record<PlanPriority, number> = {
  high: 0,
  medium: 1,
  low: 2,
};

/**
 * Every target against the closet, in the targets' order.
 *
 * One garment fulfils at most one target, with all its copies (a garment
 * row is one thing on a shelf; three identical tees are one garment of 3,
 * and cannot be half in one target and half in another). The assignment is
 * greedy, not an optimal matching, and deterministic:
 * 1. Targets choose in order of fewest candidates (matching garments in
 *    good or needs_repair condition), then priority, then id: a specific
 *    target ("white heavyweight tee") chooses before a general one ("any
 *    tee") could take its only garment.
 * 2. A target takes its closest unclaimed candidates (fewest colours and
 *    materials beyond its own, good before needs_repair, oldest first)
 *    until their copies reach its quantity.
 *
 * Condition (#7): replace_soon never fulfils (the garment is the gap to
 * refill); needs_repair does, flagged, because it is still in the closet
 * and worn (the app's rule: condition is not availability). Away (lent, at
 * the repair shop) and dirty copies are owned all the same: coverage is
 * about what the wardrobe holds.
 */
export function matchPlan(
  items: readonly PlanTarget[],
  garments: readonly ClosetPiece[],
): ItemMatch[] {
  const matching = new Map(
    items.map((item) => [
      item.id,
      garments.filter((garment) => matchesTarget(item, garment)),
    ]),
  );
  const usable = (garment: ClosetPiece) => garment.condition !== 'replace_soon';
  const candidates = (item: PlanTarget) =>
    matching.get(item.id)!.filter(usable).length;
  const order = [...items].sort(
    (a, b) =>
      candidates(a) - candidates(b) ||
      PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority] ||
      a.id - b.id,
  );

  /** Garment id to the item it fulfils. */
  const claimed = new Map<number, number>();
  const chosen = new Map<number, ClosetPiece[]>();
  for (const item of order) {
    const pool = matching
      .get(item.id)!
      .filter((garment) => usable(garment) && !claimed.has(garment.id))
      .sort(
        (a, b) =>
          distance(item, a) - distance(item, b) ||
          Number(a.condition === 'needs_repair') -
            Number(b.condition === 'needs_repair') ||
          a.id - b.id,
      );
    const taken: ClosetPiece[] = [];
    let copies = 0;
    for (const garment of pool) {
      if (copies >= item.quantity) break;
      taken.push(garment);
      claimed.set(garment.id, item.id);
      copies += garment.quantity;
    }
    chosen.set(item.id, taken);
  }

  return items.map((item) => {
    const taken = chosen.get(item.id)!;
    const all = matching.get(item.id)!;
    const have = taken.reduce((sum, garment) => sum + garment.quantity, 0);
    const replaceSoon = all.filter((g) => !usable(g)).map((g) => g.id);
    const takenBy = all
      // A match nobody claimed (the item had enough without it) is not taken.
      .filter(
        (g) => usable(g) && claimed.has(g.id) && claimed.get(g.id) !== item.id,
      )
      .map((g) => ({ garmentId: g.id, itemId: claimed.get(g.id)! }));
    const status = statusOf(have, item.quantity);
    return {
      itemId: item.id,
      status,
      have,
      need: item.quantity,
      fulfilledBy: taken.map((garment) => ({
        garmentId: garment.id,
        copies: garment.quantity,
        needsRepair: garment.condition === 'needs_repair',
      })),
      replaceSoon,
      takenBy,
      reason: status === 'owned' ? null : gapReason(have, replaceSoon, takenBy),
    };
  });
}

function statusOf(have: number, need: number): ItemStatus {
  if (have >= need) return 'owned';
  return have > 0 ? 'partly' : 'missing';
}

function gapReason(
  have: number,
  replaceSoon: readonly number[],
  takenBy: readonly unknown[],
): GapReason {
  if (replaceSoon.length > 0) return 'replace-soon';
  if (have > 0) return 'too-few-copies';
  return takenBy.length > 0 ? 'taken-by-other-items' : 'nothing-matches';
}

/**
 * When a target's matches are too many (overRepresented): more copies
 * than this many times its quantity. A target says how many the owner
 * wants; a spare of each is reasonable, more is idling.
 */
export const OVER_TARGET_FACTOR = 2;

/**
 * When near-identical garments no target names are too many: more than
 * this many garments (not copies: a three-pack of tees is one purchase).
 * A household's default: two of the same thing is common, a third rarely
 * earns its shelf.
 */
export const LOOKALIKE_GROUP_MAX = 2;

/**
 * A group the closet has too much of (#1477): a target's matches past
 * OVER_TARGET_FACTOR times its quantity (`target` its id, counted in
 * copies), or garments of one category, type and colour set
 * (nearDuplicates' kind, brand aside) past LOOKALIKE_GROUP_MAX that no
 * target names (`target` null, counted in garments).
 */
export interface OverRepresented {
  target: number | null;
  /** The most the rule allows: copies for a target, garments for a group of a kind. */
  allowed: number;
  /** What the group holds, in the same unit. */
  counted: number;
  /** In the closet's order. */
  garmentIds: number[];
}

/**
 * The closet's over-represented groups: each target's, in the targets'
 * order, then the groups of a kind by their first garment. A group of a
 * kind whose every garment matches some target is that target's to judge,
 * never judged twice. Condition aside: a replace_soon copy still takes a
 * shelf, and is the likeliest to let go.
 */
export function overRepresented(
  items: readonly PlanTarget[],
  garments: readonly ClosetPiece[],
): OverRepresented[] {
  const byTarget = items.flatMap((item): OverRepresented[] => {
    const matching = garments.filter((g) => matchesTarget(item, g));
    const copies = matching.reduce((sum, g) => sum + g.quantity, 0);
    const allowed = item.quantity * OVER_TARGET_FACTOR;
    if (copies <= allowed) return [];
    return [
      {
        target: item.id,
        allowed,
        counted: copies,
        garmentIds: matching.map((g) => g.id),
      },
    ];
  });
  const named = (garment: ClosetPiece) =>
    items.some((item) => matchesTarget(item, garment));
  const grouped = new Set<number>();
  const byKind: OverRepresented[] = [];
  for (const garment of garments) {
    if (grouped.has(garment.id)) continue;
    // Without the brand, nearDuplicates is an equivalence: one pass groups.
    const group = [garment, ...nearDuplicates(garment, garments)];
    for (const member of group) grouped.add(member.id);
    if (group.length > LOOKALIKE_GROUP_MAX && !group.every(named)) {
      const ids = new Set(group.map((g) => g.id));
      byKind.push({
        target: null,
        allowed: LOOKALIKE_GROUP_MAX,
        counted: group.length,
        garmentIds: garments.filter((g) => ids.has(g.id)).map((g) => g.id),
      });
    }
  }
  return [...byTarget, ...byKind];
}

/** An occasion of the owner's week on a day, with what that day's forecast asks of it. */
export interface OccasionDay {
  occasion: Occasion;
  /** Null when judged without the weather: the occasion alone. */
  day: IsoDate | null;
  /** Null without a forecast for it. */
  needs: WeatherNeeds | null;
}

/** What a situation is dressed from: the generator's pool and what it must avoid. */
export interface DressingCloset<G extends IdeaGarment> {
  pool: readonly G[];
  avoid: readonly (readonly [number, number])[];
  rules: readonly OutfitRule[];
}

/** One situation judged (dressSituations): an occasion in one weather band. */
export interface Situation<G extends IdeaGarment> {
  occasion: Occasion;
  /** The band's first day's needs: its every day is judged alike (weatherBand). */
  needs: WeatherNeeds | null;
  /** The feels-like span over the band's days, °C; null without the weather. */
  feelsLike: { min: number; max: number } | null;
  /** The days it comes on, in order; empty without the weather. */
  days: IsoDate[];
  /** The best idea, which dresses it when it has no problem; undefined when none can be made. */
  idea: Idea<G> | undefined;
  /** No idea for want of activewear: an active occasion, and the pool lacks it (lacksActivewear). */
  noActivewear: boolean;
}

/**
 * The generator's seed for coverage: fixed, so the same closet answers the
 * same. It decides only which of several fits stops the draws, and the
 * order of equal near misses.
 */
const COVERAGE_SEED = 0;

/**
 * Whether the closet can dress each situation in `occasionDays` (#1477):
 * the days grouped by occasion and weather band (weatherBand: days alike to
 * the matching are judged once), then each one's best idea, a page of one
 * from the generator as suggest_outfits draws (the occasion's demands, the
 * day's needs, the avoided pairs and outfit rules), but no saved outfit
 * skipped: a saved outfit dresses a situation too. A fit stops the draws
 * at once; a situation nothing dresses spends them (MAX_DRAWS, or every
 * base) and its near miss says what is lacking. In occasion order, then by
 * first day.
 */
export function dressSituations<G extends IdeaGarment>(
  occasionDays: readonly OccasionDay[],
  closet: DressingCloset<G>,
): Situation<G>[] {
  const bands = new Map<string, Situation<G>>();
  for (const { occasion, day, needs } of occasionDays) {
    const key = `${occasion}|${needs ? weatherBand(needs) : ''}`;
    const band = bands.get(key);
    if (!band) {
      bands.set(key, {
        occasion,
        needs,
        feelsLike: needs && { ...needs.feelsLike },
        days: day ? [day] : [],
        idea: undefined,
        noActivewear: false,
      });
      continue;
    }
    if (day && !band.days.includes(day)) band.days.push(day);
    if (needs && band.feelsLike) {
      band.feelsLike = {
        min: Math.min(band.feelsLike.min, needs.feelsLike.min),
        max: Math.max(band.feelsLike.max, needs.feelsLike.max),
      };
    }
  }
  return [...bands.values()]
    .sort(
      (a, b) =>
        compareOccasions(a.occasion, b.occasion) ||
        (a.days[0] ?? '').localeCompare(b.days[0] ?? ''),
    )
    .map((situation) => {
      const demands = occasionDemands(situation.occasion);
      const [idea] = generateIdeas({
        seed: COVERAGE_SEED,
        pool: closet.pool,
        needs: situation.needs,
        ...demands,
        avoid: closet.avoid,
        rules: closet.rules,
        offset: 0,
        limit: 1,
      }).ideas;
      return {
        ...situation,
        idea,
        noActivewear:
          idea === undefined &&
          demands.active !== null &&
          lacksActivewear(demands.active, closet.pool, (garment) =>
            isActivewearFor(situation.needs, garment),
          ),
      };
    });
}
