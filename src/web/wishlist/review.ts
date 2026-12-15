import { SESSION_SET_ASIDE } from '../../wardrobe/suggestions';
import { type AgentPick, isOpenPick, isWithdrawn, type Need } from './inbox';

/**
 * A session reviewed as one list (#1393; docs/plans/2026-12-15-session-
 * review.md, sections 4.1 to 4.3): its needs in the agent's order, where
 * each stands with the owner, and how far the review has come. Read by the
 * session page (the list) and the need page (the same list beside the
 * detail from lg, and "4 of 12"). Pure over what readInbox and readNeed
 * read, so neither page sends a statement for it.
 */

/** Where a need stands with the owner, as its row says it. */
export type NeedStanding =
  | 'to-decide'
  | 'looking'
  | 'chosen'
  | 'bought'
  | 'set-aside'
  | 'withdrawn';

export function needStanding(need: Need): NeedStanding {
  switch (need.status) {
    case 'open':
      return need.picks.some(isOpenPick) ? 'to-decide' : 'looking';
    case 'resolved':
      return chosenPick(need) ? 'chosen' : 'bought';
    case 'dismissed':
      return isWithdrawn(need) ? 'withdrawn' : 'set-aside';
  }
}

/** The pick the owner chose, still on the wishlist; undefined once bought or for another state. */
export function chosenPick(need: Need): AgentPick | undefined {
  return need.status === 'resolved'
    ? need.picks.find((pick) => pick.id === need.resolvedGarmentId)
    : undefined;
}

/** The agent's pick among the need's open options: rank 1 (none when it ranked none first). */
export function agentPick(
  options: readonly AgentPick[],
): AgentPick | undefined {
  return options.find((pick) => pick.rank === 1 && isOpenPick(pick));
}

/** A note's first line: the row's one line of reasoning (the need page shows it whole). */
export function firstLine(note: string | null): string | null {
  const line = note?.trim().split('\n', 1)[0].trim();
  return line || null;
}

/**
 * The session's review list: every need but those the agent withdrew
 * (its own act, listed apart), oldest first, which is the agent's order;
 * and how many the owner decided: chosen, bought or set aside by their own
 * word (a need set aside with its session is the session's verdict, not
 * a decision of it, so it counts as still open; ownersWord's rule).
 */
export interface ReviewList {
  needs: Need[];
  decided: number;
}

export function reviewList(needs: readonly Need[]): ReviewList {
  const listed = needs.filter((need) => needStanding(need) !== 'withdrawn');
  return {
    needs: listed,
    decided: listed.filter(
      (need) =>
        need.status === 'resolved' ||
        (need.status === 'dismissed' &&
          need.dismissedReason !== SESSION_SET_ASIDE),
    ).length,
  };
}

/** A need's place in its session's list, and its neighbours: "4 of 12", previous, next. */
export interface ReviewPlace {
  position: number;
  total: number;
  previous: Need | undefined;
  next: Need | undefined;
}

/** Undefined when the need is not in the list (one the agent withdrew). */
export function reviewPlace(
  list: ReviewList,
  needId: number,
): ReviewPlace | undefined {
  const at = list.needs.findIndex((need) => need.id === needId);
  if (at < 0) return undefined;
  return {
    position: at + 1,
    total: list.needs.length,
    previous: list.needs[at - 1],
    next: list.needs[at + 1],
  };
}
