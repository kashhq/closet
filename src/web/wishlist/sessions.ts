import { sql, type SQL } from 'drizzle-orm';
import type { Queryable } from '../../db/client';
import {
  agentRequest,
  agentRound,
  garment,
  optionGroup,
  outfit,
  stylingSession,
} from '../../db/schema';
import {
  EMPTY_SESSION_TTL_MS,
  MAX_OPEN_SESSIONS,
  type ReopenBar,
  SESSIONS_PAGE_SIZE,
  type SessionState,
} from '../../wardrobe/styling-sessions';
import { ownerTransaction } from '../auth/queries';
import { agentOutfitWaiting } from '../outfits/references';
import { onWishlist, wanted } from '../wardrobe/status';
import {
  type AgentLabel,
  agentLabelSql,
  type AgentViewer,
  OWNER_READS,
} from '../write-origin';
import { ownersWord } from './owners-word';

/**
 * Styling sessions' writers and reads (#1359; docs/plans/2026-11-30-
 * styling-sessions.md): insertSession is start_session's, readSessions
 * list_sessions', and namedSessionSql the check every suggestion writer
 * folds into its own statement. A session's rows are the needs, outfits
 * and rounds whose session_id names it, a pick its need's. Every writer
 * holds the owner lock, as every agent write does; the table is not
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
 * Whether anything of the session waits on the owner (plan section 2.4):
 * an open need (with options wanted, or still looking), or one of its
 * outfits the From the agent cards hold (agentOutfitWaiting). A need chosen
 * and not bought waits in Ready to buy, not on a decision. What
 * sessionTransition takes Set aside and Done by. `sessionId` renders
 * qualified (a parameter, or a column of the caller's).
 */
export function sessionWaitingSql(sessionId: SQL): SQL<boolean> {
  return sql<boolean>`(exists (
    select 1 from ${optionGroup}
    where ${optionGroup.sessionId} = ${sessionId} and ${optionGroup.status} = 'open'
  ) or exists (
    select 1 from ${outfit}
    where ${outfit.sessionId} = ${sessionId} and ${agentOutfitWaiting()}
  ))`;
}

/**
 * How many of the owner's open sessions hold something, `except` (a column
 * of the caller's) left out: what MAX_OPEN_SESSIONS caps.
 */
function heldOpenSessions(ownerId: number, except?: SQL): SQL<number> {
  return sql<number>`(
    select count(*)::int from ${stylingSession} as held
    where held.owner_id = ${ownerId} and held.state = 'open'
      ${except === undefined ? sql`` : sql`and held.id <> ${except}`}
      and ${sessionHolds(sql`held.id`)}
  )`;
}

/**
 * Why the owner's past session `sessionId` may not open again (an Undo,
 * transitionSession), or null: another open session has its title (the
 * open-title unique index's rule, so the Undo is a 409, never its
 * violation), or it holds something and MAX_OPEN_SESSIONS others that do
 * are open (start_session's cap). Read after the owner lock, which every
 * session writer holds, so no start races the Undo's write.
 */
export function reopenBarSql(
  ownerId: number,
  sessionId: SQL,
): SQL<ReopenBar | null> {
  return sql<ReopenBar | null>`(
    select case
      when exists (
        select 1 from ${stylingSession} as twin
        where twin.owner_id = ${ownerId} and twin.state = 'open'
          and twin.id <> reopened.id and lower(twin.title) = lower(reopened.title)
      ) then 'title-open'
      when ${sessionHolds(sql`reopened.id`)}
        and ${heldOpenSessions(ownerId, sql`reopened.id`)} >= ${MAX_OPEN_SESSIONS}
        then 'too-many'
    end
    from ${stylingSession} as reopened
    where reopened.id = ${sessionId}
  )`;
}

/**
 * The session the agent named for a new need or outfit (plan section 4.2),
 * as the CTE `session_named` a writer folds into its own statement: the
 * session's state, and whether the cap leaves it room. Room is the cap
 * judged at a session's first row (#1372): one that holds something has
 * room, an empty one only while fewer than MAX_OPEN_SESSIONS others hold
 * something, so filling sessions started empty never passes the cap
 * start_session keeps. The writer inserts only where SESSION_WRITABLE,
 * selects NAMED_SESSION_COLUMNS and asks sessionRefused. Only after the
 * owner lock's own statement (ownerTransaction): this statement's snapshot
 * then sees every row committed before it, and no other writer can fill a
 * session meanwhile. createOptionGroup and proposeOutfit's insert
 * (insertOutfitOnce) fold it; a pick's need holds a row already
 * (pickSessionScalars).
 */
export function namedSessionSql(ownerId: number, sessionId: number): SQL {
  return sql`session_named as (
      select ${stylingSession.state} as state,
        ${sessionHolds(sql`${stylingSession.id}`)}
          or ${heldOpenSessions(ownerId, sql`${stylingSession.id}`)} < ${MAX_OPEN_SESSIONS} as room
      from ${stylingSession}
      where ${stylingSession.id} = ${sessionId}::int
        and ${stylingSession.ownerId} = ${ownerId}
    )`;
}

/** The writer's insert may go ahead as far as the named session goes: open, with room. */
export const SESSION_WRITABLE = sql`exists (select from session_named where state = 'open' and room)`;

/** The named session beside the writer's own columns, read as NamedSessionRow. */
export const NAMED_SESSION_COLUMNS = sql`(select state from session_named) as "sessionState",
  coalesce((select room from session_named), false) as "sessionRoom"`;

/**
 * NAMED_SESSION_COLUMNS as read: the state is null when the session is not
 * the owner's. A type, not an interface: it joins a raw row (execute).
 */
export type NamedSessionRow = {
  sessionState: SessionState | null;
  sessionRoom: boolean;
};

/**
 * Why a writer may not file into the session named: `unknown` (or another
 * owner's), left by the owner (`set_aside`, `done`), or `too-many` (its
 * first row would pass MAX_OPEN_SESSIONS). namedSessionRefusal
 * (session-actions.ts) words it.
 */
export type SessionBar = 'unknown' | 'set_aside' | 'done' | 'too-many';

export interface SessionRefusal {
  ok: false;
  reason: 'session';
  bar: SessionBar;
}

/** The writer's refusal of the session as it read it (NamedSessionRow), or null: written into. */
export function sessionRefused({
  sessionState,
  sessionRoom,
}: NamedSessionRow): SessionRefusal | null {
  const refuse = (bar: SessionBar): SessionRefusal => ({
    ok: false,
    reason: 'session',
    bar,
  });
  if (sessionState === null) return refuse('unknown');
  if (sessionState !== 'open') return refuse(sessionState);
  return sessionRoom ? null : refuse('too-many');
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
 * its need's, always, so the name only has to agree; the need holds a row
 * already, so the cap has nothing to judge.
 */
export function pickSessionScalars(
  ownerId: number,
  groupId: number,
  sessionId: number,
): {
  sessionState: SQL<SessionState | null>;
  needSession: SQL<NeedSession | null>;
} {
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
  sessionId: number,
  read: {
    sessionState: SessionState | null;
    needSession: NeedSession | null;
  },
): PickSessionRefusal | null {
  const refused = sessionRefused({
    sessionState: read.sessionState,
    sessionRoom: true,
  });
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
  /**
   * Opened, or an open session of the same title answered (`alreadyOpen`);
   * `pruned`, how many abandoned empty sessions went with it.
   */
  | { ok: true; id: number; alreadyOpen: boolean; pruned: number }
  /** MAX_OPEN_SESSIONS open sessions hold something already. */
  | { ok: false; reason: 'too-many' }
  /** `requestId` is not the owner's request, or it was withdrawn. */
  | { ok: false; reason: 'no-request' };

/**
 * start_session's writer (plan section 4.1): after the owner lock, one
 * statement: the open session of the same title (any case), the cap, the
 * request and the insert. An open twin is the answer, so a retried start
 * opens nothing. The lock is its own statement (ownerTransaction), so this
 * one sees every session committed before it: no twin races in.
 *
 * **Empty sessions are bounded here** (#1374): the owner's open sessions
 * still holding nothing EMPTY_SESSION_TTL_MS after they started are
 * abandoned, and the same statement deletes them, all but the twin it
 * answers, which is taken up again: an empty twin's `created_at` restarts
 * (`revived`), so the agent's next start does not delete what it was just
 * handed (nothing shows an empty session's `created_at`). An empty session
 * is never listed or counted, and nothing references it (a round is stored
 * only for rows it counts; the round check guards a session whose only
 * outfit was deleted), so the delete loses nothing; behind the lock no
 * writer is putting a first row in. Not in one statement with the lock
 * folded: that statement's snapshot predates its lock wait, so a first row
 * committed meanwhile would be unseen and the delete would fail its
 * foreign key.
 */
export function insertSession(
  db: Queryable,
  ownerId: number,
  input: SessionInput,
): Promise<StartOutcome> {
  return ownerTransaction(db, ownerId, 'insertSession', async (tx) => {
    const { rows } = await tx.execute<{
      created_id: number | null;
      twin_id: number | null;
      request_found: boolean;
      pruned: number;
    }>(sql`
      with twin as (
        select ${stylingSession.id} as id from ${stylingSession}
        where ${stylingSession.ownerId} = ${ownerId}
          and ${stylingSession.state} = 'open'
          and lower(${stylingSession.title}) = lower(${input.title}::text)
      ),
      pruned as (
        delete from ${stylingSession}
        where ${stylingSession.ownerId} = ${ownerId}
          and ${stylingSession.state} = 'open'
          and ${stylingSession.createdAt} < now() - ${`${EMPTY_SESSION_TTL_MS} milliseconds`}::interval
          and ${stylingSession.id} not in (select id from twin)
          and not ${sessionHolds(sql`${stylingSession.id}`)}
          and not exists (
            select 1 from ${agentRound} where ${agentRound.sessionId} = ${stylingSession.id}
          )
        returning 1
      ),
      revived as (
        update ${stylingSession} set created_at = now()
        where ${stylingSession.id} in (select id from twin)
          and not ${sessionHolds(sql`${stylingSession.id}`)}
        returning 1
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
        where not exists (select from twin)
          and (select found from request)
          and ${heldOpenSessions(ownerId)} < ${MAX_OPEN_SESSIONS}
        returning id
      )
      select (select id from created) as created_id,
        (select id from twin) as twin_id,
        (select found from request) as request_found,
        (select count(*)::int from pruned) as pruned`);
    const [row] = rows;
    const opened = row.twin_id ?? row.created_id;
    if (opened !== null) {
      return {
        ok: true,
        id: opened,
        alreadyOpen: row.twin_id !== null,
        pruned: row.pruned,
      };
    }
    if (!row.request_found) return { ok: false, reason: 'no-request' };
    return { ok: false, reason: 'too-many' };
  });
}

/** A session as list_sessions answers it. */
export interface SessionSummary {
  id: number;
  title: string;
  brief: string | null;
  state: SessionState;
  /** The agent that started it, as the reader may see it (agentLabelSql). */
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
   * among them), and outfits saved, loved or declined. Never what the agent
   * withdrew or the session's Set aside took (ownersWord): that is the
   * session's state, not a decision of each.
   */
  decided: number;
}

export interface SessionsPage {
  sessions: SessionSummary[];
  /** The last session's id, back as `before` for the next page; null at the end. */
  next: number | null;
}

/** Who reads a session: its owner, or a grantee of the wardrobe (agentLabelSql). */
export type SessionReader = AgentViewer | typeof OWNER_READS;

/**
 * A session as one JSON object (SessionSummary), over the `styling_session`
 * row of the caller's FROM: its agent as `reader` may see it, its latest
 * round by agent_round_session_id_finished_at_index, its counts.
 */
function sessionJsonSql(reader: SessionReader): SQL<SessionSummary> {
  const sessionId = sql`${stylingSession.id}`;
  const needs = (where: SQL) =>
    sql`(select count(*)::int from ${optionGroup} where ${optionGroup.sessionId} = ${sessionId} and ${where})`;
  const wantedOption = sql`exists (
    select 1 from ${garment}
    where ${garment.suggestionGroupId} = ${optionGroup.id} and ${wanted()}
  )`;
  return sql<SessionSummary>`json_build_object(
    'id', ${stylingSession.id},
    'title', ${stylingSession.title},
    'brief', ${stylingSession.brief},
    'state', ${stylingSession.state},
    'agent', ${agentLabelSql(stylingSession.tokenId, reader)},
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
      'decided', ${needs(sql`${optionGroup.status} <> 'open' and ${ownersWord(optionGroup.dismissedReason)}`)}
        + (
          select count(*)::int from ${outfit}
          where ${outfit.sessionId} = ${sessionId} and not ${agentOutfitWaiting()}
            and ${ownersWord(outfit.dismissedReason)}
        )
    )
  )`;
}

/**
 * The owner's sessions that hold something (plan section 4.4): open first,
 * newest first, then past ones by their verdict, newest first; a page of
 * SESSIONS_PAGE_SIZE after `before` (a session id from `next`; one not the
 * owner's ends the list). One statement. `state` filters; `reader` is who
 * reads (list_sessions and the owner's API: OWNER_READS; a grantee's API
 * read names the agent as they may see it).
 */
export async function readSessions(
  db: Queryable,
  ownerId: number,
  query: { state: SessionState | null; before: number | null },
  reader: SessionReader,
): Promise<SessionsPage> {
  // The sort key, open sessions (no verdict) as the newest: a column list,
  // compared as a row against the cursor's.
  const order = (alias: SQL) =>
    sql`coalesce(${alias}.decided_at, 'infinity'::timestamptz), ${alias}.id`;
  const session = sql`${stylingSession}`;
  const { rows } = await db.execute<{ session: SessionSummary }>(sql`
    select ${sessionJsonSql(reader)} as session
    from ${stylingSession}
    where ${stylingSession.ownerId} = ${ownerId}
      and ${sessionHolds(sql`${stylingSession.id}`)}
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

/** A round of a session, as its history lists it. */
export interface SessionRound {
  finishedAt: string;
  summary: string | null;
  questions: string[] | null;
}

/** One session with every round, newest first (its history). */
export type SessionDetail = SessionSummary & { rounds: SessionRound[] };

/**
 * The owner's session `sessionId` with every round, newest first, as a
 * selectScalars column (null when it is not the owner's, or holds
 * nothing): the session's own read beside its needs (requireSession). An
 * empty session is never shown, as list_sessions never lists one.
 */
export function sessionDetailSql(
  ownerId: number,
  sessionId: number,
  reader: SessionReader,
): SQL<SessionDetail | null> {
  return sql<SessionDetail | null>`(
    select (${sessionJsonSql(reader)})::jsonb || jsonb_build_object('rounds', (
      select coalesce(json_agg(json_build_object(
        'finishedAt', ${agentRound.finishedAt},
        'summary', ${agentRound.summary},
        'questions', ${agentRound.questions}
      ) order by ${agentRound.finishedAt} desc, ${agentRound.id} desc), '[]')
      from ${agentRound}
      where ${agentRound.sessionId} = ${stylingSession.id}
    ))
    from ${stylingSession}
    where ${stylingSession.id} = ${sessionId}::int
      and ${stylingSession.ownerId} = ${ownerId}
      and ${sessionHolds(sql`${stylingSession.id}`)}
  )`;
}
