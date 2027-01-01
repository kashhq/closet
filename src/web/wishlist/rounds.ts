import { and, eq, isNotNull, type SQL, sql } from 'drizzle-orm';
import type { Queryable } from '../../db/client';
import {
  agentRound,
  garment,
  optionGroup,
  outfit,
  stylingSession,
} from '../../db/schema';
import { ownerTransaction } from '../auth/queries';
import { type AgentLabel, agentLabelSql, OWNER_READS } from '../write-origin';
import { agentOutfitWaiting } from '../outfits/references';
import { moveFeedbackCursor } from './feedback';
import { OPEN_PICKS } from './inbox';
import { namedSessionSql, openQuestionsSql, type SessionBar } from './sessions';
import type { SessionState } from '../../wardrobe/styling-sessions';

/**
 * The agent's rounds (#337; docs/plans/2026-10-05-muse-suggestions.md section
 * 4 A; per styling session since #1359's PR A2): the agent ends a round of
 * a session's suggestions with finish_round, which stores when (agent_round)
 * and nothing of what: a round is the session's outfits proposed and
 * options suggested in (`since`, `finished_at`], counted on every read, and
 * the questions it asked the owner (#1424: a round may bring questions
 * alone), each counted until an answer stands, so Today's card shrinks as
 * the owner decides and answers and goes at zero, with nothing to dismiss. One writer, finishRound; one read, sessionRoundsSql (Today's
 * statement). A session whose agent never calls finish_round has its round
 * closed for it once it has been quiet a while (quietRounds, then
 * round-end.ts's closeQuietRounds on the minute).
 */

/** The agent's one line about a round. */
export const ROUND_SUMMARY_MAX = 140;

/** What a round brought that still waits on the owner. */
export interface RoundCounts {
  /** Its outfits not decided yet (agentOutfitWaiting). */
  outfits: number;
  /** Its options of needs still open, still wanted (OPEN_PICKS). */
  pieces: number;
  /** Its questions with no answer standing. */
  questions: number;
}

/**
 * Whether a round is a row on Today: something of it still waits on the
 * owner, items or a question without an answer; over a FROM item with
 * the three counts.
 */
function roundWaitsSql(counted: SQL): SQL<boolean> {
  return sql<boolean>`(${counted}.outfits + ${counted}.pieces + ${counted}.questions > 0)`;
}

/**
 * A session with something waiting, as a row of Today's card shows it: its
 * latest round's items, and the questions it asks (openQuestionsSql), an
 * older round's among them.
 */
export interface WaitingSession extends RoundCounts {
  /** Its latest round's id. */
  roundId: number;
  sessionId: number;
  /** The session's title: never changed, so a cached Today never shows a stale one. */
  title: string;
  /** The round's agent: Today is the owner's alone, so its token's name, or "Agent". */
  agent: AgentLabel | null;
  summary: string | null;
}

/** Today's session card: the newest TODAY_SESSIONS rows, and how many sessions wait in all. */
export interface WaitingSessions {
  shown: WaitingSession[];
  count: number;
}

/** How many sessions Today's card lists before "N more" (plan section 7). */
export const TODAY_SESSIONS = 3;

/** `time` inside the round (`since`, `until`]: a null `since` is the beginning. */
function inRound(time: SQL, since: SQL, until: SQL) {
  return sql`(${time} > coalesce(${since}, '-infinity'::timestamptz) and ${time} <= ${until})`;
}

/**
 * The two counts of session `sessionId`'s round over (`since`, `until`], of
 * owner `ownerId` (each an id, or a column of the caller's): its outfits,
 * and the options of its needs. The owner keeps each count on its table's
 * partial index of the agent's rows.
 */
function countsSql(
  ownerId: number | SQL,
  sessionId: number | SQL,
  since: SQL,
  until: SQL,
) {
  return {
    outfits: sql<number>`(select count(*)::int from ${outfit} where ${and(
      eq(outfit.ownerId, ownerId),
      eq(outfit.sessionId, sessionId),
      agentOutfitWaiting(),
      inRound(sql`${outfit.proposedAt}`, since, until),
    )})`,
    pieces: sql<number>`(select count(*)::int from ${garment} where ${and(
      eq(garment.ownerId, ownerId),
      OPEN_PICKS,
      sql`${garment.suggestionGroupId} in (
        select ${optionGroup.id} from ${optionGroup} where ${optionGroup.sessionId} = ${sessionId}
      )`,
      inRound(sql`${garment.suggestedAt}`, since, until),
    )})`,
  };
}

const latest = sql.identifier('latest');
const waiting = sql.identifier('waiting');
const counted = sql.identifier('counted');

/**
 * The owner's styling sessions with something waiting (plan section 7):
 * items of the latest round or a question, as a scalar subquery: Today reads it beside
 * the day in one statement (todayFor's `needs`, src/web/today/today.ts),
 * null when none waits. Each session's latest round counts its session's
 * rows, and its session the unanswered questions (openQuestionsSql), live,
 * so a row shrinks as the owner decides and answers and goes at zero; a
 * newer round takes its
 * session's row, as its push replaces the older's (one of questions alone
 * carries the older's window on, so its items still count: finishRound);
 * newest round first, the first TODAY_SESSIONS of them, and the count
 * behind "N more". A round without a session (an image rolled back past
 * 0079 wrote it) counts nothing.
 */
export function sessionRoundsSql(ownerId: number): SQL<WaitingSessions | null> {
  const counts = countsSql(
    ownerId,
    sql`${latest}.session_id`,
    sql`${latest}.since`,
    sql`${latest}.finished_at`,
  );
  // Deduplicated before counting, so only one round per session is counted.
  return sql<WaitingSessions | null>`(
    select case when count(*) > 0 then json_build_object(
      'shown', json_agg(json_build_object(
        'roundId', ${waiting}.id,
        'sessionId', ${waiting}.session_id,
        'title', ${waiting}.title,
        'agent', ${waiting}.agent,
        'summary', ${waiting}.summary,
        'outfits', ${waiting}.outfits,
        'pieces', ${waiting}.pieces,
        'questions', ${waiting}.questions
      ) order by ${waiting}.finished_at desc, ${waiting}.id desc)
        filter (where ${waiting}.place <= ${TODAY_SESSIONS}),
      'count', count(*)
    ) end
    from (
      select ${counted}.*,
        row_number() over (order by ${counted}.finished_at desc, ${counted}.id desc) as place
      from (
        select ${latest}.id, ${latest}.session_id, ${latest}.summary, ${latest}.finished_at,
          ${stylingSession.title} as title,
          ${agentLabelSql(sql`${latest}.token_id`, OWNER_READS)} as agent,
          ${counts.outfits} as outfits,
          ${counts.pieces} as pieces,
          ${openQuestionsSql(ownerId, sql`${latest}.session_id`)} as questions
        from (
          select distinct on (${agentRound.sessionId}) ${agentRound.id} as id,
            ${agentRound.sessionId} as session_id, ${agentRound.tokenId} as token_id,
            ${agentRound.since} as since, ${agentRound.finishedAt} as finished_at,
            ${agentRound.summary} as summary
          from ${agentRound}
          where ${agentRound.ownerId} = ${ownerId} and ${isNotNull(agentRound.sessionId)}
          order by ${agentRound.sessionId}, ${agentRound.finishedAt} desc, ${agentRound.id} desc
        ) as ${latest}
        join ${stylingSession} on ${stylingSession.id} = ${latest}.session_id
      ) as ${counted}
      where ${roundWaitsSql(sql`${counted}`)}
    ) as ${waiting}
  )`;
}

export type FinishOutcome =
  /** The round stored: what it brought, and its session's title (the push names it). */
  | ({
      ok: true;
      id: number;
      /**
       * Nothing new, and the latest round's very questions (a retry): that
       * round answered, nothing stored, nobody notified again.
       */
      repeated: boolean;
      agent: AgentLabel | null;
      sessionId: number;
      title: string;
    } & RoundCounts)
  /** Nothing new in the session since its last round and no question: no round, so no card and no notification. */
  | { ok: false; reason: 'empty' }
  /** The session is not the owner's: nothing written, the cursor unmoved. */
  | { ok: false; reason: 'no-session' }
  /**
   * Questions alone on a session that may not take them (questionsBar): a
   * past one, or an empty open one past the cap. Nothing written, the
   * cursor unmoved.
   */
  | { ok: false; reason: 'session'; bar: Exclude<SessionBar, 'unknown'> };

/** How a round ends: the agent's own call, or the quiet close's. */
export type RoundEnd =
  /**
   * finish_round: the calling token, its one line, what it asks the owner
   * (at most SESSION_QUESTIONS_MAX), its feedback read's `until`.
   */
  | {
      tokenId: number;
      summary: string | null;
      questions: string[] | null;
      feedbackUntil: string | null;
    }
  /**
   * The quiet close (closeQuietRounds): the newest write's token (null once
   * deleted), no line, no questions, and the cursor left where it is, so
   * the agent hears the feedback again rather than never.
   */
  | {
      tokenId: number | null;
      summary: null;
      questions: null;
      feedbackUntil: null;
    };

/**
 * The one writer of a round (finish_round, the quiet close), session
 * `sessionId`'s: under the owner lock, in one statement, the session (the
 * owner's, in any state: a session the owner left meanwhile still takes
 * the agent's report, and its counts are what still waits, usually
 * nothing), its previous round's end, what it brought since, and the round
 * inserted only when that is something or the round asks questions
 * (#1424: questions alone are kept, a session's first call before any need
 * included, on an open session the cap leaves room (questionsBar); such a
 * round carries the previous round's `since` on, so Today's row still
 * counts what that round brought; a retry with the same questions answers
 * the stored round); never a round of nothing; then, when the agent hands back
 * its feedback read's `until`, its cursor moved past what it was told
 * (moveFeedbackCursor), round or not, so a conversation that only read the
 * feedback still ends it. The cursor is the token's, across sessions (the
 * plan's decision 12.4). Two sessions' rounds are independent; the lock
 * orders them, and makes the two ends of one round harmless to each
 * other: the second finds nothing since the first and inserts nothing.
 * The caller notifies after the commit (notifyRounds).
 */
export function finishRound(
  db: Queryable,
  ownerId: number,
  sessionId: number,
  round: RoundEnd,
): Promise<FinishOutcome> {
  return ownerTransaction(db, ownerId, 'finishRound', async (tx) => {
    const counts = countsSql(
      ownerId,
      sessionId,
      sql`(select finished_at from previous)`,
      sql`now()`,
    );
    const questions = sql`${sql.param(round.questions)}::text[]`;
    const { rows } = await tx.execute<{
      /** Null when the session is not the owner's. */
      title: string | null;
      id: number | null;
      previous_id: number | null;
      brought: boolean;
      asks: boolean;
      repeated: boolean;
      state: SessionState | null;
      room: boolean;
      agent: AgentLabel | null;
      outfits: number;
      pieces: number;
      questions: number;
    }>(sql`
      with session as (
        select ${stylingSession.title} as title from ${stylingSession}
        where ${stylingSession.id} = ${sessionId}::int
          and ${stylingSession.ownerId} = ${ownerId}
      ),
      previous as (
        select ${agentRound.id} as id, ${agentRound.since} as since,
          ${agentRound.finishedAt} as finished_at, ${agentRound.questions} as questions
        from ${agentRound}
        where ${agentRound.sessionId} = ${sessionId}::int
        order by ${agentRound.finishedAt} desc, ${agentRound.id} desc
        limit 1
      ),
      ${counted} as (
        select ${counts.outfits} as outfits, ${counts.pieces} as pieces,
          coalesce(cardinality(${questions}), 0) as questions
      ),
      ${namedSessionSql(ownerId, sessionId)},
      judged as (
        select ${counted}.outfits + ${counted}.pieces > 0 as brought,
          ${counted}.questions > 0 as asks,
          exists (select from previous where previous.questions = ${questions}) as repeated,
          (select state from session_named) as state,
          coalesce((select room from session_named), false) as room
        from ${counted}
      ),
      created as (
        insert into ${agentRound} (owner_id, token_id, since, summary, questions, session_id)
        select ${ownerId}::int, ${round.tokenId}::int,
          -- Questions alone carry the previous round's window on, so Today
          -- still counts what it brought that waits.
          case when judged.brought then (select finished_at from previous)
            else (select since from previous) end,
          ${round.summary}::text, ${questions}, ${sessionId}::int
        from judged
        where exists (select from session)
          and (judged.brought or (judged.asks and not judged.repeated
            and judged.state = 'open' and judged.room))
        returning id
      )
      select (select title from session) as title,
        (select id from created) as id,
        (select id from previous) as previous_id,
        judged.brought, judged.asks, judged.repeated, judged.state, judged.room,
        ${agentLabelSql(sql`${round.tokenId}::int`, OWNER_READS)} as agent,
        ${counted}.outfits, ${counted}.pieces, ${counted}.questions
      from ${counted}, judged`);
    const [row] = rows;
    if (row.title === null) return { ok: false, reason: 'no-session' };
    const bar = questionsBar(row);
    if (bar !== null) return { ok: false, reason: 'session', bar };
    if (round.feedbackUntil !== null) {
      await moveFeedbackCursor(tx, round.tokenId, round.feedbackUntil);
    }
    const id = row.id ?? (row.repeated ? row.previous_id : null);
    if (id === null) return { ok: false, reason: 'empty' };
    return {
      ok: true,
      id,
      repeated: row.id === null,
      agent: row.agent,
      sessionId,
      title: row.title,
      outfits: row.outfits,
      pieces: row.pieces,
      questions: row.questions,
    };
  });
}

/**
 * Why questions alone found no place, or null: they are kept only on an
 * open session (a past one is the owner's verdict; asking there would put
 * it back on Today) with room under the cap, as any writer's first row.
 * A round of items, a repeat of the latest round's questions (a retry) or
 * a round of nothing is never barred.
 */
function questionsBar(row: {
  brought: boolean;
  asks: boolean;
  repeated: boolean;
  state: SessionState | null;
  room: boolean;
}): Exclude<SessionBar, 'unknown'> | null {
  if (row.brought || !row.asks || row.repeated || row.state === null) {
    return null;
  }
  if (row.state !== 'open') return row.state;
  return row.room ? null : 'too-many';
}

/** A session whose round is open and quiet: whose it is, and as which token it closes. */
export interface QuietRound {
  ownerId: number;
  sessionId: number;
  /** The session's newest write's token; null once it was deleted. */
  tokenId: number | null;
}

const writes = sql.identifier('writes');
const newest = sql.identifier('newest');
const last = sql.identifier('last');

/**
 * The sessions with an open round gone quiet, in one statement across
 * owners (the quiet close's minutely read): each session's newest agent
 * write (a garment's `suggested_at`, its session its need's, by the
 * need's primary key; an outfit's `proposed_at` and own session; each
 * table's partial index on the owner and the time, so only the agent's
 * rows are read; of writes at one instant, a token that still exists,
 * then the highest) is after the session's last round's end
 * (agent_round_session_id_finished_at_index), or it has no round, and at
 * or before `quietSince`; and the round finishRound would store is not
 * empty (what the owner has decided already makes no round), so a session
 * whose owner decided everything is not found again every minute. A
 * write in no session (a lone legacy suggestion, a row an image rolled
 * back past 0079 wrote) opens no round. Each tick reads every agent write
 * of every owner: fine at a household's scale, not a pattern for a table
 * that grows without bound.
 */
export async function quietRounds(
  db: Queryable,
  quietSince: Date,
): Promise<QuietRound[]> {
  const counts = countsSql(
    sql`${newest}.owner_id`,
    sql`${newest}.session_id`,
    sql`${last}.finished_at`,
    sql`now()`,
  );
  const { rows } = await db.execute<{
    owner_id: number;
    session_id: number;
    token_id: number | null;
  }>(sql`
    with ${writes} as (
      select ${garment.ownerId} as owner_id, ${optionGroup.sessionId} as session_id,
        ${garment.suggestedAt} as at, ${garment.addedByTokenId} as token_id
      from ${garment}
      join ${optionGroup} on ${optionGroup.id} = ${garment.suggestionGroupId}
      where ${isNotNull(garment.suggestedAt)} and ${isNotNull(optionGroup.sessionId)}
      union all
      select ${outfit.ownerId}, ${outfit.sessionId}, ${outfit.proposedAt}, ${outfit.addedByTokenId}
      from ${outfit}
      where ${isNotNull(outfit.proposedAt)} and ${isNotNull(outfit.sessionId)}
    ),
    ${newest} as (
      select distinct on (owner_id, session_id) owner_id, session_id, at, token_id
      from ${writes}
      order by owner_id, session_id, at desc, token_id desc nulls last
    )
    select ${newest}.owner_id, ${newest}.session_id, ${newest}.token_id
    from ${newest}
    left join lateral (
      select ${agentRound.finishedAt} as finished_at from ${agentRound}
      where ${agentRound.sessionId} = ${newest}.session_id
      order by ${agentRound.finishedAt} desc
      limit 1
    ) as ${last} on true
    where ${newest}.at <= ${quietSince}::timestamptz
      and ${newest}.at > coalesce(${last}.finished_at, '-infinity'::timestamptz)
      and ${counts.outfits} + ${counts.pieces} > 0
    order by ${newest}.owner_id, ${newest}.session_id`);
  return rows.map((row) => ({
    ownerId: row.owner_id,
    sessionId: row.session_id,
    tokenId: row.token_id,
  }));
}
