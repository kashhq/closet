import type { Db } from '../../db/client';
import type { Logger } from '../../logger';
import { OwnerLockTimeout } from '../errors';
import type { AgentLabel } from '../write-origin';
import type { DeviceMessage, PushSender } from '../push/sender';
import { sessionUrl } from '../wardrobe/urls';
import { roundPushBody, roundPushTitle } from './round-text';
import {
  finishRound,
  type QuietRound,
  quietRounds,
  type RoundCounts,
} from './rounds';

/**
 * How a round of the agent's ends (#337): its one notification, the same
 * whichever end it had, and the quiet close. The agent ends a round with
 * finish_round (src/web/mcp/tools/suggestions.ts), but an agent with its
 * own prompt may never call it (2026-10-06: 7 picks and 3 outfits, then
 * nothing, so no card and no notification). So the minute timer closes a
 * round the agent left open once it has been quiet for QUIET_PERIOD_MS,
 * through the same writer (finishRound) and the same notification.
 */

/**
 * How long an open round must go without an agent write before the server
 * closes it. Long enough that an agent between two writes (a slow product
 * page, its own research) is not cut off mid-round. An agent calling
 * finish_round later finds its round closed already: round: null, its
 * summary unsaid.
 */
export const QUIET_PERIOD_MS = 30 * 60_000;

/**
 * A session's newer round replaces its unread notification, one session's
 * never another's (the reminders' tags are today-morning, today-evening).
 * The id is opaque: the tag names nothing.
 */
export function roundTag(sessionId: number): string {
  return `agent-round-${sessionId}`;
}
/** A round's notification is worth a day: past it, Today's card says it. */
const ROUND_TTL_SECONDS = 24 * 60 * 60;

/** A stored round, as finishRound answers it, and whose. */
export interface EndedRound extends RoundCounts {
  ownerId: number;
  id: number;
  agent: AgentLabel | null;
  sessionId: number;
  /** The session's title, which the body names. */
  title: string;
}

function roundMessage(round: EndedRound): DeviceMessage {
  return {
    userId: round.ownerId,
    devices: 'agent-rounds',
    payload: {
      title: roundPushTitle(round.agent),
      body: roundPushBody(round.title, round),
      url: sessionUrl(round.sessionId, undefined),
      tag: roundTag(round.sessionId),
    },
    options: { ttlSeconds: ROUND_TTL_SECONDS },
  };
}

/**
 * Each round's one notification (doc section 4 A), in one batch
 * (sendEach: one read of the devices): to its owner's devices taking
 * The agent's rounds, tagged by session so its newer round replaces an unread one, kept a
 * day by the push service. After the rounds' commit: a failed send never
 * undoes a round, it is logged (the sender's own lines say which device).
 * How many devices each reached, in the rounds' order; none without
 * PWA_ENABLED.
 */
export async function notifyRounds(
  push: PushSender | undefined,
  logger: Logger,
  rounds: readonly EndedRound[],
): Promise<number[]> {
  if (!push || rounds.length === 0) return rounds.map(() => 0);
  try {
    const reports = await push.sendEach(rounds.map(roundMessage));
    return reports.map((report) => report.delivered);
  } catch (error) {
    logger.error(
      { err: error },
      `Round(s) ${rounds.map((round) => `${round.id} of user ${round.ownerId}`).join(', ')}: notification not sent`,
    );
    return rounds.map(() => 0);
  }
}

export interface RoundCloseDeps {
  db: Db;
  /** Undefined without PWA_ENABLED: rounds close, nobody is told. */
  push: PushSender | undefined;
  /** Context `Agent`. */
  logger: Logger;
}

/**
 * One minute's quiet close: the styling sessions whose round has been open
 * and quiet since `now` less QUIET_PERIOD_MS (quietRounds, one statement
 * across owners, nothing logged when it finds none), each round stored by
 * finishRound as the session's newest write's token, with no summary and
 * the feedback cursor unmoved, then every notification in one batch. A
 * session's failure is logged and the others still close, and then the
 * run throws (QuietCloseFailed), so the job's metric records a failure; a
 * busy owner lock defers that one to the next minute, no failure. Started
 * by server.ts only; a spec calls it with the instant it wants. How many
 * rounds it closed.
 */
export async function closeQuietRounds(
  deps: RoundCloseDeps,
  now: Date,
): Promise<number> {
  const open = await quietRounds(
    deps.db,
    new Date(now.getTime() - QUIET_PERIOD_MS),
  );
  const closed: (EndedRound & { tokenId: number | null })[] = [];
  const failed: Pick<QuietRound, 'ownerId' | 'sessionId'>[] = [];
  for (const { ownerId, sessionId, tokenId } of open) {
    const which = `Quiet round of session ${sessionId} of user ${ownerId}`;
    try {
      const finished = await finishRound(deps.db, ownerId, sessionId, {
        tokenId,
        summary: null,
        questions: null,
        feedbackUntil: null,
      });
      // Only when its agent's finish_round, or the owner's decisions, came
      // between the read and the lock (the session is the owner's: the
      // read found its rows).
      if (!finished.ok) {
        deps.logger.info(`${which} had nothing left to close`);
        continue;
      }
      closed.push({ ...finished, ownerId, tokenId });
    } catch (error) {
      if (error instanceof OwnerLockTimeout) {
        deps.logger.warn(`${which} deferred: ${error.logDetail}`);
        continue;
      }
      deps.logger.error({ err: error }, `${which} not closed`);
      failed.push({ ownerId, sessionId });
    }
  }
  const notified = await notifyRounds(deps.push, deps.logger, closed);
  closed.forEach((round, index) => {
    deps.logger.info(
      `Round ${round.id} of session ${round.sessionId} of user ${round.ownerId} closed after ${QUIET_PERIOD_MS / 60_000} quiet minutes (token ${round.tokenId ?? 'deleted'}): ${round.outfits} outfits, ${round.pieces} pieces, ${notified[index]} devices notified`,
    );
  });
  if (failed.length > 0) throw new QuietCloseFailed(failed, open.length);
  return closed.length;
}

/** A run in which some sessions' rounds failed to close (each logged with its error); the others closed. */
export class QuietCloseFailed extends Error {
  constructor(
    readonly failed: readonly Pick<QuietRound, 'ownerId' | 'sessionId'>[],
    open: number,
  ) {
    super(
      `${failed.length} of ${open} quiet round(s) not closed (${failed.map((round) => `session ${round.sessionId} of user ${round.ownerId}`).join(', ')})`,
    );
    this.name = 'QuietCloseFailed';
  }
}
