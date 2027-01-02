import {
  and,
  asc,
  desc,
  eq,
  inArray,
  lt,
  or,
  type SQL,
  sql,
} from 'drizzle-orm';
import type { Queryable } from '../../db/client';
import { isDeletedClientId } from '../../db/errors';
import { OWNER_LOCKED, ownerLockSql } from '../../db/owner-lock';
import {
  agentRequest,
  agentRound,
  garment,
  optionGroup,
  outfit,
  personalAccessToken,
  stylingSession,
  trip,
} from '../../db/schema';
import {
  CLAIM_LEASE_MINUTES,
  EARLIER_EXCHANGES_MAX,
  type RequestAnswers,
  type RequestState,
  type RequestStatus,
  type RequestSubject,
} from '../../wardrobe/agent-requests';
import { agentConnectedSql } from '../auth/personal-tokens';
import { viewsWardrobeSql } from '../sharing/access';
import { needBudgetSql } from '../wardrobe/private-fields';
import { type AgentLabel, agentLabelSql, OWNER_READS } from '../write-origin';

/**
 * agent_request's statements (#681 B1; src/web/requests/AGENTS.md). Every
 * write is request-actions.ts' transitionRequest's: the ask's insert and
 * the moves' guarded update, each under the asker's owner lock. Reads are
 * the asker's own; nothing here takes an id of anyone else's.
 */

/** A request as the asker's surfaces read it (the API, the pages of #1286). */
export interface AgentRequestRow {
  id: number;
  clientId: string | null;
  body: string;
  status: RequestStatus;
  /** Null when it has none, or the asker no longer sees it (a share ended, the garment or outfit deleted). */
  subject: RequestSubject | null;
  /** What the pages name and link the subject by, with `subject`; never in a resource. */
  subjectView: SubjectView | null;
  /** The owner of a garment subject's wardrobe (the asker's, or a sharer's); null for any other. */
  subjectOwnerId: number | null;
  /** The session's question it answers (#1396), with the question's words; null for any other. */
  answers: AnsweredQuestion | null;
  /** The answered request it replies to; null for any other. */
  followsId: number | null;
  /** The token holding the claim, as its owner reads it; null once the token is gone. */
  claimedBy: AgentLabel | null;
  claimedByTokenId: number | null;
  claimedAt: Date | null;
  answer: string | null;
  answeredBy: AgentLabel | null;
  answeredAt: Date | null;
  answerSeenAt: Date | null;
  withdrawnAt: Date | null;
  createdAt: Date;
}

/**
 * A request's subject as the asker sees it now: the stored one only while
 * it is seen. The API resource's (a fresh read, #1285); the feed sends the
 * stored reference instead (agentRequestsByIds).
 */
const subjectSql = sql<RequestSubject | null>`case
  when ${garment.id} is not null then json_build_object('kind', 'garment', 'id', ${garment.id})
  when ${agentRequest.tripId} is not null then json_build_object('kind', 'trip', 'id', ${agentRequest.tripId})
  when ${agentRequest.optionGroupId} is not null then json_build_object('kind', 'need', 'id', ${agentRequest.optionGroupId})
  when ${agentRequest.sessionId} is not null then json_build_object('kind', 'session', 'id', ${agentRequest.sessionId})
  when ${outfit.id} is not null then json_build_object('kind', 'outfit', 'id', ${outfit.id})
end`;

/** A round's question a request answers, as stored, and its words (the agent's, never edited). */
export interface AnsweredQuestion extends RequestAnswers {
  text: string;
}

/**
 * The question a request answers. Its session is the subject, so it is seen
 * while the subject is; the round is always there (a key with no ON DELETE
 * action) and holds the position (the ask's statement checked it).
 */
const answersSql = sql<AnsweredQuestion | null>`case
  when ${agentRequest.answersRoundId} is not null then json_build_object(
    'roundId', ${agentRequest.answersRoundId},
    'question', ${agentRequest.answersQuestion},
    'text', (select ${agentRound.questions}[${agentRequest.answersQuestion}] from ${agentRound} where ${agentRound.id} = ${agentRequest.answersRoundId})
  )
end`;

/**
 * A seen subject as the requests pages link it (#1286): its name (a
 * garment's or an outfit's may be null: the page words it), and a garment's
 * wardrobe, so a shared one links with `?ownerId=`.
 */
export interface SubjectView {
  name: string | null;
  category: string | null;
  /** A shared garment's wardrobe; null for the asker's own and for any other subject. */
  ownerId: number | null;
}

/** `ownerId`: the asker, whose own garment links without `?ownerId=`. */
const subjectViewSql = (ownerId: number) => sql<SubjectView | null>`case
  when ${garment.id} is not null then json_build_object('name', ${garment.name}, 'category', ${garment.category}, 'ownerId', nullif(${garment.ownerId}, ${ownerId}::int))
  when ${agentRequest.tripId} is not null then json_build_object('name', (select ${trip.name} from ${trip} where ${trip.id} = ${agentRequest.tripId}), 'category', null, 'ownerId', null)
  when ${agentRequest.optionGroupId} is not null then json_build_object('name', (select ${optionGroup.name} from ${optionGroup} where ${optionGroup.id} = ${agentRequest.optionGroupId}), 'category', null, 'ownerId', null)
  when ${agentRequest.sessionId} is not null then json_build_object('name', (select ${stylingSession.title} from ${stylingSession} where ${stylingSession.id} = ${agentRequest.sessionId}), 'category', null, 'ownerId', null)
  when ${outfit.id} is not null then json_build_object('name', ${outfit.name}, 'category', null, 'ownerId', null)
end`;

const rowOf = (ownerId: number) => ({
  id: agentRequest.id,
  clientId: agentRequest.clientId,
  body: agentRequest.body,
  status: agentRequest.status,
  subject: subjectSql,
  subjectView: subjectViewSql(ownerId),
  subjectOwnerId: garment.ownerId,
  answers: answersSql,
  followsId: agentRequest.followsId,
  claimedBy: agentLabelSql(agentRequest.claimedByTokenId, OWNER_READS),
  claimedByTokenId: agentRequest.claimedByTokenId,
  claimedAt: agentRequest.claimedAt,
  answer: agentRequest.answer,
  answeredBy: agentLabelSql(agentRequest.answeredByTokenId, OWNER_READS),
  answeredAt: agentRequest.answeredAt,
  answerSeenAt: agentRequest.answerSeenAt,
  withdrawnAt: agentRequest.withdrawnAt,
  createdAt: agentRequest.createdAt,
});

/** One exchange before a follow-up: what was asked and what was answered. */
export interface EarlierExchange {
  id: number;
  body: string;
  answer: string;
}

const prior = sql.identifier('prior');
const chain = sql.identifier('chain');

/**
 * The exchanges ending at the request `followsId` names, oldest first, at
 * most EARLIER_EXCHANGES_MAX back along `follows_id`, as a scalar subquery.
 * Only the asker's: each step asks the owner again. Raw columns of the
 * aliases; a `followsId` that is the outer row's column needs the query
 * reading it to be joined (src/db/AGENTS.md).
 */
const earlierSql = (ownerId: number, followsId: SQL) => sql<EarlierExchange[]>`(
  with recursive ${chain} as (
    select ${prior}.id, ${prior}.body, ${prior}.answer, ${prior}.follows_id, 1 as step
    from ${agentRequest} as ${prior}
    where ${prior}.id = ${followsId} and ${prior}.owner_id = ${ownerId}::int
    union all
    select ${prior}.id, ${prior}.body, ${prior}.answer, ${prior}.follows_id, ${chain}.step + 1
    from ${chain}
    join ${agentRequest} as ${prior} on ${prior}.id = ${chain}.follows_id and ${prior}.owner_id = ${ownerId}::int
    where ${chain}.step < ${EARLIER_EXCHANGES_MAX}::int
  )
  select coalesce(json_agg(json_build_object('id', id, 'body', body, 'answer', answer) order by step desc), '[]')
  from ${chain}
)`;

/**
 * The asker's requests matching `where`, a garment or outfit subject (the
 * soft references) joined only while they still see it. Joined, so every column keeps its table
 * (src/db/AGENTS.md).
 */
function readRequests<Columns extends Record<string, SQL>>(
  db: Queryable,
  ownerId: number,
  where: SQL | undefined,
  columns: Columns,
) {
  return db
    .select({ ...rowOf(ownerId), ...columns })
    .from(agentRequest)
    .leftJoin(
      garment,
      and(
        eq(garment.id, agentRequest.garmentId),
        viewsWardrobeSql(garment.ownerId, ownerId),
      ),
    )
    .leftJoin(
      outfit,
      and(eq(outfit.id, agentRequest.outfitId), eq(outfit.ownerId, ownerId)),
    )
    .where(and(eq(agentRequest.ownerId, ownerId), where));
}

/** One of the asker's requests; undefined for an unknown id or anyone else's. */
export async function requestOf(
  db: Queryable,
  ownerId: number,
  id: number,
): Promise<AgentRequestRow | undefined> {
  const [row] = await readRequests(db, ownerId, eq(agentRequest.id, id), {});
  return row;
}

/**
 * The requests an agent token may claim or has claimed, oldest first: the
 * open ones, those this token holds, and those whose lease ran out or
 * whose token is gone (the machine's "free" claims, lockRequestState).
 * The agent's list_agent_requests (#1287), so each with what it follows.
 */
export function claimableRequests(
  db: Queryable,
  ownerId: number,
  tokenId: number,
  limit: number,
): Promise<(AgentRequestRow & { earlier: EarlierExchange[] })[]> {
  return readRequests(
    db,
    ownerId,
    or(
      eq(agentRequest.status, 'open'),
      and(
        eq(agentRequest.status, 'claimed'),
        or(
          eq(agentRequest.claimedByTokenId, tokenId),
          sql`not ${leaseRunsSql}`,
          claimTokenRevokedSql,
        ),
      ),
    ),
    { earlier: earlierSql(ownerId, sql`${agentRequest.followsId}`) },
  )
    .orderBy(asc(agentRequest.id))
    .limit(limit);
}

/** The asker's reply to a request, as its page links it. */
export interface Reply {
  id: number;
  body: string;
}

const followUp = sql.identifier('follow_up');

/**
 * A request's page's thread, both scalar subqueries for one statement: what
 * request `id` follows, and the asker's newest reply to it. A withdrawn
 * reply was never read, so it is none: the page offers the field again.
 */
export function requestThreadSql(ownerId: number, id: number) {
  return {
    earlier: earlierSql(
      ownerId,
      sql`(select ${followUp}.follows_id from ${agentRequest} as ${followUp} where ${followUp}.id = ${id}::int and ${followUp}.owner_id = ${ownerId}::int)`,
    ),
    reply: sql<Reply | null>`(
      select json_build_object('id', ${followUp}.id, 'body', ${followUp}.body)
      from ${agentRequest} as ${followUp}
      where ${followUp}.follows_id = ${id}::int and ${followUp}.owner_id = ${ownerId}::int
        and ${followUp}.status <> 'withdrawn'
      order by ${followUp}.id desc limit 1
    )`,
  };
}

/** The asker's needs `ids` (a request's subject), as the agent reads one. */
export function needsOf(db: Queryable, ownerId: number, ids: number[]) {
  return db
    .select({
      id: optionGroup.id,
      name: optionGroup.name,
      // The asker's own need, so its piece's budget too (#1535).
      budget: needBudgetSql('OWN'),
      note: optionGroup.note,
    })
    .from(optionGroup)
    .where(and(eq(optionGroup.ownerId, ownerId), inArray(optionGroup.id, ids)));
}

/**
 * A page of the asker's requests, newest first (keyset on the id, one row
 * more than `limit` to say there is a next).
 */
export function requestPage(
  db: Queryable,
  ownerId: number,
  page: { before: number | undefined; limit: number },
): Promise<AgentRequestRow[]> {
  return readRequests(
    db,
    ownerId,
    page.before === undefined ? undefined : lt(agentRequest.id, page.before),
    {},
  )
    .orderBy(desc(agentRequest.id))
    .limit(page.limit + 1);
}

/**
 * The changes feed's rows (src/web/sync/feed.ts): as stored, one statement
 * for any owners. The feed is a replica: the subject is the stored
 * reference (garment_id included), never judged against the live share,
 * which moves no request's revision; the client resolves it against the
 * garments it holds and drops a wardrobe's on `revokedWardrobes`.
 */
export function agentRequestsByIds(db: Queryable, ids: readonly number[]) {
  return db
    .select({
      id: agentRequest.id,
      body: agentRequest.body,
      status: agentRequest.status,
      garmentId: agentRequest.garmentId,
      tripId: agentRequest.tripId,
      optionGroupId: agentRequest.optionGroupId,
      sessionId: agentRequest.sessionId,
      outfitId: agentRequest.outfitId,
      answersRoundId: agentRequest.answersRoundId,
      answersQuestion: agentRequest.answersQuestion,
      followsId: agentRequest.followsId,
      claimedAt: agentRequest.claimedAt,
      answer: agentRequest.answer,
      answeredAt: agentRequest.answeredAt,
      answerSeenAt: agentRequest.answerSeenAt,
      withdrawnAt: agentRequest.withdrawnAt,
      createdAt: agentRequest.createdAt,
    })
    .from(agentRequest)
    .where(inArray(agentRequest.id, [...ids]));
}
export type SyncedAgentRequestRow = Awaited<
  ReturnType<typeof agentRequestsByIds>
>[number];

/** What the asker asks (the ask's insert). */
export interface NewRequest {
  body: string;
  subject: RequestSubject | null;
  /** The subject session's round question it answers (#1396); absent for any other ask. */
  answers?: RequestAnswers | null;
  /** The answered request it replies to: then it takes that one's subject, and sends none. */
  followsId?: number | null;
  clientId: string | null;
}

/** Whether `ownerId` may name `subject` now: a garment they see, their own trip, need, styling session or outfit. */
function subjectSeenSql(ownerId: number, subject: RequestSubject | null): SQL {
  if (subject === null) return sql`true`;
  switch (subject.kind) {
    case 'garment':
      return sql`exists (select from ${garment} where ${and(
        eq(garment.id, subject.id),
        viewsWardrobeSql(garment.ownerId, ownerId),
      )})`;
    case 'trip':
      return sql`exists (select from ${trip} where ${and(
        eq(trip.id, subject.id),
        eq(trip.ownerId, ownerId),
      )})`;
    case 'need':
      return sql`exists (select from ${optionGroup} where ${and(
        eq(optionGroup.id, subject.id),
        eq(optionGroup.ownerId, ownerId),
      )})`;
    case 'session':
      return sql`exists (select from ${stylingSession} where ${and(
        eq(stylingSession.id, subject.id),
        eq(stylingSession.ownerId, ownerId),
      )})`;
    case 'outfit':
      return sql`exists (select from ${outfit} where ${and(
        eq(outfit.id, subject.id),
        eq(outfit.ownerId, ownerId),
      )})`;
  }
}

/**
 * Whether `answers` names a question of `sessionId`'s round: the round the
 * session's (the composite key would refuse another with a 500, so the
 * statement judges it first) and the position within its questions, which
 * no constraint can hold. The subject's own check (subjectSeenSql) says
 * the session is the asker's.
 */
function questionAskedSql(
  sessionId: number | null,
  answers: RequestAnswers | null,
): SQL {
  if (answers === null) return sql`true`;
  if (sessionId === null) return sql`false`;
  return sql`exists (select from ${agentRound} where ${and(
    eq(agentRound.id, answers.roundId),
    eq(agentRound.sessionId, sessionId),
  )} and coalesce(cardinality(${agentRound.questions}), 0) >= ${answers.question}::int)`;
}

const idOf = (subject: RequestSubject | null, kind: RequestSubject['kind']) =>
  subject?.kind === kind ? subject.id : null;

/**
 * The ask (createOnce's contract, src/db/create-once.ts, written out: its
 * `find` must also run when the subject is no longer seen): one statement, the owner lock folded in,
 * inserting only while the asker sees the subject, and saying which. With
 * a client id (the outbox's replay, the API's retry) a request of that id
 * already stored is the answer, `created: false` and its status now, whatever this one says;
 * the constraint arbitrates, never a read first. 'unseen': the subject is
 * not the asker's to name (or the account is gone). 'unasked': the subject
 * is seen, but `answers` names no question of its round. 'gone': the id of a
 * request deleted since (none today: only the account's cascade deletes,
 * which writes no tombstone).
 *
 * A follow-up (`followsId`) takes the followed request's subject as stored,
 * never its `answers_*`; reads judge whether it is still seen. The followed
 * row is locked after the owner, so it is read as it is now (a trip deleted
 * while this waited has set its column null). 'unfollowed': not the asker's
 * request; 'unanswered': theirs, but not answered. Replying means the answer
 * was read: an inserted follow-up (never a replay) also stamps the followed
 * request's `answer_seen_at`, the machine's `seen` edge.
 */
export async function insertRequest(
  db: Queryable,
  ownerId: number,
  ask: NewRequest,
): Promise<
  | { id: number; status: RequestStatus; created: boolean }
  | 'unseen'
  | 'unasked'
  | 'unfollowed'
  | 'unanswered'
  | 'gone'
> {
  const sessionId = idOf(ask.subject, 'session');
  const answers = ask.answers ?? null;
  const followsId = ask.followsId ?? null;
  let written: {
    seen: boolean;
    asked: boolean;
    followed: RequestStatus | null;
    id: number | null;
  };
  try {
    const { rows } = await db.execute<{
      seen: boolean;
      asked: boolean;
      followed: RequestStatus | null;
      id: number | null;
    }>(
      sql`
        with ${ownerLockSql(db, ownerId)},
        followed as (
          select ${agentRequest.status}, ${agentRequest.garmentId}, ${agentRequest.tripId},
            ${agentRequest.optionGroupId}, ${agentRequest.sessionId}, ${agentRequest.outfitId}
          from ${agentRequest}
          where ${OWNER_LOCKED} and ${agentRequest.id} = ${followsId}::int
            and ${agentRequest.ownerId} = ${ownerId}::int
          for no key update
        ),
        seen as (
          select ${OWNER_LOCKED} and ${subjectSeenSql(ownerId, ask.subject)} as ok,
            ${questionAskedSql(sessionId, answers)} as asked
        ),
        inserted as (
          insert into ${agentRequest}
            (owner_id, body, garment_id, trip_id, option_group_id, session_id,
             outfit_id, answers_round_id, answers_question, follows_id, client_id)
          select ${ownerId}::int, ${ask.body}::text,
            coalesce(followed.garment_id, ${idOf(ask.subject, 'garment')}::int),
            coalesce(followed.trip_id, ${idOf(ask.subject, 'trip')}::int),
            coalesce(followed.option_group_id, ${idOf(ask.subject, 'need')}::int),
            coalesce(followed.session_id, ${sessionId}::int),
            coalesce(followed.outfit_id, ${idOf(ask.subject, 'outfit')}::int),
            ${answers && answers.roundId}::int, ${answers && answers.question}::smallint,
            ${followsId}::int, ${ask.clientId}::uuid
          from seen left join followed on true
          where seen.ok and seen.asked
            and (${followsId}::int is null or followed.status = 'answered')
          on conflict (owner_id, client_id) do nothing
          returning id
        ),
        replied as (
          update ${agentRequest} set answer_seen_at = now()
          where ${agentRequest.id} = ${followsId}::int
            and ${agentRequest.ownerId} = ${ownerId}::int
            and ${agentRequest.answerSeenAt} is null
            and exists (select from inserted)
        )
        select (select ok from seen) as seen, (select asked from seen) as asked,
          (select status from followed) as followed, (select id from inserted) as id`,
    );
    written = rows[0];
  } catch (error) {
    if (isDeletedClientId(error)) return 'gone';
    throw error;
  }
  if (written.id !== null) {
    return { id: written.id, status: 'open', created: true };
  }
  // A replay finds its first request even once the subject is unseen: the
  // id names the ask, not what it is about.
  const first = await requestOfClientId(db, ownerId, ask.clientId);
  if (first) return { ...first, created: false };
  if (!written.seen) return 'unseen';
  if (!written.asked) return 'unasked';
  if (followsId !== null && written.followed !== 'answered') {
    return written.followed === null ? 'unfollowed' : 'unanswered';
  }
  // Nothing refused it, yet nothing inserted and nothing found: the conflicting row went.
  return 'gone';
}

/** The asker's request created with `clientId`, if any (an ask's replay). */
async function requestOfClientId(
  db: Queryable,
  ownerId: number,
  clientId: string | null,
): Promise<{ id: number; status: RequestStatus } | undefined> {
  if (clientId === null) return undefined;
  const [first] = await db
    .select({ id: agentRequest.id, status: agentRequest.status })
    .from(agentRequest)
    .where(
      and(
        eq(agentRequest.ownerId, ownerId),
        eq(agentRequest.clientId, clientId),
      ),
    );
  return first;
}

/** The claim's token is revoked: its claim is free (src/wardrobe/agent-requests.ts). */
const claimTokenRevokedSql = sql`exists (select 1 from ${personalAccessToken} where ${personalAccessToken.id} = ${agentRequest.claimedByTokenId} and ${personalAccessToken.revokedAt} is not null)`;

/** The claim's lease runs, judged by the statement's `now()`, as the move's update stamps it. */
const leaseRunsSql = sql`coalesce(${agentRequest.claimedAt} > now() - make_interval(mins => ${CLAIM_LEASE_MINUTES}::int), false)`;

/**
 * The request as the machine reads it, row-locked inside the caller's
 * ownerTransaction (the owner first, then the row: src/db/AGENTS.md).
 * The lease is judged by the transaction's `now()`, the clock the move's
 * update stamps with. Undefined for an unknown id or anyone else's.
 */
export async function lockRequestState(
  tx: Queryable,
  ownerId: number,
  id: number,
): Promise<RequestState | undefined> {
  const [row] = await tx
    .select({
      status: agentRequest.status,
      claimedByTokenId: agentRequest.claimedByTokenId,
      claimTokenRevoked: sql<boolean>`${claimTokenRevokedSql}`,
      leaseRuns: sql<boolean>`${leaseRunsSql}`,
      answerSeen: sql<boolean>`${agentRequest.answerSeenAt} is not null`,
    })
    .from(agentRequest)
    .where(and(eq(agentRequest.id, id), eq(agentRequest.ownerId, ownerId)))
    .for('update');
  return row;
}

/** The columns a move writes beside its status, by event (transitionRequest's patch). */
export type RequestPatch =
  | { kind: 'claim'; tokenId: number }
  /** `stampsClaim`: answered from open or a free claim, so the answerer claims it too. */
  | { kind: 'answer'; tokenId: number; answer: string; stampsClaim: boolean }
  | { kind: 'withdraw' }
  | { kind: 'seen' };

function patchColumns(patch: RequestPatch) {
  const now = sql`now()`;
  switch (patch.kind) {
    case 'claim':
      return { claimedByTokenId: patch.tokenId, claimedAt: now };
    case 'answer':
      return {
        ...(patch.stampsClaim && {
          claimedByTokenId: patch.tokenId,
          claimedAt: now,
        }),
        answer: patch.answer,
        answeredByTokenId: patch.tokenId,
        answeredAt: now,
      };
    case 'withdraw':
      return { withdrawnAt: now };
    case 'seen':
      return { answerSeenAt: now };
  }
}

/**
 * A move's one write, guarded by the status the machine judged (`from`):
 * under the owner lock nothing else moves the row, so a guard that fails
 * is a writer that skipped the lock, thrown rather than answered.
 */
export async function writeMove(
  tx: Queryable,
  ownerId: number,
  id: number,
  move: { from: RequestStatus; to: RequestStatus },
  patch: RequestPatch,
): Promise<void> {
  const written = await tx
    .update(agentRequest)
    .set({ status: move.to, ...patchColumns(patch) })
    .where(
      and(
        eq(agentRequest.id, id),
        eq(agentRequest.ownerId, ownerId),
        eq(agentRequest.status, move.from),
      ),
    )
    .returning({ id: agentRequest.id });
  if (written.length !== 1) {
    throw new Error(
      `agent_request ${id} left ${move.from} under its owner's lock: a writer without the lock`,
    );
  }
}

/** A request as Today's card shows it (#1286, plan section 3.6). */
export interface TodayRequest {
  id: number;
  body: string;
  status: RequestStatus;
}

/**
 * Today's card: the newest few still to show, how many there are, whether
 * any of them (shown or not) waits for an agent, and whether one is connected.
 */
export interface TodayRequests {
  shown: TodayRequest[];
  count: number;
  /** Any open or claimed request, beyond the shown few too: the no-agent line's. */
  waiting: boolean;
  connected: boolean;
}

/** How many requests Today's card lists before "N more". */
export const TODAY_REQUESTS = 3;

const card = sql.identifier('card');

/**
 * The asker's requests Today shows (open, claimed, answered but not seen
 * yet: a withdrawn or seen one leaves Today), newest first, as a scalar
 * subquery for Today's one statement (todayFor's `requests`), with the
 * count behind "N more", whether any waits for an agent and whether any
 * agent token is in force (the no-agent line's two).
 */
export function todayRequestsSql(ownerId: number): SQL<TodayRequests> {
  const showing = sql`${card}.owner_id = ${ownerId}::int and (${card}.status in ('open', 'claimed') or (${card}.status = 'answered' and ${card}.answer_seen_at is null))`;
  return sql<TodayRequests>`json_build_object(
    'shown', coalesce((
      select json_agg(json_build_object(
        'id', ${card}.id,
        'body', ${card}.body,
        'status', ${card}.status
      ) order by ${card}.id desc)
      from (
        select ${card}.id, ${card}.body, ${card}.status
        from ${agentRequest} as ${card} where ${showing}
        order by ${card}.id desc limit ${TODAY_REQUESTS}
      ) as ${card}
    ), '[]'::json),
    'count', (select count(*)::int from ${agentRequest} as ${card} where ${showing}),
    'waiting', exists (select from ${agentRequest} as ${card} where ${card}.owner_id = ${ownerId}::int and ${card}.status in ('open', 'claimed')),
    'connected', ${agentConnectedSql(ownerId)}
  )`;
}

/** A request answering a session's question, as the session page shows it under the question. */
export interface QuestionAnswer {
  id: number;
  roundId: number;
  question: number;
  body: string;
  status: RequestStatus;
  answer: string | null;
}

/**
 * The asker's answers to `sessionId`'s questions (#1396), oldest first, a
 * withdrawn one left out (its question takes an answer again), as a scalar
 * subquery for the session page's one statement (readInbox). Every
 * round's: the page places each under its question. The asker's alone, as every
 * request: a grantee's read never asks for it. "N questions for you" (the
 * inbox's card, Today's row) counts by the same rule (openQuestionsSql,
 * src/web/wishlist/sessions.ts): change both.
 */
export function sessionAnswersSql(
  ownerId: number,
  sessionId: number,
): SQL<QuestionAnswer[]> {
  return sql<QuestionAnswer[]>`(
    select coalesce(json_agg(json_build_object(
      'id', ${agentRequest.id},
      'roundId', ${agentRequest.answersRoundId},
      'question', ${agentRequest.answersQuestion},
      'body', ${agentRequest.body},
      'status', ${agentRequest.status},
      'answer', ${agentRequest.answer}
    ) order by ${agentRequest.id}), '[]')
    from ${agentRequest}
    where ${agentRequest.ownerId} = ${ownerId}::int
      and ${agentRequest.sessionId} = ${sessionId}::int
      and ${agentRequest.answersRoundId} is not null
      and ${agentRequest.status} <> 'withdrawn'
  )`;
}
