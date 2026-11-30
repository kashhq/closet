import { sql, type SQL } from 'drizzle-orm';
import type { Queryable } from '../../db/client';
import { isUniqueViolation } from '../../db/errors';
import { OWNER_LOCKED, ownerLockSql } from '../../db/owner-lock';
import {
  agentRequest,
  agentRound,
  garment,
  OPEN_SESSION_TITLE_UNIQUE,
  optionGroup,
  outfit,
  stylingSession,
} from '../../db/schema';
import {
  EARLIER_SESSION_TITLE,
  MAX_OPEN_SESSIONS,
  SESSIONS_PAGE_SIZE,
  type SessionState,
} from '../../wardrobe/styling-sessions';
import { agentOutfitWaiting } from '../outfits/references';
import { onWishlist, wanted } from '../wardrobe/status';
import { type AgentLabel, agentLabelSql, OWNER_READS } from '../write-origin';

/**
 * Styling sessions' writers and reads (#1359; docs/plans/2026-11-30-
 * styling-sessions.md, PR A1): insertSession is start_session's one
 * statement, readSessions list_sessions'. A session's rows are the needs,
 * outfits and rounds whose session_id names it, a pick its need's. Every
 * writer holds the owner lock, as every agent write does; the table is not
 * synced, so no trigger asks for the mark.
 */

/**
 * Whether the session holds something: a need or an outfit. An empty one is
 * not counted by the cap and not listed, so a retried or abandoned start
 * costs nothing. `sessionId` renders qualified (a column of the caller's).
 */
function sessionHolds(sessionId: SQL): SQL<boolean> {
  return sql<boolean>`(exists (
    select 1 from ${optionGroup} where ${optionGroup.sessionId} = ${sessionId}
  ) or exists (
    select 1 from ${outfit} where ${outfit.sessionId} = ${sessionId}
  ))`;
}

/**
 * **The A1 bridge, removed by the plan's PR A2** (which makes the agent pass
 * the session on every write): until then the suggestion writers that know
 * no session file their new row into the owner's newest open session, else
 * a new Earlier one, so nothing is written with a null session.
 * createOptionGroup, proposeOutfit's insert (insertOutfitOnce) and
 * finishRound fold these two CTEs into their own statement and set
 * BRIDGED_SESSION_ID; `when` is the writer's own condition for its insert,
 * so a refused write opens no session. Only under the owner lock
 * (ownerTransaction's first statement), so the read sees every session
 * committed before it and two writers never both open an Earlier one.
 */
export function bridgeSessionSql(
  ownerId: number,
  tokenId: number | null,
  when: SQL,
): SQL {
  return sql`bridge_open as (
      select ${stylingSession.id} as id from ${stylingSession}
      where ${stylingSession.ownerId} = ${ownerId} and ${stylingSession.state} = 'open'
      order by ${stylingSession.createdAt} desc, ${stylingSession.id} desc
      limit 1
    ),
    bridge_earlier as (
      insert into ${stylingSession} (owner_id, token_id, title)
      select ${ownerId}::int, ${tokenId}::int, ${EARLIER_SESSION_TITLE}::text
      where not exists (select from bridge_open) and ${when}
      returning id
    )`;
}

/** The session bridgeSessionSql found or opened, for the writer's insert. */
export const BRIDGED_SESSION_ID = sql`coalesce((select id from bridge_open), (select id from bridge_earlier))`;

/** A session as start_session states it. */
export interface SessionInput {
  /** Trimmed, 1..SESSION_TITLE_MAX. */
  title: string;
  brief: string | null;
  /** The agent request it answers, the owner's own; null for none. */
  requestId: number | null;
  /** The agent's token: who started it. */
  tokenId: number;
}

export type StartOutcome =
  /** Opened, or an open session of the same title answered (`alreadyOpen`). */
  | { ok: true; id: number; alreadyOpen: boolean }
  /** MAX_OPEN_SESSIONS open sessions hold something already. */
  | { ok: false; reason: 'too-many' }
  /** `requestId` is not the owner's request, or it was withdrawn. */
  | { ok: false; reason: 'no-request' };

/**
 * start_session's writer (plan section 4.1): in one statement with the
 * owner lock folded in, the open session of the same title (any case),
 * the cap, the request and the insert. An open twin is the answer, so a
 * retried start opens nothing. The statement reads the snapshot taken
 * before its lock wait (src/db/AGENTS.md), so a twin committed meanwhile
 * is unseen and the insert meets OPEN_SESSION_TITLE_UNIQUE: then once
 * more, which sees it. The cap counts only sessions that hold something,
 * and a new session holds nothing, so that snapshot never lets two starts
 * past it.
 */
export async function insertSession(
  db: Queryable,
  ownerId: number,
  input: SessionInput,
): Promise<StartOutcome> {
  try {
    return await insertSessionOnce(db, ownerId, input);
  } catch (error) {
    if (!isUniqueViolation(error, OPEN_SESSION_TITLE_UNIQUE)) throw error;
    return insertSessionOnce(db, ownerId, input);
  }
}

async function insertSessionOnce(
  db: Queryable,
  ownerId: number,
  input: SessionInput,
): Promise<StartOutcome> {
  const { rows } = await db.execute<{
    created_id: number | null;
    twin_id: number | null;
    request_found: boolean;
  }>(sql`
    with ${ownerLockSql(db, ownerId)},
    twin as (
      select ${stylingSession.id} as id from ${stylingSession}
      where ${stylingSession.ownerId} = ${ownerId}
        and ${stylingSession.state} = 'open'
        and lower(${stylingSession.title}) = lower(${input.title}::text)
    ),
    held as (
      select count(*)::int as open from ${stylingSession}
      where ${stylingSession.ownerId} = ${ownerId}
        and ${stylingSession.state} = 'open'
        and ${sessionHolds(sql`${stylingSession.id}`)}
    ),
    request as (
      select ${input.requestId}::int is null or exists (
        select 1 from ${agentRequest}
        where ${agentRequest.id} = ${input.requestId}::int
          and ${agentRequest.ownerId} = ${ownerId}
          and ${agentRequest.status} <> 'withdrawn'
      ) as found
    ),
    created as (
      insert into ${stylingSession} (owner_id, token_id, title, brief, request_id)
      select ${ownerId}::int, ${input.tokenId}::int, ${input.title}::text,
        ${input.brief}::text, ${input.requestId}::int
      where ${OWNER_LOCKED}
        and not exists (select from twin)
        and (select found from request)
        and (select open from held) < ${MAX_OPEN_SESSIONS}
      returning id
    )
    select (select id from created) as created_id,
      (select id from twin) as twin_id,
      (select found from request) as request_found`);
  const [row] = rows;
  if (row.created_id !== null) {
    return { ok: true, id: row.created_id, alreadyOpen: false };
  }
  if (row.twin_id !== null) {
    return { ok: true, id: row.twin_id, alreadyOpen: true };
  }
  if (!row.request_found) return { ok: false, reason: 'no-request' };
  return { ok: false, reason: 'too-many' };
}

/** A session as list_sessions answers it. */
export interface SessionSummary {
  id: number;
  title: string;
  brief: string | null;
  state: SessionState;
  /** The agent that started it: only the owner reads sessions here. */
  agent: AgentLabel | null;
  createdAt: string;
  decidedAt: string | null;
  requestId: number | null;
  /** Its latest round, null before its first. */
  latestRound: {
    finishedAt: string;
    summary: string | null;
    questions: string[] | null;
  } | null;
  counts: SessionCounts;
}

/** What a session holds, by where it stands with the owner. */
export interface SessionCounts {
  /** Open needs with an option still wanted. */
  needsOpen: number;
  /** Open needs with no option wanted: the agent is still looking. */
  stillLooking: number;
  /** Needs the owner chose an option for and has not bought yet. */
  readyToBuy: number;
  /** Its outfits waiting on the owner (agentOutfitWaiting). */
  outfitsWaiting: number;
  /**
   * What the owner settled: needs chosen, bought or set aside (ready to buy
   * among them; not one the agent withdrew), and outfits saved, loved or
   * declined.
   */
  decided: number;
}

export interface SessionsPage {
  sessions: SessionSummary[];
  /** The last session's id, back as `before` for the next page; null at the end. */
  next: number | null;
}

/**
 * The owner's sessions that hold something (plan section 4.4): open first,
 * newest first, then past ones by their verdict, newest first; a page of
 * SESSIONS_PAGE_SIZE after `before` (a session id from `next`; one not the
 * owner's ends the list). One statement, the latest round by
 * agent_round_session_id_finished_at_index. `state` filters.
 */
export async function readSessions(
  db: Queryable,
  ownerId: number,
  query: { state: SessionState | null; before: number | null },
): Promise<SessionsPage> {
  // The sort key, open sessions (no verdict) as the newest: a column list,
  // compared as a row against the cursor's.
  const order = (alias: SQL) =>
    sql`coalesce(${alias}.decided_at, 'infinity'::timestamptz), ${alias}.id`;
  const session = sql`${stylingSession}`;
  const sessionId = sql`${stylingSession.id}`;
  const needs = (where: SQL) =>
    sql`(select count(*)::int from ${optionGroup} where ${optionGroup.sessionId} = ${sessionId} and ${where})`;
  const wantedOption = sql`exists (
    select 1 from ${garment}
    where ${garment.suggestionGroupId} = ${optionGroup.id} and ${wanted()}
  )`;
  const { rows } = await db.execute<{ session: SessionSummary }>(sql`
    select json_build_object(
      'id', ${stylingSession.id},
      'title', ${stylingSession.title},
      'brief', ${stylingSession.brief},
      'state', ${stylingSession.state},
      'agent', ${agentLabelSql(stylingSession.tokenId, OWNER_READS)},
      'createdAt', ${stylingSession.createdAt},
      'decidedAt', ${stylingSession.decidedAt},
      'requestId', ${stylingSession.requestId},
      'latestRound', (
        select json_build_object(
          'finishedAt', ${agentRound.finishedAt},
          'summary', ${agentRound.summary},
          'questions', ${agentRound.questions}
        )
        from ${agentRound}
        where ${agentRound.sessionId} = ${sessionId}
        order by ${agentRound.finishedAt} desc, ${agentRound.id} desc
        limit 1
      ),
      'counts', json_build_object(
        'needsOpen', ${needs(sql`${optionGroup.status} = 'open' and ${wantedOption}`)},
        'stillLooking', ${needs(sql`${optionGroup.status} = 'open' and not ${wantedOption}`)},
        'readyToBuy', ${needs(sql`${optionGroup.status} = 'resolved' and exists (
          select 1 from ${garment}
          where ${garment.id} = ${optionGroup.resolvedGarmentId} and ${onWishlist()}
        )`)},
        'outfitsWaiting', (
          select count(*)::int from ${outfit}
          where ${outfit.sessionId} = ${sessionId} and ${agentOutfitWaiting()}
        ),
        'decided', ${needs(sql`${optionGroup.status} <> 'open' and ${optionGroup.dismissedReason} is distinct from 'withdrawn'`)}
          + (
            select count(*)::int from ${outfit}
            where ${outfit.sessionId} = ${sessionId} and not ${agentOutfitWaiting()}
          )
      )
    ) as session
    from ${stylingSession}
    where ${stylingSession.ownerId} = ${ownerId}
      and ${sessionHolds(sessionId)}
      ${query.state === null ? sql`` : sql`and ${stylingSession.state} = ${query.state}`}
      ${
        query.before === null
          ? sql``
          : sql`and (${order(session)}) < (
              select ${order(sql`cursor_session`)}
              from ${stylingSession} cursor_session
              where cursor_session.id = ${query.before}::int
                and cursor_session.owner_id = ${ownerId}
            )`
      }
    order by coalesce(${stylingSession.decidedAt}, 'infinity'::timestamptz) desc, ${stylingSession.id} desc
    limit ${SESSIONS_PAGE_SIZE + 1}`);
  const sessions = rows.slice(0, SESSIONS_PAGE_SIZE).map((row) => row.session);
  return {
    sessions,
    next:
      rows.length > SESSIONS_PAGE_SIZE
        ? sessions[sessions.length - 1].id
        : null,
  };
}
