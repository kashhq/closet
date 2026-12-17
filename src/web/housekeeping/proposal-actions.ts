import {
  ARCHIVE_PROPOSAL_MAX,
  DISMISS_REASON_MAX,
  type HousekeepingAction,
  MERGE_PROPOSAL_MAX,
  MERGE_REFUSED_DECISION,
  PENDING_PROPOSALS_MAX,
  PROPOSAL_REASON_MAX,
  type ProposalEvent,
  type ProposalReading,
  type ProposalRefusal,
  proposalMove,
  REPROPOSE_BLOCK_DAYS,
} from '../../wardrobe/housekeeping';
import { storedText } from '../../wardrobe/agent-requests';
import type { IsoDate } from '../../calendar-date';
import { HOUSEHOLD_CURRENCY } from '../../wardrobe/money';
import { mergeRefusal, type PhotoChoice } from '../../wardrobe/merge';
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
  mergeGarments,
  mergeRefusedWords,
} from '../wardrobe/garment-actions';
import { TEXT_MAX } from '../wardrobe/garment-input';
import type { MergeGate } from '../wardrobe/merge';
import type { WardrobeDeps } from '../wardrobe/writes';
import {
  logGarmentBought,
  type PurchaseChoice,
  purchaseIn,
  type PurchaseOutcome,
  purchaseRefusal,
} from '../wishlist/purchase';
import { readPurchase } from '../wishlist/purchase-input';
import {
  insertProposal,
  lockProposal,
  type NamedGarment,
  type NewItem,
  pairWaiting,
  proposalOf,
  proposalPage,
  proposalPair,
  type ProposalRow,
  type ProposedPurchase,
  proposeChecks,
  type ProposeChecks,
  writeBoughtDecided,
  writeConfirm,
  writeDismiss,
  writeMergesDecided,
  writePairMerged,
  writePairRefused,
} from './queries';

/**
 * Every surface's way to a housekeeping proposal (#1384; src/web/
 * housekeeping/AGENTS.md): its reads, transitionProposal, the one writer
 * of its moves (src/wardrobe/housekeeping.ts' machine), and
 * mergeProposedPair, the owner's review of a merge's pair, which judges
 * by the same machine inside the merge's transaction. A proposal is its
 * owner's alone: the agent proposes in the caller's own closet, and only
 * the owner confirms or dismisses, so anyone else's id is the unknown
 * id's NotFound on every surface. The agent's tool never changes a
 * garment: only the owner's confirm archives, and the owner's review of a
 * pair merges, as the owner (the actor).
 */

/** A merge pair as the agent proposes it: the duplicate, and the garment it merges into (kept). */
export interface ProposedPair {
  garmentId: number;
  intoId: number;
}

/**
 * A wishlist item the agent proposes marking bought, with the purchase as
 * it heard it (#1384 PR C2): the price paid (whole cents, as stored:
 * '49.90') in its currency (none beside a price: the household's), the
 * day, and whether the garment it replaces is archived too.
 */
export interface ProposedBuy {
  garmentId: number;
  pricePaid: string | null;
  paidCurrency: string | null;
  boughtOn: IsoDate | null;
  archiveReplaced: boolean;
}

/**
 * The owner's purchase at a bought proposal's confirm: each field given
 * replaces the proposal's (null: none), each absent keeps it; a day
 * neither gives is `today`, the household's.
 */
export interface PurchaseConfirm {
  acquiredOn?: IsoDate | null;
  pricePaid?: string | null;
  paidCurrency?: string | null;
  archiveReplaced?: boolean;
}

/**
 * A move as a surface asks it. `propose` is the agent's insert (its
 * calling token, `ToolContext.tokenId`): an archive's `garmentIds`, a
 * merge's `merges` or a bought's `purchase`; `confirm` archives the ticked
 * garments of the proposal, `buy` records a bought proposal's purchase as
 * the owner confirms it (`garmentId`: the item a page addressed, which
 * must be the proposal's), `dismiss` sets it aside with the owner's
 * optional word. A merge's pairs are confirmed one by one:
 * mergeProposedPair.
 */
export type ProposalTransition =
  | {
      kind: 'propose';
      tokenId: number;
      action: HousekeepingAction;
      reason: string;
      garmentIds: readonly number[];
      merges: readonly ProposedPair[];
      purchase: ProposedBuy | undefined;
    }
  | { kind: 'confirm'; id: number; garmentIds: readonly number[] }
  | {
      kind: 'buy';
      id: number;
      garmentId?: number;
      purchase: PurchaseConfirm;
      today: IsoDate;
    }
  | { kind: 'dismiss'; id: number; reason: string | null };

/** What a transition left: the proposal, where it is, whether this call changed it. */
export interface ProposalOutcomeView {
  id: number;
  status: ProposalReading;
  /** False for a second confirm or dismiss, or a pair decided already. */
  changed: boolean;
  /** A confirm that changed it: how many garments it archived (the toast's count). */
  archived?: number;
  /** A bought proposal's confirm that changed it: the garment now in the closet. */
  bought?: number;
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
 * proposed` and `.dismissed`, a confirm the archive's own
 * `garments.archived` (logGarmentsArchived) naming the proposal, a buy
 * "Bought it"'s `garment.bought` (logGarmentBought) naming it, or
 * `.settled` for an item no longer on the wishlist; never the agent's
 * reason or the owner's word.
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
    case 'buy':
      return confirmPurchase(deps, actor, transition);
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
  const items = proposedItems(transition);
  // Every garment named, a merge's kept ones too: each must be the
  // owner's, in the closet and in no other pending proposal.
  const named = [
    ...new Set(
      items.flatMap((item) =>
        item.intoGarmentId === null
          ? [item.garmentId]
          : [item.garmentId, item.intoGarmentId],
      ),
    ),
  ];
  const proposed = await ownerTransaction(
    db,
    actor.userId,
    'proposeHousekeeping',
    async (tx) => {
      const refusal = proposeRefusal(
        transition.action,
        named,
        items,
        await proposeChecks(tx, actor.userId, named),
      );
      if (refusal) return refusal;
      return insertProposal(tx, {
        ownerId: actor.userId,
        tokenId: transition.tokenId,
        action: transition.action,
        reason,
        items,
      });
    },
  );
  if (typeof proposed !== 'number') throw proposed;
  logOp(logger, actor, 'housekeeping.proposal.proposed', {
    proposalId: proposed,
    action: transition.action,
    garments: items.length,
    tokenId: transition.tokenId,
  });
  return { id: proposed, status: 'pending', changed: true };
}

/** The items a proposal asks for, checked before the lock (400s). */
function proposedItems(
  transition: Extract<ProposalTransition, { kind: 'propose' }>,
): NewItem[] {
  switch (transition.action) {
    case 'archive':
      return checkedGarmentIds(transition.garmentIds).map((garmentId) => ({
        garmentId,
        intoGarmentId: null,
      }));
    case 'merge':
      return checkedMerges(transition.merges).map((pair) => ({
        garmentId: pair.garmentId,
        intoGarmentId: pair.intoId,
      }));
    case 'bought':
      return [checkedPurchase(transition.purchase)];
  }
}

/**
 * A bought's one item: the wishlist item and its purchase, read by "Bought
 * it"'s own reader (readPurchase), so what the owner's form posts back is
 * what it accepts: a currency the form refuses ("ABC" has the shape) is
 * the caller's 400 here, never stored. A price's blank currency is the
 * household's and a currency without a price dropped, as "Bought it"
 * stores them. The tool's schema requires `purchase`; its absence here is
 * the caller's 400.
 */
function checkedPurchase(purchase: ProposedBuy | undefined): NewItem {
  if (!purchase) {
    throw new HttpError(400, t('refusal.housekeeping.purchaseMissing'));
  }
  const read = readPurchase({
    acquiredOn: purchase.boughtOn ?? '',
    pricePaid: purchase.pricePaid ?? '',
    paidCurrency: purchase.paidCurrency ?? '',
  });
  if (!read.ok) {
    const { acquiredOn = [], pricePaid = [] } = read.errors;
    const [message] = [...acquiredOn, ...pricePaid];
    throw new HttpError(400, message, {
      logDetail: `bought proposal of garment ${purchase.garmentId}: ${Object.keys(read.errors).join(', ')}`,
    });
  }
  const { acquiredOn, pricePaid, paidCurrency } = read.purchase;
  return {
    garmentId: purchase.garmentId,
    intoGarmentId: null,
    purchase: {
      pricePaid,
      paidCurrency,
      boughtOn: acquiredOn,
      archiveReplaced: purchase.archiveReplaced,
    },
  };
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

/**
 * 1..MERGE_PROPOSAL_MAX pairs, each duplicate once and never itself, and
 * no chain: a garment one pair keeps is never another's duplicate (its
 * pair would merge into a garment already gone). Several duplicates may
 * merge into one garment.
 */
function checkedMerges(pairs: readonly ProposedPair[]): ProposedPair[] {
  if (pairs.length === 0 || pairs.length > MERGE_PROPOSAL_MAX) {
    throw new HttpError(
      400,
      t('refusal.housekeeping.mergeCount', { max: MERGE_PROPOSAL_MAX }),
    );
  }
  const drops = pairs.map((pair) => pair.garmentId);
  if (new Set(drops).size !== drops.length) {
    throw new HttpError(400, t('refusal.housekeeping.repeated'));
  }
  if (pairs.some((pair) => pair.garmentId === pair.intoId)) {
    throw new HttpError(400, t('merge.REFUSED_ITSELF'));
  }
  const kept = new Set(pairs.map((pair) => pair.intoId));
  const chained = drops.find((id) => kept.has(id));
  if (chained !== undefined) {
    throw new HttpError(400, t('refusal.housekeeping.chain'), {
      logDetail: `garment ${chained} is both merged away and kept`,
    });
  }
  return [...pairs];
}

/** A garment in a refusal: its name, or its id without one (the caller's own garment). */
function garmentWords(garment: NamedGarment): string {
  return garment.name
    ? t('refusal.housekeeping.garment', { name: garment.name, id: garment.id })
    : t('refusal.housekeeping.garmentUnnamed', { id: garment.id });
}

/**
 * Why a proposal of `ids` (`items`' garments, a merge's kept ones among
 * them) is refused, judged under the owner lock, or undefined: a garment
 * not the owner's first (the unknown id's 404, which says nothing of whose
 * it is), then one not where the action needs it (in the closet; a
 * bought's on the wishlist), a bought's archive of a replaced garment
 * not in the closet, a pair the merge rule refuses (the rule the owner's
 * merge judges again), one waiting in a pending proposal (on either side
 * of a pair), one the owner said no to lately, then the cap.
 */
function proposeRefusal(
  action: HousekeepingAction,
  ids: readonly number[],
  items: readonly NewItem[],
  checks: ProposeChecks,
): HttpError | undefined {
  const owned = new Map(checks.garments.map((row) => [row.id, row]));
  const unseen = ids.find((id) => !owned.has(id));
  if (unseen !== undefined) {
    return new NotFound('garment', {
      logDetail: `housekeeping proposal names garment ${unseen}, not the owner's`,
    });
  }
  const placed = action === 'bought' ? 'wishlist' : 'closet';
  const outside = checks.garments.find((row) => row.status !== placed);
  if (outside) {
    return new HttpError(
      409,
      t(
        placed === 'wishlist'
          ? 'refusal.housekeeping.notOnWishlist'
          : 'refusal.housekeeping.notInCloset',
        { garment: garmentWords(outside) },
      ),
      { logDetail: `garment ${outside.id} is ${outside.status}` },
    );
  }
  // Every id is owned by now.
  const unreplaceable = items
    .filter((item) => item.purchase?.archiveReplaced)
    .map((item) => owned.get(item.garmentId))
    .find((row) => row && row.replacesStatus !== 'closet');
  if (unreplaceable) {
    return new HttpError(
      409,
      t('refusal.housekeeping.nothingReplaced', {
        garment: garmentWords(unreplaceable),
      }),
      { logDetail: `garment ${unreplaceable.id} replaces no closet garment` },
    );
  }
  const unmergeable = mergeRefusalOf(items, owned);
  if (unmergeable) return unmergeable;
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

/** The first pair the merge rule refuses, as its 409 naming both garments (every id is owned by now). */
function mergeRefusalOf(
  items: readonly NewItem[],
  owned: ReadonlyMap<number, ProposeChecks['garments'][number]>,
): HttpError | undefined {
  for (const { garmentId, intoGarmentId } of items) {
    const drop = owned.get(garmentId);
    const keep = intoGarmentId === null ? undefined : owned.get(intoGarmentId);
    if (!drop || !keep) continue;
    const refusal = mergeRefusal(keep, drop, TEXT_MAX);
    if (refusal) {
      return new HttpError(
        409,
        t('refusal.housekeeping.mergeRefused', {
          garment: garmentWords(drop),
          into: garmentWords(keep),
          why: mergeRefusedWords(refusal),
        }),
        { logDetail: `merge of ${drop.id} into ${keep.id}: ${refusal}` },
      );
    }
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
      // A merge is confirmed pair by pair (mergeProposedPair), each on its
      // own review page; a bought with its purchase (confirmPurchase).
      if (state.action !== 'archive') {
        throw new HttpError(
          409,
          t(
            state.action === 'merge'
              ? 'refusal.housekeeping.mergeByPair'
              : 'refusal.housekeeping.boughtByPurchase',
          ),
        );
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
 * The owner's confirm of a bought proposal (#1384 PR C2): the proposal
 * locked and judged, then "Bought it"'s own writes (purchaseIn: the buy,
 * the replaced garment's archive when asked, an agent pick's need
 * settled) as the owner, inside this transaction, with the purchase the
 * owner confirmed over the one proposed, and the item's decision written
 * with the move. An item no longer on the wishlist (bought meanwhile) is
 * recorded as such (`not_on_wishlist`), the proposal confirmed, then
 * "Bought it"'s 409; one deleted meanwhile has taken its item with it:
 * the garment's 404, nothing written. A page's address of another
 * garment is the unknown proposal's 404, as reviewablePurchase's.
 */
async function confirmPurchase(
  { db, logger }: ActionDeps<Queryable>,
  actor: Actor,
  {
    id,
    garmentId: addressed,
    purchase,
    today,
  }: Extract<ProposalTransition, { kind: 'buy' }>,
): Promise<ProposalOutcomeView> {
  const judged:
    | Judged<{
        garmentId: number;
        outcome: PurchaseOutcome & { ok: true };
        tokenId: number | null;
      }>
    | {
        kind: 'off-wishlist';
        garmentId: number;
        refused: PurchaseOutcome & { ok: false };
        tokenId: number | null;
      } = await ownerTransaction(
    db,
    actor.userId,
    'confirmHousekeepingBought',
    async (tx) => {
      const state = await lockProposal(tx, actor.userId, id);
      if (!state) return { kind: 'missing' };
      const move = proposalMove(state, 'confirm');
      if (move.kind !== 'move') return move;
      if (state.action !== 'bought') {
        throw new HttpError(409, t('refusal.housekeeping.notBought'), {
          logDetail: `housekeeping proposal ${id} is ${state.action}`,
        });
      }
      const [garmentId] = state.garmentIds;
      if (garmentId === undefined || !state.purchase) {
        throw new NotFound('garment', {
          logDetail: `housekeeping proposal ${id} has no item (its garment deleted)`,
        });
      }
      if (addressed !== undefined && addressed !== garmentId) {
        throw new NotFound('housekeepingProposal', {
          logDetail: `housekeeping proposal ${id} does not name garment ${addressed}`,
        });
      }
      const outcome = await purchaseIn(
        tx,
        actor.userId,
        garmentId,
        confirmedPurchase(state.purchase, purchase, today),
      );
      if (!outcome.ok) {
        if (outcome.reason === 'not-found') {
          throw purchaseRefusal(garmentId, outcome);
        }
        await writeBoughtDecided(tx, id, 'not_on_wishlist');
        return {
          kind: 'off-wishlist',
          garmentId,
          refused: outcome,
          tokenId: state.tokenId,
        };
      }
      await writeBoughtDecided(tx, id, 'done');
      return { kind: 'moved', garmentId, outcome, tokenId: state.tokenId };
    },
  );
  if (judged.kind === 'moved') {
    logGarmentBought(
      logger,
      actor,
      {
        garmentId: judged.garmentId,
        ownerId: actor.userId,
        outcome: judged.outcome,
      },
      { proposalId: id, proposedByToken: judged.tokenId },
    );
    return { id, status: 'confirmed', changed: true, bought: judged.garmentId };
  }
  if (judged.kind === 'off-wishlist') {
    logOp(logger, actor, 'housekeeping.proposal.settled', {
      proposalId: id,
      proposedByToken: judged.tokenId,
      garmentId: judged.garmentId,
      decision: 'not_on_wishlist',
    });
    throw purchaseRefusal(judged.garmentId, judged.refused);
  }
  return settled(actor, id, 'confirm', judged);
}

/**
 * The purchase a bought proposal's confirm records: each field the owner
 * gave over the proposal's (a price with its currency, or the proposal's
 * pair), the day else the household's today.
 */
function confirmedPurchase(
  proposed: ProposedPurchase,
  given: PurchaseConfirm,
  today: IsoDate,
): PurchaseChoice {
  const price =
    given.pricePaid === undefined
      ? { pricePaid: proposed.pricePaid, paidCurrency: proposed.paidCurrency }
      : {
          pricePaid: given.pricePaid,
          paidCurrency:
            given.pricePaid === null
              ? null
              : (given.paidCurrency ?? HOUSEHOLD_CURRENCY),
        };
  return {
    acquiredOn:
      given.acquiredOn === undefined
        ? (proposed.boughtOn ?? today)
        : given.acquiredOn,
    ...price,
    archiveReplaced: given.archiveReplaced ?? proposed.archiveReplaced,
  };
}

/**
 * The bought proposal's confirm step (GET /wardrobe/:id/bought with
 * `proposal`): the purchase proposed while the proposal waits, undefined
 * once decided, expired or dismissed (the page goes back to the
 * proposal, which says so). Another's or unknown proposal, or one whose
 * item is not `garmentId`, is the unknown proposal's 404; one that is not
 * a bought a 409.
 */
export async function reviewablePurchase(
  db: Queryable,
  actor: Actor,
  asked: { id: number; garmentId: number },
): Promise<ProposedPurchase | undefined> {
  const row = await requireProposal({ db }, actor, asked.id);
  if (row.action !== 'bought') {
    throw new HttpError(409, t('refusal.housekeeping.notBought'), {
      logDetail: `housekeeping proposal ${asked.id} is ${row.action}`,
    });
  }
  const [item] = row.items;
  if (item?.garmentId !== asked.garmentId) {
    throw new NotFound('housekeepingProposal', {
      logDetail: `housekeeping proposal ${asked.id} does not name garment ${asked.garmentId}`,
    });
  }
  if (row.status !== 'pending' || item.decision !== null || !item.purchase) {
    return undefined;
  }
  const { pricePaid, paidCurrency, boughtOn, archiveReplaced } = item.purchase;
  return { pricePaid, paidCurrency, boughtOn, archiveReplaced };
}

/** A move the machine refuses, as every surface answers it: a 409 in its words. */
function refusedMove(
  id: number,
  event: ProposalEvent,
  reason: ProposalRefusal,
): HttpError {
  return new HttpError(409, t(REFUSAL[reason]), {
    logDetail: `${event} of housekeeping proposal ${id}: ${reason}`,
  });
}

/**
 * A judgement that moved nothing, as every surface answers it: an unknown
 * id thrown as NotFound, a refusal as its 409, a repeat as `changed: false`.
 */
function settled(
  actor: Actor,
  id: number,
  event: ProposalEvent,
  judged: Exclude<Judged<object>, { kind: 'moved' }>,
): ProposalOutcomeView {
  switch (judged.kind) {
    case 'missing':
      throw proposalNotFound(actor, id);
    case 'refused':
      throw refusedMove(id, event, judged.reason);
    case 'unchanged':
      return { id, status: judged.status, changed: false };
  }
}

/** The owner's review of one pair of a merge proposal: the proposal, the pair's position, whose photo is kept. */
export interface PairReview {
  id: number;
  position: number;
  photo: PhotoChoice;
}

type PairFound =
  | { kind: 'settled'; view: ProposalOutcomeView }
  | { kind: 'waiting'; pair: { garmentId: number; intoGarmentId: number } };

/**
 * The owner merges one pair of their merge proposal (#1384): mergeGarments
 * with the owner as the actor (its one `garment.merged` line naming the
 * proposal), and in the merge's transaction, its gate, run under the owner
 * lock and the proposal's FOR UPDATE once both garments are locked and
 * judged, the pair recorded: merged, in the proposal's outcome, before the
 * duplicate's delete cascades its item away; or the merge rule's refusal
 * as its decision, committed, then the merge's own 409. The last pair
 * decided confirms the proposal.
 *
 * The pair is read first without a lock (its two garments are what the
 * merge locks): one merged or refused already is `changed: false` (a
 * double submit, also when the second waited on the first's lock), one
 * whose garment has gone the garment's 404, a proposal not pending its
 * 409, judged again under the lock.
 */
export async function mergeProposedPair(
  deps: WardrobeDeps,
  actor: Actor,
  review: PairReview,
): Promise<ProposalOutcomeView> {
  const { id, position } = review;
  const found = await knownPair(deps.db, actor, review);
  if (found.kind === 'settled') return found.view;
  const { garmentId, intoGarmentId } = found.pair;
  let answer: ProposalOutcomeView = { id, status: 'pending', changed: true };
  const gate: MergeGate = async (tx, { refusal, drop }) => {
    const state = await lockProposal(tx, actor.userId, id);
    if (!state) throw proposalNotFound(actor, id);
    const move = proposalMove(state, 'confirm');
    if (move.kind === 'refused') throw refusedMove(id, 'confirm', move.reason);
    const waiting = await pairWaiting(tx, id, position);
    if (move.kind === 'unchanged' || waiting.decision !== null) {
      answer = { id, status: state.status, changed: false };
      return false;
    }
    if (refusal) {
      await writePairRefused(tx, id, position, MERGE_REFUSED_DECISION[refusal]);
    } else {
      await writePairMerged(tx, id, {
        position,
        garmentId: drop.id,
        intoGarmentId,
        name: drop.name,
      });
    }
    if (waiting.othersWaiting === 0) {
      await writeMergesDecided(tx, id);
      answer = { ...answer, status: 'confirmed' };
    }
    return true;
  };
  try {
    await mergeGarments(
      deps,
      actor,
      { id: garmentId, ownerId: undefined },
      { into: intoGarmentId, photo: review.photo },
      { proposalId: id, gate },
    );
  } catch (error) {
    // A second submit that waited on the first's lock finds the duplicate
    // gone (its item with it): the pair merged, no error.
    if (error instanceof NotFound) {
      const again = await knownPair(deps.db, actor, review);
      if (again.kind === 'settled') return again.view;
    }
    throw error;
  }
  return answer;
}

/**
 * A pair as the review finds it before the lock: still waiting, or the
 * answer to give without merging (decided already). An unknown or
 * another's proposal, one that is not a merge, a pair gone (a garment
 * deleted since) and a proposal no longer pending throw.
 */
async function knownPair(
  db: Queryable,
  actor: Actor,
  { id, position }: Pick<PairReview, 'id' | 'position'>,
): Promise<PairFound> {
  const found = await proposalPair(db, actor.userId, id, position);
  if (!found) throw proposalNotFound(actor, id);
  if (found.action !== 'merge') {
    throw new HttpError(409, t('refusal.housekeeping.notMerge'), {
      logDetail: `housekeeping proposal ${id} is ${found.action}`,
    });
  }
  if (found.merged || found.pair?.decision) {
    return {
      kind: 'settled',
      view: { id, status: found.status, changed: false },
    };
  }
  if (!found.pair) {
    throw new NotFound('garment', {
      logDetail: `housekeeping proposal ${id} has no pair ${position} (a garment deleted)`,
    });
  }
  if (found.status !== 'pending') {
    throw refusedMove(id, 'confirm', found.status);
  }
  return { kind: 'waiting', pair: found.pair };
}

/**
 * The review page's check (GET /wardrobe/:id/merge with `proposal` and
 * `item`): true while the pair waits, false once decided (the page goes
 * back to the proposal); refused as the post refuses it, and a pair that
 * is not `garmentId` into `intoId` is the unknown proposal's 404.
 */
export async function reviewablePair(
  db: Queryable,
  actor: Actor,
  asked: { id: number; position: number; garmentId: number; intoId: number },
): Promise<boolean> {
  const found = await knownPair(db, actor, asked);
  if (found.kind === 'settled') return false;
  if (
    found.pair.garmentId !== asked.garmentId ||
    found.pair.intoGarmentId !== asked.intoId
  ) {
    throw new NotFound('housekeepingProposal', {
      logDetail: `pair ${asked.position} of housekeeping proposal ${asked.id} is not ${asked.garmentId} into ${asked.intoId}`,
    });
  }
  return true;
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
