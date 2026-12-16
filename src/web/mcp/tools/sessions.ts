import * as z from 'zod';
import {
  EMPTY_SESSION_TTL_MS,
  MAX_OPEN_SESSIONS,
  SESSION_BRIEF_MAX,
  SESSION_STATES,
  SESSION_TITLE_MAX,
  SESSIONS_PAGE_SIZE,
} from '../../../wardrobe/styling-sessions';
import { agentNameOf } from '../../write-origin';
import {
  listSessions,
  startSession,
  withdrawSession,
} from '../../wishlist/session-actions';
import type { SessionSummary } from '../../wishlist/sessions';
import { actorOf, defineTool, type ToolContext } from '../tool';
import { rowId } from './common';

/** What the write actions take (#712): the tool's database and the Web logger its op line goes to. */
const deps = (ctx: ToolContext) => ({ db: ctx.db, logger: ctx.webLogger });

/**
 * Styling sessions (#1359; docs/plans/2026-11-30-styling-sessions.md section
 * 4): the named pieces of the agent's work. start_session opens one,
 * list_sessions reads them with where each stands, withdraw_session
 * retires one the agent no longer stands behind (#1383), and every
 * suggestion write names one (sessionIdInput). The caller's own wardrobe, no ownerId,
 * as every suggestion tool (tools/suggestions.ts).
 */

/**
 * What an agent that left sessionId out is told (plan section 4.2, the
 * owner's decision 3: no Unsorted bucket): the SDK refuses the call with
 * it before the tool runs, so a stale prompt fails loudly at its first
 * write.
 */
export const SESSION_REQUIRED =
  'Every suggestion belongs to a styling session: call start_session(title, brief) once for this piece of work, then pass its id as sessionId.';

/**
 * The session a suggestion write belongs to: create_option_group,
 * suggest_garment, suggest_outfit and finish_round require it.
 */
export const sessionIdInput = () =>
  rowId(SESSION_REQUIRED).describe(
    'The styling session this belongs to, from start_session (or an open one from list_sessions).',
  );

/** A read's optional scope to one session (list_suggestions, get_suggestion_feedback). */
export const sessionScopeInput = () =>
  rowId()
    .optional()
    .describe(
      'Only this styling session’s, from start_session or list_sessions.',
    );

/** A Postgres JSON instant as every tool answers one: ISO 8601, UTC. */
const iso = (instant: string) => new Date(instant).toISOString();

/** A session as list_sessions answers it; a request's session subject too (tools/requests.ts). */
export function sessionOut(session: SessionSummary) {
  return {
    id: session.id,
    title: session.title,
    brief: session.brief,
    state: session.state,
    agent: agentNameOf(session.agent) ?? null,
    createdAt: iso(session.createdAt),
    decidedAt: session.decidedAt === null ? null : iso(session.decidedAt),
    requestId: session.requestId,
    latestRound: session.latestRound && {
      id: session.latestRound.id,
      finishedAt: iso(session.latestRound.finishedAt),
      summary: session.latestRound.summary,
      questions: session.latestRound.questions,
    },
    counts: session.counts,
  };
}

export const sessionTools = [
  defineTool({
    name: 'start_session',
    title: 'Start a styling session',
    description: `WRITES: opens a styling session, the named piece of work every need, option and outfit you suggest belongs to ("Autumn office layers"). The owner sees each session as its own card and can set it aside whole. Call it once per piece of work, then pass its id as sessionId to create_option_group, suggest_garment, suggest_outfit and finish_round. An open session of the same title is answered, not duplicated (alreadyOpen). Name a request you are answering (requestId, from list_agent_requests) to link it. The owner may have ${MAX_OPEN_SESSIONS} open sessions that hold something: past that, this and the first need or outfit of an empty session are refused; add to one of them (list_sessions) instead. A session still empty ${EMPTY_SESSION_TTL_MS / 60_000} minutes after it started is removed at the next start_session: fill it in the conversation that opens it.`,
    input: z.object({
      title: z
        .string()
        .trim()
        .min(1)
        .max(SESSION_TITLE_MAX)
        .describe(
          'The piece of work in a few words, shown as its card’s title and never changed: "Autumn office layers".',
        ),
      brief: z
        .string()
        .trim()
        .min(1)
        .max(SESSION_BRIEF_MAX)
        .optional()
        .describe('What you set out to do in it, for the owner.'),
      requestId: rowId()
        .optional()
        .describe('The request it answers, from list_agent_requests.'),
    }),
    writes: true,
    // The same title again answers the open session (alreadyOpen).
    idempotent: true,
    async run({ title, brief, requestId }, ctx) {
      const started = await startSession(deps(ctx), actorOf(ctx), {
        title,
        brief: brief ?? null,
        requestId: requestId ?? null,
        tokenId: ctx.tokenId,
      });
      return started.alreadyOpen
        ? { id: started.id, alreadyOpen: true }
        : { id: started.id };
    },
  }),

  defineTool({
    name: 'list_sessions',
    title: 'List your styling sessions',
    description: `The owner's styling sessions that hold something, open first (newest first), then past ones by when the owner decided them, at most ${SESSIONS_PAGE_SIZE}; \`next\` back as \`before\` for more, \`state\` to filter. Each: id, title, brief, state, agent, createdAt, decidedAt, requestId (the request it answers), latestRound (id, finishedAt, summary, questions: an answer to one of them comes as a request about the session, its answers naming the round and the question) and counts: needsOpen (with options to decide), stillLooking (open needs with no option), readyToBuy (chosen, not bought yet), outfitsWaiting, decided. States: \`open\`, you may add to it; \`done\`, the owner decided all of it (get_suggestion_feedback says how); \`set_aside\`, the owner turned this batch down, not its items: they are set aside \`session_set_aside\` and may be suggested again in another session (only a per-item reason means never again); \`withdrawn\`, you withdrew it (withdraw_session): no signal, its items may be suggested again, and the owner may Undo it. Continue an open one rather than starting another for the same work.`,
    input: z.object({
      state: z
        .enum(SESSION_STATES)
        .optional()
        .describe('Only the sessions in this state.'),
      before: rowId().optional().describe('The `next` of the previous page.'),
    }),
    writes: false,
    async run({ state, before }, ctx) {
      const page = await listSessions(ctx.db, actorOf(ctx), {
        state: state ?? null,
        before: before ?? null,
      });
      return { sessions: page.sessions.map(sessionOut), next: page.next };
    },
  }),

  defineTool({
    name: 'withdraw_session',
    title: 'Withdraw a styling session',
    description:
      "WRITES: retires one of your open styling sessions you no longer stand behind (the owner asked you to start fresh, or the plan changed): every need the owner has not decided, with its open options, and every outfit still `proposed` are withdrawn at once, with any other proposed outfit holding an option it withdraws, and the session becomes `withdrawn`. What the owner decided stays as it is: chosen, bought, set aside, loved or sent back. Nothing is deleted: the owner sees the session “withdrawn by your agent” and may Undo it, which brings back exactly what it took. It teaches nothing: no 'never again' (you may suggest the needs and products again, in a new session) and none of it appears in get_suggestion_feedback. Use it instead of withdrawing need by need (withdraw_suggestion). Refused (409) when the session is not open (done, set aside or withdrawn already). Answers the session's new state and how many needs and outfits it withdrew.",
    input: z.object({
      sessionId: rowId().describe('An open session, from list_sessions.'),
    }),
    writes: true,
    // A second call finds it withdrawn: a 409, nothing written.
    idempotent: false,
    async run({ sessionId }, ctx) {
      const withdrawn = await withdrawSession(
        deps(ctx),
        actorOf(ctx),
        sessionId,
        ctx.tokenId,
      );
      return { id: sessionId, state: 'withdrawn', ...withdrawn };
    },
  }),
];
