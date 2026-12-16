import { t, type Translated } from '../i18n';
import { sessionOutfitsUrl } from '../outfits/urls';
import { sessionUrl } from '../wardrobe/urls';
import { type AgentLabel, agentName } from '../write-origin';
import type { RoundCounts } from './rounds';

/**
 * How an agent's round is said and where it leads (#337; per styling
 * session since #1359's PR C), the same on Today's card and in its
 * notification: "Autumn office layers: 3 outfits, 7 pieces", leading to
 * the session's page (at its outfits when it brought some, #1395).
 */

/** "3 outfits, 7 pieces", "1 outfit", "7 pieces": only what there is. */
export function roundWhat({ outfits, pieces }: RoundCounts): Translated {
  const outfitText =
    outfits === 1
      ? t('agent.round.OUTFITS_ONE')
      : t('agent.round.OUTFITS', { count: outfits });
  const pieceText =
    pieces === 1
      ? t('agent.round.PIECES_ONE')
      : t('agent.round.PIECES', { count: pieces });
  if (pieces === 0) return outfitText;
  if (outfits === 0) return pieceText;
  return t('agent.round.BOTH', { outfits: outfitText, pieces: pieceText });
}

/**
 * A row of Today's session card: "Dana’s agent · Autumn office layers: 3
 * outfits, 7 pieces to consider". Sentence-initial, so an agent with no
 * token ("Your agent") has its own key rather than a capitalised fallback
 * name.
 */
export function roundCard(
  agent: AgentLabel | null,
  title: string,
  counts: RoundCounts,
): Translated {
  const what = roundWhat(counts);
  return agent
    ? t('agent.round.CARD', { agent: agentName(agent), title, what })
    : t('agent.round.CARD_UNNAMED', { title, what });
}

/** The push title: the same two-key split as roundCard. */
export function roundPushTitle(agent: AgentLabel | null): Translated {
  return agent
    ? t('agent.round.PUSH_TITLE', { agent: agentName(agent) })
    : t('agent.round.PUSH_TITLE_UNNAMED');
}

/**
 * The push body: "Autumn office layers: 3 outfits, 7 pieces". The title is
 * the agent's words (at most SESSION_TITLE_MAX characters), never the
 * owner's; the lock screen shows no summary and no question, as the
 * request's push never shows the answer (src/web/requests/AGENTS.md).
 */
export function roundPushBody(title: string, counts: RoundCounts): Translated {
  return t('agent.round.PUSH_BODY', { title, what: roundWhat(counts) });
}

/** Where Review goes: the session's page, at its outfits when the round brought some (#1395). */
export function roundReviewPath(
  sessionId: number,
  { outfits }: RoundCounts,
): string {
  return outfits > 0
    ? sessionOutfitsUrl(sessionId)
    : sessionUrl(sessionId, undefined);
}
