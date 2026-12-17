import { type Static, Type } from '@sinclair/typebox';
import {
  ARCHIVE_PROPOSAL_MAX,
  DISMISS_REASON_MAX,
  HOUSEKEEPING_ACTIONS,
  ITEM_DECISIONS,
  PROPOSAL_EXPIRY_DAYS,
  PROPOSAL_TEXT_SENT_MAX,
} from '../../wardrobe/housekeeping';
import { GARMENT_STATUSES } from '../../wardrobe/status';
import { asResource, ListOf, literals } from '../api/resource';
import { RowId } from '../schemas';
import { AgentResource, agentName } from '../write-origin';
import type { ProposalRow } from './queries';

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
    garmentId: Type.Integer(),
    name: Type.Optional(Type.String()),
    category: Type.String(),
    garmentStatus: literals(GARMENT_STATUSES, {
      description:
        'The garment now: only a `closet` one can still be archived by a confirm',
    }),
    intoGarmentId: Type.Optional(
      Type.Integer({
        description: 'A merge: the garment it would be merged into',
      }),
    ),
    decision: Type.Optional(
      literals(ITEM_DECISIONS, {
        description:
          'Once confirmed: `done` (archived), `unticked` (you kept it) or `not_in_closet` (archived already when you confirmed)',
      }),
    ),
  },
  { title: 'HousekeepingProposalItem' },
);

export const HousekeepingProposalResource = Type.Object(
  {
    id: Type.Integer(),
    action: literals(HOUSEKEEPING_ACTIONS, {
      description: 'What it proposes: archive the garments (merge: to come)',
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
          archived: Type.Integer(),
          unticked: Type.Integer(),
          notInCloset: Type.Integer(),
        },
        { description: 'What the confirm did, counted when it ran' },
      ),
    ),
    items: Type.Array(ProposalItem, {
      description:
        "Its garments in the agent's order; one deleted since has left",
    }),
  },
  {
    title: 'HousekeepingProposal',
    description:
      'Your agent proposes archiving garments of your closet; nothing changes until you confirm',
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
      garmentId: item.garmentId,
      name: item.name,
      category: item.category,
      garmentStatus: item.garmentStatus,
      intoGarmentId: item.intoGarmentId,
      decision: item.decision,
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

export const ConfirmProposal = Type.Object(
  {
    garmentIds: Type.Array(RowId, {
      minItems: 1,
      maxItems: ARCHIVE_PROPOSAL_MAX,
      description:
        'The garments of the proposal to archive (the rest are kept); an id the proposal no longer names is passed over',
    }),
  },
  { title: 'ConfirmHousekeepingProposal' },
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
      description: 'False when it was there already (confirmed, or dismissed)',
    }),
    archived: Type.Optional(
      Type.Integer({ description: 'A confirm: how many garments it archived' }),
    ),
  },
  {
    title: 'HousekeepingProposalOutcome',
    description: 'Where the proposal is after the call',
  },
);
