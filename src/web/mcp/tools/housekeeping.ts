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
import { transitionProposal } from '../../housekeeping/proposal-actions';
import { actorOf, defineTool, type ToolContext } from '../tool';
import { rowId } from './common';

/**
 * Housekeeping proposals (#1384; src/web/housekeeping/AGENTS.md): the
 * agent proposes, through transitionProposal, the one writer the owner's
 * pages and the API share; it never archives or merges. The caller's own closet,
 * no `ownerId`. What the owner decided comes back in
 * get_suggestion_feedback's `housekeeping`.
 */

const deps = (ctx: ToolContext) => ({ db: ctx.db, logger: ctx.webLogger });

// One object, not a union: MCP clients refuse a top-level union schema
// (suggest_garment's `options`, #1442), so the refinement says which of
// `garmentIds` and `merges` goes with the action.
const ProposeInput = z
  .object({
    action: z
      .enum(HOUSEKEEPING_ACTIONS)
      .describe(
        'archive: garments to archive (garmentIds). merge: duplicates to merge into the garment kept (merges). bought: not available yet.',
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
  })
  .superRefine(({ action, garmentIds, merges }, check) => {
    if (action === 'archive' && garmentIds === undefined) {
      check.addIssue({
        code: 'custom',
        path: ['garmentIds'],
        message: 'Give garmentIds: the garments to archive.',
      });
    }
    if (action === 'archive' && merges !== undefined) {
      check.addIssue({
        code: 'custom',
        path: ['merges'],
        message: 'An archive takes garmentIds, not merges.',
      });
    }
    if (action === 'merge' && merges === undefined) {
      check.addIssue({
        code: 'custom',
        path: ['merges'],
        message: 'Give merges: each duplicate and the garment it merges into.',
      });
    }
    if (action === 'merge' && garmentIds !== undefined) {
      check.addIssue({
        code: 'custom',
        path: ['garmentIds'],
        message: 'A merge takes merges, not garmentIds.',
      });
    }
  });

export const housekeepingTools = [
  defineTool({
    name: 'propose_housekeeping',
    title: 'Propose archiving or merging garments',
    description: `WRITES a proposal only, never a garment: proposes to the owner archiving garments of their own closet they no longer wear (wardrobe_stats' idle pieces, replace_soon ones replaced by a purchase), or merging duplicates (the same garment catalogued twice) into the one to keep. For an archive the owner sees each garment's photo, unticks any to keep and confirms; for a merge they review each pair (what moves, whose photo) and merge it, or dismiss the rest. They may dismiss with an optional reason; nothing changes until they confirm. Answers the proposal's id. Refused: a garment that is not in the owner's closet (Garment not found when not theirs; archived already or a wishlist item), one named twice, a pair the merge refuses (two categories, notes too long together), a garment one pair keeps and another merges away, one already in a proposal waiting for the owner, one the owner kept (dismissed, or unticked) in the last ${REPROPOSE_BLOCK_DAYS} days, and more than ${PENDING_PROPOSALS_MAX} proposals waiting. A proposal not decided in ${PROPOSAL_EXPIRY_DAYS} days expires. What the owner decided, each garment's outcome (done: archived or merged; refused_*: the merge refused when the owner reviewed it) and their reason, comes in get_suggestion_feedback's housekeeping. action bought is not available yet.`,
    input: ProposeInput,
    writes: true,
    idempotent: false,
    run: ({ action, reason, garmentIds, merges }, ctx) =>
      transitionProposal(deps(ctx), actorOf(ctx), {
        kind: 'propose',
        tokenId: ctx.tokenId,
        action,
        reason,
        garmentIds: garmentIds ?? [],
        merges: merges ?? [],
      }),
  }),
];
