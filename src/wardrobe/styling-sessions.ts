/**
 * Styling sessions (#1359; docs/plans/2026-11-30-styling-sessions.md): the
 * named unit of an agent's work, stored as styling_session (a check lists
 * SESSION_STATES). Its needs (option_group.session_id), outfits
 * (outfit.session_id) and rounds (agent_round.session_id) name it; a pick is
 * its need's. Opened by start_session (src/web/wishlist/sessions.ts), an
 * empty one deleted once abandoned (EMPTY_SESSION_TTL_MS), and moved
 * afterwards through sessionTransition and its one writer,
 * transitionSession (src/web/wishlist/session-transitions.ts): by the
 * owner (Set aside, Done, Undo), and by the agent only to withdraw its own
 * open session (withdraw_session, #1383). Pure.
 *
 *              set-aside (something waits)          done (nothing waits)
 *     open ───────────────────────────▶ set_aside   open ──────────────▶ done
 *       ▲ ◀───────────── undo ───────────┘            ▲ ◀──── undo ──────┘
 *
 *              withdraw (the agent's)
 *     open ───────────────────────────▶ withdrawn
 *       ▲ ◀───────────── undo ───────────┘
 *
 *   event      takes                              writes
 *   set-aside  an open session with something     state set_aside, decided_at now;
 *              waiting on the owner               every waiting item of it set
 *                                                 aside `session_set_aside` at
 *                                                 that instant
 *   done       an open session with nothing       state done, decided_at now;
 *              waiting                            nothing else
 *   withdraw   an open session, waiting or not    state withdrawn, decided_at now;
 *              (the agent retires its own work)   its open needs with their open
 *                                                 options and its `proposed`
 *                                                 outfits withdrawn at that
 *                                                 instant; what the owner
 *                                                 decided untouched
 *   undo       a set_aside session                state open, decided_at null; the
 *                                                 items set aside at its
 *                                                 decided_at restored
 *   undo       a withdrawn session                state open, decided_at null; the
 *                                                 items withdrawn at its
 *                                                 decided_at restored
 *   undo       a done session                     state open, decided_at null
 *
 * Refused: set-aside with nothing waiting (Done finishes it), done with
 * something waiting (decide or set aside first), an undo that would open a
 * second session of its title (the agent started one since, as the
 * refusal of a write into a past session tells it to) or pass
 * MAX_OPEN_SESSIONS (ReopenBar), and any move from a state that does not
 * take it (a stale page, a double tap, a withdrawal of a session already
 * past). So a session offers the owner
 * exactly one of Set aside and Done: Done means "I decided all of it", Set
 * aside "not this", which is what the agent reads apart (list_sessions);
 * withdrawn is neither: the agent's housekeeping, no signal.
 * What waits is sessionWaitingSql's: an open need, or an agent outfit the
 * From the agent cards hold; a need chosen and not bought waits in Ready
 * to buy, not on a decision.
 */

export const SESSION_STATES = [
  'open',
  'set_aside',
  'done',
  'withdrawn',
] as const;
export type SessionState = (typeof SESSION_STATES)[number];

/**
 * A session's title, trimmed: never changed after its insert, so a badge
 * in a cached page never goes stale (styling_session_title_check).
 */
export const SESSION_TITLE_MAX = 80;
/** The agent's intent for the session (styling_session_brief_check). */
export const SESSION_BRIEF_MAX = 1000;
/** What a round asks the owner before the next (agent_round_questions_check). */
export const SESSION_QUESTIONS_MAX = 3;
export const SESSION_QUESTION_MAX = 200;

/**
 * The most open sessions an owner may have that hold something: an empty
 * one is not counted (a retried or abandoned start costs nothing), so the
 * cap is judged at start_session and again at a session's first row
 * (namedSessionSql, src/web/wishlist/sessions.ts).
 */
export const MAX_OPEN_SESSIONS = 5;

/**
 * How long an open session may hold nothing before the owner's next
 * start_session deletes it as abandoned (insertSession, #1374): an agent
 * fills a session within its conversation, so the quiet close's 30 minutes.
 */
export const EMPTY_SESSION_TTL_MS = 30 * 60_000;

/** list_sessions' page. */
export const SESSIONS_PAGE_SIZE = 20;

export const SESSION_EVENTS = [
  'set-aside',
  'done',
  'withdraw',
  'undo',
] as const;
export type SessionEvent = (typeof SESSION_EVENTS)[number];

/** The owner's moves; `withdraw` is the agent's alone (withdraw_session). */
export type OwnerSessionEvent = Exclude<SessionEvent, 'withdraw'>;

/**
 * What a move does to the session's items: set them aside or withdraw
 * them, put back exactly what either took (`restore-set-aside`,
 * `restore-withdrawn`), or nothing.
 */
export type SessionItems =
  | 'set-aside'
  | 'withdraw'
  | 'restore-set-aside'
  | 'restore-withdrawn'
  | 'none';

/** What an undo puts back, by the state it leaves. */
const RESTORED: Record<Exclude<SessionState, 'open'>, SessionItems> = {
  set_aside: 'restore-set-aside',
  withdrawn: 'restore-withdrawn',
  done: 'none',
};

/**
 * Why a past session may not open again (reopenBarSql,
 * src/web/wishlist/sessions.ts): another open session holds its title
 * now (styling_session_owner_id_lower_title_unique allows one), or it
 * holds something and MAX_OPEN_SESSIONS others that do are open.
 */
export type ReopenBar = 'title-open' | 'too-many';

export type SessionRefusalReason =
  /** Set aside with nothing waiting: Done finishes it. */
  | 'nothing-waiting'
  /** Done with something waiting: decide or set aside what is open first. */
  | 'still-waiting'
  /** The state does not take the move (a stale page, a double tap, a past session withdrawn). */
  | 'not-allowed'
  /** Undo of a session that may not open again. */
  | ReopenBar;

export type SessionTransition =
  | { ok: true; from: SessionState; to: SessionState; items: SessionItems }
  | { ok: false; reason: SessionRefusalReason };

const NOT_ALLOWED = { ok: false, reason: 'not-allowed' } as const;

/**
 * The session's move on `event`, given whether anything of it waits on the
 * owner (sessionWaitingSql) and why it may not open again (null: it may),
 * or why it is refused.
 */
export function sessionTransition(
  state: SessionState,
  event: SessionEvent,
  waiting: boolean,
  reopenBar: ReopenBar | null,
): SessionTransition {
  switch (event) {
    case 'set-aside':
      if (state !== 'open') return NOT_ALLOWED;
      return waiting
        ? { ok: true, from: state, to: 'set_aside', items: 'set-aside' }
        : { ok: false, reason: 'nothing-waiting' };
    case 'done':
      if (state !== 'open') return NOT_ALLOWED;
      return waiting
        ? { ok: false, reason: 'still-waiting' }
        : { ok: true, from: state, to: 'done', items: 'none' };
    case 'withdraw':
      if (state !== 'open') return NOT_ALLOWED;
      return { ok: true, from: state, to: 'withdrawn', items: 'withdraw' };
    case 'undo':
      if (state === 'open') return NOT_ALLOWED;
      if (reopenBar !== null) return { ok: false, reason: reopenBar };
      return { ok: true, from: state, to: 'open', items: RESTORED[state] };
  }
}
