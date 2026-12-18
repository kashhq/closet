import * as z from 'zod';
import {
  DEFAULT_OCCASION,
  OCCASION_HINTS,
  type Occasion,
} from '../../../wardrobe/occasions';
import type { Idea } from '../../../wardrobe/generator';
import { todayIn } from '../../../calendar-date';
import { OUTFIT_COUNT_CAP } from '../../../wardrobe/goes-with';
import { needsWaterResistance } from '../../../weather/match';
import { FORECAST_DAYS } from '../../../weather/forecast';
import {
  checkGoesWithCloset,
  dailySeed,
  type GoesWithCandidate,
  type GoesWithViolation,
  IDEAS_PAGE_SIZE,
  ideaName,
  ideasPage,
  type IdeasWeather,
  ideasScope,
  MAX_IDEAS_PAGE,
  MAX_SEED,
} from '../../gallery/ideas';
import { pickGarments } from '../../gallery/pick';
import { OUTFIT_NAME_MAX } from '../../outfits/queries';
import type { ClosetGarment, PoolGarment } from '../../gallery/queries';
import { t } from '../../i18n';
import {
  brokenRuleLabels,
  budgetLabel,
  garmentNamesOf,
  ruleSentence,
} from '../../style/labels';
import { BLANK_GARMENT_VALUES } from '../../wardrobe/garment-input';
import { readNewGarment } from '../../wardrobe/garment-changes';
import { actorOf, defineTool, originOf } from '../tool';
import { isoDate, occasionInput, rowId } from './common';
import {
  detailsChanges,
  type GarmentDetails,
  GarmentDetailsInput,
} from './garment-details';
import { refusedForm } from './link-import';

const round1 = (value: number) => Math.round(value * 10) / 10;

/** Ideas per call at most: a page, or a few for a quick answer. */
const MAX_IDEAS = 12;

/** A garment as the tools name it. */
const named = (g: { id: number; name: string | null; category: string }) => ({
  id: g.id,
  name: g.name,
  category: g.category,
});

/**
 * goes_with_closet's candidate as the garment form reads it: the details
 * suggest_garment would save, over a blank form (presets, a type outside
 * its category dropped, a blank currency the household's), refused as
 * that save would refuse them.
 */
function candidateOf(details: GarmentDetails): GoesWithCandidate {
  const read = readNewGarment(
    BLANK_GARMENT_VALUES,
    null,
    detailsChanges(details),
    { owner: true },
  );
  if (!read.ok) throw refusedForm(read.errors);
  const { fields } = read;
  return {
    name: fields.name,
    category: fields.category,
    type: fields.type ?? null,
    colors: fields.colors,
    pattern: fields.pattern ?? null,
    formality: fields.formality ?? null,
    warmth: fields.warmth ?? null,
    fabricWeight: fields.fabricWeight ?? null,
    waterResistant: fields.waterResistant ?? false,
    listedPrice: fields.listedPrice ?? null,
    currency: fields.currency ?? null,
  };
}

/** A violation as goes_with_closet answers it: its kind, the app's sentence, and its facts. */
function violationOut(violation: GoesWithViolation, item: ClosetGarment) {
  switch (violation.kind) {
    case 'rule':
      return {
        kind: violation.kind,
        sentence: ruleSentence(
          violation.rule,
          garmentNamesOf([item, ...violation.garments]),
        ),
        garments: violation.garments.map(named),
      };
    case 'budget':
      return {
        kind: violation.kind,
        sentence: t('goesWith.VIOLATION_BUDGET', {
          band: budgetLabel(violation.band),
          ceiling: violation.ceiling,
          currency: violation.currency,
        }),
        band: violation.band,
        listedPrice: violation.listedPrice,
        currency: violation.currency,
      };
    case 'warmth':
      return {
        kind: violation.kind,
        sentence: t(WARMTH_SENTENCES[violation.miss], { days: violation.days }),
        miss: violation.miss,
      };
  }
}

/**
 * What a day and occasion ask of an outfit, as suggest_outfits answers it
 * and suggest_outfit's dry run scores by: the occasion's formality and,
 * with a forecast for the day, its weather.
 */
export function dayOut(occasion: Occasion, weather: IdeasWeather | null) {
  const needs = weather?.needs;
  return {
    formality: OCCASION_HINTS[occasion].formality,
    weather: needs
      ? {
          feelsLikeC: {
            min: round1(needs.feelsLike.min),
            max: round1(needs.feelsLike.max),
          },
          needsLayer: needs.layer,
          needsWaterResistance: needsWaterResistance(needs),
          takeUmbrella: needs.umbrella,
        }
      : null,
  };
}

/** An idea as suggest_outfits answers it, and suggest_outfit's dry run the outfit it scores. */
export function ideaOut(idea: Idea<PoolGarment>) {
  return {
    name: ideaName(idea.garments),
    garmentIds: idea.garments.map((g) => g.id),
    garments: idea.garments.map((g) => ({
      id: g.id,
      name: g.name,
      category: g.category,
      daysUnworn: g.idleDays,
    })),
    // As the Ideas card: a flagged idea (breaks-rule) does not fit.
    fits: idea.problems.length === 0,
    problems: idea.problems,
    brokenRules: brokenRuleLabels(idea),
    rotation: idea.garments
      .filter((g) => idea.rested.includes(g.id))
      .map((g) => g.name ?? g.category),
  };
}

const WARMTH_SENTENCES = {
  'too-warm': 'goesWith.VIOLATION_TOO_WARM',
  'too-cold': 'goesWith.VIOLATION_TOO_COLD',
  mixed: 'goesWith.VIOLATION_NO_DAY',
} as const;

/**
 * The outfit generator's tools (#9): the same ideas as the Outfits page's
 * Ideas tab (ideasFor: the available closet, the weather, the occasion's
 * formality, avoided pairs, saved outfits skipped) and the same pick; and
 * "Goes with my closet" (#18b: goesWithCloset, as a wishlist item's page
 * shows it). The caller's own, like outfits: no ownerId.
 */
export const galleryTools = [
  defineTool({
    name: 'suggest_outfits',
    title: 'Suggest outfits',
    description: `Whole-outfit ideas from your own closet for a day and an occasion (today, all-day when omitted): top, bottom and shoes (or a dress and shoes), a layer when the weather asks for one, from garments that are clean and at home, favouring what you have worn least recently. At most two colours beyond the neutrals and one patterned piece; never a pair you said clashes or anything your outfit rules forbid (get_style_profile); never an outfit you already saved. Each idea says why: how it meets the forecast (when weather is on and the day is within the forecast) and the occasion's formality, and which garments it brings back into rotation; fits is false when it has any problem; brokenRules names, in the app's words, any of your outfit rules it breaks (the generator breaks none of its own accord). Optionally always with one garment (withGarmentId, "style this") or only from a capsule. Seeded: the same seed and page give the same ideas; another seed gives others. Save one with pick_outfit.`,
    input: z.object({
      date: isoDate()
        .optional()
        .describe('The day to dress for, YYYY-MM-DD. Omit for today.'),
      occasion: occasionInput,
      withGarmentId: rowId()
        .optional()
        .describe('A garment of yours in the closet that every idea includes.'),
      capsuleId: rowId()
        .optional()
        .describe('Only garments of this capsule of yours (list_capsules).'),
      seed: z
        .number()
        .int()
        .min(0)
        .max(MAX_SEED)
        .optional()
        .describe("Which ideas. Omit for the day's; the answer says which."),
      page: z.number().int().min(1).max(MAX_IDEAS_PAGE).optional(),
      limit: z.number().int().min(1).max(MAX_IDEAS).optional(),
    }),
    writes: false,
    async run(
      {
        date,
        occasion = DEFAULT_OCCASION,
        withGarmentId,
        capsuleId,
        seed,
        page = 1,
        limit = IDEAS_PAGE_SIZE,
      },
      ctx,
    ) {
      const now = new Date();
      const today = todayIn(ctx.timeZone, now);
      const day = date ?? today;
      const { capsule, styled } = await ideasScope(ctx.db, ctx.userId, {
        capsuleId,
        withId: withGarmentId,
        today,
      });
      const usedSeed = seed ?? dailySeed(today);
      const result = await ideasPage(
        { db: ctx.db, weather: ctx.weather },
        ctx.userId,
        {
          today,
          day,
          occasion,
          capsuleId: capsule?.id,
          locked: styled ? [styled] : [],
          seed: usedSeed,
          page,
          pageSize: limit,
        },
        now,
      );
      return {
        day,
        occasion,
        seed: usedSeed,
        page,
        more: result.more,
        // A workout with no idea for want of activewear: 'no-activewear'
        // (the closet has none: set garment types) or 'none-available'
        // (none clean and at home that day).
        emptyReason: result.emptyReason ?? null,
        ...dayOut(occasion, result.weather),
        ideas: result.ideas.map(ideaOut),
      };
    },
  }),

  defineTool({
    name: 'goes_with_closet',
    title: 'Goes with my closet',
    description: `Judges a product against your whole closet: one of your wishlist items or options (garmentId, from list_wishlist or list_suggestions), or a candidate you have not saved yet (candidate: its details as suggest_garment takes them, category required; nothing is fetched or written), so check a candidate before you suggest it. Give exactly one. As a wishlist item's page in the app shows it: how many distinct outfits it makes with what you own (counted up to ${OUTFIT_COUNT_CAP}; capped: true means more), the best few (those dressed at the item's own formality first), each role it is worn with (how many of your bottoms, shoes, layers... go with it, and the best of them), and the closet garments near-identical to it (same category, type and colours: "do I need this?"; replacesIt marks the one a wishlist item replaces). The same rules as suggest_outfits (colours, patterns, your clashes), but not the weather or an occasion: a purchase is worn across seasons. violations says, in the app's words, what your style profile or forecast says against it: an outfit rule or clash it breaks with closet garments it would otherwise go with (rule, those garments), a listed price in USD over your budget band (budget; another currency is never converted), and, with weather on, a warmth no day of the next ${FORECAST_DAYS} suits (warmth). Outfits here cannot be saved with pick_outfit until the item is bought (Bought it, in the app).`,
    input: z
      .object({
        garmentId: rowId()
          .optional()
          .describe('A wishlist item or option of yours.'),
        candidate: z
          .object({
            ...GarmentDetailsInput,
            category: GarmentDetailsInput.category.unwrap(),
          })
          .optional()
          .describe(
            "A product not saved: suggest_garment's details (category, type, colors, pattern, formality, warmth, fabricWeightGsm, waterResistant and listedPrice with currency are what is judged).",
          ),
      })
      // One object, not a union: MCP clients refuse a top-level union schema.
      .refine(
        (args) =>
          (args.garmentId === undefined) !== (args.candidate === undefined),
        { message: 'Give either garmentId or candidate' },
      ),
    writes: false,
    async run({ garmentId, candidate }, ctx) {
      const result = await checkGoesWithCloset(
        { db: ctx.db, weather: ctx.weather },
        actorOf(ctx),
        // The refine above: exactly one of garmentId and candidate.
        candidate
          ? { candidate: candidateOf(candidate) }
          : { garmentId: garmentId! },
        new Date(),
      );
      return {
        item: candidate
          ? { ...named(result.item), id: null }
          : named(result.item),
        outfits: {
          count: result.outfits,
          capped: result.capped,
          cap: OUTFIT_COUNT_CAP,
        },
        best: result.best.map((idea) => ({
          name: ideaName(idea.garments),
          garments: idea.garments.map(named),
          atItemsFormality: idea.score === 0,
        })),
        pairsWith: result.roles.map((role) => ({
          role: role.role,
          goWithIt: role.goes,
          inCloset: role.of,
          best: role.best.map((partner) => ({
            ...named(partner.garment),
            outfits: partner.outfits,
          })),
        })),
        nearDuplicates: result.nearDuplicates.map((garment) => ({
          ...named(garment),
          type: garment.type,
          colors: garment.colors,
          replacesIt: garment.replaced,
        })),
        violations: result.violations.map((violation) =>
          violationOut(violation, result.item),
        ),
        note: 'Display only: pick_outfit takes closet garments, so these become outfits after Bought it.',
      };
    },
  }),

  defineTool({
    name: 'pick_outfit',
    title: 'Save an outfit idea',
    description:
      'WRITES: saves an idea from suggest_outfits (its garmentIds) as a new outfit of yours, named after its garments unless you give a name, and, with a date, plans it on that day for the occasion (all-day when omitted), all at once. The garments must be yours and in the closet. Safe to retry: if you already have an outfit of exactly these garments, it is reused (alreadySaved: true, nothing created) and only planned when a date is given.',
    input: z.object({
      garmentIds: z
        .array(rowId())
        .min(1)
        .max(8)
        .describe("The idea's garmentIds."),
      date: isoDate()
        .optional()
        .describe('Also plan it on this day (YYYY-MM-DD).'),
      occasion: occasionInput,
      name: z.string().trim().min(1).max(OUTFIT_NAME_MAX).optional(),
    }),
    writes: true,
    // pickIdea reuses an outfit of the same garments: a retry creates nothing.
    idempotent: true,
    async run({ garmentIds, date, occasion = DEFAULT_OCCASION, name }, ctx) {
      const plan = date ? { day: date, occasion } : undefined;
      // The gallery's and the API's pick, which refuses and logs it.
      const { outfit: picked } = await pickGarments(
        { db: ctx.db, logger: ctx.webLogger },
        actorOf(ctx),
        plan ? { kind: 'day', ...plan } : { kind: 'none' },
        garmentIds,
        { source: 'idea', name, via: ' (MCP)', madeBy: originOf(ctx) },
      );
      return {
        id: picked.id,
        name: picked.name,
        alreadySaved: picked.alreadySaved,
        scheduled: plan ? { ...plan, outcome: picked.schedule } : null,
      };
    },
  }),
];
