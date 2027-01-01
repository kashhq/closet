import { t } from '../../i18n';
import * as z from 'zod';
import { todayIn } from '../../../calendar-date';
import type { Db } from '../../../db/client';
import { QUANTITY_MAX } from '../../../wardrobe/availability';
import {
  type ClosetPiece,
  type ItemMatch,
  LOOKALIKE_GROUP_MAX,
  matchPlan,
  OVER_TARGET_FACTOR,
  overRepresented,
  PLAN_PRIORITIES,
  type PlanTarget,
  type Range,
  type Situation,
} from '../../../wardrobe/coverage';
import type { IdeaProblem } from '../../../wardrobe/generator';
import type { InsightGarment } from '../../../wardrobe/insights';
import { OCCASION_HINTS } from '../../../wardrobe/occasions';
import {
  type Formality,
  FORMALITIES,
  GARMENT_COLORS,
  MATERIALS,
  WARMTHS,
} from '../../../wardrobe/properties';
import { FORECAST_DAYS } from '../../../weather/forecast';
import { needsWaterResistance } from '../../../weather/match';
import { capsuleNotFound } from '../../capsules/capsule-actions';
import { findCapsule } from '../../capsules/queries';
import { HttpError } from '../../errors';
import { closetSituations } from '../../gallery/ideas';
import type { ClosetGarment } from '../../gallery/queries';
import { closetWears } from '../../insights/queries';
import { normalizeCategory } from '../../wardrobe/garment';
import {
  CLOSET_FILTERS,
  type GridFilters,
  garmentSummaries,
} from '../../wardrobe/queries';
import { CATEGORY_MAX } from '../../wardrobe/garment-input';
import { defineTool } from '../tool';
import { rowId } from './common';
import { checkedType } from '../../wardrobe/garment-search';

/**
 * get_closet_coverage (#337; doc section 5): what the closet lacks,
 * derived on every call and never stored. The agent states its targets in
 * the garment model's terms; matchPlan (the plans' gap analysis, kept when
 * plans went, pure, src/wardrobe/coverage.ts) judges them against the
 * caller's own closet, read as get_wardrobe reads it (garmentSummaries).
 * Beside them (#1477), additive: what the closet has too much of
 * (overRepresented, the wears from insights' closetWears) and the
 * situations of the owner's weeks it cannot dress (closetSituations, the
 * ideas machinery's own judgement, gallery/ideas.ts). With `capsuleId`
 * all of it is judged on the capsule's garments (#1386).
 */

/** Targets one call may judge: a wardrobe's worth. */
const COVERAGE_TARGETS_MAX = 40;

const Warmth = z.union(WARMTHS.map((w) => z.literal(w)));
const Formality = z.union(FORMALITIES.map((f) => z.literal(f)));

/** A range as matching reads it; one upside down is the caller's mistake. */
function rangeOf<T extends number>(
  property: string,
  range: Range<T>,
): Range<T> {
  if (range.min > range.max) {
    throw new HttpError(400, t('refusal.coverage.minAboveMax', { property }));
  }
  return range;
}

/**
 * The garments of `ownerId`'s that `filters` name (the closet, or a
 * capsule's part of it or of the wishlist) as matching reads them,
 * oldest first, the order the plans' gap view matched in: which garment a
 * tie goes to does not depend on it, but the order of each target's
 * replaceSoon and takenBy does.
 */
async function piecesOf(
  db: Db,
  ownerId: number,
  filters: GridFilters,
): Promise<(ClosetPiece & { name: string | null })[]> {
  const { garments } = await garmentSummaries(
    db,
    { ownerId, role: 'OWN' },
    filters,
  );
  return garments
    .map((garment) => ({
      ...garment,
      colors: garment.colors ?? [],
      materials: garment.materials ?? [],
    }))
    .sort((a, b) => a.id - b.id);
}

/**
 * The capsule's pieces still to buy that would fill each target not owned
 * (by target id): matchPlan over the copies each still lacks, so one piece
 * answers one target. No statement when every target is owned.
 */
async function capsuleToBuyFor(
  db: Db,
  ownerId: number,
  capsuleId: number,
  asked: readonly PlanTarget[],
  matches: readonly ItemMatch[],
): Promise<Map<number, { id: number; name: string | null }[]>> {
  const lacking = matches.flatMap((match) =>
    match.status === 'owned'
      ? []
      : [{ ...asked[match.itemId - 1], quantity: match.need - match.have }],
  );
  if (lacking.length === 0) return new Map();
  const pieces = await piecesOf(db, ownerId, {
    ...CLOSET_FILTERS,
    scope: 'wishlist',
    capsule: capsuleId,
  });
  const names = new Map(pieces.map((g) => [g.id, g.name]));
  return new Map(
    matchPlan(lacking, pieces)
      .filter((match) => match.fulfilledBy.length > 0)
      .map((match) => [
        match.itemId,
        match.fulfilledBy.map(({ garmentId }) => ({
          id: garmentId,
          name: names.get(garmentId) ?? null,
        })),
      ]),
  );
}

/** An occasion's formality range in words: "3 to 4", or "1". */
function formalityWords({ min, max }: Range<Formality>): string {
  return min === max ? `${min}` : `${min} to ${max}`;
}

/** What the closet lacks for a situation, in plain words: why its best idea misses, or why there is none. */
function lackingOf(situation: Situation<ClosetGarment>): string[] {
  const formality = formalityWords(
    OCCASION_HINTS[situation.occasion].formality,
  );
  const { idea, feelsLike } = situation;
  if (!idea) {
    return [
      t(
        situation.noActivewear
          ? 'coverage.NO_ACTIVEWEAR'
          : 'coverage.NO_OUTFIT',
      ),
    ];
  }
  const min = Math.round(feelsLike?.min ?? 0);
  const max = Math.round(feelsLike?.max ?? 0);
  return idea.problems
    .filter((problem): problem is LackingProblem => problem !== 'breaks-rule')
    .map((problem) =>
      t(`coverage.lacking.${problem}`, { formality, min, max }),
    );
}

/**
 * An idea's problems that say what a situation lacks. 'breaks-rule' is
 * never one: it flags the locked garments' rules, and coverage locks none.
 */
type LackingProblem = Exclude<IdeaProblem, 'breaks-rule'>;

/** An uncovered situation as get_closet_coverage answers it. */
function situationOut(situation: Situation<ClosetGarment>) {
  const { needs, feelsLike, idea } = situation;
  return {
    occasion: situation.occasion,
    formality: OCCASION_HINTS[situation.occasion].formality,
    days: situation.days,
    weather:
      needs && feelsLike
        ? {
            feelsLikeC: {
              min: Math.round(feelsLike.min * 10) / 10,
              max: Math.round(feelsLike.max * 10) / 10,
            },
            needsLayer: needs.layer,
            needsWaterResistance: needsWaterResistance(needs),
          }
        : null,
    lacking: lackingOf(situation),
    closest: idea
      ? {
          garments: idea.garments.map((g) => ({
            id: g.id,
            name: g.name,
            category: g.category,
          })),
          problems: idea.problems,
        }
      : null,
  };
}

export const coverageTools = [
  defineTool({
    name: 'get_closet_coverage',
    title: 'Check what the closet covers',
    description: `Judges targets you describe ("a navy wool blazer, formality 3 to 4") against the owner's closet, derived now, never stored: each owned, partly (too few copies) or missing, the garments fulfilling it (closest first), matching replace_soon ones (a gap to refill) and why. One garment fulfils one target. Propose needs only for what is missing or partly owned. overRepresented: a target's copies beyond ${OVER_TARGET_FACTOR} times its quantity, or more than ${LOOKALIKE_GROUP_MAX} lookalikes no target names, idlest first: candidates to let go, never to buy more of. uncoveredSituations: occasions of the week on the next ${FORECAST_DAYS} days' weather that no outfit from the closet dresses (a real gap), judged as outfit_ideas does. With capsuleId all is judged on that capsule's closet garments (rain gear: the whole closet's); overRepresented then means take out of the capsule, not let go; a target's toBuy is the capsule's pieces to buy matching it: suggest no second.`,
    input: z.object({
      targets: z
        .array(
          z.strictObject({
            category: z
              .string()
              .trim()
              .min(1)
              .max(CATEGORY_MAX)
              .describe(
                'tops, bottoms, dresses, outerwear, footwear, accessories, bags, other, or a custom one.',
              ),
            type: z
              .string()
              .max(40)
              .optional()
              .describe('A type of the category (t-shirt, jeans, blazer...).'),
            colors: z
              .array(z.enum(GARMENT_COLORS))
              .max(GARMENT_COLORS.length)
              .optional()
              .describe('A garment needs every one of these.'),
            materials: z
              .array(z.enum(MATERIALS))
              .max(MATERIALS.length)
              .optional()
              .describe('A garment needs every one of these.'),
            warmth: z
              .strictObject({ min: Warmth, max: Warmth })
              .optional()
              .describe('1 (very light) to 5 (very warm), both inclusive.'),
            formality: z
              .strictObject({ min: Formality, max: Formality })
              .optional()
              .describe('1 (lounge) to 4 (dressy), both inclusive.'),
            quantity: z
              .number()
              .int()
              .min(1)
              .max(QUANTITY_MAX)
              .optional()
              .describe('Copies wanted. Default 1.'),
            priority: z
              .enum(PLAN_PRIORITIES)
              .optional()
              .describe(
                'Which target chooses first when garments could fulfil several. Default medium.',
              ),
          }),
        )
        .min(1)
        .max(COVERAGE_TARGETS_MAX),
      capsuleId: rowId()
        .optional()
        .describe('Only garments of this capsule of yours (list_capsules).'),
    }),
    writes: false,
    async run({ targets, capsuleId }, ctx) {
      const asked = targets.map((target, index): PlanTarget => {
        const category = normalizeCategory(target.category);
        return {
          id: index + 1,
          category,
          type: target.type ? checkedType(category, target.type) : null,
          colors: target.colors ?? [],
          materials: target.materials ?? [],
          warmth: target.warmth ? rangeOf('warmth', target.warmth) : null,
          formality: target.formality
            ? rangeOf('formality', target.formality)
            : null,
          quantity: target.quantity ?? 1,
          priority: target.priority ?? 'medium',
        };
      });
      if (
        capsuleId !== undefined &&
        !(await findCapsule(ctx.db, capsuleId, ctx.userId))
      ) {
        throw capsuleNotFound();
      }
      const scope = { ...CLOSET_FILTERS, capsule: capsuleId };
      const now = new Date();
      const started = performance.now();
      const [closet, dressing] = await Promise.all([
        piecesOf(ctx.db, ctx.userId, scope),
        closetSituations(
          { db: ctx.db, weather: ctx.weather },
          ctx.userId,
          now,
          capsuleId,
        ),
      ]);
      const matches = matchPlan(asked, closet);
      const toBuy =
        capsuleId === undefined
          ? new Map<number, { id: number; name: string | null }[]>()
          : await capsuleToBuyFor(
              ctx.db,
              ctx.userId,
              capsuleId,
              asked,
              matches,
            );
      const names = new Map(closet.map((g) => [g.id, g.name]));
      const named = (id: number) => ({ id, name: names.get(id) ?? null });
      const over = overRepresented(asked, closet);
      // Only a group to report needs the wears, insights' own read.
      const wears =
        over.length === 0
          ? new Map<number, InsightGarment>()
          : new Map(
              (
                await closetWears(
                  ctx.db,
                  ctx.userId,
                  todayIn(ctx.timeZone, now),
                )
              ).map((g) => [g.id, g]),
            );
      const uncovered = dressing.situations.filter(
        (situation) => !situation.idea || situation.idea.problems.length > 0,
      );
      ctx.webLogger.debug(
        {
          situations: dressing.situations.length,
          uncovered: uncovered.length,
          withWeather: dressing.withWeather,
          overRepresented: over.length,
          durationMs: Math.round(performance.now() - started),
        },
        'closet coverage judged',
      );
      return {
        targets: matches.map((match) => ({
          target: match.itemId - 1,
          status: match.status,
          have: match.have,
          need: match.need,
          fulfilledBy: match.fulfilledBy.map((f) => ({
            ...named(f.garmentId),
            copies: f.copies,
            needsRepair: f.needsRepair,
          })),
          replaceSoon: match.replaceSoon.map(named),
          takenBy: match.takenBy.map((taken) => ({
            ...named(taken.garmentId),
            target: taken.itemId - 1,
          })),
          reason: match.reason,
          ...(toBuy.has(match.itemId) && { toBuy: toBuy.get(match.itemId) }),
        })),
        overRepresented: over.map((group) => {
          const garments = closet.filter((g) =>
            group.garmentIds.includes(g.id),
          );
          const kind =
            group.target === null ? garments[0] : asked[group.target - 1];
          return {
            target: group.target === null ? null : group.target - 1,
            category: kind.category,
            type: kind.type,
            colors: kind.colors,
            allowed: group.allowed,
            counted: group.counted,
            garments: garments
              .map((g) => {
                const worn = wears.get(g.id);
                return {
                  id: g.id,
                  name: g.name,
                  copies: g.quantity,
                  condition: g.condition,
                  wearDays: worn?.wearDays ?? 0,
                  lastWorn: worn?.lastWorn ?? null,
                  daysSinceWorn: worn?.daysSinceWorn ?? null,
                };
              })
              // The idlest first: what the agent may propose letting go.
              .sort((a, b) => a.wearDays - b.wearDays || a.id - b.id),
          };
        }),
        situationsJudged: dressing.situations.length,
        judgedWithWeather: dressing.withWeather,
        uncoveredSituations: uncovered.map(situationOut),
      };
    },
  }),
];
