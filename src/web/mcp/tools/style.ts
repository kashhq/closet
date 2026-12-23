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
 * suggest_garment, create_garment's suggestion and suggest_outfit's checks.
 * Short, as it sits in four descriptions of at most 1 KB (#1491); the rules
 * are tools.md's.
 */
export const CONFLICTS_DESCRIPTION =
  'conflicts (your style profile’s material or budget constraints against a piece: a warning, never a refusal)';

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
    description: `Your style profile: the styles you dress in, your budget band per piece (budget under $50, mid $50-150, premium $150-400, luxury above) and your palette; your constraints: avoidedMaterials (never offer a piece listing one knowingly), warmthTendency (runs-hot or runs-cold: lean lighter or warmer) and categoryBudgets (the most per piece for a category in ${HOUSEHOLD_CURRENCY}, over the band); each null when not set, the profile null when never saved. Your week: the week template (Sunday first, weekday 0 to 6: each day's occasions) that plan_week fills, and its rhythm. Your outfit rules, in the app's words, that outfit_ideas, Today and plan_week keep to: never (a and b never together) or always (with a, also b), each side a garment, a category or type, a colour or a pattern; and avoidedPairs, garments you said clash. Keep to both in any outfit you propose.`,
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
