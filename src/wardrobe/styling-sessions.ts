/**
 * Styling sessions (#1359; docs/plans/2026-11-30-styling-sessions.md): the
 * named unit of an agent's work, stored as styling_session (a check lists
 * SESSION_STATES). Its needs (option_group.session_id), outfits
 * (outfit.session_id) and rounds (agent_round.session_id) name it; a pick is
 * its need's. Opened by start_session (src/web/wishlist/sessions.ts) and
 * moved afterwards only by the owner (set aside, done, undo: the machine
 * and its one writer land with the plan's PR B1). Pure.
 */

export const SESSION_STATES = ['open', 'set_aside', 'done'] as const;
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
 * cap is judged at start_session only.
 */
export const MAX_OPEN_SESSIONS = 5;

/** list_sessions' page. */
export const SESSIONS_PAGE_SIZE = 20;

/**
 * The session drizzle/0079 filed every owner's earlier agent rows into, and
 * the one the A1 bridge opens for a write made with no session open
 * (sessionTargetSql). Stored data, like a seed persona's names: the app is
 * English only.
 */
export const EARLIER_SESSION_TITLE = 'Earlier suggestions';
