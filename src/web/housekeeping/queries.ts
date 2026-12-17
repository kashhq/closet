import { and, eq, type SQL, sql } from 'drizzle-orm';
import type { Queryable } from '../../db/client';
import { selectScalars } from '../../db/select-scalars';
import {
  file,
  garment,
  housekeepingProposal,
  housekeepingProposalItem,
} from '../../db/schema';
import type { IsoDate } from '../../calendar-date';
import type { SignablePhotoRef } from '../files/image-url';
import { photoRefJson } from '../files/queries';
import { privateColumns } from '../wardrobe/private-fields';
import type { GarmentStatus } from '../../wardrobe/status';
import {
  type HousekeepingAction,
  type ItemDecision,
  type MergedPair,
  PROPOSAL_EXPIRY_DAYS,
  type ProposalOutcome,
  type ProposalReading,
  type ProposalState,
  REPROPOSE_BLOCK_DAYS,
} from '../../wardrobe/housekeeping';
import { type AgentLabel, agentLabelSql, OWNER_READS } from '../write-origin';

/**
 * housekeeping_proposal's statements (#1384; src/web/housekeeping/
 * AGENTS.md). The writers run inside transitionProposal's ownerTransaction
 * and trust their `ownerId`; every read is the owner's own, so another
 * user's id matches nothing (the caller's NotFound).
 */

/** A proposal's age past which a pending one reads `expired`, judged by the statement's `now()`. */
const expiredSql = sql<boolean>`(${housekeepingProposal.status} = 'pending' and ${housekeepingProposal.createdAt} <= now() - make_interval(days => ${PROPOSAL_EXPIRY_DAYS}::int))`;

/** The status every surface reads: `expired` for a pending one past its days. */
const readingSql = sql<ProposalReading>`case when ${expiredSql} then 'expired' else ${housekeepingProposal.status} end`;

/** A pending proposal still waiting on the owner. */
const livePendingSql = sql`(${housekeepingProposal.status} = 'pending' and not ${expiredSql})`;

/**
 * A bought proposal's purchase as the agent proposed it (#1384 PR C2; the
 * item's columns): the price paid in its currency (none: not said), the
 * day (none: the day the owner confirms), and whether the garment the item
 * replaces is archived too. The owner's confirm may change each.
 */
export interface ProposedPurchase {
  pricePaid: string | null;
  paidCurrency: string | null;
  boughtOn: IsoDate | null;
  archiveReplaced: boolean;
}

/** The item's purchase as a json object, null on an item of another action (price_paid as text: '49.90', never 49.9). */
const purchaseJsonSql = sql`case when ${housekeepingProposalItem.action} = 'bought' then json_build_object(
  'pricePaid', ${housekeepingProposalItem.pricePaid}::text,
  'paidCurrency', ${housekeepingProposalItem.paidCurrency},
  'boughtOn', ${housekeepingProposalItem.boughtOn},
  'archiveReplaced', ${housekeepingProposalItem.archiveReplaced}
) end`;

/** One garment of a proposal as the page and the API read it: live, with the garment as it is now. */
export interface ProposalItemRow {
  /** The item's place in the agent's order, its address (a merge's `/merges/:item`). */
  position: number;
  garmentId: number;
  name: string | null;
  category: string;
  /** The garment's status now: the page ticks only what is still in the closet. */
  garmentStatus: GarmentStatus;
  photo: SignablePhotoRef | null;
  intoGarmentId: number | null;
  /** A merge: the garment kept, as it is now (its item goes with it). */
  into: { name: string | null; category: string } | null;
  /**
   * A bought item: the purchase proposed, and the closet garment the item
   * replaces as it is now (null without one).
   */
  purchase:
    | (ProposedPurchase & {
        replaces: {
          name: string | null;
          category: string;
          status: GarmentStatus;
        } | null;
      })
    | null;
  decision: ItemDecision | null;
}

/** A proposal as every surface reads it; instants are ISO strings (JSON). */
export interface ProposalRow {
  id: number;
  action: HousekeepingAction;
  reason: string;
  status: ProposalReading;
  dismissReason: string | null;
  /** The proposing agent: its token's name, or "Agent" once the token is gone. */
  agent: AgentLabel;
  createdAt: string;
  /** When it reads `expired`, if still pending then. */
  expiresAt: string;
  decidedAt: string | null;
  outcome: ProposalOutcome | null;
  /** In the agent's order; a garment deleted (or merged away) since has left (its item cascaded). */
  items: ProposalItemRow[];
}

const itemsSql = sql<ProposalItemRow[]>`(
  select coalesce(json_agg(json_build_object(
    'position', ${housekeepingProposalItem.position},
    'garmentId', ${garment.id},
    'name', ${garment.name},
    'category', ${garment.category},
    'garmentStatus', ${garment.status},
    'photo', ${photoRefJson},
    'intoGarmentId', ${housekeepingProposalItem.intoGarmentId},
    'into', (
      select json_build_object('name', kept.name, 'category', kept.category)
      from ${garment} kept where kept.id = ${housekeepingProposalItem.intoGarmentId}
    ),
    'purchase', (${purchaseJsonSql})::jsonb || jsonb_build_object('replaces', (
      select json_build_object('name', replaced.name, 'category', replaced.category, 'status', replaced.status)
      from ${garment} replaced
      where replaced.id = ${garment.replacesGarmentId} and replaced.owner_id = ${garment.ownerId}
    )),
    'decision', ${housekeepingProposalItem.decision}
  ) order by ${housekeepingProposalItem.position}), '[]')
  from ${housekeepingProposalItem}
  inner join ${garment} on ${eq(garment.id, housekeepingProposalItem.garmentId)}
  left join ${file} on ${eq(file.id, garment.photoId)}
  where ${eq(housekeepingProposalItem.proposalId, housekeepingProposal.id)}
)`;

const proposalJson = sql`json_build_object(
  'id', ${housekeepingProposal.id},
  'action', ${housekeepingProposal.action},
  'reason', ${housekeepingProposal.reason},
  'status', ${readingSql},
  'dismissReason', ${housekeepingProposal.dismissReason},
  'agent', ${agentLabelSql(housekeepingProposal.tokenId, OWNER_READS, sql`true`)},
  'createdAt', ${housekeepingProposal.createdAt},
  'expiresAt', ${housekeepingProposal.createdAt} + make_interval(days => ${PROPOSAL_EXPIRY_DAYS}::int),
  'decidedAt', ${housekeepingProposal.decidedAt},
  'outcome', ${housekeepingProposal.outcome},
  'items', ${itemsSql}
)`;

/** The owner's proposal `id`, or undefined (unknown, or another's). One statement. */
export async function proposalOf(
  db: Queryable,
  ownerId: number,
  id: number,
): Promise<ProposalRow | undefined> {
  const { proposal } = await selectScalars(db, {
    proposal: sql<ProposalRow | null>`(
      select ${proposalJson} from ${housekeepingProposal}
      where ${and(eq(housekeepingProposal.id, id), eq(housekeepingProposal.ownerId, ownerId))}
    )`,
  });
  return proposal ?? undefined;
}

/**
 * A page of the owner's proposals, newest first (id keyset, `before`
 * exclusive): `limit + 1` rows, so the caller knows there is a next.
 */
export async function proposalPage(
  db: Queryable,
  ownerId: number,
  page: { before: number | undefined; limit: number },
): Promise<ProposalRow[]> {
  const { proposals } = await selectScalars(db, {
    proposals: sql<ProposalRow[]>`(
      select coalesce(json_agg(page.proposal order by page.id desc), '[]')
      from (
        select ${housekeepingProposal.id} as id, ${proposalJson} as proposal
        from ${housekeepingProposal}
        where ${and(
          eq(housekeepingProposal.ownerId, ownerId),
          page.before === undefined
            ? undefined
            : sql`${housekeepingProposal.id} < ${page.before}`,
        )}
        order by ${housekeepingProposal.id} desc
        limit ${page.limit + 1}
      ) page
    )`,
  });
  return proposals;
}

/** The owner's proposals still waiting on them, as Today's row reads them. */
export interface PendingProposals {
  count: number;
  /** The newest: the row names its action and links it while it is the only one. */
  newest: { id: number; action: HousekeepingAction; garments: number };
}

/**
 * The owner's live pending proposals (an expired one is not), null for
 * none: a scalar of Today's one statement (todayFor's `housekeeping`,
 * src/web/today/today.ts). `garments` counts the items left, as the
 * list's "Archive 3 garments" does.
 */
export function pendingProposalsSql(
  ownerId: number,
): SQL<PendingProposals | null> {
  return sql<PendingProposals | null>`(
    select case when count(*) = 0 then null else json_build_object(
      'count', count(*)::int,
      'newest', (array_agg(json_build_object(
        'id', ${housekeepingProposal.id},
        'action', ${housekeepingProposal.action},
        'garments', (
          select count(*)::int from ${housekeepingProposalItem}
          where ${eq(housekeepingProposalItem.proposalId, housekeepingProposal.id)}
        )
      ) order by ${housekeepingProposal.id} desc))[1]
    ) end
    from ${housekeepingProposal}
    where ${eq(housekeepingProposal.ownerId, ownerId)} and ${livePendingSql}
  )`;
}

/**
 * What became of one garment of a proposal the owner decided, or that
 * expired: its item's decision (a merged pair `done`), or the proposal's
 * own word for those it left undecided.
 */
export type ItemOutcome = ItemDecision | 'dismissed' | 'expired';

/** A decided or expired proposal as the agent's feedback tells it (get_suggestion_feedback's `housekeeping`). */
export interface HousekeepingFeedback {
  proposalId: number;
  action: HousekeepingAction;
  status: Exclude<ProposalReading, 'pending'>;
  /** The owner's word on a dismissal; null without one. */
  dismissReason: string | null;
  items: {
    garmentId: number;
    name: string | null;
    intoGarmentId: number | null;
    outcome: ItemOutcome;
  }[];
  /** When it was decided, or when it expired. */
  at: string;
}

/** When a proposal left pending: its decision, or its expiry. */
const settledAtSql = sql`coalesce(${housekeepingProposal.decidedAt}, ${housekeepingProposal.createdAt} + make_interval(days => ${PROPOSAL_EXPIRY_DAYS}::int))`;

/**
 * The owner's proposals decided or expired after `since` (any time when
 * null), oldest first, each garment with its outcome (#1384): a scalar of
 * readSuggestionFeedback's one statement (src/web/wishlist/feedback.ts),
 * whose cursor and margin it shares. A garment deleted since has left its
 * proposal (its item cascaded); a merge's pairs merged come from its
 * outcome, in their place.
 */
export function housekeepingFeedbackSql(
  ownerId: number,
  since: SQL,
): SQL<HousekeepingFeedback[]> {
  return sql<HousekeepingFeedback[]>`(
    select coalesce(json_agg(json_build_object(
      'proposalId', ${housekeepingProposal.id},
      'action', ${housekeepingProposal.action},
      'status', ${readingSql},
      'dismissReason', ${housekeepingProposal.dismissReason},
      'items', (
        select coalesce(json_agg(told.item order by told.position), '[]')
        from (
          select ${housekeepingProposalItem.position} as position, json_build_object(
            'garmentId', ${garment.id},
            'name', ${garment.name},
            'intoGarmentId', ${housekeepingProposalItem.intoGarmentId},
            'outcome', coalesce(${housekeepingProposalItem.decision}, case ${housekeepingProposal.status}
              when 'dismissed' then 'dismissed'
              else 'expired'
            end)
          ) as item
          from ${housekeepingProposalItem}
          inner join ${garment} on ${eq(garment.id, housekeepingProposalItem.garmentId)}
          where ${eq(housekeepingProposalItem.proposalId, housekeepingProposal.id)}
          union all
          select (pair->>'position')::int, json_build_object(
            'garmentId', (pair->>'garmentId')::int,
            'name', pair->>'name',
            'intoGarmentId', (pair->>'intoGarmentId')::int,
            'outcome', 'done'
          )
          from jsonb_array_elements(coalesce(${housekeepingProposal.outcome}->'merged', '[]'::jsonb)) pair
        ) told
      ),
      'at', ${settledAtSql}
    ) order by ${settledAtSql}, ${housekeepingProposal.id}), '[]')
    from ${housekeepingProposal}
    where ${eq(housekeepingProposal.ownerId, ownerId)}
      and (${housekeepingProposal.status} <> 'pending' or ${expiredSql})
      and (${since} is null or ${settledAtSql} > ${since})
  )`;
}

/** A garment named in a proposal the propose checks refused it for. */
export interface NamedGarment {
  id: number;
  name: string | null;
}

/** What a new proposal is judged against, read in one statement under the owner lock. */
export interface ProposeChecks {
  /**
   * The ids named that are the owner's garments, with what the merge rule
   * reads (mergeRefusal: the owner's own notes, an owner-only path).
   */
  garments: (NamedGarment & {
    status: GarmentStatus;
    category: string;
    notes: string | null;
    /** A wishlist item's replaced garment's status, null without one (a bought's `archiveReplaced`). */
    replacesStatus: GarmentStatus | null;
  })[];
  /** The owner's proposals still waiting on them. */
  pending: number;
  /** Of the ids named, those in one of them, on either side of a merge pair. */
  inPending: NamedGarment[];
  /**
   * Of the ids named, those the owner said no to in the last
   * REPROPOSE_BLOCK_DAYS: in a proposal they dismissed, or unticked on one
   * they confirmed.
   */
  refused: NamedGarment[];
}

/**
 * The ids' garments named by the items `itemWhere` keeps (an alias-free
 * subquery over the item table): as the item's garment, or with
 * `intoToo` as a merge's kept garment too.
 */
function namedIn(
  ids: readonly number[],
  itemWhere: SQL,
  intoToo = false,
): SQL<NamedGarment[]> {
  const names = intoToo
    ? sql`${garment.id} in (${housekeepingProposalItem.garmentId}, ${housekeepingProposalItem.intoGarmentId})`
    : sql`${housekeepingProposalItem.garmentId} = ${garment.id}`;
  return sql<NamedGarment[]>`(
    select coalesce(json_agg(json_build_object('id', ${garment.id}, 'name', ${garment.name}) order by ${garment.id}), '[]')
    from ${garment}
    where ${garment.id} = any(${sql.param([...ids])}::int[])
      and exists (
        select 1 from ${housekeepingProposalItem}
        inner join ${housekeepingProposal} on ${eq(housekeepingProposal.id, housekeepingProposalItem.proposalId)}
        where ${names} and ${itemWhere}
      )
  )`;
}

export async function proposeChecks(
  tx: Queryable,
  ownerId: number,
  ids: readonly number[],
): Promise<ProposeChecks> {
  const owner = eq(housekeepingProposal.ownerId, ownerId);
  const blockStart = sql`now() - make_interval(days => ${REPROPOSE_BLOCK_DAYS}::int)`;
  return selectScalars(tx, {
    garments: sql<ProposeChecks['garments']>`(
      select coalesce(json_agg(json_build_object('id', ${garment.id}, 'name', ${garment.name}, 'status', ${garment.status}, 'category', ${garment.category}, 'notes', ${privateColumns('OWN').notes}, 'replacesStatus', (
        select replaced.status from ${garment} replaced
        where replaced.id = ${garment.replacesGarmentId} and replaced.owner_id = ${ownerId}
      )) order by ${garment.id}), '[]')
      from ${garment}
      where ${garment.id} = any(${sql.param([...ids])}::int[]) and ${eq(garment.ownerId, ownerId)}
    )`,
    pending: sql<number>`(
      select count(*)::int from ${housekeepingProposal}
      where ${owner} and ${livePendingSql}
    )`,
    inPending: namedIn(ids, sql`${owner} and ${livePendingSql}`, true),
    refused: namedIn(
      ids,
      sql`${owner} and ${housekeepingProposal.decidedAt} > ${blockStart} and (
        ${housekeepingProposal.status} = 'dismissed'
        or ${housekeepingProposalItem.decision} = 'unticked'
      )`,
    ),
  });
}

/** One item of a new proposal: an archive's garment, a merge's pair, or a bought's wishlist item and its purchase. */
export interface NewItem {
  garmentId: number;
  intoGarmentId: number | null;
  purchase?: ProposedPurchase;
}

/** Inserts a pending proposal and its items, in the agent's order; answers its id. */
export async function insertProposal(
  tx: Queryable,
  proposal: {
    ownerId: number;
    tokenId: number;
    action: HousekeepingAction;
    reason: string;
    items: readonly NewItem[];
  },
): Promise<number> {
  const [row] = await tx
    .insert(housekeepingProposal)
    .values({
      ownerId: proposal.ownerId,
      tokenId: proposal.tokenId,
      action: proposal.action,
      reason: proposal.reason,
    })
    .returning({ id: housekeepingProposal.id });
  await tx.insert(housekeepingProposalItem).values(
    proposal.items.map((item, position) => ({
      proposalId: row.id,
      action: proposal.action,
      position,
      garmentId: item.garmentId,
      intoGarmentId: item.intoGarmentId,
      ...(item.purchase && {
        pricePaid: item.purchase.pricePaid,
        paidCurrency: item.purchase.paidCurrency,
        boughtOn: item.purchase.boughtOn,
        archiveReplaced: item.purchase.archiveReplaced,
      }),
    })),
  );
  return row.id;
}

/** A proposal as its move is judged, held FOR UPDATE until the transaction ends. */
export interface LockedProposal extends ProposalState {
  action: HousekeepingAction;
  tokenId: number | null;
  /** Its items' garments now (a deleted one has left with its item). */
  garmentIds: number[];
  /** A bought's purchase as proposed (its one item's); null on another action, or once its item has gone. */
  purchase: ProposedPurchase | null;
}

/**
 * The owner's proposal `id` locked, its expiry judged by the transaction's
 * `now()`; undefined for an unknown id or another's. Its items are read
 * with it: no writer touches them but this proposal's moves, which wait on
 * this lock (a garment's delete may still take one, which the archive then
 * does not find).
 */
export async function lockProposal(
  tx: Queryable,
  ownerId: number,
  id: number,
): Promise<LockedProposal | undefined> {
  const [row] = await tx
    .select({
      status: housekeepingProposal.status,
      expired: expiredSql,
      action: housekeepingProposal.action,
      tokenId: housekeepingProposal.tokenId,
      garmentIds: sql<number[]>`array(
        select ${housekeepingProposalItem.garmentId} from ${housekeepingProposalItem}
        where ${housekeepingProposalItem.proposalId} = ${housekeepingProposal.id}
        order by ${housekeepingProposalItem.position}
      )`,
      purchase: sql<ProposedPurchase | null>`(
        select ${purchaseJsonSql} from ${housekeepingProposalItem}
        where ${housekeepingProposalItem.proposalId} = ${housekeepingProposal.id}
        order by ${housekeepingProposalItem.position} limit 1
      )`,
    })
    .from(housekeepingProposal)
    .where(
      and(
        eq(housekeepingProposal.id, id),
        eq(housekeepingProposal.ownerId, ownerId),
      ),
    )
    .for('update');
  return row;
}

/**
 * A confirm's write: each item's decision (archived, no longer in the
 * closet, or else unticked) and the proposal confirmed with its outcome,
 * guarded by the status lockProposal judged (a failed guard throws: a
 * writer skipped the lock).
 */
export async function writeConfirm(
  tx: Queryable,
  id: number,
  decided: { archived: readonly number[]; notInCloset: readonly number[] },
  outcome: ProposalOutcome,
): Promise<void> {
  await tx.execute(sql`
    update ${housekeepingProposalItem}
    set decision = case
      when garment_id = any(${sql.param([...decided.archived])}::int[]) then 'done'
      when garment_id = any(${sql.param([...decided.notInCloset])}::int[]) then 'not_in_closet'
      else 'unticked'
    end
    where ${eq(housekeepingProposalItem.proposalId, id)}`);
  await decide(tx, id, { status: 'confirmed', outcome });
}

/**
 * A bought proposal's confirm (#1384 PR C2): its item's decision (bought,
 * or no longer on the wishlist: `not_in_closet`, the item no longer where
 * the proposal found it) and the proposal confirmed, guarded as
 * writeConfirm's.
 */
export async function writeBoughtDecided(
  tx: Queryable,
  id: number,
  decision: Extract<ItemDecision, 'done' | 'not_in_closet'>,
): Promise<void> {
  await tx
    .update(housekeepingProposalItem)
    .set({ decision })
    .where(eq(housekeepingProposalItem.proposalId, id));
  await decide(tx, id, { status: 'confirmed' });
}

/** A dismissal's write, guarded as writeConfirm's. */
export async function writeDismiss(
  tx: Queryable,
  id: number,
  reason: string | null,
): Promise<void> {
  await decide(tx, id, { status: 'dismissed', dismissReason: reason });
}

/**
 * A merge pair as the owner's review finds it before the merge, read
 * without a lock (mergeProposedPair judges it again under the lock): the
 * proposal, its pair at `position` (null once its item has gone: merged,
 * or a garment deleted), and the pair as merged, if it was.
 */
export interface PairLookup {
  action: HousekeepingAction;
  status: ProposalReading;
  pair: {
    garmentId: number;
    intoGarmentId: number;
    decision: ItemDecision | null;
  } | null;
  merged: MergedPair | null;
}

/** The owner's proposal `id` and its pair at `position`, or undefined (unknown, or another's). One statement. */
export async function proposalPair(
  db: Queryable,
  ownerId: number,
  id: number,
  position: number,
): Promise<PairLookup | undefined> {
  const [row] = await db
    .select({
      action: housekeepingProposal.action,
      status: readingSql,
      pair: sql<PairLookup['pair']>`(
        select json_build_object('garmentId', ${housekeepingProposalItem.garmentId}, 'intoGarmentId', ${housekeepingProposalItem.intoGarmentId}, 'decision', ${housekeepingProposalItem.decision})
        from ${housekeepingProposalItem}
        where ${and(
          eq(housekeepingProposalItem.proposalId, housekeepingProposal.id),
          eq(housekeepingProposalItem.position, position),
        )}
      )`,
      merged: sql<MergedPair | null>`(
        select pair from jsonb_array_elements(coalesce(${housekeepingProposal.outcome}->'merged', '[]'::jsonb)) pair
        where (pair->>'position')::int = ${position}
      )`,
    })
    .from(housekeepingProposal)
    .where(
      and(
        eq(housekeepingProposal.id, id),
        eq(housekeepingProposal.ownerId, ownerId),
      ),
    );
  return row;
}

/**
 * Under the proposal's lock (lockProposal): the pair's decision so far,
 * and how many other pairs still wait (none: this one is the last).
 */
export async function pairWaiting(
  tx: Queryable,
  id: number,
  position: number,
): Promise<{ decision: ItemDecision | null; othersWaiting: number }> {
  const { decision, othersWaiting } = await selectScalars(tx, {
    decision: sql<ItemDecision | null>`(
      select ${housekeepingProposalItem.decision} from ${housekeepingProposalItem}
      where ${and(eq(housekeepingProposalItem.proposalId, id), eq(housekeepingProposalItem.position, position))}
    )`,
    othersWaiting: sql<number>`(
      select count(*)::int from ${housekeepingProposalItem}
      where ${eq(housekeepingProposalItem.proposalId, id)}
        and ${housekeepingProposalItem.position} <> ${position}
        and ${housekeepingProposalItem.decision} is null
    )`,
  });
  return { decision, othersWaiting };
}

/** A pair the merge rule refused at the owner's review: its decision, written under the proposal's lock. */
export async function writePairRefused(
  tx: Queryable,
  id: number,
  position: number,
  decision: ItemDecision,
): Promise<void> {
  await tx
    .update(housekeepingProposalItem)
    .set({ decision })
    .where(
      and(
        eq(housekeepingProposalItem.proposalId, id),
        eq(housekeepingProposalItem.position, position),
      ),
    );
}

/**
 * A pair merged, appended to the proposal's outcome under its lock, before
 * the merge's delete of the duplicate cascades its item away.
 */
export async function writePairMerged(
  tx: Queryable,
  id: number,
  pair: MergedPair,
): Promise<void> {
  await tx.execute(sql`
    update ${housekeepingProposal}
    set outcome = jsonb_build_object('merged',
      coalesce(${housekeepingProposal.outcome}->'merged', '[]'::jsonb) || jsonb_build_array(${JSON.stringify(pair)}::jsonb))
    where ${eq(housekeepingProposal.id, id)}`);
}

/** A merge proposal's last pair decided: confirmed, its outcome as the pairs wrote it (guarded as writeConfirm's). */
export async function writeMergesDecided(
  tx: Queryable,
  id: number,
): Promise<void> {
  await decide(tx, id, { status: 'confirmed' });
}

async function decide(
  tx: Queryable,
  id: number,
  patch:
    | { status: 'confirmed'; outcome?: ProposalOutcome }
    | { status: 'dismissed'; dismissReason: string | null },
): Promise<void> {
  const written = await tx
    .update(housekeepingProposal)
    .set({ ...patch, decidedAt: sql`now()` })
    .where(
      and(
        eq(housekeepingProposal.id, id),
        eq(housekeepingProposal.status, 'pending'),
      ),
    )
    .returning({ id: housekeepingProposal.id });
  if (written.length !== 1) {
    throw new Error(`housekeeping proposal ${id} moved without its lock`);
  }
}
