import * as z from 'zod';
import { type ScalarValues, selectScalars } from '../../../db/select-scalars';
import { templateDays, weeklyRhythm } from '../../../wardrobe/week';
import { avoidedPairsByNameSql } from '../../gallery/queries';
import { HOUSEHOLD_CURRENCY } from '../../../wardrobe/money';
import type { ConstraintConflict } from '../../../wardrobe/style';
import {
  conflictSentence,
  garmentNamesOf,
  matcherLabel,
  ruleSentence,
} from '../../style/labels';
import type { PieceConflicts } from '../../style/constraints';
import { readOutfitRule, styleProfileParts } from '../../style/queries';
import { inTemplateOrder, weekTemplateSql } from '../../week-plan/template';
import { defineTool } from '../tool';

/**
 * get_style_profile's reads as scalar subqueries, for one statement with a
 * caller's own parts: get_style_profile alone, get_styling_context with
 * the rest of the owner's context (tools/styling-context.ts).
 */
export function styleProfileColumns(userId: number) {
  return {
    ...styleProfileParts(userId),
    template: weekTemplateSql(userId),
    avoided: avoidedPairsByNameSql(userId),
  };
}

/** get_style_profile's answer from its read (styleProfileColumns). */
export function styleProfileOut(
  read: ScalarValues<ReturnType<typeof styleProfileColumns>>,
) {
  const template = inTemplateOrder(read.template);
  return {
    profile: read.profile,
    week: {
      template: templateDays(template),
      rhythm: weeklyRhythm(template),
    },
    outfitRules: read.rules.map((listed) => {
      const rule = readOutfitRule(listed.rule);
      const garmentName = garmentNamesOf(listed.garments);
      return {
        kind: rule.kind,
        a: matcherLabel(rule.a, garmentName),
        b: matcherLabel(rule.b, garmentName),
        sentence: ruleSentence(rule, garmentName),
      };
    }),
    avoidedPairs: read.avoided,
  };
}

/**
 * What every tool answering `conflicts` says of them (#1385): goes_with_closet,
 * suggest_garment, create_garment's suggestion and suggest_outfit's dry run.
 */
export const CONFLICTS_DESCRIPTION = `conflicts says, in the app's words, what your style profile's constraints say against it, a warning, never a refusal: material (materials it lists that you avoid; none listed is no conflict, and a shop's materials can be wrong) and budget (a listed price in ${HOUSEHOLD_CURRENCY} over your ceiling for its category, from: category, else over your budget band, from: band; other and categories of your own have only the band, and another currency is never converted, so never judged).`;

/**
 * A piece's constraint conflicts (constraintConflicts, #1385) as every tool
 * answers them: each one's facts and its sentence (conflictSentence).
 */
export function conflictsOut(conflicts: readonly ConstraintConflict[]) {
  return conflicts.map((conflict) => ({
    ...conflict,
    sentence: conflictSentence(conflict),
  }));
}

/** readPiecesConflicts' answer as a lookup: a garment's conflicts as answered, [] for none. */
export function conflictsByGarment(pieces: readonly PieceConflicts[]) {
  const byId = new Map(pieces.map((piece) => [piece.garmentId, piece]));
  return (garmentId: number) =>
    conflictsOut(byId.get(garmentId)?.conflicts ?? []);
}

/**
 * The owner's style profile, week and outfit rules (#34, #16, #21): the
 * caller's own. The rules in the Style page's words (labels.ts), so the agent
 * reads them as the owner wrote them.
 */
export const styleTools = [
  defineTool({
    name: 'get_style_profile',
    title: 'Get my style profile',
    description: `Your style profile: the styles you dress in, your budget band per piece (budget under $50, mid $50-150, premium $150-400, luxury above) and your palette (garment colours); and your constraints: avoidedMaterials (never offer a piece listing one knowingly), warmthTendency (runs-hot or runs-cold: lean lighter or warmer in weight and fabric; the warmth checks already take your temperature offset, so nothing else applies it) and categoryBudgets (the most per piece for a category in ${HOUSEHOLD_CURRENCY}, over the band; other and categories of your own have the band); each null when not set, and the profile null when you never saved one. And your week: the week template (Sunday first, weekday 0 to 6: the occasion of the day's outfit, all-day, work or daytime, or none, and the occasions around it, workout, evening, night-out) that plan_week fills, and the rhythm derived from it (how many days a week each occasion comes round). Your home city is the weather's (get_weather), not part of it. And your outfit rules, in the app's words, that suggest_outfits, Today and plan_week keep to: never (no outfit has a and b together) or always (an outfit with a also has b, when one can join it), each side a garment by name, a category or type, a colour or a pattern; and avoidedPairs, the pairs of your garments you said clash, which are never worn together either. Keep to both in any outfit you propose.`,
    input: z.object({}),
    writes: false,
    async run(_args, ctx) {
      // One statement (#172; it was two).
      return styleProfileOut(
        await selectScalars(ctx.db, styleProfileColumns(ctx.userId)),
      );
    },
  }),
];
