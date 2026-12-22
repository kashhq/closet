import type { MergeRefusal } from './merge';

/**
 * Housekeeping proposals (#1384): the agent proposes archiving garments of
 * its owner's closet, merging duplicates, marking a wishlist item
 * bought, or changing their style profile and brand sizes (#1492, its lines:
 * profile-lines.ts); the owner confirms or dismisses on the phone. Stored as housekeeping_proposal and
 * its items (check constraints list HOUSEKEEPING_ACTIONS, PROPOSAL_STATUSES
 * and ITEM_DECISIONS), inserted `pending` by propose_housekeeping and moved
 * afterwards only by transitionProposal (src/web/housekeeping/
 * proposal-actions.ts), which holds the owner lock, reads the row FOR
 * UPDATE, asks proposalMove and writes what it answers. Pure.
 *
 *   event    who        from                       to
 *   confirm  the owner  pending, not expired       confirmed (the ticked garments archived; a bought's item bought; a profile's ticked lines written)
 *   dismiss  the owner  pending, not expired       dismissed (with an optional reason)
 *
 * A merge proposal is confirmed pair by pair: each pair the owner merges
 * (or the merge rule refuses) is judged as a confirm is, leaves the
 * proposal pending while a pair still waits, and confirms it with the
 * last. Dismiss sets aside the pairs still waiting.
 *
 * - **Expiry is a reading, not a state**: a proposal pending for
 *   PROPOSAL_EXPIRY_DAYS reads `expired` (judged by the transaction's
 *   `now()`, as an agent request's lease: no timer), and neither move takes it.
 * - confirm twice and dismiss twice leave the row as it is (`unchanged`),
 *   so a double tap is no error.
 *
 * Refused on purpose: anything after the other move (`confirmed`,
 * `dismissed`), anything once expired (`expired`).
 */

/**
 * What a proposal asks: archive garments, merge duplicates into the
 * garment each names, mark one wishlist item bought with its purchase
 * (the owner confirms it on "Bought it"'s form, prefilled), or change the
 * owner's style profile and brand sizes (`profile`: lines, never garments).
 */
export const HOUSEKEEPING_ACTIONS = [
  'archive',
  'merge',
  'bought',
  'profile',
] as const;
export type HousekeepingAction = (typeof HOUSEKEEPING_ACTIONS)[number];

/** As stored. `expired` is read, never stored (ProposalReading). */
export const PROPOSAL_STATUSES = ['pending', 'confirmed', 'dismissed'] as const;
export type ProposalStatus = (typeof PROPOSAL_STATUSES)[number];

/** As every surface reads it: the stored status, or `expired` for a pending one past PROPOSAL_EXPIRY_DAYS. */
export type ProposalReading = ProposalStatus | 'expired';

/**
 * What became of one garment of a confirmed proposal: archived (`done`),
 * left by the owner (`unticked`), or no longer where the proposal found it
 * when confirmed (`not_in_closet`: archived by the owner meanwhile; for a
 * bought, `not_on_wishlist`: bought already or otherwise off the wishlist,
 * and `done` is the item bought). A merge's pair the
 * owner reviewed and the merge rule refused says why (`refused_*`,
 * MERGE_REFUSED_DECISION); one merged has no item left (it cascades with
 * the duplicate), so the proposal's outcome keeps it (MergedPair) and the
 * feedback reads it `done`. Null while pending, and on a dismissed
 * proposal (the proposal's status says it).
 */
export const ITEM_DECISIONS = [
  'done',
  'unticked',
  'not_in_closet',
  'not_on_wishlist',
  'refused_wishlist',
  'refused_category',
  'refused_notes',
] as const;
export type ItemDecision = (typeof ITEM_DECISIONS)[number];

/** A merge pair's decision when the merge rule (src/wardrobe/merge.ts' mergeRefusal) refuses it at the owner's review. */
export const MERGE_REFUSED_DECISION = {
  wishlist: 'refused_wishlist',
  category: 'refused_category',
  'notes-too-long': 'refused_notes',
} as const satisfies Record<MergeRefusal, ItemDecision>;

/**
 * A pair the owner merged, as the proposal's outcome keeps it: its item
 * cascaded away with the duplicate, so this is all that is left of it
 * (the duplicate's name as it was).
 */
export interface MergedPair {
  position: number;
  garmentId: number;
  intoGarmentId: number;
  name: string | null;
}

/**
 * What a decided proposal did (housekeeping_proposal.outcome): an
 * archive's counts, written by its confirm; a merge's pairs merged,
 * appended one by one while it is pending, kept on a dismissal.
 */
export type ProposalOutcome =
  | { archived: number; unticked: number; notInCloset: number }
  | { merged: MergedPair[] };

/** The agent's reason, as stored (storedText; housekeeping_proposal_reason_check). */
export const PROPOSAL_REASON_MAX = 500;
/** The owner's optional word on a dismissal (housekeeping_proposal_dismiss_reason_check). */
export const DISMISS_REASON_MAX = 500;
/** The most a reason may be as sent, before the trim: the schemas' bound. */
export const PROPOSAL_TEXT_SENT_MAX = 2 * PROPOSAL_REASON_MAX;

/** The most garments one archive proposal names. */
export const ARCHIVE_PROPOSAL_MAX = 20;
/** The most pairs one merge proposal names. */
export const MERGE_PROPOSAL_MAX = 5;
/** The most proposals an owner has pending (not expired) at once: the agent waits for the owner. */
export const PENDING_PROPOSALS_MAX = 5;

/** How long a proposal waits for the owner before it reads `expired`. */
export const PROPOSAL_EXPIRY_DAYS = 14;
/**
 * How long a garment (or a profile line's key) the owner said no to (its
 * proposal dismissed, or unticked on a confirm) may not be proposed again.
 */
export const REPROPOSE_BLOCK_DAYS = 30;

/** A proposal as its move is judged: the stored status, and whether it has expired. */
export interface ProposalState {
  status: ProposalStatus;
  expired: boolean;
}

export type ProposalEvent = 'confirm' | 'dismiss';

export type ProposalRefusal = 'confirmed' | 'dismissed' | 'expired';

export type ProposalMove =
  | { kind: 'move'; to: Exclude<ProposalStatus, 'pending'> }
  | { kind: 'unchanged'; status: ProposalStatus }
  | { kind: 'refused'; reason: ProposalRefusal };

/** The status `event` leads to. */
const TARGET = {
  confirm: 'confirmed',
  dismiss: 'dismissed',
} as const satisfies Record<ProposalEvent, ProposalStatus>;

/** The machine: what `event` does to a proposal in `state`. */
export function proposalMove(
  state: ProposalState,
  event: ProposalEvent,
): ProposalMove {
  const to = TARGET[event];
  if (state.status === to) return { kind: 'unchanged', status: to };
  if (state.status !== 'pending') {
    return { kind: 'refused', reason: state.status };
  }
  if (state.expired) return { kind: 'refused', reason: 'expired' };
  return { kind: 'move', to };
}

/** How a proposal reads: `expired` once pending too long, else as stored. */
export function proposalReading(state: ProposalState): ProposalReading {
  return state.status === 'pending' && state.expired ? 'expired' : state.status;
}
