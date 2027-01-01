/**
 * Where a photo's background-removed cutout stands, and the one function
 * that decides every change to it. Stored on the photo's `file` row
 * (cutout_status, cutout_attempts, cutout_job_version, cutout_worker,
 * variant_key; src/db/schema.ts) and changed only through applyCutoutEvent
 * (src/cutout/queries.ts), which locks the row, asks transition() and
 * writes what it answers. Nothing else writes those columns.
 *
 *   none, ready, edited ──redo──▶ pending ──succeed──▶ ready
 *                      ▲  │  └──fail─────▶ failed
 *                      │  ├─start   (a job begins: attempts + 1, leased)
 *                      │  └─release (the job ended without a result: lease freed)
 *                      └──retry── failed
 *   any but unwanted ──edit──▶ edited   (the user saved a mask: always wins)
 *   ready, edited ──rederive──▶ itself  (the same cutout, its thumb made
 *                                        again under a new key: a backfill)
 *   unwanted                            (terminal: no event applies, so
 *                                        never queued, claimed or leased)
 *
 * - none: no server cutout was asked for: a photo stored before
 *   background removal moved to the server (its cutout, if any, was made
 *   in the browser).
 * - unwanted: the photo keeps its background on purpose (an outfit selfie,
 *   #19, src/web/selfies): stored so, and never queued, retried or edited,
 *   so no job, backfill or mask can ever cut the person out of the room.
 *   (none, by contrast, still takes redo.)
 * - pending: queued (the database is the queue, src/cutout/queue.ts); a
 *   running job is still pending, with cutout_job_version and its lease
 *   (cutout_worker) set by start. The lease is what keeps a second server
 *   from running the same photo; it lapses on its own after
 *   CUTOUT_LEASE_MS (queries.ts), so a crashed server's job runs again.
 *   Every event that ends or abandons the job clears it.
 * - ready / failed: the job's result. failed shows the original and a
 *   "Try again"; the nightly retry requeues failed rows under 3 attempts.
 *   Only failed rows are retried: a pending one is queued or running
 *   already, and requeueing it would throw away a running job's result
 *   and run the model again.
 * - edited: the user's mask; no job result ever replaces it. Only the user
 *   asking for a redo gives it up.
 * - redo ("Remove the background again"): a new automatic cutout for a
 *   photo that has one, or never had one asked for. A new version with no
 *   variant key (the row points at no cutout while pending), so the caller
 *   deletes the set it pointed at (Photos.redoCutout).
 *
 * A job's result (succeed, fail) is accepted only while the row is pending
 * and still on the photo version the job started for: a result for a
 * replaced, edited or requeued photo is discarded, never written.
 *
 * The three events that bring new cutout files (succeed, edit, rederive)
 * carry the variant key those files were already stored under
 * (Photos.writeCutout, #141), and the new version always comes with it: a
 * version is never bumped without pointing at the files it names.
 */

export const CUTOUT_STATUSES = [
  'none',
  'pending',
  'ready',
  'failed',
  'edited',
  'unwanted',
] as const;

export type CutoutStatus = (typeof CUTOUT_STATUSES)[number];

/** The nightly retry requeues a failed cutout only below this many runs. */
export const MAX_CUTOUT_ATTEMPTS = 3;

export interface CutoutState {
  status: CutoutStatus;
  /** The photo's version (file.version): bumped whenever cutout bytes change. */
  version: number;
  /** Jobs started since the photo was stored. */
  attempts: number;
  /** The photo version the running job started for; null when none runs. */
  jobVersion: number | null;
  /**
   * The queue worker (CutoutQueue, one per start) holding the running
   * job's lease; null when none runs. When the lease was taken
   * (cutout_started_at) is the database's clock, written with it by
   * applyCutoutEvent.
   */
  worker: string | null;
  /**
   * The key of the photo's current nobg and thumb (file.variant_key,
   * image-variant.ts); null while they are the ones stored with the photo.
   */
  variantKey: string | null;
}

export type CutoutEvent =
  /** The user asks for the automatic cutout again. */
  | { type: 'redo' }
  /** "Try again" or the nightly retry. */
  | { type: 'retry' }
  /** The queue picked the row up: `worker` takes its lease. */
  | { type: 'start'; worker: string }
  /**
   * `worker`'s job ended without a result that clears its lease (its
   * shutdown, a result refused as stale): the row is free at once.
   */
  | { type: 'release'; worker: string }
  /**
   * The job's cutout, for the photo version it started for, stored under
   * `variantKey`.
   */
  | { type: 'succeed'; jobVersion: number; variantKey: string }
  | { type: 'fail'; jobVersion: number }
  /**
   * The user saved a mask in the mask editor, stored under `variantKey`;
   * or the operator pointed a row with no cutout of its own at a set in
   * storage (`maintenance:repoint-cutout`, #653; null: the unkeyed set).
   */
  | { type: 'edit'; variantKey: string | null }
  /**
   * The cutout under `fromKey`, copied unchanged under `variantKey` with
   * its thumb made again (#373: the retrim-thumbs backfill). A new key, not
   * a rewrite in place: a keyed file is served immutable, so only a new URL
   * reaches browsers and the app's image cache. Refused (stale) once the
   * row has moved off `fromKey`: a mask saved meanwhile must win. Also the
   * operator pointing a ready or edited row back at a set in storage
   * (`maintenance:repoint-cutout`, #653: a database restored behind its
   * storage; null: the unkeyed set an older build wrote), its status kept.
   */
  | { type: 'rederive'; fromKey: string | null; variantKey: string | null };

type CutoutEventType = CutoutEvent['type'];

export type Transition =
  | {
      ok: true;
      state: CutoutState;
      /** Entered the queue: its place (cutout_requested_at) is now. */
      queued: boolean;
    }
  | {
      ok: false;
      /**
       * not-allowed: the status does not take this event (a result for a
       * row that is no longer pending, a retry of a ready cutout).
       * stale: a job result for another photo version than the row's, a
       * release from a worker whose lease lapsed and was taken since, or a
       * rederive of a cutout the row no longer points at.
       */
      reason: 'not-allowed' | 'stale';
    };

/** The statuses each event applies to; any other refuses it (not-allowed). */
const ACCEPTED_FROM: Record<CutoutEventType, readonly CutoutStatus[]> = {
  redo: ['none', 'ready', 'edited'],
  retry: ['failed'],
  start: ['pending'],
  release: ['pending'],
  succeed: ['pending'],
  fail: ['pending'],
  edit: CUTOUT_STATUSES.filter((status) => status !== 'unwanted'),
  // The statuses whose cutout a row may key (file_variant_key_check).
  rederive: ['ready', 'edited'],
};

/** The state after `event`, or why the event does not apply. Pure. */
export function transition(state: CutoutState, event: CutoutEvent): Transition {
  if (!ACCEPTED_FROM[event.type].includes(state.status)) {
    return { ok: false, reason: 'not-allowed' };
  }
  if (isStale(state, event)) return { ok: false, reason: 'stale' };
  return {
    ok: true,
    state: nextState(state, event),
    queued: event.type === 'redo' || event.type === 'retry',
  };
}

// An event meant for the row as it was, not as it is: a job result for
// another photo version, a release by a worker whose lease was taken since,
// a rederive of a cutout the row no longer points at.
function isStale(state: CutoutState, event: CutoutEvent): boolean {
  switch (event.type) {
    case 'succeed':
    case 'fail':
      return (
        state.jobVersion !== event.jobVersion ||
        state.version !== event.jobVersion
      );
    case 'release':
      return state.worker !== event.worker;
    case 'rederive':
      return state.variantKey !== event.fromKey;
    default:
      return false;
  }
}

// The accepted event's effect on the row. Only start sets a lease; every
// other event leaves the row without one (applyCutoutEvent relies on it).
function nextState(state: CutoutState, event: CutoutEvent): CutoutState {
  const noJob = { jobVersion: null, worker: null };
  switch (event.type) {
    case 'redo':
      // A new version: what the photo shows changes, and its URLs are
      // immutable.
      return {
        ...state,
        ...noJob,
        status: 'pending',
        attempts: 0,
        version: state.version + 1,
        variantKey: null,
      };
    case 'retry':
      return { ...state, ...noJob, status: 'pending' };
    case 'start':
      // Also over a lapsed lease: the claim (claimNextCutout) only offers a
      // row whose lease is free or expired.
      return {
        ...state,
        attempts: state.attempts + 1,
        jobVersion: state.version,
        worker: event.worker,
      };
    case 'release':
      // Its attempt stays counted; the row keeps its place in the queue.
      return { ...state, ...noJob };
    case 'succeed':
      // New cutout bytes under a new key: a new version URL.
      return {
        ...state,
        ...noJob,
        status: 'ready',
        version: state.version + 1,
        variantKey: event.variantKey,
      };
    case 'fail':
      return { ...state, ...noJob, status: 'failed' };
    case 'edit':
      return {
        ...state,
        ...noJob,
        status: 'edited',
        version: state.version + 1,
        variantKey: event.variantKey,
      };
    case 'rederive':
      // The status stays: a ready cutout is still the model's, an edited
      // one still the user's.
      return {
        ...state,
        ...noJob,
        version: state.version + 1,
        variantKey: event.variantKey,
      };
  }
}

/**
 * The cutout columns of a photo row about to be inserted: `status` is what
 * the new row starts as (pending for an upload, none with removal off; a
 * copied photo takes its source's status, and a pending copy is queued in
 * its own right; a selfie is unwanted).
 */
export interface InitialCutoutColumns {
  cutoutStatus: CutoutStatus;
  cutoutAttempts: number;
  cutoutJobVersion: null;
  cutoutRequestedAt: Date | null;
}

export function initialCutoutState(status: CutoutStatus): InitialCutoutColumns {
  return {
    cutoutStatus: status,
    cutoutAttempts: 0,
    cutoutJobVersion: null,
    cutoutRequestedAt: status === 'pending' ? new Date() : null,
  };
}

/** Whether the user may ask for this cutout again (the `redo` event). */
export function takesRedo(status: CutoutStatus): boolean {
  return ACCEPTED_FROM.redo.includes(status);
}

/**
 * Whether a photo's variants show the garment cut out (drawn contained on
 * the plinth, never cropped) rather than the photo as taken (drawn to cover
 * its frame): the wardrobe grid's tiles and the capsule strips. `none` is a
 * photo from before 2026-09-26, whose cutout the browser made; one without
 * is drawn whole, letterboxed on the plinth, which still crops nothing.
 */
export function showsCutout(status: CutoutStatus): boolean {
  return status === 'ready' || status === 'edited' || status === 'none';
}
