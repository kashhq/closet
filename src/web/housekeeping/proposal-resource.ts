import { type Static, Type } from '@sinclair/typebox';
import {
  ARCHIVE_PROPOSAL_MAX,
  DISMISS_REASON_MAX,
  HOUSEKEEPING_ACTIONS,
  ITEM_DECISIONS,
  PROPOSAL_EXPIRY_DAYS,
  PROPOSAL_TEXT_SENT_MAX,
} from '../../wardrobe/housekeeping';
import { PHOTO_CHOICES } from '../../wardrobe/merge';
import {
  LINE_DECISIONS,
  LINE_OPS,
  PROFILE_LINE_FIELDS,
  PROFILE_PROPOSAL_MAX,
} from '../../wardrobe/profile-lines';
import { BUDGETED_CATEGORIES } from '../../wardrobe/style';
import { GARMENT_STATUSES } from '../../wardrobe/status';
import { asResource, ListOf, literals, Nullable } from '../api/resource';
import { IsoDateSchema, RowId } from '../schemas';
import { CurrencyInput, MoneyInput } from '../wardrobe/garment-api-input';
import { AgentResource, agentName } from '../write-origin';
import { lineChangeOf, type ProposalRow } from './queries';

/**
 * The API's housekeeping proposal resources and inputs (#1384), mapped
 * from proposal-actions.ts' reads: camelCase, null fields left out,
 * instants as ISO strings. No photos: a client reads the garment's own
 * (GET /garments/{id}).
 */

const PROPOSAL_READINGS = [
  'pending',
  'expired',
  'confirmed',
  'dismissed',
] as const;

const ProposalStatusSchema = literals(PROPOSAL_READINGS, {
  description: `\`pending\` until you confirm or dismiss it; \`expired\` once pending for ${PROPOSAL_EXPIRY_DAYS} days (neither then); \`confirmed\` (its ticked garments archived) or \`dismissed\``,
});

const ProposalItem = Type.Object(
  {
    position: Type.Integer({
      description:
        "Its place in the agent's order: a merge pair's address (POST .../merges/{item})",
    }),
    garmentId: Type.Integer(),
    name: Type.Optional(Type.String()),
    category: Type.String(),
    garmentStatus: literals(GARMENT_STATUSES, {
      description:
        'The garment now: only a `closet` one can still be archived by a confirm, only a `wishlist` one bought',
    }),
    intoGarmentId: Type.Optional(
      Type.Integer({
        description: 'A merge: the garment it would be merged into (kept)',
      }),
    ),
    purchase: Type.Optional(
      Type.Object(
        {
          pricePaid: Type.Optional(
            Type.String({
              description: 'The price paid proposed, e.g. "49.90"',
            }),
          ),
          paidCurrency: Type.Optional(
            Type.String({ description: "The price paid's currency, ISO 4217" }),
          ),
          boughtOn: Type.Optional(
            Type.String({
              format: 'date',
              description: 'The day proposed; absent: the day you confirm',
            }),
          ),
          archiveReplaced: Type.Boolean({
            description:
              'Whether the closet garment it replaces is archived with it',
          }),
          replaces: Type.Optional(
            Type.Object({
              name: Type.Optional(Type.String()),
              category: Type.String(),
              status: literals(GARMENT_STATUSES),
            }),
          ),
        },
        {
          description:
            'A bought: the purchase your agent proposed (what you confirm may differ: the garment holds what was recorded), and the garment the item replaces as it is now',
        },
      ),
    ),
    decision: Type.Optional(
      literals(ITEM_DECISIONS, {
        description:
          'An archive once confirmed: `done` (archived), `unticked` (you kept it) or `not_in_closet` (archived already when you confirmed). A bought once confirmed: `done` (bought) or `not_on_wishlist` (bought already, or otherwise off the wishlist, when you confirmed). A merge pair the merge refused when you reviewed it: `refused_wishlist`, `refused_category` or `refused_notes`; a pair merged has left (its duplicate is gone) and is in `outcome.merged`',
      }),
    ),
  },
  { title: 'HousekeepingProposalItem' },
);

const ProposalLine = Type.Object(
  {
    position: Type.Integer({
      description:
        "Its place in the agent's order: what a confirm ticks (`lines`)",
    }),
    field: literals(PROFILE_LINE_FIELDS, {
      description:
        'What it changes: a set (`styles`, `palette`, `avoidedMaterials`), a scalar (`budget`, `warmthTendency`, `notes`), a `categoryBudget` ceiling or a `brandSize`',
    }),
    op: Type.Optional(
      literals(LINE_OPS, {
        description: 'A set line: whether its `value` is added or removed',
      }),
    ),
    value: Type.Optional(
      Type.String({
        description:
          "A set line's value, or a scalar's new value; a scalar line without one clears it",
      }),
    ),
    category: Type.Optional(literals(BUDGETED_CATEGORIES)),
    ceiling: Type.Optional(
      Type.String({
        description:
          'A category line: the most per piece, in the household currency ("80.00"); absent removes the ceiling',
      }),
    ),
    brand: Type.Optional(Type.String()),
    size: Type.Optional(Type.String()),
    note: Type.Optional(Type.String()),
    decision: Type.Optional(
      literals(LINE_DECISIONS, {
        description:
          'Once confirmed: `done` (written), `unticked` (you kept it as it was) or `already_set` (so already when you confirmed)',
      }),
    ),
  },
  { title: 'HousekeepingProposalLine' },
);

export const HousekeepingProposalResource = Type.Object(
  {
    id: Type.Integer(),
    action: literals(HOUSEKEEPING_ACTIONS, {
      description:
        'What it proposes: `archive` the garments, `merge` each duplicate into the garment kept, mark `bought` a wishlist item (one item, with its purchase), or change your `profile` (its `lines`)',
    }),
    reason: Type.String({ description: "The agent's reason" }),
    status: ProposalStatusSchema,
    dismissReason: Type.Optional(
      Type.String({ description: 'What you said when you dismissed it' }),
    ),
    agent: AgentResource,
    createdAt: Type.String({ format: 'date-time' }),
    expiresAt: Type.String({
      format: 'date-time',
      description: 'When it reads `expired` if still pending',
    }),
    decidedAt: Type.Optional(Type.String({ format: 'date-time' })),
    outcome: Type.Optional(
      Type.Object(
        {
          archived: Type.Optional(Type.Integer()),
          unticked: Type.Optional(Type.Integer()),
          notInCloset: Type.Optional(Type.Integer()),
          merged: Type.Optional(
            Type.Array(
              Type.Object({
                position: Type.Integer(),
                garmentId: Type.Integer({
                  description: 'The duplicate, gone with the merge',
                }),
                intoGarmentId: Type.Integer(),
                name: Type.Optional(Type.String()),
              }),
            ),
          ),
        },
        {
          description:
            "What it did: an archive's confirm, counted when it ran; a merge's pairs merged, as each was (kept when the rest is dismissed)",
        },
      ),
    ),
    items: Type.Array(ProposalItem, {
      description:
        "Its garments in the agent's order; one deleted since has left",
    }),
    lines: Type.Array(ProposalLine, {
      description:
        "A profile proposal's changes to your style profile and brand sizes, in the agent's order; none on another action",
    }),
  },
  {
    title: 'HousekeepingProposal',
    description:
      'Your agent proposes archiving or merging garments of your closet, marking a wishlist item bought, or changing your style profile and brand sizes; nothing changes until you confirm',
  },
);

/** One proposal, nulls kept: the API's HousekeepingProposal. */
export function proposalRecord(row: ProposalRow) {
  return {
    id: row.id,
    action: row.action,
    reason: row.reason,
    status: row.status,
    dismissReason: row.dismissReason,
    agent: { name: agentName(row.agent) },
    createdAt: new Date(row.createdAt).toISOString(),
    expiresAt: new Date(row.expiresAt).toISOString(),
    decidedAt: row.decidedAt && new Date(row.decidedAt).toISOString(),
    outcome: row.outcome,
    items: row.items.map((item) => ({
      position: item.position,
      garmentId: item.garmentId,
      name: item.name,
      category: item.category,
      garmentStatus: item.garmentStatus,
      intoGarmentId: item.intoGarmentId,
      purchase: item.purchase,
      decision: item.decision,
    })),
    lines: row.lines.map((line) => ({
      position: line.position,
      ...lineChangeOf(line),
      decision: line.decision,
    })),
  };
}

export function toProposalResource(
  row: ProposalRow,
): Static<typeof HousekeepingProposalResource> {
  return asResource(HousekeepingProposalResource, proposalRecord(row));
}

export const HousekeepingProposalList = ListOf(HousekeepingProposalResource, {
  title: 'HousekeepingProposalList',
  description: "A page of your agent's housekeeping proposals, newest first",
});

export const ConfirmProposal = Type.Union(
  [
    Type.Object({
      garmentIds: Type.Array(RowId, {
        minItems: 1,
        maxItems: ARCHIVE_PROPOSAL_MAX,
        description:
          'An archive: the garments of the proposal to archive (the rest are kept); an id the proposal no longer names is passed over',
      }),
    }),
    Type.Object({
      lines: Type.Array(Type.Integer({ minimum: 0, maximum: 32_767 }), {
        minItems: 1,
        maxItems: PROFILE_PROPOSAL_MAX,
        description:
          'A profile proposal: the `position` of each line to write (the rest are kept as they are); a position it does not hold is passed over',
      }),
    }),
  ],
  { title: 'ConfirmHousekeepingProposal' },
);

/**
 * A bought proposal's confirm: the purchase as you record it, each field
 * given over the proposal's, each absent the proposal's.
 */
export const BuyProposed = Type.Union(
  [
    Type.Object({
      acquiredOn: Nullable(IsoDateSchema, {
        description:
          "The day bought; null: not recorded; absent: the proposal's, else today",
      }),
      pricePaid: Nullable(MoneyInput, {
        description:
          "What one copy cost; null: not known; absent: the proposal's price and currency",
      }),
      paidCurrency: Nullable(CurrencyInput, {
        description:
          "The currency of the pricePaid given, ISO 4217; null or absent beside it: the household's",
      }),
      archiveReplaced: Type.Optional(
        Type.Boolean({
          description:
            "Also archive the closet garment it replaces; absent: the proposal's",
        }),
      ),
    }),
    Type.Null(),
  ],
  { title: 'BuyHousekeepingProposal' },
);

/** A merge proposal's pair: its position in the agent's order (housekeeping_proposal_item.position, a smallint). */
export const PairParams = Type.Object({
  id: RowId,
  item: Type.Integer({ minimum: 0, maximum: 32_767 }),
});

export const MergeProposedPair = Type.Union(
  [
    Type.Object({
      photo: Type.Optional(
        literals(PHOTO_CHOICES, {
          description:
            "Whose photo the kept garment shows when both have one: `keep` (its own, the default) or `drop` (the duplicate's)",
        }),
      ),
    }),
    Type.Null(),
  ],
  { title: 'MergeHousekeepingPair' },
);

export const DismissProposal = Type.Union(
  [
    Type.Object({
      reason: Type.Optional(
        Type.String({
          maxLength: PROPOSAL_TEXT_SENT_MAX,
          description: `Why not, for your agent, up to ${DISMISS_REASON_MAX} characters; stored trimmed, blank is none`,
        }),
      ),
    }),
    Type.Null(),
  ],
  { title: 'DismissHousekeepingProposal' },
);

export const HousekeepingProposalOutcome = Type.Object(
  {
    id: Type.Integer(),
    status: ProposalStatusSchema,
    changed: Type.Boolean({
      description:
        'False when it was there already (confirmed, or dismissed; a merge pair decided)',
    }),
    archived: Type.Optional(
      Type.Integer({ description: 'A confirm: how many garments it archived' }),
    ),
    bought: Type.Optional(
      Type.Integer({
        description:
          'A bought confirmed: the garment, in the closet now (GET /garments/{id})',
      }),
    ),
    applied: Type.Optional(
      Type.Integer({
        description:
          'A profile proposal confirmed: how many of its lines were written (GET /style-profile, GET /sizes)',
      }),
    ),
  },
  {
    title: 'HousekeepingProposalOutcome',
    description: 'Where the proposal is after the call',
  },
);
