import {
  ARCHIVE_PROPOSAL_MAX,
  DISMISS_REASON_MAX,
  type HousekeepingAction,
  PENDING_PROPOSALS_MAX,
  PROPOSAL_REASON_MAX,
  type ProposalReading,
  type ProposalRefusal,
  proposalMove,
  REPROPOSE_BLOCK_DAYS,
} from '../../wardrobe/housekeeping';
import { storedText } from '../../wardrobe/agent-requests';
import type { Queryable } from '../../db/client';
import { ownerTransaction } from '../auth/queries';
import { checkedText, type TextRule } from '../checked-text';
import { HttpError } from '../errors';
import { t, type StringKey } from '../i18n';
import { type ActionDeps, logOp } from '../op-log';
import { NotFound } from '../refusals';
import type { Actor } from '../sharing/access';
import {
  archiveGarmentsIn,
  type ArchivedGarments,
  logGarmentsArchived,
} from '../wardrobe/garment-actions';
import {
  insertProposal,
  lockProposal,
  type NamedGarment,
  proposalOf,
  proposalPage,
  type ProposalRow,
  proposeChecks,
  type ProposeChecks,
  writeConfirm,
  writeDismiss,
} from './queries';

/**
 * Every surface's way to a housekeeping proposal (#1384; src/web/
 * housekeeping/AGENTS.md): its reads, and transitionProposal, the one
 * writer (src/wardrobe/housekeeping.ts' machine). A proposal is its
 * owner's alone: the agent proposes in the caller's own closet, and only
 * the owner confirms or dismisses, so anyone else's id is the unknown
 * id's NotFound on every surface. The agent's tool never changes a
 * garment: only the owner's confirm archives, as the owner (the actor).
 */

/**
 * A move as a surface asks it. `propose` is the agent's insert (its
 * calling token, `ToolContext.tokenId`); `confirm` archives the ticked
 * garments of the proposal, `dismiss` sets it aside with the owner's
 * optional word.
 */
export type ProposalTransition =
  | {
      kind: 'propose';
      tokenId: number;
      action: HousekeepingAction;
      reason: string;
      garmentIds: readonly number[];
    }
  | { kind: 'confirm'; id: number; garmentIds: readonly number[] }
  | { kind: 'dismiss'; id: number; reason: string | null };

/** What a transition left: the proposal, where it is, whether this call changed it. */
export interface ProposalOutcomeView {
  id: number;
  status: ProposalReading;
  /** False for a second confirm or dismiss. */
  changed: boolean;
  /** A confirm that changed it: how many garments it archived (the toast's count). */
  archived?: number;
}

/** Each refusal of a move, said once for every surface (the page's error, the API's 409). */
const REFUSAL = {
  confirmed: 'refusal.housekeeping.confirmed',
  dismissed: 'refusal.housekeeping.dismissed',
  expired: 'refusal.housekeeping.expired',
} as const satisfies Record<ProposalRefusal, StringKey>;

const REASON_RULE: TextRule = {
  max: PROPOSAL_REASON_MAX,
  blank: () => t('refusal.housekeeping.reasonBlank'),
  tooLong: () =>
    t('refusal.housekeeping.reasonTooLong', { max: PROPOSAL_REASON_MAX }),
};

const DISMISS_RULE: TextRule = {
  max: DISMISS_REASON_MAX,
  blank: () => t('refusal.housekeeping.reasonBlank'),
  tooLong: () =>
    t('refusal.housekeeping.reasonTooLong', { max: DISMISS_REASON_MAX }),
};

function proposalNotFound(actor: Actor, id: number): NotFound {
  return new NotFound('housekeepingProposal', {
    logDetail: `housekeeping proposal ${id} is not user ${actor.userId}'s`,
  });
}

/**
 * The machine's one door. Refusals throw: an unknown id or anyone else's
 * is NotFound('housekeepingProposal'), a garment not the caller's
 * NotFound('garment'), a move the machine refuses a 409 in its words.
 * Each change logs one line after its commit: `housekeeping.proposal.
 * proposed` and `.dismissed`, and a confirm the archive's own
 * `garments.archived` (logGarmentsArchived) naming the proposal; never the
 * agent's reason or the owner's word.
 */
export function transitionProposal(
  deps: ActionDeps<Queryable>,
  actor: Actor,
  transition: ProposalTransition,
): Promise<ProposalOutcomeView> {
  switch (transition.kind) {
    case 'propose':
      return newProposal(deps, actor, transition);
    case 'confirm':
      return confirmProposal(deps, actor, transition);
    case 'dismiss':
      return dismissProposal(deps, actor, transition);
  }
}

async function newProposal(
  { db, logger }: ActionDeps<Queryable>,
  actor: Actor,
  transition: Extract<ProposalTransition, { kind: 'propose' }>,
): Promise<ProposalOutcomeView> {
  const reason = checkedText(transition.reason, REASON_RULE);
  // PR C of #1384 brings merges; until then the action is refused whole.
  if (transition.action === 'merge') {
    throw new HttpError(409, t('refusal.housekeeping.mergeNotYet'));
  }
  const ids = checkedGarmentIds(transition.garmentIds);
  const proposed = await ownerTransaction(
    db,
    actor.userId,
    'proposeHousekeeping',
    async (tx) => {
      const refusal = proposeRefusal(
        ids,
        await proposeChecks(tx, actor.userId, ids),
      );
      if (refusal) return refusal;
      return insertProposal(tx, {
        ownerId: actor.userId,
        tokenId: transition.tokenId,
        action: transition.action,
        reason,
        items: ids.map((garmentId) => ({ garmentId, intoGarmentId: null })),
      });
    },
  );
  if (typeof proposed !== 'number') throw proposed;
  logOp(logger, actor, 'housekeeping.proposal.proposed', {
    proposalId: proposed,
    action: transition.action,
    garments: ids.length,
    tokenId: transition.tokenId,
  });
  return { id: proposed, status: 'pending', changed: true };
}

/** 1..ARCHIVE_PROPOSAL_MAX distinct ids (the schemas bound the count; a repeat is the caller's 400). */
function checkedGarmentIds(ids: readonly number[]): number[] {
  if (ids.length === 0 || ids.length > ARCHIVE_PROPOSAL_MAX) {
    throw new HttpError(
      400,
      t('refusal.housekeeping.count', { max: ARCHIVE_PROPOSAL_MAX }),
    );
  }
  if (new Set(ids).size !== ids.length) {
    throw new HttpError(400, t('refusal.housekeeping.repeated'));
  }
  return [...ids];
}

/** A garment in a refusal: its name, or its id without one (the caller's own garment). */
function garmentWords(garment: NamedGarment): string {
  return garment.name
    ? t('refusal.housekeeping.garment', { name: garment.name, id: garment.id })
    : t('refusal.housekeeping.garmentUnnamed', { id: garment.id });
}

/**
 * Why a proposal of `ids` is refused, judged under the owner lock, or
 * undefined: a garment not the owner's first (the unknown id's 404, which
 * says nothing of whose it is), then one not in the closet, one waiting in
 * a pending proposal, one the owner said no to lately, then the cap.
 */
function proposeRefusal(
  ids: readonly number[],
  checks: ProposeChecks,
): HttpError | undefined {
  const owned = new Map(checks.garments.map((row) => [row.id, row]));
  const unseen = ids.find((id) => !owned.has(id));
  if (unseen !== undefined) {
    return new NotFound('garment', {
      logDetail: `housekeeping proposal names garment ${unseen}, not the owner's`,
    });
  }
  const outside = checks.garments.find((row) => row.status !== 'closet');
  if (outside) {
    return new HttpError(
      409,
      t('refusal.housekeeping.notInCloset', { garment: garmentWords(outside) }),
      { logDetail: `garment ${outside.id} is ${outside.status}` },
    );
  }
  const [waiting] = checks.inPending;
  if (waiting) {
    return new HttpError(
      409,
      t('refusal.housekeeping.pending', { garment: garmentWords(waiting) }),
      { logDetail: `garment ${waiting.id} is in a pending proposal` },
    );
  }
  const [declined] = checks.refused;
  if (declined) {
    return new HttpError(
      409,
      t('refusal.housekeeping.declined', {
        garment: garmentWords(declined),
        days: REPROPOSE_BLOCK_DAYS,
      }),
      { logDetail: `garment ${declined.id} was declined lately` },
    );
  }
  if (checks.pending >= PENDING_PROPOSALS_MAX) {
    return new HttpError(
      409,
      t('refusal.housekeeping.tooMany', { max: PENDING_PROPOSALS_MAX }),
      { logDetail: `${checks.pending} proposals pending` },
    );
  }
  return undefined;
}

type Judged<Done> =
  | { kind: 'missing' }
  | { kind: 'refused'; reason: ProposalRefusal }
  | { kind: 'unchanged'; status: ProposalReading }
  | ({ kind: 'moved' } & Done);

/**
 * The owner's confirm: the proposal locked and judged, then the ticked
 * garments still named by it archived as the owner (archiveGarmentsIn, the
 * one status writer, inside this transaction), each item's decision and
 * the outcome written with the move. A ticked id the proposal no longer
 * names (its garment deleted since the page was drawn) is passed over.
 */
async function confirmProposal(
  { db, logger }: ActionDeps<Queryable>,
  actor: Actor,
  { id, garmentIds }: Extract<ProposalTransition, { kind: 'confirm' }>,
): Promise<ProposalOutcomeView> {
  if (garmentIds.length === 0) {
    throw new HttpError(400, t('refusal.housekeeping.noneTicked'));
  }
  const ticked = new Set(garmentIds);
  const judged: Judged<{
    result: ArchivedGarments;
    tokenId: number | null;
    unticked: number;
  }> = await ownerTransaction(
    db,
    actor.userId,
    'confirmHousekeeping',
    async (tx) => {
      const state = await lockProposal(tx, actor.userId, id);
      if (!state) return { kind: 'missing' };
      const move = proposalMove(state, 'confirm');
      if (move.kind !== 'move') return move;
      // None is stored until PR C, whose confirm merges instead.
      if (state.action === 'merge') {
        throw new HttpError(409, t('refusal.housekeeping.mergeNotYet'));
      }
      const chosen = state.garmentIds.filter((garmentId) =>
        ticked.has(garmentId),
      );
      const result = await archiveGarmentsIn(tx, actor.userId, chosen);
      const unticked = state.garmentIds.length - chosen.length;
      await writeConfirm(tx, id, result, {
        archived: result.archived.length,
        unticked,
        notInCloset: result.notInCloset.length,
      });
      return { kind: 'moved', result, tokenId: state.tokenId, unticked };
    },
  );
  if (judged.kind !== 'moved') return settled(actor, id, 'confirm', judged);
  logGarmentsArchived(logger, actor, actor.userId, judged.result, {
    kind: 'proposal',
    proposalId: id,
    proposedByToken: judged.tokenId,
    unticked: judged.unticked,
  });
  return {
    id,
    status: 'confirmed',
    changed: true,
    archived: judged.result.archived.length,
  };
}

async function dismissProposal(
  { db, logger }: ActionDeps<Queryable>,
  actor: Actor,
  { id, reason }: Extract<ProposalTransition, { kind: 'dismiss' }>,
): Promise<ProposalOutcomeView> {
  // Optional: a blank field is no word at all, never a refusal.
  const word =
    reason === null || storedText(reason) === ''
      ? null
      : checkedText(reason, DISMISS_RULE);
  const judged: Judged<{ tokenId: number | null }> = await ownerTransaction(
    db,
    actor.userId,
    'dismissHousekeeping',
    async (tx) => {
      const state = await lockProposal(tx, actor.userId, id);
      if (!state) return { kind: 'missing' };
      const move = proposalMove(state, 'dismiss');
      if (move.kind !== 'move') return move;
      await writeDismiss(tx, id, word);
      return { kind: 'moved', tokenId: state.tokenId };
    },
  );
  if (judged.kind !== 'moved') return settled(actor, id, 'dismiss', judged);
  logOp(logger, actor, 'housekeeping.proposal.dismissed', {
    proposalId: id,
    proposedByToken: judged.tokenId,
    withReason: word !== null,
  });
  return { id, status: 'dismissed', changed: true };
}

/**
 * A judgement that moved nothing, as every surface answers it: an unknown
 * id thrown as NotFound, a refusal as its 409, a repeat as `changed: false`.
 */
function settled(
  actor: Actor,
  id: number,
  event: 'confirm' | 'dismiss',
  judged: Exclude<Judged<object>, { kind: 'moved' }>,
): ProposalOutcomeView {
  switch (judged.kind) {
    case 'missing':
      throw proposalNotFound(actor, id);
    case 'refused':
      throw new HttpError(409, t(REFUSAL[judged.reason]), {
        logDetail: `${event} of housekeeping proposal ${id}: ${judged.reason}`,
      });
    case 'unchanged':
      return { id, status: judged.status, changed: false };
  }
}

/** A page of the list, the page's and the API's. */
export const PROPOSALS_PAGE_SIZE = 20;

/** The actor's proposal `id`, read live, or NotFound('housekeepingProposal'). */
export async function requireProposal(
  { db }: Pick<ActionDeps<Queryable>, 'db'>,
  actor: Actor,
  id: number,
): Promise<ProposalRow> {
  const row = await proposalOf(db, actor.userId, id);
  if (!row) throw proposalNotFound(actor, id);
  return row;
}

/** A page of the actor's proposals, newest first: `more` says there is a next. */
export async function listProposals(
  { db }: Pick<ActionDeps<Queryable>, 'db'>,
  actor: Actor,
  page: { before: number | undefined; limit: number },
): Promise<{ rows: ProposalRow[]; more: boolean }> {
  const rows = await proposalPage(db, actor.userId, page);
  return { rows: rows.slice(0, page.limit), more: rows.length > page.limit };
}
