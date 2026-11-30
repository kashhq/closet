import {
  MAX_OPEN_SESSIONS,
  type SessionState,
} from '../../wardrobe/styling-sessions';
import { HttpError } from '../errors';
import { t } from '../i18n';
import { type ActionDeps, logOp } from '../op-log';
import type { WebOptions } from '../plugin';
import { NotFound } from '../refusals';
import type { Actor } from '../sharing/access';
import {
  insertSession,
  readSessions,
  type SessionInput,
  type SessionRefusal,
  type SessionsPage,
} from './sessions';

type Db = WebOptions['db'];

/**
 * The styling sessions' access path (#1359, PR A1): start_session and
 * list_sessions, each the caller's own wardrobe (a token acts as its user,
 * no ownerId, as every suggestion tool). The session actions of the plan's
 * PR B1 (set aside, done, undo) are the owner's alone and join here.
 */

/**
 * Opens a session of the actor's, or answers the open one of the same title
 * (`alreadyOpen`, logged as no change). A request not the actor's, or one
 * withdrawn, is the request's 404; past MAX_OPEN_SESSIONS sessions that
 * hold something, a 409. The title and brief are the agent's text and are
 * never logged.
 */
export async function startSession(
  { db, logger }: ActionDeps,
  actor: Actor,
  session: SessionInput,
): Promise<{ id: number; alreadyOpen: boolean }> {
  const started = await insertSession(db, actor.userId, session);
  if (!started.ok) {
    if (started.reason === 'no-request') throw new NotFound('agentRequest');
    throw new HttpError(
      409,
      t('refusal.session.tooMany', { max: MAX_OPEN_SESSIONS }),
    );
  }
  logOp(logger, actor, 'session.started', {
    sessionId: started.id,
    changed: !started.alreadyOpen,
    tokenId: session.tokenId,
    requestId: session.requestId,
  });
  return { id: started.id, alreadyOpen: started.alreadyOpen };
}

/**
 * A suggestion write's refusal of the session the agent named (plan section
 * 4.2): unknown or another owner's is the session's 404, one the owner left
 * a 409 saying how. Used by createNeed, the pick's checks and
 * proposeOutfitTo.
 */
export function namedSessionRefusal(refused: SessionRefusal): HttpError {
  if (refused.state === null) return new NotFound('session');
  return new HttpError(
    409,
    t(
      refused.state === 'set_aside'
        ? 'refusal.session.setAside'
        : 'refusal.session.done',
    ),
  );
}

/** The actor's sessions a page at a time (readSessions). */
export function listSessions(
  db: Db,
  actor: Actor,
  query: { state: SessionState | null; before: number | null },
): Promise<SessionsPage> {
  return readSessions(db, actor.userId, query);
}
