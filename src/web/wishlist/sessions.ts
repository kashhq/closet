import { sql, type SQL } from 'drizzle-orm';
import type { Queryable } from '../../db/client';
import {
  agentRequest,
  agentRound,
  capsule,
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
import { type CapsuleProgress, capsuleProgressSql } from '../capsules/ref';
import { agentOutfitPending, agentOutfitWaiting } from '../outfits/references';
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
 * Whether the session holds something: a need, an outfit, or a round that
 * asked the owner questions (#1424: a round may carry questions alone, and
 * they are worth a page to answer them on). The one emptiness rule: an
 * empty session is not counted by the cap, not listed, has no page and is
 * pruned (insertSession), so a retried or abandoned start costs nothing.
 * A round without questions only ever counted rows, so it adds nothing
 * here. `sessionId` renders qualified (a column of the caller's).
 */
function sessionHolds(sessionId: SQL): SQL<boolean> {
  return sql<boolean>`(exists (
    select 1 from ${optionGroup} where ${optionGroup.sessionId} = ${sessionId}
  ) or exists (
    select 1 from ${outfit} where ${outfit.sessionId} = ${sessionId}
  ) or exists (
    select 1 from ${agentRound}
    where ${agentRound.sessionId} = ${sessionId} and cardinality(${agentRound.questions}) > 0
  ))`;
}

/**
 * How many questions session `sessionId` still asks the owner. It asks
 * those of its newest round that asked any: a later round without
 * questions (the quiet close's, a finish_round after one more option)
 * leaves them standing, one with its own replaces them; the session page
 * picks the same round (askingRound, session-questions.tsx). Each counts
 * until a request of `ownerId` answers it and is not withdrawn (a
 * withdrawn answer gives the question back; two answers to one question
 * count once); the page reads those answers by the same rule
 * (sessionAnswersSql). The one rule of "N questions for you": the inbox's
 * card (inboxSessionsSql), Today's row (sessionRoundsSql). `sessionId`
 * renders qualified (a column of the caller's). Questions never block Done.
 */
export function openQuestionsSql(ownerId: number, sessionId: SQL): SQL<number> {
  return sql<number>`coalesce((
    select cardinality(${agentRound.questions}) - (
      select count(distinct ${agentRequest.answersQuestion})::int from ${agentRequest}
      where ${agentRequest.ownerId} = ${ownerId}::int
        and ${agentRequest.answersRoundId} = ${agentRound.id}
        and ${agentRequest.status} <> 'withdrawn'
    )
    from ${agentRound}
    where ${agentRound.sessionId} = ${sessionId}
      and cardinality(${agentRound.questions}) > 0
    order by ${agentRound.finishedAt} desc, ${agentRound.id} desc
    limit 1
  ), 0)`;
}

/**
 * Whether anything of the session waits on the owner (plan section 2.4):
 * an open need (with options wanted, or still looking), or one of its
 * outfits waiting on the owner (agentOutfitWaiting; one sent back or
 * needing a replacement waits on the agent, so it never blocks Done,
 * #1395). A need
 * chosen and not bought waits in Ready to buy, not on a decision. What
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

/**
 * The named session's state alone, null when it is not the owner's, as a
 * scalar subquery: suggest_outfit's dry run (#1476) judges it with
 * sessionRefused as the writer would, but never the room, since a preview
 * fills nothing.
 */
export function sessionStateSql(
  ownerId: number,
  sessionId: number,
): SQL<SessionState | null> {
  return sql<SessionState | null>`(
    select ${stylingSession.state} from ${stylingSession}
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
 * owner's), past (a state not `open`: left by the owner, or withdrawn by
 * the agent), or `too-many` (its first row would pass MAX_OPEN_SESSIONS).
 * namedSessionRefusal (session-actions.ts) words it.
 */
export type SessionBar = 'unknown' | Exclude<SessionState, 'open'> | 'too-many';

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
  /** The need is still `open`: the owner is asking, whatever became of its session. */
  open: boolean;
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
      select json_build_object('needId', ${optionGroup.id}, 'open', ${optionGroup.status} = 'open', 'id', ${stylingSession.id}, 'title', ${stylingSession.title})
      from ${optionGroup}
      join ${stylingSession} on ${stylingSession.id} = ${optionGroup.sessionId}
      where ${optionGroup.id} = ${groupId}::int and ${optionGroup.ownerId} = ${ownerId}
    )`,
  };
}

/**
 * pickSessionScalars' read judged. An open need in the session named takes
 * the pick even when that session is past (Returned, or an Undo, reopens a
 * need and not its session). Otherwise the named session is refused first,
 * then a need in another session. An unknown need is not this judge's (the
 * need's own 404).
 */
export function judgePickSession(
  sessionId: number,
  read: {
    sessionState: SessionState | null;
    needSession: NeedSession | null;
  },
): PickSessionRefusal | null {
  const need = read.needSession;
  if (need?.open && need.id === sessionId) return null;
  const refused = sessionRefused({
    sessionState: read.sessionState,
    sessionRoom: true,
  });
  if (refused) return refused;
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
  /** The capsule it builds, the owner's own; null for none. */
  capsuleId: number | null;
  /** The agent's token: who started it. */
  tokenId: number;
}

export type StartOutcome =
  /**
   * Opened, or an open session of the same title answered (`alreadyOpen`);
   * `capsuleId` and `requestId`, the capsule and request it has now;
   * `linked`, whether an open one took either of those given; `pruned`, how
   * many abandoned empty sessions went with it.
   */
  | {
      ok: true;
      id: number;
      alreadyOpen: boolean;
      capsuleId: number | null;
      requestId: number | null;
      linked: boolean;
      pruned: number;
    }
  /** MAX_OPEN_SESSIONS open sessions hold something already. */
  | { ok: false; reason: 'too-many' }
  /** `requestId` is not the owner's request, or it was withdrawn. */
  | { ok: false; reason: 'no-request' }
  /** `capsuleId` is not the owner's capsule. */
  | { ok: false; reason: 'no-capsule' };

/**
 * start_session's writer (plan section 4.1): after the owner lock, one
 * statement: the open session of the same title (any case), the cap, the
 * request, the capsule and the insert. An open twin is the answer, so a
 * retried start opens nothing; it takes the capsule and the request given
 * where it has none, and keeps its own otherwise. A capsule not the owner's,
 * or a request not theirs or withdrawn, refuses the start before the twin is
 * touched. The lock is its own statement (ownerTransaction), so this
 * one sees every session committed before it: no twin races in.
 *
 * **Empty sessions are bounded here** (#1374): the owner's open sessions
 * still holding nothing EMPTY_SESSION_TTL_MS after they started are
 * abandoned, and the same statement deletes them, all but the twin it
 * answers, which is taken up again: an empty twin's `created_at` restarts
 * (`taken_up`), so the agent's next start does not delete what it was just
 * handed (nothing shows an empty session's `created_at`). An empty session
 * is never listed or counted (sessionHolds: a round with questions holds
 * something, #1424), and nothing references it (the round check guards a
 * session whose only outfit was deleted, and the request check one a
 * request to the agent is about, #1359's PR C: neither key has an ON
 * DELETE action), so the delete loses nothing; behind the lock no writer
 * is putting a first row in. Not in one statement with the lock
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
      twin_capsule_id: number | null;
      twin_request_id: number | null;
      request_found: boolean;
      capsule_found: boolean;
      pruned: number;
    }>(sql`
      with twin as (
        select ${stylingSession.id} as id, ${stylingSession.capsuleId} as capsule_id,
          ${stylingSession.requestId} as request_id
        from ${stylingSession}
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
          and not exists (
            select 1 from ${agentRequest} where ${agentRequest.sessionId} = ${stylingSession.id}
          )
        returning 1
      ),
      capsule_named as (
        select ${input.capsuleId}::int is null or exists (
          select 1 from ${capsule}
          where ${capsule.id} = ${input.capsuleId}::int
            and ${capsule.ownerId} = ${ownerId}
        ) as found
      ),
      request as (
        select ${input.requestId}::int is null or exists (
          select 1 from ${agentRequest}
          where ${agentRequest.id} = ${input.requestId}::int
            and ${agentRequest.ownerId} = ${ownerId}
            and ${agentRequest.status} <> 'withdrawn'
        ) as found
      ),
      taken_up as (
        update ${stylingSession} set
          created_at = case when ${sessionHolds(sql`${stylingSession.id}`)}
            then ${stylingSession.createdAt} else now() end,
          capsule_id = coalesce(${stylingSession.capsuleId}, ${input.capsuleId}::int),
          request_id = coalesce(${stylingSession.requestId}, ${input.requestId}::int)
        where ${stylingSession.id} in (select id from twin)
          and (select found from capsule_named)
          and (select found from request)
          and (not ${sessionHolds(sql`${stylingSession.id}`)}
            or (${stylingSession.capsuleId} is null and ${input.capsuleId}::int is not null)
            or (${stylingSession.requestId} is null and ${input.requestId}::int is not null))
        returning 1
      ),
      created as (
        insert into ${stylingSession} (owner_id, token_id, title, brief, request_id, capsule_id)
        select ${ownerId}::int, ${input.tokenId}::int, ${input.title}::text,
          ${input.brief}::text, ${input.requestId}::int, ${input.capsuleId}::int
        where not exists (select from twin)
          and (select found from request)
          and (select found from capsule_named)
          and ${heldOpenSessions(ownerId)} < ${MAX_OPEN_SESSIONS}
        returning id
      )
      select (select id from created) as created_id,
        (select id from twin) as twin_id,
        (select capsule_id from twin) as twin_capsule_id,
        (select request_id from twin) as twin_request_id,
        (select found from request) as request_found,
        (select found from capsule_named) as capsule_found,
        (select count(*)::int from pruned) as pruned`);
    const [row] = rows;
    if (!row.capsule_found) return { ok: false, reason: 'no-capsule' };
    if (!row.request_found) return { ok: false, reason: 'no-request' };
    const opened = row.twin_id ?? row.created_id;
    if (opened !== null) {
      const alreadyOpen = row.twin_id !== null;
      return {
        ok: true,
        id: opened,
        alreadyOpen,
        capsuleId: row.twin_capsule_id ?? input.capsuleId,
        requestId: row.twin_request_id ?? input.requestId,
        linked:
          alreadyOpen &&
          ((row.twin_capsule_id === null && input.capsuleId !== null) ||
            (row.twin_request_id === null && input.requestId !== null)),
        pruned: row.pruned,
      };
    }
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
  /** The capsule it builds and how far it has come, null for none. */
  capsule: CapsuleProgress | null;
  /** Its latest round, null before its first; its id is what an answer to a question names (#1396). */
  latestRound: {
    id: number;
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
  /**
   * Its outfits waiting on the owner (agentOutfitWaiting): never one
   * needing a replacement, the agent's to fix.
   */
  outfitsWaiting: number;
  /**
   * What the owner settled: needs chosen, bought or set aside (ready to buy
   * among them), and outfits saved, loved or declined. Never what the agent
   * withdrew or the session's Set aside took (ownersWord): that is the
   * session's state, not a decision of each; nor an outfit still pending
   * (agentOutfitPending: waiting, or needing a replacement).
   */
  decided: number;
}

/**
 * Whether anything of the session waits on the owner, from its counts:
 * sessionWaitingSql's predicate (an open need, with options or still
 * looking, or an outfit agentOutfitWaiting holds) as the page read it. So
 * a page offers the one move the machine takes: Set aside while something
 * waits, Done once nothing does.
 */
export function sessionWaits(counts: SessionCounts): boolean {
  return counts.needsOpen + counts.stillLooking + counts.outfitsWaiting > 0;
}

export interface SessionsPage {
  sessions: SessionSummary[];
  /** The last session's id, back as `before` for the next page; null at the end. */
  next: number | null;
}

/** Who reads a session: its owner, or a grantee of the wardrobe (agentLabelSql). */
export type SessionReader = AgentViewer | typeof OWNER_READS;

/** Session `sessionId`'s needs still open, with options or still looked for. */
function openNeedsSql(sessionId: SQL): SQL<number> {
  return sql<number>`(
    select count(*)::int from ${optionGroup}
    where ${optionGroup.sessionId} = ${sessionId} and ${optionGroup.status} = 'open'
  )`;
}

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
    'capsule', ${capsuleProgressSql(stylingSession.capsuleId, stylingSession.ownerId, openNeedsSql(sessionId))},
    'latestRound', (
      select json_build_object(
        'id', ${agentRound.id},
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
          where ${outfit.sessionId} = ${sessionId} and not ${agentOutfitPending()}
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
  return sessionsPage<SessionSummary>(
    db,
    ownerId,
    {
      which:
        query.state === null
          ? undefined
          : sql`${stylingSession.state} = ${query.state}`,
      before: query.before,
    },
    sessionJsonSql(reader),
  );
}

/** An open session as soleOpenSession names it. A type, not an interface: a raw row (execute). */
export type OpenSession = {
  id: number;
  title: string;
};

/**
 * The owner's open sessions that token `tokenId` started and may still
 * fill, oldest first: those that hold something, and an empty one not yet
 * abandoned (younger than EMPTY_SESSION_TTL_MS, which the next
 * start_session would prune), so a session just started counts before its
 * first need. Only the token's own: another agent's open session is never
 * a default. soleOpenSession's read (#1490). One statement.
 */
export async function readOpenSessions(
  db: Queryable,
  ownerId: number,
  tokenId: number,
): Promise<OpenSession[]> {
  const { rows } = await db.execute<OpenSession>(sql`
    select ${stylingSession.id} as id, ${stylingSession.title} as title
    from ${stylingSession}
    where ${stylingSession.ownerId} = ${ownerId}
      and ${stylingSession.tokenId} = ${tokenId}
      and ${stylingSession.state} = 'open'
      and (${sessionHolds(sql`${stylingSession.id}`)}
        or ${stylingSession.createdAt} >= now() - ${`${EMPTY_SESSION_TTL_MS} milliseconds`}::interval)
    order by ${stylingSession.id}`);
  return rows;
}

/**
 * The owner's sessions `ids` as list_sessions answers each, in one
 * statement, an id not the owner's left out: list_agent_requests' session
 * subjects (src/web/mcp/tools/requests.ts). The agent reads them, so
 * OWNER_READS.
 */
export async function sessionsByIds(
  db: Queryable,
  ownerId: number,
  ids: readonly number[],
): Promise<SessionSummary[]> {
  const { rows } = await db.execute<{ session: SessionSummary }>(sql`
    select ${sessionJsonSql(OWNER_READS)} as session
    from ${stylingSession}
    where ${stylingSession.ownerId} = ${ownerId}
      and ${stylingSession.id} = any(${sql.param([...ids])}::int[])`);
  return rows.map((row) => row.session);
}

/**
 * What became of a past session's needs, its row on the past list (plan
 * section 6.4): chosen and not bought yet, bought, and set aside (by the
 * owner one by one, or with the session; never a withdrawal, the agent's
 * own act).
 */
export interface SessionOutcome {
  chosen: number;
  bought: number;
  setAside: number;
}

/** A past session as its row on the past list reads it. */
export type PastSession = SessionSummary & { outcome: SessionOutcome };

/**
 * The owner's past sessions (set aside, done or withdrawn) that hold something, newest
 * verdict first, a page after `before` as readSessions pages, each with its
 * outcome: GET /wardrobe/wishlist/sessions. One statement.
 */
export function readPastSessions(
  db: Queryable,
  ownerId: number,
  before: number | null,
  reader: SessionReader,
): Promise<{ sessions: PastSession[]; next: number | null }> {
  const sessionId = sql`${stylingSession.id}`;
  const needs = (where: SQL) =>
    sql`(select count(*)::int from ${optionGroup} where ${optionGroup.sessionId} = ${sessionId} and ${where})`;
  const resolverWished = sql`exists (
    select 1 from ${garment}
    where ${garment.id} = ${optionGroup.resolvedGarmentId} and ${onWishlist()}
  )`;
  return sessionsPage<PastSession>(
    db,
    ownerId,
    { which: sql`${stylingSession.state} <> 'open'`, before },
    sql`(${sessionJsonSql(reader)})::jsonb || jsonb_build_object('outcome', json_build_object(
      'chosen', ${needs(sql`${optionGroup.status} = 'resolved' and ${resolverWished}`)},
      'bought', ${needs(sql`${optionGroup.status} = 'resolved' and not ${resolverWished}`)},
      'setAside', ${needs(sql`${optionGroup.status} = 'dismissed' and ${optionGroup.dismissedReason} is distinct from 'withdrawn'`)}
    ))`,
  );
}

/**
 * A page of the owner's sessions that hold something and `which` takes,
 * each the JSON `session` column over the styling_session row: open ones
 * first (no verdict sorts as the newest), then by verdict, newest first;
 * keyset after `before` (a session id; one not the owner's ends the list).
 */
async function sessionsPage<T extends { id: number }>(
  db: Queryable,
  ownerId: number,
  { which, before }: { which: SQL | undefined; before: number | null },
  session: SQL,
): Promise<{ sessions: T[]; next: number | null }> {
  // The sort key: a column list, compared as a row against the cursor's.
  const order = (alias: SQL) =>
    sql`coalesce(${alias}.decided_at, 'infinity'::timestamptz), ${alias}.id`;
  const { rows } = await db.execute<{ session: T }>(sql`
    select ${session} as session
    from ${stylingSession}
    where ${stylingSession.ownerId} = ${ownerId}
      and ${sessionHolds(sql`${stylingSession.id}`)}
      ${which === undefined ? sql`` : sql`and ${which}`}
      ${
        before === null
          ? sql``
          : sql`and (${order(sql`${stylingSession}`)}) < (
              select ${order(sql`cursor_session`)}
              from ${stylingSession} cursor_session
              where cursor_session.id = ${before}::int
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

/**
 * A session as the inbox's card says it (#1397; docs/plans/2026-12-15-
 * session-review.md section 4.4): the session, how far its review has come
 * ("3 of 12 needs decided", the session page's ReviewProgress over the
 * same rule: review.ts's reviewList) and how many of its questions still
 * have no answer from the owner.
 */
export interface InboxSession {
  session: SessionSummary;
  /** Its needs but those the agent withdrew: the session page's list. */
  needs: number;
  /** Of them, settled by the owner's word: chosen, bought or set aside one by one. */
  needsDecided: number;
  /** openQuestionsSql; 0 for a grantee (an answer is its asker's). */
  openQuestions: number;
}

/**
 * The sessions the inbox gives a card each (plan section 4.4), as a
 * selectScalars column: the owner's open ones that hold something, and a
 * past one only while a need of it is open again (Returned reopens a
 * bought need where it was), newest activity first: its latest round's end
 * or its newest write, whichever is later. readInbox's `bySession`.
 * `ownerReads`: the open questions are counted against the owner's
 * answers, which a grantee never reads (their card counts none).
 */
export function inboxSessionsSql(
  ownerId: number,
  reader: SessionReader,
  ownerReads: boolean,
): SQL<InboxSession[]> {
  const sessionId = sql`${stylingSession.id}`;
  const needs = (where: SQL) =>
    sql`(select count(*)::int from ${optionGroup} where ${optionGroup.sessionId} = ${sessionId} and ${where})`;
  const openQuestions = ownerReads
    ? openQuestionsSql(ownerId, sessionId)
    : sql`0`;
  return sql<InboxSession[]>`(
    select coalesce(json_agg(json_build_object(
      'session', shown.session,
      'needs', shown.needs,
      'needsDecided', shown.needs_decided,
      'openQuestions', shown.open_questions
    ) order by shown.active desc nulls last, shown.id desc), '[]')
    from (
      select ${sessionJsonSql(reader)} as session, ${stylingSession.id} as id,
        ${needs(sql`${optionGroup.dismissedReason} is distinct from 'withdrawn'`)} as needs,
        ${needs(sql`${optionGroup.status} <> 'open' and ${ownersWord(optionGroup.dismissedReason)}`)} as needs_decided,
        ${openQuestions} as open_questions,
        greatest(
          (select max(${agentRound.finishedAt}) from ${agentRound} where ${agentRound.sessionId} = ${sessionId}),
          (select max(${optionGroup.createdAt}) from ${optionGroup} where ${optionGroup.sessionId} = ${sessionId}),
          (select max(${garment.suggestedAt}) from ${garment}
            join ${optionGroup} on ${optionGroup.id} = ${garment.suggestionGroupId}
            where ${optionGroup.sessionId} = ${sessionId}),
          (select max(${outfit.proposedAt}) from ${outfit} where ${outfit.sessionId} = ${sessionId})
        ) as active
      from ${stylingSession}
      where ${stylingSession.ownerId} = ${ownerId}
        and ${sessionHolds(sessionId)}
        and (${stylingSession.state} = 'open' or exists (
          select 1 from ${optionGroup}
          where ${optionGroup.sessionId} = ${sessionId} and ${optionGroup.status} = 'open'
        ))
    ) as shown
  )`;
}

/**
 * The owner's sessions that hold something, each with whether it is open,
 * newest first: the offline warm's session pages (src/web/shell/
 * warm-list.ts: an open one's warmed, a past one's only kept, plan section
 * 6.5).
 */
export function sessionPagesSql(
  ownerId: number,
): SQL<{ id: number; open: boolean }[]> {
  return sql<{ id: number; open: boolean }[]>`(
    select coalesce(json_agg(json_build_object(
      'id', ${stylingSession.id},
      'open', ${stylingSession.state} = 'open'
    ) order by ${stylingSession.id} desc), '[]')
    from ${stylingSession}
    where ${stylingSession.ownerId} = ${ownerId}
      and ${sessionHolds(sql`${stylingSession.id}`)}
  )`;
}

/** A session as a page links it: its id and its title (never changed, so a cached link stays true). */
export interface SessionLink {
  id: number;
  title: string;
}

/**
 * The owner's sessions opened to answer request `requestId`
 * (start_session's requestId) that hold something, oldest first, as a
 * selectScalars column: the request's page lists each (plan section 9).
 * An empty one is not shown, as everywhere.
 */
export function requestSessionsSql(
  ownerId: number,
  requestId: number,
): SQL<SessionLink[]> {
  return sql<SessionLink[]>`(
    select coalesce(json_agg(json_build_object(
      'id', ${stylingSession.id},
      'title', ${stylingSession.title}
    ) order by ${stylingSession.id}), '[]')
    from ${stylingSession}
    where ${stylingSession.ownerId} = ${ownerId}
      and ${stylingSession.requestId} = ${requestId}::int
      and ${sessionHolds(sql`${stylingSession.id}`)}
  )`;
}

/** A session as the capsule it builds lists it. */
export interface CapsuleSession {
  id: number;
  title: string;
  state: SessionState;
  decidedAt: string | null;
  /** Its needs still open, with options or without. */
  needsOpen: number;
}

/**
 * The owner's sessions building capsule `capsuleId` that hold something,
 * open ones first, newest first, then past ones by verdict (as
 * sessionsPage orders them), as a selectScalars column: the capsule's read
 * (readCapsuleView).
 */
export function capsuleSessionsSql(
  ownerId: number,
  capsuleId: number,
): SQL<CapsuleSession[]> {
  return sql<CapsuleSession[]>`(
    select coalesce(json_agg(json_build_object(
      'id', ${stylingSession.id},
      'title', ${stylingSession.title},
      'state', ${stylingSession.state},
      'decidedAt', ${stylingSession.decidedAt},
      'needsOpen', ${openNeedsSql(sql`${stylingSession.id}`)}
    ) order by coalesce(${stylingSession.decidedAt}, 'infinity'::timestamptz) desc, ${stylingSession.id} desc), '[]')
    from ${stylingSession}
    where ${stylingSession.ownerId} = ${ownerId}
      and ${stylingSession.capsuleId} = ${capsuleId}::int
      and ${sessionHolds(sql`${stylingSession.id}`)}
  )`;
}

/** How many past sessions hold something: the inbox's Past sessions link. */
export function pastSessionCountSql(ownerId: number): SQL<number> {
  return sql<number>`(
    select count(*)::int from ${stylingSession}
    where ${stylingSession.ownerId} = ${ownerId}
      and ${stylingSession.state} <> 'open'
      and ${sessionHolds(sql`${stylingSession.id}`)}
  )`;
}

/** A round of a session, as its history lists it. */
export interface SessionRound {
  id: number;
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
        'id', ${agentRound.id},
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
