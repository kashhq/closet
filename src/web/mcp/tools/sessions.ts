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
  soleOpenSession,
  type StartedSession,
  startSession,
  withdrawSession,
} from '../../wishlist/session-actions';
import type {
  OpenSession,
  SessionInput,
  SessionSummary,
} from '../../wishlist/sessions';
import { actorOf, defineTool, type ToolContext } from '../tool';
import { rowId } from './common';

/** What the write actions take (#712): the tool's database and the Web logger its op line goes to. */
const deps = (ctx: ToolContext) => ({ db: ctx.db, logger: ctx.webLogger });

/**
 * Styling sessions (#1359; docs/plans/2026-11-30-styling-sessions.md section
 * 4): the named pieces of the agent's work. start_session opens one,
 * list_sessions reads them with where each stands, withdraw_session
 * retires one the agent no longer stands behind (#1383), and every
 * suggestion write names one (sessionIdInput) or files into the only open
 * one (sessionFor). The caller's own wardrobe, no ownerId,
 * as every suggestion tool (tools/suggestions.ts).
 */

/**
 * The session a suggestion write belongs to: create_option_group,
 * suggest_garment, suggest_outfit, finish_round and create_garment's
 * suggestion take it. Omitted, it is the only open session the calling
 * token started (sessionFor, #1490), named back in the answer
 * (defaultedSessionOut); with none or several the write is refused naming
 * them, so a stale prompt still fails loudly at its first write.
 */
export const sessionIdInput = () =>
  rowId()
    .optional()
    .describe(
      'The styling session this belongs to, from start_session or list_sessions. Omit it while exactly one session you started is open: that one is used, and the answer names it (defaultedSession).',
    );

/** A write's session: its id, and the session it fell to when none was named. */
export interface WriteSession {
  id: number;
  defaulted: OpenSession | undefined;
}

/** The session a write files into: the one it names, else the calling token's only open one. */
export async function sessionFor(
  ctx: ToolContext,
  sessionId: number | undefined,
): Promise<WriteSession> {
  if (sessionId !== undefined) return { id: sessionId, defaulted: undefined };
  const defaulted = await soleOpenSession(ctx.db, actorOf(ctx), ctx.tokenId);
  return { id: defaulted.id, defaulted };
}

/**
 * A defaulted write's answer field naming the session it used (#1490), so
 * an agent that meant another notices; nothing when the write named one.
 */
export const defaultedSessionOut = ({ defaulted }: WriteSession) =>
  defaulted && {
    defaultedSession: { id: defaulted.id, title: defaulted.title },
  };

/** start_session's write, for start_session and suggest_garment's `sessionTitle` (#1490). */
export function startSessionFor(
  ctx: ToolContext,
  session: Omit<SessionInput, 'tokenId'>,
): Promise<StartedSession> {
  return startSession(deps(ctx), actorOf(ctx), {
    ...session,
    tokenId: ctx.tokenId,
  });
}

/** start_session's title and brief, also suggest_garment's sessionTitle and sessionBrief. */
export const sessionTitleInput = () =>
  z.string().trim().min(1).max(SESSION_TITLE_MAX);
export const sessionBriefInput = () =>
  z.string().trim().min(1).max(SESSION_BRIEF_MAX);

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
    capsule: session.capsule,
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
    description: `WRITES: opens a styling session, the named piece of work every need, option and outfit you suggest belongs to ("Autumn office layers"). The owner sees each as its own card and can set it aside whole. Call it once per piece of work, then pass its id as sessionId to create_option_group, suggest_garment, suggest_outfit and finish_round (while it is the only open session they use it without one). A one-off ask needs no call: suggest_garment's sessionTitle opens it. An open session of the same title is answered (alreadyOpen), keeping its capsule and request (the answer's capsuleId, requestId). Name a request you answer (requestId) or a capsule you build (capsuleId) to link it; then check its gaps with get_closet_coverage's capsuleId. The owner may have ${MAX_OPEN_SESSIONS} open sessions that hold something: past that, this and the first need or outfit of an empty session are refused; add to one (list_sessions). A session still empty after ${EMPTY_SESSION_TTL_MS / 60_000} minutes is removed at the next start_session: fill it in the conversation that opens it.`,
    input: z.object({
      title: sessionTitleInput().describe(
        'The piece of work in a few words, shown as its card’s title and never changed: "Autumn office layers".',
      ),
      brief: sessionBriefInput()
        .optional()
        .describe('What you set out to do in it, for the owner.'),
      requestId: rowId()
        .optional()
        .describe('The request it answers, from list_agent_requests.'),
      capsuleId: rowId()
        .optional()
        .describe(
          'The capsule it builds, from list_capsules or set_capsule_membership.',
        ),
    }),
    writes: true,
    // The same title again answers the open session (alreadyOpen).
    idempotent: true,
    async run({ title, brief, requestId, capsuleId }, ctx) {
      const started = await startSessionFor(ctx, {
        title,
        brief: brief ?? null,
        requestId: requestId ?? null,
        capsuleId: capsuleId ?? null,
      });
      return {
        id: started.id,
        capsuleId: started.capsuleId,
        requestId: started.requestId,
        ...(started.alreadyOpen && { alreadyOpen: true }),
      };
    },
  }),

  defineTool({
    name: 'list_sessions',
    title: 'List your styling sessions',
    description: `The owner's styling sessions that hold something, open first (newest first), then past ones by when the owner decided them, at most ${SESSIONS_PAGE_SIZE}; \`next\` back as \`before\` for more, \`state\` to filter. Each: id, title, brief, state, requestId, capsule, latestRound (summary and questions; an answer comes as a request about the session) and counts (needsOpen, stillLooking, readyToBuy, outfitsWaiting, decided). States: \`open\`, you may add to it; \`done\`, the owner decided all of it; \`set_aside\`, the owner turned this batch down, not its items, which may be suggested again in another session; \`withdrawn\`, you withdrew it: no signal, and the owner may Undo it. Continue an open one rather than starting another for the same work.`,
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
      "WRITES: retires one of your open styling sessions you no longer stand behind (the owner asked you to start fresh, or the plan changed): every undecided need with its open options and every outfit still `proposed` are withdrawn at once, and the session becomes `withdrawn`. What the owner decided stays. Nothing is deleted: the owner sees it withdrawn and may Undo it. It teaches nothing: no 'never again', and none of it appears in get_suggestion_feedback. Use it instead of withdrawing need by need (withdraw_suggestion). Refused (409) when the session is not open (done, set aside or withdrawn already). Answers the session's new state and how many needs and outfits it withdrew.",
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
