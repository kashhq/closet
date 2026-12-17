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
import { transitionProposal } from '../../housekeeping/proposal-actions';
import { actorOf, defineTool, type ToolContext } from '../tool';
import { centsPriceInput, isoDate, rowId } from './common';

/**
 * Housekeeping proposals (#1384; src/web/housekeeping/AGENTS.md): the
 * agent proposes, through transitionProposal, the one writer the owner's
 * pages and the API share; it never archives, merges or buys. The caller's own closet,
 * no `ownerId`. What the owner decided comes back in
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
} as const;

const MISSING = {
  archive: 'Give garmentIds: the garments to archive.',
  merge: 'Give merges: each duplicate and the garment it merges into.',
  bought:
    'Give purchase: the wishlist item bought, and what the owner told you of it.',
} as const;

const ProposeInput = z
  .object({
    action: z
      .enum(HOUSEKEEPING_ACTIONS)
      .describe(
        'archive: garments to archive (garmentIds). merge: duplicates to merge into the garment kept (merges). bought: a wishlist item the owner says they bought (purchase).',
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
    title: 'Propose archiving, merging or marking bought',
    description: `WRITES a proposal only, never a garment: proposes to the owner archiving garments of their own closet they no longer wear (wardrobe_stats' idle pieces, replace_soon ones replaced by a purchase), merging duplicates (the same garment catalogued twice) into the one to keep, or marking bought a wishlist item the owner says they bought (one item; never add it to the closet with another tool: that duplicates the wishlist row). For an archive the owner sees each garment's photo, unticks any to keep and confirms; for a merge they review each pair (what moves, whose photo) and merge it, or dismiss the rest; for a bought they confirm the purchase on "Bought it", the day and price prefilled from yours. They may dismiss with an optional reason; nothing changes until they confirm. Answers the proposal's id. Refused: a garment that is not in the owner's closet, for a bought one not on their wishlist (Garment not found when not theirs), an archive of the replaced garment when the item replaces none in the closet, one named twice, a pair the merge refuses (two categories, notes too long together), a garment one pair keeps and another merges away, one already in a proposal waiting for the owner, one the owner kept (dismissed, or unticked) in the last ${REPROPOSE_BLOCK_DAYS} days, and more than ${PENDING_PROPOSALS_MAX} proposals waiting. A proposal not decided in ${PROPOSAL_EXPIRY_DAYS} days expires. What the owner decided, each garment's outcome (done: archived, merged or bought, the price and day being the garment's own; not_in_closet: archived already; not_on_wishlist: for a bought, bought already or otherwise off the wishlist; refused_*: the merge refused when the owner reviewed it) and their reason, comes in get_suggestion_feedback's housekeeping.`,
    input: ProposeInput,
    writes: true,
    idempotent: false,
    run: ({ action, reason, garmentIds, merges, purchase }, ctx) =>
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
      }),
  }),
];
