import { type Static, Type } from '@sinclair/typebox';
import {
  SESSION_STATES,
  type SessionEvent,
} from '../../wardrobe/styling-sessions';
import { literals, withoutNulls } from '../api/resource';
import { agentNameOf } from '../write-origin';
import type { SessionView } from './session-actions';
import type { SessionRound, SessionsPage, SessionSummary } from './sessions';
import { toWishlistResource, Wishlist } from './wishlist-resource';

/**
 * The API's styling session resources and inputs (#1359; plan section 10),
 * mapped from what list_sessions and a session's read answer: camelCase,
 * null fields left out. The agent's text (title, brief, summaries and
 * questions) is read by whoever reads the wishlist, as the agent's notes.
 */

const RoundResource = Type.Object(
  {
    id: Type.Integer({
      description:
        'What a request answering one of its questions names (NewAgentRequest `answers.roundId`)',
    }),
    finishedAt: Type.String({ format: 'date-time' }),
    summary: Type.Optional(Type.String({ description: 'The agent’s line' })),
    questions: Type.Optional(
      Type.Array(Type.String(), {
        description:
          "What the agent needs you to tell it before its next round: answered by a request about the session whose `answers` names the round and the question's position from 1",
      }),
    ),
  },
  { title: 'StylingSessionRound' },
);

function toRound(round: SessionRound): Static<typeof RoundResource> {
  return withoutNulls(round);
}

const StylingSession = Type.Object(
  {
    id: Type.Integer(),
    title: Type.String(),
    brief: Type.Optional(
      Type.String({ description: 'What the agent set out to do' }),
    ),
    state: literals(SESSION_STATES, {
      description:
        '`open` while the agent works in it; `set_aside`, you turned the batch down (its waiting needs and outfits set aside with it); `done`, you decided all of it; `withdrawn`, your agent took it back (its undecided needs, their options and its proposed outfits withdrawn with it)',
    }),
    /** The agent that started it, as you may see it. */
    agent: Type.Optional(Type.String()),
    createdAt: Type.String({ format: 'date-time' }),
    decidedAt: Type.Optional(
      Type.String({
        format: 'date-time',
        description:
          'When it was set aside, done or withdrawn; absent while open',
      }),
    ),
    requestId: Type.Optional(
      Type.Integer({ description: 'The request of yours it answers' }),
    ),
    capsule: Type.Optional(
      Type.Object(
        {
          id: Type.Integer(),
          name: Type.String(),
          owned: Type.Optional(
            Type.Integer({ description: 'Its pieces in the closet' }),
          ),
          toBuy: Type.Optional(
            Type.Integer({ description: 'Its pieces still on the wishlist' }),
          ),
          openNeeds: Type.Optional(
            Type.Integer({
              description:
                'This session’s needs still open, with options or still looked for',
            }),
          ),
        },
        {
          title: 'StylingSessionCapsule',
          description: 'The capsule it builds',
        },
      ),
    ),
    latestRound: Type.Optional(RoundResource),
    counts: Type.Object(
      {
        needsOpen: Type.Integer({ description: 'Open needs with options' }),
        stillLooking: Type.Integer({
          description: 'Open needs the agent is still looking for',
        }),
        readyToBuy: Type.Integer({ description: 'Chosen, not bought yet' }),
        outfitsWaiting: Type.Integer(),
        decided: Type.Integer({
          description:
            'Needs chosen, bought or set aside, and outfits saved, loved or declined',
        }),
      },
      { title: 'StylingSessionCounts' },
    ),
  },
  {
    title: 'StylingSession',
    description:
      'A styling session: the named piece of work your agent brought its needs, options and outfits in',
  },
);

function toSession(session: SessionSummary): Static<typeof StylingSession> {
  return withoutNulls({
    id: session.id,
    title: session.title,
    brief: session.brief,
    state: session.state,
    agent: agentNameOf(session.agent),
    createdAt: session.createdAt,
    decidedAt: session.decidedAt,
    requestId: session.requestId,
    capsule: session.capsule,
    latestRound: session.latestRound && toRound(session.latestRound),
    counts: session.counts,
  });
}

export const StylingSessionsPage = Type.Object(
  {
    sessions: Type.Array(StylingSession, {
      description:
        'Open first, newest first; then past ones by when you decided them, newest first',
    }),
    next: Type.Optional(
      Type.Integer({ description: 'Back as `before` for the next page' }),
    ),
  },
  { title: 'StylingSessionsPage' },
);

export function toSessionsPage(
  page: SessionsPage,
): Static<typeof StylingSessionsPage> {
  return withoutNulls({
    sessions: page.sessions.map(toSession),
    next: page.next,
  });
}

export const StylingSessionDetail = Type.Object(
  {
    session: StylingSession,
    rounds: Type.Array(RoundResource, {
      description: 'Every round the agent reported, newest first',
    }),
    needs: Wishlist,
  },
  {
    title: 'StylingSessionDetail',
    description:
      'A session with its rounds, and its needs in the Wishlist’s sections (no own items: those are in no session)',
  },
);

export function toSessionDetailResource({
  session,
  inbox,
}: SessionView): Static<typeof StylingSessionDetail> {
  const { rounds, ...summary } = session;
  return {
    session: toSession(summary),
    rounds: rounds.map(toRound),
    needs: toWishlistResource(inbox),
  };
}

/** The API's session moves, as the machine names them. */
export const SESSION_DECISIONS = {
  set_aside: 'set-aside',
  done: 'done',
  undo: 'undo',
} as const satisfies Record<string, SessionEvent>;
const SESSION_DECISION_EVENTS = [
  'set_aside',
  'done',
  'undo',
] as const satisfies readonly (keyof typeof SESSION_DECISIONS)[];

export const SessionDecisionInput = Type.Object(
  {
    event: literals(SESSION_DECISION_EVENTS, {
      description:
        '`set_aside` while something waits on you (its waiting needs and outfits set aside with it: no signal about each to the agent); `done` once nothing does; `undo` a session set aside, done or withdrawn by your agent (what its Set aside or withdrawal took back)',
    }),
  },
  { title: 'StylingSessionDecision' },
);

export const SessionDecisionMade = Type.Object(
  {
    state: literals(SESSION_STATES),
    needs: Type.Integer({ description: 'Needs set aside or restored' }),
    outfits: Type.Integer({ description: 'Outfits set aside or restored' }),
    kept: Type.Integer({
      description:
        'Needs an Undo left set aside: another need, or one of its options’ links, has come round since',
    }),
  },
  { title: 'StylingSessionDecisionMade' },
);
