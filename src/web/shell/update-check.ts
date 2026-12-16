/**
 * When an open app asks whether a new service worker was deployed (#1398).
 * The browser checks `sw.js` by itself only on a full document load, and a
 * tap in the app is a boosted swap, so an installed app left open (a phone
 * resumes it for days) would see a deploy only on a relaunch. pwa.ts
 * (views/assets/page/) asks `registration.update()` when the app comes back
 * to the foreground or online, and every UPDATE_CHECK_INTERVAL_MS while it stays there,
 * through this rule; a found worker then waits for the user's Reload like
 * any other (updates.md): a check never reloads or activates anything.
 *
 * Pure (no DOM, no timers): unit-tested in update-check.spec.ts.
 */

/** While the app stays in the foreground, how often it asks. */
export const UPDATE_CHECK_INTERVAL_MS = 30 * 60_000;

/**
 * The least time between two checks: switching apps fires `visible` often,
 * and the load itself just fetched `sw.js` (the registration's own check).
 */
export const UPDATE_CHECK_MIN_GAP_MS = 5 * 60_000;

export interface UpdateCheckDeps {
  /** `registration.update()`: fetches `sw.js` and installs a changed one. */
  check: () => Promise<unknown>;
  /** The page is visible and the heartbeat says online. */
  canCheck: () => boolean;
  now: () => number;
  /** Told of a failed check (an unreachable server between heartbeats). */
  onError: (error: unknown) => void;
}

/**
 * Returns the trigger: it checks (and answers true) only while `canCheck`,
 * at least UPDATE_CHECK_MIN_GAP_MS after the last check or the page's load
 * (the moment this is made), and never while one is in flight.
 */
export function updateChecker(deps: UpdateCheckDeps): () => boolean {
  let lastAt = deps.now();
  let inFlight = false;
  return () => {
    if (inFlight || !deps.canCheck()) return false;
    const now = deps.now();
    if (now - lastAt < UPDATE_CHECK_MIN_GAP_MS) return false;
    lastAt = now;
    inFlight = true;
    deps
      .check()
      .catch(deps.onError)
      .finally(() => {
        inFlight = false;
      });
    return true;
  };
}
