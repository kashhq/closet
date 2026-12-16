/**
 * What one window of the app knows of an update, and what each event asks
 * of pwa.ts (views/assets/page/): the toast, a skip-waiting post or a
 * reload. Pure, over any worker handle, so its rules are unit-tested
 * (update-flow.spec.ts) without a browser; pwa.ts does what it answers.
 *
 * Phases: `none`; `waiting` (a new worker is installed and the toast offers
 * it); `active` (the new worker already controls this page: another window
 * accepted it and clientsClaim took this one too, without reloading it, so
 * Reload has nothing left to activate and only reloads). updates.md has the
 * why of each rule; the two that bit (#1398 review):
 * - A worker is an update only when another worker was active, or
 *   controlled the page, when it was found. The app's first worker passes
 *   `installed` on its way to activating, and offering it made the
 *   clientsClaim that follows reload the page.
 * - Only the worker this window saw waiting taking control is the update;
 *   any other new controller is the active worker claiming the page.
 */

export type UpdatePhase = 'none' | 'waiting' | 'active';

export interface UpdateFlow<W> {
  readonly phase: UpdatePhase;
  /**
   * A worker reached `installed` and is waiting. `hadPrior`: a worker was
   * active or controlled this page when it was found. Answers whether to
   * show the toast (once per worker).
   */
  found(sw: W, hadPrior: boolean): 'show-toast' | 'none';
  /** The toast's Reload: activate the waiting worker, or only reload. */
  accept(): 'skip-waiting' | 'reload' | 'none';
  /**
   * A new controller took the page: reload when it is the accepted update,
   * keep offering the toast when another window accepted it, else nothing.
   */
  controlling(controller: W | null): 'reload' | 'show-toast' | 'none';
}

export function updateFlow<W>(): UpdateFlow<W> {
  let phase: UpdatePhase = 'none';
  let waiting: W | null = null;
  let accepted = false;
  return {
    get phase() {
      return phase;
    },
    found(sw, hadPrior) {
      if (!hadPrior || sw === waiting) return 'none';
      phase = 'waiting';
      waiting = sw;
      accepted = false;
      return 'show-toast';
    },
    accept() {
      if (phase === 'active') return 'reload';
      if (phase === 'none') return 'none';
      accepted = true;
      return 'skip-waiting';
    },
    controlling(controller) {
      if (phase === 'none') return 'none';
      if (phase === 'waiting' && controller !== waiting) return 'none';
      if (accepted) return 'reload';
      phase = 'active';
      return 'show-toast';
    },
  };
}
