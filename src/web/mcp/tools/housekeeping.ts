import { BRAND_MAX, SIZE_MAX, BRAND_NOTE_MAX } from '../../../wardrobe/brands';
import * as z from 'zod';
import {
  ARCHIVE_PROPOSAL_MAX,
  HOUSEKEEPING_ACTIONS,
  MERGE_PROPOSAL_MAX,
  PENDING_PROPOSALS_MAX,
  PROPOSAL_EXPIRY_DAYS,
  PROPOSAL_REASON_MAX,
  REPROPOSE_BLOCK_DAYS,
} from '../../../wardrobe/housekeeping';
import { CURRENCY_PATTERN } from '../../../wardrobe/money';
import {
  type LineOf,
  type LineOp,
  type ProfileLine,
  PROFILE_LINE_FIELDS,
  type ProfileLineField,
  PROFILE_PROPOSAL_MAX,
} from '../../../wardrobe/profile-lines';
import { GARMENT_COLORS } from '../../../wardrobe/properties';
import {
  AVOIDABLE_MATERIALS,
  BUDGET_BANDS,
  BUDGETED_CATEGORIES,
  STYLE_NOTES_MAX,
  STYLES,
  WARMTH_TENDENCIES,
} from '../../../wardrobe/style';
import { transitionProposal } from '../../housekeeping/proposal-actions';
import { actorOf, defineTool, type ToolContext } from '../tool';
import { centsPriceInput, isoDate, rowId } from './common';

/**
 * Housekeeping proposals (#1384; src/web/housekeeping/AGENTS.md): the
 * agent proposes, through transitionProposal, the one writer the owner's
 * pages and the API share; it never archives, merges, buys or edits the
 * profile (#1492: a profile proposal's lines are written by the owner's
 * confirm). The caller's own closet and profile, no `ownerId`. What the owner decided comes back in
 * get_suggestion_feedback's `housekeeping`.
 */

const deps = (ctx: ToolContext) => ({ db: ctx.db, logger: ctx.webLogger });

// One object, not a union: MCP clients refuse a top-level union schema
// (suggest_garment's `options`, #1442), so the refinement says which of
// `garmentIds`, `merges` and `purchase` goes with the action.
const FIELD_OF = {
  archive: 'garmentIds',
  merge: 'merges',
  bought: 'purchase',
  profile: 'changes',
} as const;

const MISSING = {
  archive: 'Give garmentIds: the garments to archive.',
  merge: 'Give merges: each duplicate and the garment it merges into.',
  bought:
    'Give purchase: the wishlist item bought, and what the owner told you of it.',
  profile:
    'Give changes: what of the style profile, its constraints or the brand sizes to change.',
} as const;

/** A set's values to add and to remove, each a line of its own. */
function setChange<T extends string>(values: readonly T[], what: string) {
  return z
    .object({
      add: z.array(z.enum(values)).max(values.length).optional(),
      remove: z.array(z.enum(values)).max(values.length).optional(),
    })
    .optional()
    .describe(
      `${what}: values to add and to remove; the rest stay as they are.`,
    );
}

const ProfileChanges = z
  .object({
    styles: setChange(STYLES, 'The ways of dressing'),
    palette: setChange(GARMENT_COLORS, 'The palette colours'),
    avoidedMaterials: setChange(
      AVOIDABLE_MATERIALS,
      'The materials avoided ("no leather": add leather)',
    ),
    budget: z
      .enum(BUDGET_BANDS)
      .nullable()
      .optional()
      .describe('The budget band; null clears it.'),
    warmthTendency: z
      .enum(WARMTH_TENDENCIES)
      .nullable()
      .optional()
      .describe('runs-hot or runs-cold; null clears it.'),
    notes: z
      .string()
      .max(STYLE_NOTES_MAX)
      .nullable()
      .optional()
      .describe(
        'The profile notes, replaced whole (read them with get_style_profile and keep what stands); null or blank clears them.',
      ),
    categoryBudgets: z
      .array(
        z.object({
          category: z.enum(BUDGETED_CATEGORIES),
          ceiling: centsPriceInput()
            .positive()
            .nullable()
            .describe(
              'The most per piece, in the household currency (USD); null removes the ceiling (the band applies).',
            ),
        }),
      )
      .max(BUDGETED_CATEGORIES.length)
      .optional()
      .describe('Per-category budget ceilings to set or remove.'),
    brandSizes: z
      .array(
        z.object({
          brand: z.string().max(BRAND_MAX),
          size: z.string().max(SIZE_MAX).optional(),
          note: z.string().max(BRAND_NOTE_MAX).optional(),
        }),
      )
      .max(PROFILE_PROPOSAL_MAX)
      .optional()
      .describe(
        'The owner\'s size at a brand (get_sizes), added or replaced whole: a size, a note ("runs small"), or both.',
      ),
  })
  .describe(
    `profile: changes to the owner's style profile, its constraints and brand sizes, 1 to ${PROFILE_PROPOSAL_MAX} in all, each one line the owner ticks.`,
  );

type ProfileChanges = z.infer<typeof ProfileChanges>;

/** A set's change as its lines: the adds, then the removes. */
function ops<T extends string>(
  change: { add?: T[]; remove?: T[] } | undefined,
): { op: LineOp; value: T }[] {
  return [
    ...(change?.add ?? []).map((value) => ({ op: 'add' as const, value })),
    ...(change?.remove ?? []).map((value) => ({
      op: 'remove' as const,
      value,
    })),
  ];
}

/** A scalar's change as its line, if given (null clears). */
function given<T>(value: T | undefined): T[] {
  return value === undefined ? [] : [value];
}

/** Each field's lines of the changes; keyed as profile-lines.ts's LINE_FIELDS, a new field is a type error until the tool proposes it. */
const LINES_OF: {
  [F in ProfileLineField]: (changes: ProfileChanges) => LineOf<F>[];
} = {
  styles: ({ styles }) => ops(styles).map((op) => ({ field: 'styles', ...op })),
  palette: ({ palette }) =>
    ops(palette).map((op) => ({ field: 'palette', ...op })),
  avoidedMaterials: ({ avoidedMaterials }) =>
    ops(avoidedMaterials).map((op) => ({ field: 'avoidedMaterials', ...op })),
  budget: ({ budget }) =>
    given(budget).map((value) => ({ field: 'budget', value })),
  warmthTendency: ({ warmthTendency }) =>
    given(warmthTendency).map((value) => ({ field: 'warmthTendency', value })),
  notes: ({ notes }) =>
    given(notes).map((value) => ({ field: 'notes', value })),
  categoryBudget: ({ categoryBudgets }) =>
    (categoryBudgets ?? []).map(({ category, ceiling }) => ({
      field: 'categoryBudget',
      category,
      // As the form stores it: '80.00'.
      ceiling: ceiling === null ? null : ceiling.toFixed(2),
    })),
  brandSize: ({ brandSizes }) =>
    (brandSizes ?? []).map(({ brand, size, note }) => ({
      field: 'brandSize',
      brand,
      size: size ?? null,
      note: note ?? null,
    })),
};

/** The field's lines, typed by the field (profile-lines.ts's rulesOf). */
function linesOf<F extends ProfileLineField>(
  field: F,
): (changes: ProfileChanges) => LineOf<F>[] {
  return LINES_OF[field];
}

/** The changes as lines, in the order the owner reads them: PROFILE_LINE_FIELDS' (each set's adds then removes, the scalars, the ceilings, the brands). */
function profileLines(changes: ProfileChanges): ProfileLine[] {
  return PROFILE_LINE_FIELDS.flatMap((field) => linesOf(field)(changes));
}

const ProposeInput = z
  .object({
    action: z
      .enum(HOUSEKEEPING_ACTIONS)
      .describe(
        'archive: garments to archive (garmentIds). merge: duplicates to merge into the garment kept (merges). bought: a wishlist item the owner says they bought (purchase). profile: changes to their style profile and brand sizes (changes).',
      ),
    reason: z
      .string()
      .trim()
      .min(1)
      .max(PROPOSAL_REASON_MAX)
      .describe(
        'Why, in one or two sentences the owner reads before deciding ("Not worn in a year, and replaced by the navy one").',
      ),
    garmentIds: z
      .array(rowId())
      .min(1)
      .max(ARCHIVE_PROPOSAL_MAX)
      .optional()
      .describe(
        `archive: the closet garments to archive, 1 to ${ARCHIVE_PROPOSAL_MAX}.`,
      ),
    merges: z
      .array(z.object({ garmentId: rowId(), intoId: rowId() }))
      .min(1)
      .max(MERGE_PROPOSAL_MAX)
      .optional()
      .describe(
        `merge: 1 to ${MERGE_PROPOSAL_MAX} pairs, each duplicate (garmentId, removed by the merge) and the garment it merges into (intoId, kept, taking the duplicate's outfits, wears and capsules). Both in the closet and of one category; a duplicate once; several may merge into one garment; a kept garment is never another pair's duplicate.`,
      ),
    purchase: z
      .object({
        garmentId: rowId().describe(
          "The wishlist item bought (list_wishlist, or one of your options in list_suggestions): the owner's own, still on the wishlist.",
        ),
        pricePaid: centsPriceInput()
          .optional()
          .describe(
            'What one copy cost, in paidCurrency (at most two decimals); omitted when the owner did not say: the owner sees the listed price and corrects it.',
          ),
        paidCurrency: z
          .string()
          .regex(CURRENCY_PATTERN)
          .optional()
          .describe(
            'The ISO 4217 code of pricePaid (EUR, GBP); omitted beside a price, the household currency (USD).',
          ),
        boughtOn: isoDate()
          .optional()
          .describe(
            'The day it was bought, YYYY-MM-DD; omitted: the day the owner confirms.',
          ),
        archiveReplaced: z
          .boolean()
          .optional()
          .describe(
            'Also archive the closet garment the item replaces (list_wishlist: replaces), when the owner says the new one replaces it; refused when it replaces none still in the closet. Default false.',
          ),
      })
      .optional()
      .describe(
        'bought: one wishlist item the owner told you they bought, with what they said of the purchase. The owner confirms it with the day and price, which they may correct.',
      ),
    changes: ProfileChanges.optional(),
  })
  .superRefine((input, check) => {
    for (const [action, field] of Object.entries(FIELD_OF)) {
      const given = input[field] !== undefined;
      if (action === input.action && !given) {
        check.addIssue({
          code: 'custom',
          path: [field],
          message: MISSING[input.action],
        });
      }
      if (action !== input.action && given) {
        check.addIssue({
          code: 'custom',
          path: [field],
          message: `${input.action} takes ${FIELD_OF[input.action]}, not ${field}.`,
        });
      }
    }
  });

export const housekeepingTools = [
  defineTool({
    name: 'propose_housekeeping',
    title: 'Propose archiving, merging, marking bought or a profile change',
    description: `WRITES a proposal only, never a garment: proposes to the owner archiving garments of their own closet they no longer wear (wardrobe_stats' idle pieces, replace_soon ones replaced by a purchase), merging duplicates (the same garment catalogued twice) into the one to keep, marking bought a wishlist item the owner says they bought (one item; never add it to the closet with another tool: that duplicates the wishlist row), or changing their style profile, its constraints and brand sizes as you learned them in conversation (profile: each change one line the owner ticks; a change that is so already is left out and named back in alreadySet, and only a proposal of nothing else is refused). For an archive the owner sees each garment's photo, unticks any to keep and confirms; for a merge they review each pair (what moves, whose photo) and merge it, or dismiss the rest; for a bought they confirm the purchase on "Bought it", the day and price prefilled from yours. They may dismiss with an optional reason; nothing changes until they confirm. Answers the proposal's id. Refused: a garment that is not in the owner's closet, for a bought one not on their wishlist (Garment not found when not theirs), an archive of the replaced garment when the item replaces none in the closet, one named twice, a pair the merge refuses (two categories, notes too long together), a garment one pair keeps and another merges away, one already in a proposal waiting for the owner, one the owner kept (dismissed, or unticked) in the last ${REPROPOSE_BLOCK_DAYS} days, and more than ${PENDING_PROPOSALS_MAX} proposals waiting. A profile line is refused, as a garment is, while one of its field (a set's value, a category's ceiling, a brand) waits in a proposal or the owner said no to it in the last ${REPROPOSE_BLOCK_DAYS} days. A proposal not decided in ${PROPOSAL_EXPIRY_DAYS} days expires. What the owner decided, each garment's outcome (done: archived, merged or bought, the price and day being the garment's own; not_in_closet: archived already; not_on_wishlist: for a bought, bought already or otherwise off the wishlist; refused_*: the merge refused when the owner reviewed it; a profile proposal's lines: done, unticked or already_set) and their reason, comes in get_suggestion_feedback's housekeeping.`,
    input: ProposeInput,
    writes: true,
    idempotent: false,
    run: ({ action, reason, garmentIds, merges, purchase, changes }, ctx) =>
      transitionProposal(deps(ctx), actorOf(ctx), {
        kind: 'propose',
        tokenId: ctx.tokenId,
        action,
        reason,
        garmentIds: garmentIds ?? [],
        merges: merges ?? [],
        purchase: purchase && {
          garmentId: purchase.garmentId,
          // As the form stores it: '49.90'.
          pricePaid: purchase.pricePaid?.toFixed(2) ?? null,
          paidCurrency: purchase.paidCurrency ?? null,
          boughtOn: purchase.boughtOn ?? null,
          archiveReplaced: purchase.archiveReplaced ?? false,
        },
        lines: changes ? profileLines(changes) : [],
      }),
  }),
];
