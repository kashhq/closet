/**
 * Housekeeping proposals (#1384): the agent proposes archiving (and, with
 * #1384's PR C, merging) garments of its owner's closet; the owner
 * confirms or dismisses on the phone. Stored as housekeeping_proposal and
 * its items (check constraints list HOUSEKEEPING_ACTIONS, PROPOSAL_STATUSES
 * and ITEM_DECISIONS), inserted `pending` by propose_housekeeping and moved
 * afterwards only by transitionProposal (src/web/housekeeping/
 * proposal-actions.ts), which holds the owner lock, reads the row FOR
 * UPDATE, asks proposalMove and writes what it answers. Pure.
 *
 *   event    who        from                       to
 *   confirm  the owner  pending, not expired       confirmed (the ticked garments archived)
 *   dismiss  the owner  pending, not expired       dismissed (with an optional reason)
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

/** What a proposal asks: archive garments, or merge duplicates into the garment each names (PR C). */
export const HOUSEKEEPING_ACTIONS = ['archive', 'merge'] as const;
export type HousekeepingAction = (typeof HOUSEKEEPING_ACTIONS)[number];

/** As stored. `expired` is read, never stored (ProposalReading). */
export const PROPOSAL_STATUSES = ['pending', 'confirmed', 'dismissed'] as const;
export type ProposalStatus = (typeof PROPOSAL_STATUSES)[number];

/** As every surface reads it: the stored status, or `expired` for a pending one past PROPOSAL_EXPIRY_DAYS. */
export type ProposalReading = ProposalStatus | 'expired';

/**
 * What became of one garment of a confirmed proposal: archived (`done`),
 * left by the owner (`unticked`), or no longer in the closet when confirmed
 * (`not_in_closet`: archived by the owner meanwhile). Null while pending,
 * and on a dismissed proposal (the proposal's status says it).
 */
export const ITEM_DECISIONS = ['done', 'unticked', 'not_in_closet'] as const;
export type ItemDecision = (typeof ITEM_DECISIONS)[number];

/** The agent's reason, as stored (storedText; housekeeping_proposal_reason_check). */
export const PROPOSAL_REASON_MAX = 500;
/** The owner's optional word on a dismissal (housekeeping_proposal_dismiss_reason_check). */
export const DISMISS_REASON_MAX = 500;
/** The most a reason may be as sent, before the trim: the schemas' bound. */
export const PROPOSAL_TEXT_SENT_MAX = 2 * PROPOSAL_REASON_MAX;

/** The most garments one archive proposal names. */
export const ARCHIVE_PROPOSAL_MAX = 20;
/** The most pairs one merge proposal names (PR C). */
export const MERGE_PROPOSAL_MAX = 5;
/** The most proposals an owner has pending (not expired) at once: the agent waits for the owner. */
export const PENDING_PROPOSALS_MAX = 5;

/** How long a proposal waits for the owner before it reads `expired`. */
export const PROPOSAL_EXPIRY_DAYS = 14;
/**
 * How long a garment the owner said no to (its proposal dismissed, or
 * unticked on a confirm) may not be proposed again.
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
