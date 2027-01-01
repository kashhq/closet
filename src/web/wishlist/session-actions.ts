import {
  MAX_OPEN_SESSIONS,
  type OwnerSessionEvent,
  type SessionEvent,
  type SessionState,
} from '../../wardrobe/styling-sessions';
import { capsuleNotFound } from '../capsules/capsule-actions';
import { HttpError } from '../errors';
import { t } from '../i18n';
import { type ActionDeps, logOp } from '../op-log';
import type { WebOptions } from '../plugin';
import { NotFound } from '../refusals';
import {
  type Actor,
  type AuthorizedWardrobe,
  authorizeWardrobe,
} from '../sharing/access';
import { OWNER_READS } from '../write-origin';
import type { AgentOutfit } from '../outfits/proposals';
import type { QuestionAnswer } from '../requests/queries';
import { type Inbox, type Need, readInbox } from './inbox';
import { transitionSession } from './session-transitions';
import {
  insertSession,
  type OpenSession,
  type PastSession,
  readOpenSessions,
  readPastSessions,
  readSessions,
  type SessionDetail,
  type SessionInput,
  type SessionRefusal,
  type SessionsPage,
} from './sessions';

type Db = WebOptions['db'];

/** The session a start answers: its capsule and request as it has them now. */
export interface StartedSession {
  id: number;
  alreadyOpen: boolean;
  capsuleId: number | null;
  requestId: number | null;
}

/**
 * The styling sessions' access path (#1359): start_session and
 * list_sessions, the caller's own wardrobe (a token acts as its user, no
 * ownerId, as every suggestion tool); the sessions of a wardrobe read by
 * whoever reads its wishlist (a grantee reads titles, briefs, summaries and
 * questions, as the agent's notes: plan section 10); the session
 * actions (Set aside, Done, Undo), the owner's alone (decision 5); and the
 * agent's withdrawal of its own open session (withdraw_session, #1383),
 * whose Undo is the owner's.
 */

/**
 * Opens a session of the actor's, or answers the open one of the same title
 * (`alreadyOpen`, logged as no change unless it took the capsule or request
 * given). A capsule not the actor's is the capsule's 404; a request not
 * theirs, or one withdrawn, the request's; past MAX_OPEN_SESSIONS sessions
 * that hold something, a 409. The title and brief are the agent's text and
 * are never logged.
 */
export async function startSession(
  { db, logger }: ActionDeps,
  actor: Actor,
  session: SessionInput,
): Promise<StartedSession> {
  const started = await insertSession(db, actor.userId, session);
  if (!started.ok) {
    if (started.reason === 'no-capsule') throw capsuleNotFound();
    if (started.reason === 'no-request') throw new NotFound('agentRequest');
    throw tooMany();
  }
  logOp(logger, actor, 'session.started', {
    sessionId: started.id,
    changed: !started.alreadyOpen || started.linked,
    tokenId: session.tokenId,
    requestId: started.requestId,
    capsuleId: started.capsuleId,
    pruned: started.pruned,
  });
  const { id, alreadyOpen, capsuleId, requestId } = started;
  return { id, alreadyOpen, capsuleId, requestId };
}

const tooMany = () =>
  new HttpError(409, t('refusal.session.tooMany', { max: MAX_OPEN_SESSIONS }));

/**
 * A suggestion write's refusal of the session the agent named (plan section
 * 4.2): unknown or another owner's is the session's 404, one the owner left
 * a 409 saying how, and an empty one whose first row would pass
 * MAX_OPEN_SESSIONS start_session's 409 (#1372). Used by createNeed, the
 * pick's checks and proposeOutfitTo.
 */
export function namedSessionRefusal({ bar }: SessionRefusal): HttpError {
  switch (bar) {
    case 'unknown':
      return new NotFound('session');
    case 'too-many':
      return tooMany();
    case 'set_aside':
      return new HttpError(409, t('refusal.session.setAside'));
    case 'done':
      return new HttpError(409, t('refusal.session.done'));
    case 'withdrawn':
      return new HttpError(409, t('refusal.session.withdrawn'));
  }
}

/**
 * The session an agent write that names none files into (#1490): the one
 * open session the calling token started (readOpenSessions), answered with
 * its title so the write's answer can name it. None, or several, is a 400
 * naming them and asking for a sessionId: the agent's work is never filed
 * by a guess, nor into another agent's session. Logs nothing: the write it
 * serves logs its own line.
 */
export async function soleOpenSession(
  db: Db,
  actor: Actor,
  tokenId: number,
): Promise<OpenSession> {
  const open = await readOpenSessions(db, actor.userId, tokenId);
  if (open.length === 1) return open[0];
  if (open.length === 0) {
    throw new HttpError(400, t('refusal.session.noneOpen'));
  }
  throw new HttpError(
    400,
    t('refusal.session.severalOpen', {
      sessions: open
        .map(({ id, title }) => t('refusal.session.named', { id, title }))
        .join(', '),
    }),
  );
}

/** The actor's sessions a page at a time (readSessions): list_sessions'. */
export function listSessions(
  db: Db,
  actor: Actor,
  query: { state: SessionState | null; before: number | null },
): Promise<SessionsPage> {
  return readSessions(db, actor.userId, query, OWNER_READS);
}

/**
 * The sessions of the wardrobe `ownerId` names, for whoever reads its
 * wishlist (an unseen wardrobe the session's 404), a page at a time.
 */
export async function readWardrobeSessions(
  db: Db,
  actor: Actor,
  ownerId: number | '' | undefined,
  query: { state: SessionState | null; before: number | null },
): Promise<AuthorizedWardrobe & { page: SessionsPage }> {
  const wardrobe = await authorizeWardrobe(
    db,
    actor,
    ownerId,
    'view',
    'session',
  );
  const { access } = wardrobe;
  const page = await readSessions(
    db,
    access.ownerId,
    query,
    access.isOwner
      ? OWNER_READS
      : { viewerId: actor.userId, ownsWardrobe: false },
  );
  return { ...wardrobe, page };
}

/**
 * The past sessions of the wardrobe `ownerId` names, for whoever reads its
 * wishlist (an unseen wardrobe the session's 404), a page after `before`
 * with each one's outcome: GET /wardrobe/wishlist/sessions.
 */
export async function readWardrobePastSessions(
  db: Db,
  actor: Actor,
  ownerId: number | '' | undefined,
  before: number | null,
): Promise<
  AuthorizedWardrobe & { sessions: PastSession[]; next: number | null }
> {
  const wardrobe = await authorizeWardrobe(
    db,
    actor,
    ownerId,
    'view',
    'session',
  );
  const { access } = wardrobe;
  const page = await readPastSessions(
    db,
    access.ownerId,
    before,
    access.isOwner
      ? OWNER_READS
      : { viewerId: actor.userId, ownsWardrobe: false },
  );
  return { ...wardrobe, ...page };
}

/** A session as its page and API read it: itself, its rounds and its needs in the inbox's sections. */
export interface SessionView {
  session: SessionDetail;
  /** `needs`: every need of the session, the agent's order (its page's review list). */
  inbox: Inbox & { needs: Need[]; searchMs: number; counted: number };
  /**
   * Its agent outfits, the owner's alone (#1395): read only when asked
   * (`outfits`, its page); empty for a grantee and the API.
   */
  outfits: AgentOutfit[];
  /**
   * The owner's answers to its questions (#1396), each a request: read only
   * when asked (`answers`, its page); empty for a grantee and the API.
   */
  answers: QuestionAnswer[];
}

/**
 * The session `sessionId` of the wardrobe `ownerId` names, for whoever
 * reads its wishlist: the session with its rounds, and its needs in the
 * inbox's sections (readInbox scoped to it, the owner's with unlocks), in
 * one statement after the share's. Not the wardrobe's, or holding nothing,
 * is the session's 404. `unlocks: false`: no option's "Unlocks N" (the
 * session page's list, in the agent's order; the API's read keeps them).
 * `outfits`: its agent outfits too, for the owner (the page's, #1395);
 * `answers`: the owner's answers to its questions (the page's, #1396).
 */
export async function requireSession(
  db: Db,
  actor: Actor,
  address: { id: number; ownerId: number | '' | undefined },
  {
    unlocks = true,
    outfits: withOutfits = false,
    answers: withAnswers = false,
  }: { unlocks?: boolean; outfits?: boolean; answers?: boolean } = {},
): Promise<AuthorizedWardrobe & SessionView> {
  const wardrobe = await authorizeWardrobe(
    db,
    actor,
    address.ownerId,
    'view',
    'session',
  );
  const { session, outfits, answers, ...inbox } = await readInbox(db, {
    ownerId: wardrobe.access.ownerId,
    viewerId: actor.userId,
    role: wardrobe.access.role,
    sessionId: address.id,
    sessionDetail: true,
    sessionOutfits: withOutfits,
    sessionAnswers: withAnswers,
    unlocks,
  });
  if (!session) throw new NotFound('session');
  return {
    ...wardrobe,
    session,
    inbox,
    outfits: outfits ?? [],
    answers: answers ?? [],
  };
}

/** The op line of each session move (plan section 2.5). */
const SESSION_OPS = {
  'set-aside': 'session.set_aside',
  done: 'session.done',
  withdraw: 'session.withdrawn',
  undo: 'session.reopened',
} as const satisfies Record<SessionEvent, `session.${string}`>;

/**
 * The owner's Set aside, Done or Undo of a session of the wardrobe
 * `ownerId` names (transitionSession): a grantee is a 403; an unseen
 * wardrobe, or a session not the owner's, the session's 404; a move its
 * state does not take, or an Undo another open session's title or the
 * open-session cap bars, a 409 saying why. Logged without the title or brief
 * (the agent's text).
 */
export async function decideSession(
  { db, logger }: ActionDeps,
  actor: Actor,
  ownerId: number | '' | undefined,
  sessionId: number,
  event: OwnerSessionEvent,
): Promise<
  AuthorizedWardrobe & {
    state: SessionState;
    needs: number;
    outfits: number;
    kept: number;
  }
> {
  const wardrobe = await authorizeWardrobe(
    db,
    actor,
    ownerId,
    'own',
    'session',
  );
  const ownerOf = wardrobe.access.ownerId;
  const outcome = await transitionSession(db, ownerOf, sessionId, { event });
  if (!outcome.ok) {
    const logDetail = `${event} on session ${sessionId}: ${outcome.reason}`;
    switch (outcome.reason) {
      case 'not-found':
        throw new NotFound('session', { logDetail });
      case 'nothing-waiting':
        throw new HttpError(409, t('refusal.session.nothingWaiting'), {
          logDetail,
        });
      case 'still-waiting':
        throw new HttpError(409, t('refusal.session.stillWaiting'), {
          logDetail,
        });
      case 'not-allowed':
        throw new HttpError(409, t('agent.STALE'), { logDetail });
      case 'title-open':
        throw new HttpError(409, t('refusal.session.titleOpen'), {
          logDetail,
        });
      case 'too-many':
        throw new HttpError(
          409,
          t('refusal.session.reopenTooMany', { max: MAX_OPEN_SESSIONS }),
          { logDetail },
        );
    }
  }
  logOp(logger, actor, SESSION_OPS[event], {
    sessionId,
    ownerId: ownerOf,
    from: outcome.from,
    to: outcome.to,
    needs: outcome.needs,
    outfits: outcome.outfits,
    kept: outcome.kept,
  });
  return {
    ...wardrobe,
    state: outcome.to,
    needs: outcome.needs,
    outfits: outcome.outfits,
    kept: outcome.kept,
  };
}

/**
 * The agent retires one of the actor's own open sessions (withdraw_session,
 * #1383; transitionSession's `withdraw`): its open needs with their open
 * options and its `proposed` outfits withdrawn at one instant, with the
 * outfits elsewhere holding a piece withdrawn, and nothing the owner
 * decided. Not the actor's, or unknown, is the session's 404; one already
 * past (done, set aside, withdrawn) a 409. Teaches nothing; the owner's
 * Undo (decideSession) brings back exactly what it took. Answers what it
 * withdrew.
 */
export async function withdrawSession(
  { db, logger }: ActionDeps,
  actor: Actor,
  sessionId: number,
  tokenId: number,
): Promise<{ needs: number; outfits: number }> {
  const outcome = await transitionSession(db, actor.userId, sessionId, {
    event: 'withdraw',
    tokenId,
  });
  if (!outcome.ok) {
    const logDetail = `withdraw on session ${sessionId}: ${outcome.reason}`;
    if (outcome.reason === 'not-found') {
      throw new NotFound('session', { logDetail });
    }
    // The machine refuses a withdrawal only from a state that does not take it.
    throw new HttpError(409, t('refusal.session.notOpen'), { logDetail });
  }
  logOp(logger, actor, SESSION_OPS.withdraw, {
    sessionId,
    needs: outcome.needs,
    outfits: outcome.outfits,
    tokenId,
  });
  return { needs: outcome.needs, outfits: outcome.outfits };
}
