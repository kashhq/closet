import { sql, type SQL } from 'drizzle-orm';
import type { Queryable } from '../../db/client';
import { OWNER_LOCKED, ownerLockSql } from '../../db/owner-lock';
import {
  agentRequest,
  agentRound,
  garment,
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
 * The session a suggestion writer files its new row into, as CTEs folded
 * into the writer's own statement: `session_named`, `session_open`,
 * `session_earlier`. With `sessionId` (the agent named one) it is that
 * session, only when it is the owner's and open: the writer's insert adds
 * SESSION_OPEN to its condition and answers NAMED_SESSION_STATE, so the
 * caller refuses an unknown or another owner's session (null) and one the
 * owner left (namedSessionRefusal). Without one, **the A1 bridge, removed
 * by the plan's PR A2** (which makes sessionId required): the owner's newest
 * open session, else a new Earlier one, so nothing is written with a null
 * session. `when` is the writer's own condition for its insert, so a refused
 * write opens no session. createOptionGroup, proposeOutfit's insert
 * (insertOutfitOnce) and finishRound (always bridged in A1) fold these and
 * set SESSION_TARGET_ID. Only under the owner lock (ownerTransaction's
 * first statement), so the read sees every session committed before it and
 * two writers never both open an Earlier one.
 */
export function sessionTargetSql(
  ownerId: number,
  tokenId: number | null,
  sessionId: number | null,
  when: SQL,
): SQL {
  const open =
    sessionId === null
      ? sql`select ${stylingSession.id} as id from ${stylingSession}
      where ${stylingSession.ownerId} = ${ownerId} and ${stylingSession.state} = 'open'
      order by ${stylingSession.createdAt} desc, ${stylingSession.id} desc
      limit 1`
      : sql`select id from session_named where state = 'open'`;
  return sql`session_named as (
      select ${stylingSession.id} as id, ${stylingSession.state} as state
      from ${stylingSession}
      where ${stylingSession.id} = ${sessionId}::int
        and ${stylingSession.ownerId} = ${ownerId}
    ),
    session_open as (${open}),
    session_earlier as (
      insert into ${stylingSession} (owner_id, token_id, title)
      select ${ownerId}::int, ${tokenId}::int, ${EARLIER_SESSION_TITLE}::text
      where ${sessionId}::int is null and not exists (select from session_open) and ${when}
      returning id
    )`;
}

/** The session sessionTargetSql found or opened, for the writer's insert. */
export const SESSION_TARGET_ID = sql`coalesce((select id from session_open), (select id from session_earlier))`;

/**
 * The writer's insert may go ahead as far as the session goes: a named
 * session open, or none named (the bridge always has one).
 */
export function sessionReady(sessionId: number | null): SQL {
  return sessionId === null
    ? sql`true`
    : sql`exists (select from session_open)`;
}

/** The named session's state, null when none was named or it is not the owner's. */
export const NAMED_SESSION_STATE = sql<SessionState | null>`(select state from session_named)`;

/**
 * A named session the writer may not file into: unknown or another owner's
 * (`state: null`), or one the owner left. namedSessionRefusal
 * (session-actions.ts) words it.
 */
export interface SessionRefusal {
  ok: false;
  reason: 'session';
  state: Exclude<SessionState, 'open'> | null;
}

/** The refusal a writer answers when `sessionId` was named and its state is not open. */
export function sessionRefused(
  sessionId: number | null,
  state: SessionState | null,
): SessionRefusal | null {
  if (sessionId === null || state === 'open') return null;
  return { ok: false, reason: 'session', state };
}

/** A pick's refusal of the session named: its need is in another one. */
export interface OtherNeedRefusal {
  ok: false;
  reason: 'other-need';
  needId: number;
  /** The need's own session, for the agent to pass instead. */
  session: { id: number; title: string };
}

/** The need's session as pickSessionScalars reads it. */
interface NeedSession {
  needId: number;
  id: number;
  title: string;
}

export type PickSessionRefusal = SessionRefusal | OtherNeedRefusal;

/**
 * What a pick's session check reads, as selectScalars columns beside the
 * reader's own (suggestionRoom before the fetch, markSuggestedProduct under
 * the lock): the named session's state and the need's session. A pick is
 * its need's, always, so the name only has to agree. Nothing is read when
 * the agent named no session.
 */
export function pickSessionScalars(
  ownerId: number,
  groupId: number,
  sessionId: number | null,
): {
  sessionState: SQL<SessionState | null> | undefined;
  needSession: SQL<NeedSession | null> | undefined;
} {
  if (sessionId === null) {
    return { sessionState: undefined, needSession: undefined };
  }
  return {
    sessionState: sql<SessionState | null>`(
      select ${stylingSession.state} from ${stylingSession}
      where ${stylingSession.id} = ${sessionId}::int and ${stylingSession.ownerId} = ${ownerId}
    )`,
    needSession: sql<NeedSession | null>`(
      select json_build_object('needId', ${optionGroup.id}, 'id', ${stylingSession.id}, 'title', ${stylingSession.title})
      from ${optionGroup}
      join ${stylingSession} on ${stylingSession.id} = ${optionGroup.sessionId}
      where ${optionGroup.id} = ${groupId}::int and ${optionGroup.ownerId} = ${ownerId}
    )`,
  };
}

/**
 * pickSessionScalars' read judged: the named session refused first, then a
 * need in another session. An unknown need is not this judge's (the need's
 * own 404).
 */
export function judgePickSession(
  sessionId: number | null,
  read: {
    sessionState: SessionState | null | undefined;
    needSession: NeedSession | null | undefined;
  },
): PickSessionRefusal | null {
  if (sessionId === null) return null;
  const refused = sessionRefused(sessionId, read.sessionState ?? null);
  if (refused) return refused;
  const need = read.needSession;
  if (need && need.id !== sessionId) {
    return {
      ok: false,
      reason: 'other-need',
      needId: need.needId,
      session: { id: need.id, title: need.title },
    };
  }
  return null;
}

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
 * is unseen: the insert's ON CONFLICT on OPEN_SESSION_TITLE_UNIQUE skips
 * it (no error, so a caller's transaction stays usable), and a second
 * statement, which sees it, answers it. The cap counts only sessions that
 * hold something, and a new session holds nothing, so that snapshot never
 * lets two starts past it.
 */
export async function insertSession(
  db: Queryable,
  ownerId: number,
  input: SessionInput,
): Promise<StartOutcome> {
  const { rows } = await db.execute<{
    created_id: number | null;
    twin_id: number | null;
    request_found: boolean;
    room: boolean;
  }>(sql`
    with ${ownerLockSql(db, ownerId)},
    twin as (
      select ${stylingSession.id} as id from ${stylingSession}
      where ${openTitle(ownerId, input.title)}
    ),
    held as (
      select count(*)::int < ${MAX_OPEN_SESSIONS} as room from ${stylingSession}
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
        and (select room from held)
      on conflict (owner_id, lower(title)) where state = 'open' do nothing
      returning id
    )
    select (select id from created) as created_id,
      (select id from twin) as twin_id,
      (select found from request) as request_found,
      (select room from held) as room`);
  const [row] = rows;
  if (row.created_id !== null) {
    return { ok: true, id: row.created_id, alreadyOpen: false };
  }
  if (row.twin_id !== null) {
    return { ok: true, id: row.twin_id, alreadyOpen: true };
  }
  if (!row.request_found) return { ok: false, reason: 'no-request' };
  if (!row.room) return { ok: false, reason: 'too-many' };
  // Nothing refused it, so the conflict did (its target is
  // OPEN_SESSION_TITLE_UNIQUE's columns and predicate): a twin committed
  // during the lock wait, which this statement sees. On the pool the lock
  // has ended, so the twin may have left open since: then start again.
  const [raced] = await db
    .select({ id: stylingSession.id })
    .from(stylingSession)
    .where(openTitle(ownerId, input.title));
  if (!raced) return insertSession(db, ownerId, input);
  return { ok: true, id: raced.id, alreadyOpen: true };
}

/** The owner's open session titled `title`, any case: what OPEN_SESSION_TITLE_UNIQUE allows one of. */
function openTitle(ownerId: number, title: string): SQL {
  return sql`${stylingSession.ownerId} = ${ownerId}
    and ${stylingSession.state} = 'open'
    and lower(${stylingSession.title}) = lower(${title}::text)`;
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
