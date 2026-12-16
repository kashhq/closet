/**
 * Where a decision on a session's need leads (#1393; docs/plans/
 * 2026-12-15-session-review.md, section 4.2): the session's needs in the
 * agent's order (creation), each waiting on the owner or not, and the
 * need just decided as it stands after the decision. Pure: decide reads
 * the queue under the owner lock with the decision's own subject
 * (subjectsReadSql's `queue`), and the page routes turn the answer into
 * their 303.
 */

/** One need of a session as the queue reads it. */
export interface QueuedNeed {
  id: number;
  /** Open with an option still wanted: the owner has something to choose. */
  waiting: boolean;
}

/**
 * The first need still waiting, starting at the one just decided and
 * wrapping round to the start: the need itself while it still waits (Not
 * for me on one of three options leaves two to choose between), else the
 * next one after it, else an earlier one the owner skipped. Null once
 * nothing in the session waits: the caller lands on the session's page.
 * `current` overrides the queue's own row for that need, read before the
 * decision was written.
 */
export function nextWaitingNeed(
  queue: readonly QueuedNeed[],
  current: QueuedNeed,
): number | null {
  const at = queue.findIndex((need) => need.id === current.id);
  const rotated = at < 0 ? queue : [...queue.slice(at), ...queue.slice(0, at)];
  const next = rotated.find((need) =>
    need.id === current.id ? current.waiting : need.waiting,
  );
  return next?.id ?? null;
}
