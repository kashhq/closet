import { and, eq, isNotNull, ne, type SQL, sql } from 'drizzle-orm';
import type { Queryable } from '../../db/client';
import {
  garment,
  garmentWear,
  optionGroup,
  outfit,
  outfitSlot,
  personalAccessToken,
} from '../../db/schema';
import type { LookReaction } from '../../wardrobe/look-reaction';
import type { GarmentStatus } from '../../wardrobe/status';
import type {
  DismissReason,
  OutfitDismissReason,
} from '../../wardrobe/suggestions';
import { OWNER_LOCK_TIMEOUT_MS } from '../../db/owner-lock';
import { privateColumns } from '../wardrobe/private-fields';
import {
  type HousekeepingFeedback,
  housekeepingFeedbackSql,
} from '../housekeeping/queries';
import { ownersWord } from './owners-word';
import { needSettledBySql } from './queries';

/**
 * What the owner decided about the agent's work since the agent last
 * asked (#337, get_suggestion_feedback; doc section 6): the agent's way to
 * learn, since closet stores no taste model. Read from the rows the
 * decisions left, never a log of its own:
 * - a need's decision at `option_group.decided_at` (chosen, bought, set
 *   aside with its reason and the owner's note);
 * - a pick set aside at `garment.dismissed_at` (Not for me with a reason,
 *   chose another, returned);
 * - a purchase at `garment.bought_at` (setGarmentStatus' buy), with the
 *   price paid: a pick, or "a different one" that settled a need;
 * - an outfit's reaction at `outfit.reacted_at` (Love, Not for me, Undo);
 * - never a withdrawal (#1358), the agent's own act, nor a session's Set
 *   aside (#1359), "not this batch": neither is the owner's word
 *   (ownersWord); the agent reads a session's verdict from list_sessions;
 * - every bought suggestion's wears, whatever the cursor: the signal
 *   that grows;
 * - and a housekeeping proposal decided or expired (#1384,
 *   housekeepingFeedbackSql): confirmed with each garment archived, kept
 *   or gone from the closet, or dismissed with the owner's word.
 *
 * **The cursor** is the calling token's `feedback_read_at`: null before
 * its first call, so a new token (the agent's rotated one) hears everything;
 * an OAuth reconnect's grant starts at the cursor of the grant it replaces
 * (mintToken, #1425).
 * A row whose time is null (the plan looks' reactions 0041 migrated, a
 * purchase before 0042) is older than any cursor: it is told on a first
 * call only, or with `all`.
 *
 * **A pure read: the call never moves the cursor.** It answers `until`,
 * its statement's `now()` less FEEDBACK_MARGIN_MS (twice the owner
 * lock's timeout): a decision stamps its transaction's start (`now()`),
 * which may come before this read while it waits on the owner lock and
 * does its work, and commit after it, so only what is older than the
 * margin is surely in this answer. The agent hands `until` back when it
 * ends its round (finish_round, #337 part A2), which moves the cursor to
 * `greatest(cursor, least(until, now()))`: an answer lost on the way is
 * told again, and a decision committed after the read with a time before
 * `until`'s margin is still after the cursor, so it is told next time,
 * never lost. What falls inside the margin is told twice (ids say
 * which). State, not events: an Undo since leaves the row as it was
 * before the decision, so the agent sees it in list_suggestions. One
 * statement.
 *
 * **Scoped to a session** (#1359's PR A2, `sessionId`): every item carries
 * its session (a need's and outfit's own, a pick's and a purchase's its
 * need's, null for a lone legacy suggestion), and a scoped read answers
 * only that session's. The cursor stays the token's, across sessions (the
 * plan's decision 12.4), so a scoped read answers `until: null`: handed to
 * finish_round it could move the cursor past another session's feedback.
 */

interface NeedDecision {
  needId: number;
  sessionId: number | null;
  need: string;
  /** chosen: a pick to buy; bought: settled by a purchase (a pick or a different one); set_aside: not this need. */
  decision: 'chosen' | 'bought' | 'set_aside';
  /** The pick chosen, or the garment bought for it. */
  garment: { id: number; name: string | null; sourceUrl: string | null } | null;
  reason: DismissReason | null;
  ownerNote: string | null;
  at: string;
}

interface PickSetAside {
  garmentId: number;
  sessionId: number | null;
  name: string | null;
  sourceUrl: string | null;
  needId: number | null;
  need: string | null;
  reason: DismissReason | null;
  note: string | null;
  at: string;
}

interface Purchase {
  garmentId: number;
  sessionId: number | null;
  name: string | null;
  sourceUrl: string | null;
  needId: number | null;
  /** Bought for a need, not one of its picks: "Bought a different one". */
  different: boolean;
  /** Null when the owner did not say (#1441: never the listing). */
  pricePaid: string | null;
  paidCurrency: string | null;
  boughtOn: string | null;
  /** Null for a purchase made before closet timed them. */
  at: string | null;
}

interface OutfitReaction {
  outfitId: number;
  sessionId: number | null;
  name: string | null;
  reaction: LookReaction;
  reason: OutfitDismissReason | null;
  ownerNote: string | null;
  garmentIds: number[];
  /** Null for a reaction migrated from a plan look. */
  at: string | null;
}

interface BoughtWears {
  garmentId: number;
  sessionId: number | null;
  name: string | null;
  status: GarmentStatus;
  boughtOn: string | null;
  wears: number;
  lastWorn: string | null;
}

/** A type, not an interface: it is the statement's raw row (execute). */
export type SuggestionFeedback = {
  /** The cursor this call read: null for everything. */
  since: string | null;
  /**
   * This read's time less FEEDBACK_MARGIN_MS: what finish_round takes to
   * move the cursor (part A2). Null for a read scoped to a session.
   */
  until: string | null;
  needs: NeedDecision[];
  picksSetAside: PickSetAside[];
  purchases: Purchase[];
  outfits: OutfitReaction[];
  wears: BoughtWears[];
  /**
   * The agent's housekeeping proposals (#1384) the owner decided, or that
   * expired: each garment's outcome and the owner's word on a dismissal.
   * Of no session, so a read scoped to one answers none.
   */
  housekeeping: HousekeepingFeedback[];
};

/**
 * How far behind its statement's time a read's `until` is: twice the
 * owner lock's timeout, the lock's wait and the work after it (see above).
 */
export const FEEDBACK_MARGIN_MS = 2 * OWNER_LOCK_TIMEOUT_MS;

/** The calling token's cursor. */
const cursor = sql.identifier('cursor');

/** `time` after the cursor; with no cursor (a first call, `all`) any row, a null time included. */
function after(since: SQL, time: SQL): SQL {
  return sql`(${since} is null or ${time} > ${since})`;
}

/** A garment the owner bought for one of the agent's needs: a pick, or the different one that settled it. */
function boughtForAgent(ownerId: number): SQL {
  return and(
    eq(garment.ownerId, ownerId),
    ne(garment.status, 'wishlist'),
    sql`(${isNotNull(garment.suggestedAt)} or ${garment.id} in (
      select ${optionGroup.resolvedGarmentId} from ${optionGroup}
      where ${eq(optionGroup.ownerId, ownerId)}
    ))`,
  )!;
}

/**
 * The need a bought garment was for (over `garment`): the pick's own, else
 * the need it settled (the first, when a merge left it several).
 */
function boughtNeedId(ownerId: number): SQL<number | null> {
  return sql<
    number | null
  >`coalesce(${garment.suggestionGroupId}, ${needSettledBySql(sql`${garment.id}`, ownerId)})`;
}

/** That need's session (over `garment`); null for a lone legacy suggestion. */
function boughtSessionId(ownerId: number): SQL<number | null> {
  return sql<number | null>`(
    select ${optionGroup.sessionId} from ${optionGroup}
    where ${optionGroup.id} = ${boughtNeedId(ownerId)}
  )`;
}

/** A read's session filter on `session`: none for an unscoped read. */
function inSession(session: SQL, sessionId: number | null): SQL | undefined {
  return sessionId === null ? undefined : sql`${session} = ${sessionId}::int`;
}

function needsSql(
  ownerId: number,
  since: SQL,
  sessionId: number | null,
): SQL<NeedDecision[]> {
  return sql<NeedDecision[]>`(
    select coalesce(json_agg(json_build_object(
      'needId', ${optionGroup.id},
      'sessionId', ${optionGroup.sessionId},
      'need', ${optionGroup.name},
      'decision', case
        when ${optionGroup.status} = 'dismissed' then 'set_aside'
        when ${garment.status} = 'wishlist' then 'chosen'
        else 'bought'
      end,
      'garment', case when ${garment.id} is null then null else json_build_object(
        'id', ${garment.id}, 'name', ${garment.name}, 'sourceUrl', ${garment.sourceUrl}
      ) end,
      'reason', ${optionGroup.dismissedReason},
      'ownerNote', ${optionGroup.ownerNote},
      'at', ${optionGroup.decidedAt}
    ) order by ${optionGroup.decidedAt}, ${optionGroup.id}), '[]')
    from ${optionGroup}
    left join ${garment} on ${eq(garment.id, optionGroup.resolvedGarmentId)}
    where ${and(
      eq(optionGroup.ownerId, ownerId),
      ne(optionGroup.status, 'open'),
      ownersWord(optionGroup.dismissedReason),
      after(since, sql`${optionGroup.decidedAt}`),
      inSession(sql`${optionGroup.sessionId}`, sessionId),
    )}
  )`;
}

function picksSetAsideSql(
  ownerId: number,
  since: SQL,
  sessionId: number | null,
): SQL<PickSetAside[]> {
  return sql<PickSetAside[]>`(
    select coalesce(json_agg(json_build_object(
      'garmentId', ${garment.id},
      'sessionId', ${optionGroup.sessionId},
      'name', ${garment.name},
      'sourceUrl', ${garment.sourceUrl},
      'needId', ${optionGroup.id},
      'need', ${optionGroup.name},
      'reason', ${garment.dismissedReason},
      'note', ${garment.dismissedNote},
      'at', ${garment.dismissedAt}
    ) order by ${garment.dismissedAt}, ${garment.id}), '[]')
    from ${garment}
    left join ${optionGroup} on ${eq(optionGroup.id, garment.suggestionGroupId)}
    where ${and(
      eq(garment.ownerId, ownerId),
      isNotNull(garment.suggestedAt),
      isNotNull(garment.dismissedAt),
      ownersWord(garment.dismissedReason),
      after(since, sql`${garment.dismissedAt}`),
      inSession(sql`${optionGroup.sessionId}`, sessionId),
    )}
  )`;
}

function purchasesSql(
  ownerId: number,
  since: SQL,
  sessionId: number | null,
): SQL<Purchase[]> {
  return sql<Purchase[]>`(
    select coalesce(json_agg(json_build_object(
      'garmentId', ${garment.id},
      'sessionId', ${boughtSessionId(ownerId)},
      'name', ${garment.name},
      'sourceUrl', ${garment.sourceUrl},
      'needId', ${boughtNeedId(ownerId)},
      'different', ${garment.suggestedAt} is null,
      'pricePaid', ${privateColumns('OWN').pricePaid}::text,
      'paidCurrency', ${privateColumns('OWN').paidCurrency},
      'boughtOn', ${garment.acquiredOn}::text,
      'at', ${garment.boughtAt}
    ) order by ${garment.boughtAt} nulls first, ${garment.id}), '[]')
    from ${garment}
    where ${and(
      boughtForAgent(ownerId),
      after(since, sql`${garment.boughtAt}`),
      inSession(boughtSessionId(ownerId), sessionId),
    )}
  )`;
}

function outfitsSql(
  ownerId: number,
  since: SQL,
  sessionId: number | null,
): SQL<OutfitReaction[]> {
  return sql<OutfitReaction[]>`(
    select coalesce(json_agg(json_build_object(
      'outfitId', ${outfit.id},
      'sessionId', ${outfit.sessionId},
      'name', ${outfit.name},
      'reaction', ${outfit.reaction},
      'reason', ${outfit.dismissedReason},
      'ownerNote', ${outfit.ownerNote},
      'garmentIds', (
        select coalesce(json_agg(${outfitSlot.garmentId} order by ${outfitSlot.position}), '[]')
        from ${outfitSlot}
        where ${and(eq(outfitSlot.outfitId, outfit.id), isNotNull(outfitSlot.garmentId))}
      ),
      'at', ${outfit.reactedAt}
    ) order by ${outfit.reactedAt} nulls first, ${outfit.id}), '[]')
    from ${outfit}
    where ${and(
      eq(outfit.ownerId, ownerId),
      isNotNull(outfit.proposedAt),
      // Untouched since the agent proposed it: nothing to tell.
      sql`(${outfit.reaction} <> 'proposed' or ${outfit.reactedAt} is not null)`,
      ownersWord(outfit.dismissedReason),
      after(since, sql`${outfit.reactedAt}`),
      inSession(sql`${outfit.sessionId}`, sessionId),
    )}
  )`;
}

function wearsSql(
  ownerId: number,
  sessionId: number | null,
): SQL<BoughtWears[]> {
  return sql<BoughtWears[]>`(
    select coalesce(json_agg(json_build_object(
      'garmentId', ${garment.id},
      'sessionId', ${boughtSessionId(ownerId)},
      'name', ${garment.name},
      'status', ${garment.status},
      'boughtOn', ${garment.acquiredOn}::text,
      'wears', (select count(distinct ${garmentWear.day})::int from ${garmentWear} where ${eq(garmentWear.garmentId, garment.id)}),
      'lastWorn', (select max(${garmentWear.day})::text from ${garmentWear} where ${eq(garmentWear.garmentId, garment.id)})
    ) order by ${garment.id}), '[]')
    from ${garment}
    where ${and(boughtForAgent(ownerId), inSession(boughtSessionId(ownerId), sessionId))}
  )`;
}

/**
 * The owner's decisions since token `tokenId`'s cursor (or all of them),
 * of session `sessionId` (null: every session's), writing nothing. The
 * token is the caller's own (the MCP endpoint authenticated it), so it
 * names its user's rows only; a session not the owner's matches none of
 * them, so it answers empty lists.
 */
export async function readSuggestionFeedback(
  db: Queryable,
  {
    ownerId,
    tokenId,
    all,
    sessionId,
  }: {
    ownerId: number;
    tokenId: number;
    all: boolean;
    sessionId: number | null;
  },
): Promise<SuggestionFeedback> {
  const since = all
    ? sql`null::timestamptz`
    : sql`(select since from ${cursor})`;
  const until =
    sessionId === null
      ? sql`to_json(now() - ${`${FEEDBACK_MARGIN_MS} milliseconds`}::interval) #>> '{}'`
      : sql`null::text`;
  const { rows } = await db.execute<SuggestionFeedback>(sql`
    with ${cursor} as (
      select ${personalAccessToken.feedbackReadAt} as since
      from ${personalAccessToken} where ${eq(personalAccessToken.id, tokenId)}
    )
    select
      -- As JSON, as the lists' times: an ISO string, not the driver's Date.
      to_json(${since}) #>> '{}' as since,
      ${until} as until,
      ${needsSql(ownerId, since, sessionId)} as needs,
      ${picksSetAsideSql(ownerId, since, sessionId)} as "picksSetAside",
      ${purchasesSql(ownerId, since, sessionId)} as purchases,
      ${outfitsSql(ownerId, since, sessionId)} as outfits,
      ${wearsSql(ownerId, sessionId)} as wears,
      ${sessionId === null ? housekeepingFeedbackSql(ownerId, since) : sql`'[]'::json`} as housekeeping`);
  return rows[0];
}

/**
 * The one writer of the cursor (finishRound, #337 part A2): moved to the
 * `until` of the agent's last feedback read, never past now and never
 * back, `greatest(cursor, least(until, now()))`. What the agent was told
 * stays told; what it was not (an answer lost, a decision that committed
 * after its read) is after `until`, told next time.
 */
export async function moveFeedbackCursor(
  tx: Queryable,
  tokenId: number,
  until: string,
): Promise<void> {
  await tx
    .update(personalAccessToken)
    .set({
      feedbackReadAt: sql`greatest(${personalAccessToken.feedbackReadAt}, least(${until}::timestamptz, now()))`,
    })
    .where(eq(personalAccessToken.id, tokenId));
}
