/**
 * The outbox (#178; docs/plans/2026-11-12-offline-queued-writes.md sections
 * 3, 5 and 6; src/web/shell/outbox.md): wears, washes and packing ticks
 * tapped offline are kept in IndexedDB and replayed when the server answers
 * again. Bundled by `npm run generate:pages` into public/js/gen/outbox.js,
 * which the layout loads on signed-in pages; the rules it shares with the
 * server (keys, paths, the answer table, the queue over its store) are
 * src/offline-writes.ts.
 *
 * - **IndexedDB is the only truth.** Every decision (does this tap queue?
 *   is the queue full? what is left at sign-out?) and every render reads
 *   the store as committed; there is no copy in memory to disagree with it.
 *   A write is pending once its put commits, never before; a failed put
 *   leaves nothing. Every write is announced on a BroadcastChannel, so the
 *   other tabs re-read and re-render (and drain, after a put).
 * - **What queues** is marked by the server (src/web/outbox.tsx): a form
 *   `data-offline-queue` and its regions (`data-outbox-key`). Each submit is
 *   held (htmx: `htmx:confirm` cancelled, then `issueRequest`; a native
 *   post: a capture-phase `submit`, before submit-once.js, resubmitted)
 *   while the store says whether it goes through the outbox
 *   (`routesThroughOutbox`: offline, or one of its keys pending in any tab);
 *   an htmx queueable request that never reached the server or got no
 *   answer in time (`htmx:sendError`, `htmx:timeout`: it may have landed,
 *   the replay is idempotent) is queued too, a checklist's with every row
 *   the server has not confirmed (`queuesRow`). One record per key: a new intent replaces the old one in
 *   the same transaction (Wore today then Undo replays only the Undo).
 * - **What shows** is the server's markup: a region with a pending record
 *   shows the state its `<template data-outbox-state>` holds when the shown
 *   one would ask for what is queued, and `data-outbox="pending"` its
 *   "Waiting to sync"; a record that ends failed puts the server's state
 *   back. Re-derived from the store after every load, swap and change.
 * - **One scheduler** (`schedule`) owns every drain: after each enqueue, on
 *   reconnect (`connectivity:change`), load, `visibilitychange`, another
 *   tab's put and its own backoff timer. One tab drains at a time
 *   (`navigator.locks`; another tab's drain waits, then finds what is
 *   left), oldest first, each replay given REPLAY_TIMEOUT_MS; a record
 *   replaced while the drain ran is never sent, nor written back after its
 *   answer; a network error, a timeout or a 5xx stops it and keeps the
 *   order (backoff), a 401 keeps everything for the next sign-in, a
 *   404/409/400 is a failure the notice shows until it is dismissed.
 * - **Accounts**: a record is its page's account's (`data-account`). A page
 *   of another account drops the others' records unsent, each to its
 *   tombstone (dropQueuedWrites); signing out and deleting the account
 *   drain for at most SIGN_OUT_DRAIN_MS; then only signing out asks before
 *   discarding what is left (deletion never asks: the next other account's
 *   page drops it unsent).
 *
 * Listeners sit on the document once, at module evaluation (a module runs
 * once per document; boosted navigations swap only the body).
 */
import { singleFlight } from 'single-flight';
import { confirmAction } from 'confirm-sheet';
import { showToast } from 'toast';
import { parseIsoDate, todayIn } from '../../src/calendar-date';
import {
  BodyArrivals,
  dayText,
  pageDay,
  wearQueuesOn,
  wearRowFlips,
  wornState,
} from '../../src/page-day';
import {
  type OutboxSyncedMessage,
  PAGE_MESSAGES,
} from '../../src/worker-messages';
import {
  enqueue,
  isChecklist,
  packedCount,
  queuesRow,
  type ChecklistRow,
  OUTBOX_MAX_PENDING,
  OUTBOX_SYNCED_EVENT,
  intentEnding,
  type IntentEnd,
  regionEnd,
  discarding,
  showsSyncedWrite,
  type OutboxStore,
  type QueueableKind,
  queueableKindOf,
  reasonTextName,
  OUTCOME_HEADER,
  REPLAY_HEADER,
  REPLAY_TIMEOUT_MS,
  type ReplayFailure,
  type ReplayVerdict,
  isStuck,
  type ReplayDriver,
  replayQueue,
  replayVerdict,
  requestRecordKey,
  requestRegionKey,
  routesThroughOutbox,
  takesDay,
  takesInstant,
  actionBusyAttributes,
  createTurns,
  type EnqueueResult,
  type Exclusively,
  discardStuck,
  discardAtSignOut,
  heldForDiscard,
  releasedFromDiscard,
  retryStuck,
  type ReplayChange,
  sendable,
  settledRecord,
  type SignOutDiscardStore,
  type StuckActionStore,
  typedText,
} from '../../src/offline-writes';
import {
  CONNECTIVITY,
  FETCHED_AT,
  FRESHNESS_CHANGE_EVENT,
  FRESHNESS_ID,
} from '../../src/web/page-contract';
import {
  type DroppableRecord,
  dropQueuedWrites,
  openOutboxChannel,
  outbox,
  type OutboxChange,
  recordsOfAccount,
} from './outbox-store';

type Fields = Record<string, string | string[]>;

interface OutboxRecord {
  /** A v4 uuid: the replay's Idempotency-Key, and a wear's clientId. */
  id: string;
  account: string;
  kind: QueueableKind;
  key: string;
  path: string;
  fields: Fields;
  /** The garment, outfit or extra, for the notice. */
  label: string;
  queuedAt: number;
  attempts: number;
  /** Consecutive 5xx answers, and when it became stuck (replayQueue): absent on a record without either. */
  serverErrors?: number;
  stuckAt?: number;
  /** `discarded`: Discard's tombstone (discardedRecord), kept so no reader takes the write for saved. */
  state: 'pending' | 'failed' | 'discarded';
  reason?: ReplayFailure;
  discardedAt?: number;
}

/** A region's write, read from the page at the tap. */
interface Draft {
  region: HTMLElement;
  kind: QueueableKind;
  key: string;
  path: string;
  label: string;
  fields: Fields;
  /** A checklist row's box and its state when read (queuesRow). */
  tick?: Tick;
}

type Tick = Omit<ChecklistRow, 'pending'> & { box: HTMLInputElement };

/** What one drain did: its saves, and when to retry, if it must. */
interface DrainResult {
  saved: number;
  /** The saved records' paths: OUTBOX_SYNCED's. */
  savedPaths: string[];
  retryInMs?: number;
}

const DRAIN_LOCK = 'closet-outbox-drain';
// The posts that leave the account on this device: its queue drains first.
const SIGN_OUT = '/auth/logout';
const LEAVES_ACCOUNT: ReadonlySet<string> = new Set([
  SIGN_OUT,
  '/auth/delete-account',
]);
// Sign-out and deletion wait this long for the queue to drain, then asks about the rest.
const SIGN_OUT_DRAIN_MS = 5_000;
// frontend-pwa.md: a sync says so only once it is slow.
const SYNCING_QUIET_MS = 2_000;
const SAVED_TOAST_MS = 3_000;
const REFUSAL_TOAST_MS = 6_000;

const REGION = '[data-outbox-key]';
const QUEUE_FORM = 'form[data-offline-queue]';
const ALTERNATE = ':scope > template[data-outbox-state]';
const FULL_MARK = 'outboxFull';
/**
 * On a region showing a queued intent instead of the server's state: what
 * to put back if the record fails. `flipped`: its template's state is shown;
 * `ticked`: its checkbox is the record's.
 */
const INTENT_MARK = 'outboxIntent';

const ACTION_TEXT: Record<QueueableKind, string> = {
  wear: 'textOutboxActionWear',
  wash: 'textOutboxActionWash',
  entry: 'textOutboxActionEntry',
  packed: 'textOutboxActionPacked',
  item: 'textOutboxActionPacked',
  request: 'textOutboxActionRequest',
};

// ---- The page ---------------------------------------------------------------

const appStatus = () => document.getElementById('app-status')?.dataset ?? {};
/** The page's account; absent on a signed-out page, where nothing runs. */
const pageAccount = () => appStatus().account;
const text = (name: string) => appStatus()[name] ?? '';

/** A string with a count: its `One` or `Many` form, `{count}` filled. */
function counted(
  name: 'Waiting' | 'Syncing' | 'Retrying' | 'Saved' | 'SignIn' | 'Discard',
  count: number,
): string {
  return text(`textOutbox${name}${count === 1 ? 'One' : 'Many'}`).replace(
    '{count}',
    String(count),
  );
}

const fullText = () =>
  text('textOutboxFull').replace('{count}', String(OUTBOX_MAX_PENDING));

/** connectivity.ts's state, on <html>; absent until its first change (online). */
function offline(): boolean {
  const state = document.documentElement.getAttribute(CONNECTIVITY);
  return state === 'offline' || state === 'reconnecting';
}

// ---- The store --------------------------------------------------------------

/** One transaction over the store, settled when it commits. */
async function transact(
  mode: IDBTransactionMode,
  work: (store: IDBObjectStore) => void,
): Promise<void> {
  await outbox.transact(mode, work);
}

/**
 * The other tabs of this origin, and the worker, which posts here when it
 * deletes records at a session boundary.
 */
const channel = openOutboxChannel();

/**
 * A committed write: re-rendered here, announced to the other tabs. Every
 * readwrite transaction goes through it, or (a drop, which writes only
 * when it has something to change: dropQueuedWrites) announces itself
 * after, so no tab shows a store it has not re-read.
 */
async function write(
  work: (store: IDBObjectStore) => void,
  { drain = false } = {},
): Promise<void> {
  await transact('readwrite', work);
  announce({ drain });
}

function announce(change: OutboxChange): void {
  channel?.postMessage(change);
  void refresh();
}

/**
 * A drop over the store (dropQueuedWrites, #1042), announced only when it
 * changed something.
 */
async function drop(
  goes: (record: DroppableRecord) => boolean,
): Promise<{ dropped: number; pruned: number }> {
  const counts = await dropQueuedWrites(transact, goes, Date.now());
  if (counts.dropped + counts.pruned > 0) announce({ drain: false });
  return counts;
}

const store: OutboxStore<OutboxRecord> = {
  records: (account) => recordsOfAccount(transact, account),
  putCollapsed(records) {
    return write(
      (objects) => {
        for (const record of records) {
          const same = objects.index('key').getAll(record.key);
          same.onsuccess = () => {
            const olds: OutboxRecord[] = same.result;
            for (const old of olds) {
              if (old.account === record.account) objects.delete(old.id);
            }
            objects.put(record);
          };
        }
      },
      { drain: true },
    );
  },
};

/** The account's records, or none when the store cannot be read (logged). */
async function recordsOf(account: string): Promise<OutboxRecord[]> {
  try {
    return await store.records(account);
  } catch (error) {
    console.warn('[outbox] could not read the queue', error);
    return [];
  }
}

/** A record that is not Discard's tombstone: still waiting to be sent or settled. */
type QueuedRecord = OutboxRecord & {
  state: Exclude<OutboxRecord['state'], 'discarded'>;
};

/**
 * A stored record still waiting to be sent or settled: not replaced, not
 * discarded. The false branch keeps the tombstone's type (it is a real record).
 */
const isQueued = (stored: OutboxRecord | undefined): stored is QueuedRecord =>
  stored !== undefined && stored.state !== 'discarded';

/** The record as stored now: replaced (gone), a tombstone, held by a sign-out, or as it was. */
async function storedCopy(
  record: OutboxRecord,
): Promise<OutboxRecord | undefined> {
  let stored: OutboxRecord | undefined;
  await transact('readonly', (objects) => {
    const request = objects.get(record.id);
    request.onsuccess = () => {
      stored = request.result as OutboxRecord | undefined;
    };
  });
  return stored;
}

/**
 * Each named record `change` gives a new copy, in one transaction; announced
 * only when one changed. Sign-out's hold and release (SignOutDiscardStore).
 */
async function rewrite(
  ids: readonly string[],
  change: (stored: OutboxRecord) => OutboxRecord | undefined,
): Promise<void> {
  let changed = 0;
  await transact('readwrite', (objects) => {
    for (const id of ids) {
      const request = objects.get(id);
      request.onsuccess = () => {
        const stored = request.result as OutboxRecord | undefined;
        const next = stored && change(stored);
        if (!next) return;
        objects.put(next);
        changed += 1;
      };
    }
  });
  if (changed > 0) announce({ drain: false });
}

/**
 * A replay's answer applied to its record (`change` onto it, or deleted)
 * only if it is still queued, in one transaction: a newer intent for its
 * key that replaced it while it was in flight must not get the old one
 * back beside it. The change lands on the copy this transaction read, so a
 * field another writer stored since the caller's read (a sign-out's hold,
 * #1161) stays (settledRecord). Whether it was still queued. Discard passes
 * its tombstone's fields (discarding).
 */
async function settle(
  record: OutboxRecord,
  change?: ReplayChange,
): Promise<boolean> {
  let queued = false;
  await write((objects) => {
    const request = objects.get(record.id);
    request.onsuccess = () => {
      const stored = request.result as OutboxRecord | undefined;
      if (!isQueued(stored)) return;
      queued = true;
      if (change) objects.put(settledRecord(stored, change));
      else objects.delete(record.id);
    };
  });
  return queued;
}

const remove = (records: OutboxRecord[]) =>
  write((objects) => {
    for (const record of records) objects.delete(record.id);
  });

/**
 * A page of another account than the records' drops them unsent (plan
 * section 6): never replayed into, or shown to, the new account, and each
 * left as its tombstone so a tab still open on that account reverts it
 * (#1042). Tombstones past DISCARD_TOMBSTONE_MS go here, whoever's: every
 * tab has re-read the store since.
 */
async function claimForAccount(): Promise<void> {
  const account = pageAccount();
  const { dropped, pruned } = await drop(
    (record) => record.account !== account,
  );
  if (dropped > 0) {
    console.info(
      `[outbox] ${dropped} queued change(s) of another account dropped unsent`,
    );
  }
  if (pruned > 0) {
    console.info(`[outbox] ${pruned} discard tombstone(s) pruned`);
  }
}

// ---- Rendering --------------------------------------------------------------

/** The last replay was a 401: everything waits for a sign-in. */
let signedOut = false;
/** A drain has been running past SYNCING_QUIET_MS. */
let syncing = false;

const isPending = (record: OutboxRecord) => record.state === 'pending';
/** Neither saved nor dropped yet: what sign-out still has to drain or ask about. */
const isUnsaved = (record: OutboxRecord) => record.state !== 'discarded';

/**
 * Re-reads the store and draws it. Single-flight: a call during a render
 * runs once more after it, so the last one drawn is never an older read.
 */
const refresh = singleFlight(async () => {
  const account = pageAccount();
  if (!account) return;
  render(account, await recordsOf(account));
});

function render(account: string, records: OutboxRecord[]): void {
  const waiting = records.filter(isPending).length;
  renderRegions(account, records);
  renderPackedCounts(records);
  // Online with a record that has been tried and not saved: the drain is
  // waiting out its backoff (a 5xx, a timeout), which nothing else shows.
  renderBanner(
    waiting,
    records.some(
      (record) => isPending(record) && !isStuck(record) && record.attempts > 0,
    ),
  );
  renderNotice(
    records.filter(
      (record) =>
        record.state === 'failed' || (isPending(record) && isStuck(record)),
    ),
  );
  guardFull(waiting);
}

/**
 * The trip's "N of M packed" lines (`data-packed-count`: the string with
 * `{packed}` left in it, `data-packed-served` the server's number,
 * src/web/trips/trip-page.tsx): while ticks wait to sync, the server's
 * count plus the pending records' net (`packedCount`), so a queued tick
 * moves the counter before the server has saved it. With nothing pending in
 * the counter's section the line is left as the server rendered it.
 */
function renderPackedCounts(records: OutboxRecord[]): void {
  const waiting = new Map(
    records.filter(isPending).map((record) => [record.key, record]),
  );
  for (const counter of document.querySelectorAll<HTMLElement>(
    '[data-packed-count]',
  )) {
    const regions = counter
      .closest('section')
      ?.querySelectorAll<HTMLElement>(`${REGION}:has(input[name="packed"])`);
    // A tick's key never takes a day, so every row has one.
    const rows = Array.from(regions ?? []).map((region) => ({
      served:
        region.querySelector<HTMLInputElement>('input[name="packed"]')
          ?.defaultChecked ?? false,
      queued: intentOf(waiting.get(regionKey(region) ?? '')),
    }));
    if (rows.every((row) => row.queued === undefined)) {
      if (counter.dataset.counted === undefined) continue;
      delete counter.dataset.counted;
    } else {
      counter.dataset.counted = '';
    }
    const count = packedCount(Number(counter.dataset.packedServed), rows);
    counter.textContent = (counter.dataset.packedCount ?? '').replace(
      '{packed}',
      String(count),
    );
  }
}

/** A pending tick's intent: ticked or not; undefined without a record. */
const intentOf = (record: OutboxRecord | undefined) =>
  record && [record.fields.packed ?? []].flat().length > 0;

/**
 * A region with a pending record is marked and shows the intent it waits
 * to save; one whose record failed or was discarded shows the server's
 * state again; one whose record was saved keeps what it shows, now the
 * server's too (endIntent). Which is read from the store alone
 * (regionEnd): Discard, and a session or account drop, leave a tombstone
 * (#1042), so a record gone means saved whichever tab reads first.
 */
function renderRegions(account: string, stored: OutboxRecord[]): void {
  const records = stored.map(asShown);
  const waiting = new Map(
    records.filter(isPending).map((record) => [record.key, record]),
  );
  for (const region of document.querySelectorAll<HTMLElement>(REGION)) {
    const key = shownKey(region);
    if (key === undefined) continue;
    const record = waiting.get(key);
    if (record) {
      showIntent(region, record);
      region.dataset.outbox = 'pending';
      continue;
    }
    delete region.dataset.outbox;
    const end = regionEnd(account, key, records);
    if (end !== 'pending') endIntent(region, end);
  }
}

/**
 * A record as its region shows it: an ask under its sheet's key, since a
 * page that never saw the tap (a reload, another cached copy) cannot know
 * the client id that completes the record's (requestRegionKey).
 */
const asShown = (record: OutboxRecord): OutboxRecord =>
  record.kind === 'request'
    ? { ...record, key: requestRegionKey(record.key) }
    : record;

/** The key a region shows its records by (asShown): an ask's sheet's own. */
const shownKey = (region: HTMLElement): string | undefined =>
  kindOf(region) === 'request' ? region.dataset.outboxKey : regionKey(region);

/**
 * The region shows the record's state: a checklist row its tick, a control
 * its other state when the one shown would ask for what is already queued
 * (a tap, a cached page reopened, Wore today then Undo flipping back).
 * Idempotent: once flipped, the shown form no longer asks for it.
 */
function showIntent(region: HTMLElement, record: OutboxRecord): void {
  const checkbox = region.querySelector<HTMLInputElement>(
    'input[type="checkbox"]',
  );
  if (isChecklist(record.kind) && checkbox) {
    checkbox.checked = [record.fields.packed ?? []].flat().length > 0;
    region.dataset[INTENT_MARK] = 'ticked';
  } else if (asksFor(region, record)) {
    // The mark is consumed only by the draw that acts on it: an older
    // record drawn first (a stale read) must leave it for this tap's own.
    flip(region, justTapped.delete(region));
    // Twice flipped is the server's markup again: nothing to put back.
    if (region.dataset[INTENT_MARK] === 'flipped') {
      delete region.dataset[INTENT_MARK];
    } else {
      region.dataset[INTENT_MARK] = 'flipped';
    }
  }
}

/**
 * A region whose record is no longer pending, its intent mark gone
 * (intentEnding: only a region that showed the intent changes). Put back
 * (failed: the notice says it was not saved; discarded): a tick to its
 * markup's `checked`, a flipped control flipped back. Saved: a flipped
 * control already shows the server's state; a tick becomes the row's
 * served state (`defaultChecked`), and every counter of its section counts
 * it as served (`data-packed-served`), so renderPackedCounts keeps the
 * line once nothing is pending instead of the page-load number (#823).
 */
function endIntent(region: HTMLElement, end: IntentEnd): void {
  const mark = region.dataset[INTENT_MARK];
  delete region.dataset[INTENT_MARK];
  const ending = intentEnding(mark, end);
  if (ending === 'none') return;
  const checkbox = region.querySelector<HTMLInputElement>(
    'input[type="checkbox"]',
  );
  if (mark === 'flipped') {
    if (ending === 'revert') flip(region);
  } else if (checkbox && ending === 'revert') {
    checkbox.checked = checkbox.defaultChecked;
  } else if (checkbox) {
    serve(region, checkbox, checkbox.checked);
  }
}

/**
 * The server now holds `served` for this row: its `defaultChecked`, and
 * every counter of its section (`data-packed-served`), moved together.
 */
function serve(
  region: HTMLElement,
  box: HTMLInputElement,
  served: boolean,
): void {
  if (box.defaultChecked === served) return;
  for (const counter of region
    .closest('section')
    ?.querySelectorAll<HTMLElement>('[data-packed-served]') ?? []) {
    counter.dataset.packedServed = String(
      packedCount(Number(counter.dataset.packedServed), [
        { served: box.defaultChecked, queued: served },
      ]),
    );
  }
  box.defaultChecked = served;
}

/**
 * Checklist boxes changed since the server last confirmed them or a record
 * took them (queuesRow's `touched`).
 */
const touched = new WeakSet<HTMLInputElement>();

/**
 * A live save went through: each row it posted is confirmed as it was
 * POSTED, not as its box is now. An answer autosave.js drops, overtaken,
 * counts too: its save landed. One that is swapped in replaces the summary
 * with the server's own number after this.
 */
function confirmTicks(form: HTMLFormElement, posted: FormData): void {
  const shown = new Set(posted.getAll('shown'));
  const packed = new Set(posted.getAll('packed'));
  for (const region of form.querySelectorAll<HTMLElement>(REGION)) {
    const box = region.querySelector<HTMLInputElement>('input[name="packed"]');
    if (!box || !shown.has(box.value)) continue;
    const served = packed.has(box.value);
    serve(region, box, served);
    if (box.checked === served) touched.delete(box);
  }
}

/** The form shown posts what the record posts (its day and ids aside). */
function asksFor(region: HTMLElement, record: OutboxRecord): boolean {
  if (!region.querySelector(ALTERNATE)) return false;
  const form = region.querySelector<HTMLFormElement>(':scope > form');
  if (!form) return false;
  for (const [name, value] of new FormData(form)) {
    if (
      !tapsOwn(record.kind, name) &&
      !queuedBefore(record, name) &&
      record.fields[name] !== value
    ) {
      return false;
    }
  }
  return true;
}

/**
 * A field the forms gained after records could already be waiting: one
 * without it still shows. A worn mark's outfit (ShownOutfit): a record
 * that names one shows only on a control for that outfit.
 */
const queuedBefore = (record: OutboxRecord, name: string): boolean =>
  name === 'outfitId' && record.fields.outfitId === undefined;

/**
 * A field the tap fills, not what the form asks for: `returnTo`, and an
 * ask's text and minted id. An ask's form with an other state (a session
 * question's answer, #1420) asks for any answer to its question, so a
 * queued one shows "Answered" instead of a second field, on a reload too.
 */
const tapsOwn = (kind: QueueableKind, name: string): boolean =>
  name === 'returnTo' ||
  (kind === 'request' && (name === 'clientId' || name === 'body'));

/**
 * Regions whose control was just used in this tab. Safari gives a tapped
 * button no focus, so the control's own focus cannot say the person acted
 * here; the tap does. A region drawn from the store alone (a reopened page,
 * another tab's write) is never in it, and keeps whatever focus the page
 * has. One lifetime: set at the tap (queue), cleared by the draw that acts
 * on it (showIntent) or, failing that, once the put has resolved and a
 * draw read after it has run (queue), so a mark never outlives its tap.
 */
const justTapped = new WeakSet<HTMLElement>();

/**
 * Swaps the region's shown state with the one in its template. Focus moves
 * to the new state when the region held it or `acted` (its control was
 * just used); otherwise it stays where the page has it.
 */
function flip(region: HTMLElement, acted = false): void {
  const template = region.querySelector<HTMLTemplateElement>(ALTERNATE);
  if (!template) return;
  const focused = acted || region.contains(document.activeElement);
  const shown = Array.from(region.children).filter(
    (child) => child !== template && !child.matches('[data-outbox-chip]'),
  );
  const next = Array.from(template.content.childNodes);
  template.content.replaceChildren(...shown);
  template.before(...next);
  window.htmx?.process(region);
  if (focused) focusShown(region);
}

/**
 * Focus on the region's shown control, or on a state with none (a
 * question's "Answered", #1420) itself, so focus never drops to the body.
 */
function focusShown(region: HTMLElement): void {
  (
    region.querySelector<HTMLElement>(':scope > form button') ??
    region.querySelector<HTMLElement>(':scope > [tabindex="-1"]')
  )?.focus();
}

function renderBanner(count: number, backingOff: boolean): void {
  const banner = document.getElementById('outbox-banner');
  const slot = banner?.querySelector('[data-role="text"]');
  if (!banner || !slot) return;
  let message = '';
  if (count === 0) message = '';
  else if (signedOut) message = counted('SignIn', count);
  else if (offline() && count >= OUTBOX_MAX_PENDING) message = fullText();
  else if (offline()) message = counted('Waiting', count);
  else if (syncing) message = counted('Syncing', count);
  else if (backingOff) message = counted('Retrying', count);
  slot.textContent = message;
  banner.classList.toggle('hidden', message === '');
}

function renderNotice(unsaved: OutboxRecord[]): void {
  const notice = document.getElementById('outbox-notice');
  const list = notice?.querySelector('[data-role="list"]');
  if (!notice || !list) return;
  reconcile(list, unsaved.map(noticeItem));
  notice
    .querySelector('[data-outbox-dismiss]')
    ?.classList.toggle('hidden', !unsaved.some((r) => !isPending(r)));
  notice.classList.toggle('hidden', unsaved.length === 0);
}

function noticeItem(record: OutboxRecord): HTMLLIElement {
  const item = document.createElement('li');
  item.className = 'flex flex-wrap items-center gap-x-2';
  item.dataset.record = record.id;
  const line = document.createElement('span');
  line.textContent = noticeText(record);
  item.append(line);
  if (isStuck(record)) {
    item.append(
      noticeButton('data-outbox-retry', record.id, 'textOutboxTryAgain'),
      noticeButton('data-outbox-discard', record.id, 'textOutboxDiscardWrite'),
    );
  }
  const typed = typedText(record.kind, record.fields);
  if (typed !== undefined) item.append(keptText(typed));
  return item;
}

/**
 * The text a person typed, to read and copy before Dismiss or Discard
 * deletes its record. Only ever `textContent`. No Copy button without the
 * clipboard (a secure context's): the text is still selectable.
 */
function keptText(typed: string): HTMLDivElement {
  const block = document.createElement('div');
  block.className = 'flex basis-full min-w-0 flex-col items-start gap-2.5 mt-1';
  const body = document.createElement('p');
  body.className =
    'w-full max-h-32 overflow-y-auto whitespace-pre-wrap wrap-anywhere select-text rounded-field bg-base-100 p-2 text-base-content';
  // A scroller the keyboard can reach.
  body.tabIndex = 0;
  body.setAttribute('data-outbox-text', '');
  body.textContent = typed;
  block.append(body);
  if (navigator.clipboard) {
    const copy = document.createElement('button');
    copy.type = 'button';
    copy.className = 'btn btn-ghost btn-xs pointer-coarse:mb-2';
    copy.setAttribute('data-outbox-copy', '');
    copy.textContent = text('textOutboxCopy');
    block.append(copy);
  }
  return block;
}

/**
 * Makes the list's children `items`, keeping each shown one that reads the
 * same and never moving it: a redraw of what has not changed leaves the
 * person's selection, focus and scroll where they are.
 */
function reconcile(list: Element, items: readonly HTMLLIElement[]): void {
  const shown = new Map(
    Array.from(list.querySelectorAll<HTMLLIElement>(':scope > li'), (item) => [
      item.dataset.record,
      item,
    ]),
  );
  const next = items.map((item) => {
    const old = shown.get(item.dataset.record);
    return old?.isEqualNode(item) ? old : item;
  });
  for (const old of shown.values()) {
    if (!next.includes(old)) old.remove();
  }
  next.forEach((item, index) => {
    const at = list.children[index];
    if (at !== item) list.insertBefore(item, at ?? null);
  });
}

/** Notice buttons whose action waits for the drain's turn: shown busy across re-renders. */
const busyActions = new Set<string>();

function noticeButton(
  attribute: string,
  id: string,
  label: string,
): HTMLButtonElement {
  const button = document.createElement('button');
  for (const [name, value] of Object.entries(
    actionBusyAttributes(busyActions.has(id)),
  ))
    button.setAttribute(name, value);
  button.type = 'button';
  button.className = 'btn btn-ghost btn-xs';
  button.setAttribute(attribute, id);
  button.textContent = text(label);
  return button;
}

/**
 * "Navy chinos, Wore today: not saved, it was deleted." A stuck write is
 * still queued: "Navy chinos, Wore today: not saved yet, the server keeps
 * answering with an error."
 */
function noticeText(record: OutboxRecord): string {
  // Replaced through functions: a label's `$&` is not a pattern.
  return text(isStuck(record) ? 'textOutboxStuck' : 'textOutboxNotSaved')
    .replace('{label}', () => record.label)
    .replace('{action}', () => text(ACTION_TEXT[record.kind]))
    .replace('{reason}', () => text(reasonTextName(record.reason)));
}

/**
 * Past OUTBOX_MAX_PENDING the queueable controls are disabled offline, like
 * connectivity.js's, and the banner says why; marked, so only those come
 * back. A form's controls are its `elements`, which hold those outside it
 * joined through `form=` too (Laundry's Mark washed, in the action bar).
 */
function guardFull(waiting: number): void {
  const full = offline() && waiting >= OUTBOX_MAX_PENDING;
  for (const form of document.querySelectorAll<HTMLFormElement>(QUEUE_FORM)) {
    for (const control of Array.from(form.elements).filter(
      (el): el is HTMLButtonElement | HTMLInputElement =>
        el instanceof HTMLButtonElement ||
        (el instanceof HTMLInputElement && el.type !== 'hidden'),
    )) {
      if (full && !control.disabled) {
        control.disabled = true;
        control.dataset[FULL_MARK] = '';
      } else if (!full && FULL_MARK in control.dataset) {
        control.disabled = false;
        delete control.dataset[FULL_MARK];
      }
    }
  }
}

// ---- Queueing ---------------------------------------------------------------

/**
 * What a submit of a queueable form writes. A form inside a region is that
 * region's write, its fields as posted. A form holding regions writes each
 * row by itself: the packing lists the tapped row and every unconfirmed one
 * (queuesRow; its tick as `shown` and `packed`, the checklist protocol, so
 * the replay changes only it), the laundry every checked row (a wash,
 * replayed through the garment's Washed).
 */
function drafts(form: HTMLFormElement, trigger: EventTarget | null): Draft[] {
  const own = form.closest<HTMLElement>(REGION);
  if (own) return [draftOf(own, formFields(form))].filter(isDraft);
  const tapped =
    trigger instanceof Element ? trigger.closest<HTMLElement>(REGION) : null;
  return Array.from(form.querySelectorAll<HTMLElement>(REGION))
    .map((row) => {
      const box = row.querySelector<HTMLInputElement>('input[type="checkbox"]');
      const kind = kindOf(row);
      if (!box || !kind) return undefined;
      if (!isChecklist(kind)) {
        return box.checked ? draftOf(row, {}) : undefined;
      }
      const tick: Tick = {
        box,
        checked: box.checked,
        confirmed: box.defaultChecked,
        touched: touched.has(box),
        tapped: row === tapped,
      };
      // Before the store is read: could any record make it go?
      if (!queuesRow({ ...tick, pending: undefined })) return undefined;
      const draft = draftOf(row, {
        shown: [box.value],
        packed: tick.checked ? [box.value] : [],
      });
      return draft && { ...draft, tick };
    })
    .filter(isDraft);
}

const isDraft = (draft: Draft | undefined): draft is Draft =>
  draft !== undefined;

const kindOf = (region: HTMLElement) =>
  queueableKindOf(region.dataset.outboxPath ?? '');

function draftOf(region: HTMLElement, fields: Fields): Draft | undefined {
  const { outboxPath: path, outboxLabel: label } = region.dataset;
  const key = regionKey(region);
  const kind = kindOf(region);
  if (!key || !path || !kind) {
    console.warn(`[outbox] a region names no queueable write (${path})`);
    return undefined;
  }
  return { region, kind, key, path, label: label ?? '', fields };
}

/** The form's fields as it would post them (repeated names as a list). */
function formFields(form: HTMLFormElement): Fields {
  const fields: Fields = {};
  for (const [name, value] of new FormData(form)) {
    if (typeof value !== 'string') continue;
    const prior = fields[name];
    fields[name] = prior === undefined ? value : [prior, value].flat();
  }
  return fields;
}

/**
 * crypto.randomUUID() needs a secure context, which the household's HTTP
 * twin is not; getRandomValues does not.
 */
function newId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0'));
  return [
    hex.slice(0, 4),
    hex.slice(4, 6),
    hex.slice(6, 8),
    hex.slice(8, 10),
    hex.slice(10),
  ]
    .map((part) => part.join(''))
    .join('-');
}

function toRecord(
  draft: Draft,
  account: string,
  queuedAt: number,
  today: string,
): OutboxRecord {
  const id = newId();
  const fields = { ...draft.fields };
  // The tap's day, not the replay's: a Sunday-night wear replayed Monday is
  // Sunday's (the server takes it back to REPLAY_WINDOW_DAYS). Its instant
  // too, for an entry marked worn as well, so a same-day wear and wash keep
  // the tap's order (#676); a replay without one is an unknown instant.
  if (takesDay(draft.kind)) fields.day = today;
  if (takesInstant(draft.kind)) fields.at = new Date(queuedAt).toISOString();
  if (draft.kind === 'wear' && fields.worn === '1') fields.clientId = id;
  return {
    id,
    account,
    kind: draft.kind,
    key: draft.key,
    path: draft.path,
    fields,
    label: draft.label,
    queuedAt,
    attempts: 0,
    state: 'pending',
  };
}

/**
 * The ask's `clientId` field (src/web/requests/ask-sheet.tsx): the sheet's
 * one form inside its region. Empty until the first tap mints one.
 */
function askClientField(region: HTMLElement): HTMLInputElement | undefined {
  const field = region
    .querySelector<HTMLFormElement>('form')
    ?.elements.namedItem('clientId');
  return field instanceof HTMLInputElement ? field : undefined;
}

const askClientId = (region: HTMLElement): string | undefined =>
  askClientField(region)?.value || undefined;

/**
 * Every tap of an ask is a new request: a fresh client id before the tap is
 * decided, so the live post and a queued replay carry the same one (the
 * server stores it once, on `(owner_id, client_id)`), and a page restored
 * from history never sends an earlier ask's id again. The region's
 * "Waiting to sync" never reads it (shownKey): any copy of the page shows
 * every ask queued from its sheet.
 */
function mintAsk(form: HTMLFormElement): void {
  const region = form.closest<HTMLElement>(REGION);
  const field =
    region && kindOf(region) === 'request' && askClientField(region);
  if (field) field.value = newId();
}

/**
 * A queued ask's sheet: closed, its text cleared for the next one. Not an
 * answer's form (a region with an other state, #1420): it is flipped away
 * with its text, which comes back with it if the record fails.
 */
function closeAsk(writes: readonly Draft[]): void {
  for (const write of writes) {
    if (write.kind !== 'request' || write.region.querySelector(ALTERNATE)) {
      continue;
    }
    const form = write.region.querySelector<HTMLFormElement>('form');
    form?.reset();
    form?.closest('dialog')?.close();
    // Closing hands focus back to what had it when the sheet opened, which
    // on Safari is the body: the opener never took focus from its tap.
    write.region.querySelector<HTMLElement>(':scope > button')?.focus();
  }
}

/**
 * A tap that cannot be queued: why, and every tick it would have stored put
 * back to the server's (a row with an earlier record shows that again).
 */
function refuse(message: string, writes: readonly Draft[]): void {
  for (const { tick } of writes) {
    if (!tick) continue;
    tick.box.checked = tick.box.defaultChecked;
    touched.delete(tick.box);
  }
  void refresh();
  showToast({ text: message, kind: 'warning', ttlMs: REFUSAL_TOAST_MS });
}

/** The drafts no pending record already holds (queuesRow). */
async function unstored(
  account: string,
  writes: readonly Draft[],
): Promise<Draft[]> {
  if (!writes.some((write) => write.tick)) return [...writes];
  const pending = new Map(
    (await recordsOf(account))
      .filter(isPending)
      .map((record) => [record.key, record]),
  );
  return writes.filter(
    ({ key, tick }) =>
      !tick || queuesRow({ ...tick, pending: intentOf(pending.get(key)) }),
  );
}

/** These ticks are a record's now, unless changed again since they were read. */
function settleTouched(writes: readonly Draft[]): void {
  for (const { tick } of writes) {
    if (tick && tick.box.checked === tick.checked) touched.delete(tick.box);
  }
}

/**
 * Queues a tap's writes, read from the page at the tap. Pending only once
 * stored (`enqueue`); then drained at once if online, after any drain in
 * flight.
 */
async function queue(drafted: readonly Draft[]): Promise<void> {
  const account = pageAccount();
  const timeZone = appStatus().timeZone;
  if (!account || !timeZone) return;
  const writes = await unstored(account, drafted);
  if (writes.length === 0) {
    settleTouched(drafted);
    return;
  }
  const now = new Date();
  const today = todayIn(timeZone, now);
  // Wore today's row is judged on the tap's day (#708, showPageDay), but a
  // live answer on screen is its own day's: one left open overnight would
  // undo the wrong day.
  const wear = writes.find((w) => w.kind === 'wear');
  const judgedOn = wear && answeredOn(wear.region);
  if (wear && !wearQueuesOn(judgedOn, today)) {
    console.info(
      `[outbox] ${wear.key} refused: the answer shown is of ${judgedOn}, the tap of ${today}`,
    );
    refuse(text('textOutboxStaleDay'), writes);
    return;
  }
  const queued = writes.map((w) => toRecord(w, account, now.getTime(), today));
  // Before the put: its announce draws the regions, possibly before it resolves.
  for (const write of writes) justTapped.add(write.region);
  const keys = queued.map((record) => record.key).join(', ');
  let result: EnqueueResult;
  try {
    result = await enqueue(store, account, queued);
    // A draw that read the store before the put committed may still be
    // rendering; this one reads after it, so the mark has had its draw.
    if (result.outcome === 'queued') await refresh();
  } finally {
    for (const write of writes) justTapped.delete(write.region);
  }
  if (result.outcome === 'full') {
    console.info(`[outbox] ${keys} refused: ${OUTBOX_MAX_PENDING} waiting`);
    refuse(fullText(), writes);
  } else if (result.outcome === 'unavailable') {
    console.warn(`[outbox] could not queue ${keys}`, result.error);
    refuse(text('textOutboxUnavailable'), writes);
  } else {
    console.info(`[outbox] queued ${keys}`);
    settleTouched(drafted);
    closeAsk(writes);
    // The autosave line says "Saved" for the last answer the server gave;
    // this tap has none, and the row's "Waiting to sync" is the state.
    for (const write of writes) {
      write.region
        .closest('form')
        ?.querySelector('[data-autosave-status]')
        ?.replaceChildren();
    }
    void schedule('queued');
  }
}

/**
 * Taps are decided and queued one at a time in a tab: a second tap on a
 * key reads the store after the first one's put has committed.
 */
let taps: Promise<void> = Promise.resolve();

function serially(task: () => Promise<void>): Promise<void> {
  const run = taps.then(task);
  taps = run.catch((error: unknown) => {
    console.warn('[outbox] a tap failed', error);
  });
  return taps;
}

/**
 * The one rule for a tap of a queueable form, over the store as committed
 * (routesThroughOutbox): queued offline, and online while any of its keys
 * has a pending record in any tab, so it replaces that record and replays
 * after it rather than racing it; otherwise `proceed` lets it go to the server.
 * Online with the store unreadable, it goes straight on.
 */
function route(
  form: HTMLFormElement,
  trigger: EventTarget | null,
  proceed: () => void,
): Promise<void> {
  mintAsk(form);
  // Read at the tap: a checklist's tick is the tapped state.
  const writes = drafts(form, trigger);
  // The tap's own keys decide: the other rows ride along (queuesRow).
  const keys = writes
    .filter(({ tick }) => !tick || tick.tapped)
    .map((draft) => draft.key);
  return serially(async () => {
    const account = pageAccount() ?? '';
    let through: boolean;
    try {
      through = await routesThroughOutbox(store, account, offline(), keys);
    } catch (error) {
      console.warn('[outbox] could not read the queue; sent directly', error);
      through = false;
    }
    if (through) await queue(writes);
    else proceed();
  });
}

/** The queueable form an event came from, on a signed-in page. */
function queueFormOf(element: unknown): HTMLFormElement | null {
  if (!(element instanceof Element) || !pageAccount()) return null;
  return element.closest<HTMLFormElement>(QUEUE_FORM);
}

/** htmx:beforeOnLoad's: the request as it was sent, and its answer. */
interface HtmxAnswerEvent {
  requestConfig: { elt: Element; formData: FormData };
  xhr: XMLHttpRequest;
}

/** htmx:afterSettle's: a whole-page swap's target is the body; xhr, from the server. */
interface HtmxSwapEvent {
  target?: Element;
  xhr?: XMLHttpRequest;
}

/** htmx:historyRestore's: the restored path, and whether htmx fetched it again. */
interface HtmxRestoreEvent {
  path: string;
  cacheMiss?: boolean;
}

interface HtmxRequestEvent {
  elt?: Element;
  verb?: string;
  triggeringEvent?: Event;
  requestConfig?: { triggeringEvent?: Event };
  /** htmx:confirm's: sends the request it held (true: without asking again). */
  issueRequest?: (skipConfirmation: boolean) => void;
}

// htmx's own forms (Wore today, Washed, the calendar's pill, the packing
// lists): held until the store answers, then queued or sent.
document.addEventListener('htmx:confirm', (event) => {
  const detail = (event as CustomEvent<HtmxRequestEvent>).detail;
  const form = queueFormOf(detail.elt);
  const issue = detail.issueRequest;
  if (!form || detail.verb !== 'post' || !issue) return;
  event.preventDefault();
  void route(form, detail.triggeringEvent?.target ?? null, () => issue(true));
});

// Sent but never reached the server, though connectivity.js had not seen
// the drop yet, or sent with no answer before htmx's timeout (HTMX_CONFIG,
// REPLAY_TIMEOUT_MS; request-failures.js leaves these to us): queued, in
// case it never landed, and drained by the scheduler, which no
// connectivity:change may ever wake (the probe after the error can still
// say online).
function queueUnanswered(event: Event): void {
  const detail = (event as CustomEvent<HtmxRequestEvent>).detail;
  const form = queueFormOf(detail.elt);
  if (!form) return;
  const trigger = detail.requestConfig?.triggeringEvent?.target ?? null;
  const writes = drafts(form, trigger);
  void serially(() => queue(writes));
}
document.addEventListener('htmx:sendError', queueUnanswered);
document.addEventListener('htmx:timeout', queueUnanswered);

// Capture: before htmx's own listener on the form issues the save.
document.addEventListener(
  'change',
  (event) => {
    const box = event.target;
    if (box instanceof HTMLInputElement && box.type === 'checkbox') {
      touched.add(box);
    }
  },
  true,
);

document.addEventListener('htmx:beforeOnLoad', (event) => {
  const { requestConfig, xhr } = (event as CustomEvent<HtmxAnswerEvent>).detail;
  const form = queueFormOf(requestConfig.elt);
  if (form && xhr.status >= 200 && xhr.status < 300) {
    confirmTicks(form, requestConfig.formData);
  }
});

/** Native posts let through after their decision: the resubmit is not held again. */
const released = new WeakSet<HTMLFormElement>();
/** Native posts held for their decision: a double tap meanwhile is dropped, as submit-once.js would. */
const deciding = new WeakSet<HTMLFormElement>();

// Native posts (the laundry, Today's and a trip's worn control): in the
// capture phase, before submit-once.js would disable the buttons.
document.addEventListener(
  'submit',
  (event) => {
    const form = queueFormOf(event.target);
    if (!form || form.hasAttribute('hx-post')) return;
    if (released.delete(form)) return;
    event.preventDefault();
    if (deciding.has(form)) return;
    deciding.add(form);
    const submitter = event.submitter;
    void route(form, submitter, () => {
      released.add(form);
      form.requestSubmit(submitter);
    }).finally(() => deciding.delete(form));
  },
  true,
);

// ---- Replay -----------------------------------------------------------------

/**
 * Only a same-origin path of a queueable route is ever posted (plan section
 * 7), with no query but a shared wardrobe's `?ownerId=` on a wear or wash
 * (#680), which queueableKindOf judges with the path.
 */
function replayUrl(path: string): URL | undefined {
  try {
    const url = new URL(path, location.origin);
    const ours =
      url.origin === location.origin &&
      queueableKindOf(url.pathname + url.search) !== undefined;
    return ours ? url : undefined;
  } catch {
    return undefined;
  }
}

function formBody(fields: Fields): URLSearchParams {
  const body = new URLSearchParams();
  for (const [name, value] of Object.entries(fields)) {
    for (const item of [value].flat()) body.append(name, item);
  }
  return body;
}

async function send(record: OutboxRecord, url: URL): Promise<ReplayVerdict> {
  // A timer, not AbortSignal.timeout: one clock with the rest of the page
  // (the specs move it with Playwright's).
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REPLAY_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      method: 'POST',
      body: formBody(record.fields),
      credentials: 'same-origin',
      redirect: 'manual',
      cache: 'no-store',
      signal: controller.signal,
      headers: {
        [REPLAY_HEADER]: record.account,
        'Idempotency-Key': record.id,
      },
    });
    return replayVerdict(response.status, response.headers.get(OUTCOME_HEADER));
  } catch {
    if (controller.signal.aborted) {
      console.info(
        `[outbox] ${record.key} (key ${record.id.slice(0, 8)}) had no answer in ${REPLAY_TIMEOUT_MS / 1000} s`,
      );
    }
    return { verdict: 'retry', cause: 'unreachable' };
  } finally {
    clearTimeout(timeout);
  }
}

/** Replays the account's pending records (replayQueue's rules). */
async function replayAll(
  account: string,
  reason: string,
): Promise<DrainResult> {
  const queued = (await store.records(account)).filter(isPending);
  const result: DrainResult = { saved: 0, savedPaths: [] };
  if (queued.length === 0) return result;
  console.info(`[outbox] sync (${reason}): ${queued.length} pending`);
  const quiet = setTimeout(() => {
    syncing = true;
    void refresh();
  }, SYNCING_QUIET_MS);
  const nameOf = (record: OutboxRecord) =>
    `${record.key} (key ${record.id.slice(0, 8)})`;
  const driver: ReplayDriver<OutboxRecord> = {
    now: Date.now,
    async skip(record) {
      if (!replayUrl(record.path)) {
        await remove([record]);
        console.warn(
          `[outbox] ${nameOf(record)} deleted: ${record.path} is not a queued write`,
        );
        return true;
      }
      // Replaced by a newer intent since the drain read the store (that one
      // replays instead, this one never), or held by a sign-out's discard in
      // any tab (#1157).
      const stored = await storedCopy(record);
      if (sendable(stored, Date.now())) return false;
      console.info(
        `[outbox] ${nameOf(record)} ${isQueued(stored) ? 'held for a sign-out discard' : 'superseded'} before its replay`,
      );
      return true;
    },
    send(record) {
      return send(record, replayUrl(record.path) as URL);
    },
    async settle(record, step) {
      const key = nameOf(record);
      if (step.step === 'saved') {
        // A replaced one's save is not the user's last word: its successor
        // replays next and is the one counted.
        const current = await settle(record);
        if (current) {
          result.saved += 1;
          result.savedPaths.push(record.path);
        }
        console.info(
          `[outbox] ${key} saved (${step.changed ? 'changed' : 'unchanged'})${current ? '' : ', superseded meanwhile'}`,
        );
        return current;
      }
      const current = await settle(record, step.change);
      const meanwhile = current ? '' : ', superseded meanwhile';
      if (step.step === 'failed') {
        console.warn(
          `[outbox] ${key} not saved: ${step.change.reason}${meanwhile}`,
        );
      } else {
        console.info(
          `[outbox] ${key} ${step.why}, retry ${step.change.attempts}${meanwhile}`,
        );
      }
      return current;
    },
  };
  try {
    // The heartbeat saw the server answer again: the stuck ones get their turn.
    const end = await replayQueue(queued, driver, {
      serverAnswering: reason === 'online',
    });
    if (end.end !== 'backoff') signedOut = end.end === 'no-session';
    if (end.end === 'backoff') {
      result.retryInMs = end.retryInMs;
      console.info(`[outbox] retry in ${end.retryInMs / 1000} s`);
    } else if (end.end === 'no-session') {
      console.info(`[outbox] needs a sign-in; ${queued.length} kept`);
    }
    return result;
  } finally {
    clearTimeout(quiet);
    syncing = false;
  }
}

const tabTurns = createTurns();

/** Sign-out's discard over the store; its hold reaches every tab's drain (discardAtSignOut). */
const signOutDiscard: SignOutDiscardStore = {
  hold: (ids, now) => rewrite(ids, (stored) => heldForDiscard(stored, now)),
  drop,
  async release(ids) {
    // Logged, not thrown: a hold left behind lapses (DISCARD_HOLD_MS).
    try {
      await rewrite(ids, releasedFromDiscard);
    } catch (error) {
      console.warn(
        '[outbox] sign-out: could not release the held writes',
        error,
      );
    }
  },
};

/**
 * The drain's turn: across tabs `navigator.locks`, in this tab a queue of
 * turns (also the only guard where locks are missing: they need a secure
 * context). The notice's Try again and Discard take it too, so neither
 * races a replay of the record (retryStuck, discardStuck).
 */
const exclusively: Exclusively = (task) =>
  tabTurns(async () =>
    navigator.locks ? await navigator.locks.request(DRAIN_LOCK, task) : task(),
  );

/** The backoff's next drain; only `drain` sets it, one at a time per tab. */
let retryTimer: ReturnType<typeof setTimeout> | undefined;

/**
 * One drain at a time in this tab (a call during one runs once more after
 * it, single-flight.js) and across tabs (the lock: a tab finding it held
 * waits, then drains what the other left, so a tap queued here while the
 * other tab replays is not stranded until the next reconnect). Every
 * replay is bounded (REPLAY_TIMEOUT_MS), so the lock always comes back.
 */
const drain = singleFlight(async (reason: string) => {
  const account = pageAccount();
  if (!account) return;
  clearTimeout(retryTimer);
  retryTimer = undefined;
  let result: DrainResult;
  try {
    result = await exclusively(() => replayAll(account, reason));
  } catch (error) {
    console.warn(`[outbox] sync (${reason}) failed`, error);
    result = { saved: 0, savedPaths: [] };
  }
  if (result.retryInMs !== undefined) {
    retryTimer = setTimeout(() => void schedule('retry'), result.retryInMs);
  }
  await refresh();
  if (result.saved > 0) {
    showToast({
      text: counted('Saved', result.saved),
      kind: 'success',
      ttlMs: SAVED_TOAST_MS,
    });
  }
  if (result.saved > 0) announceSynced(result.savedPaths);
});

/**
 * What a sync saved, told to whoever shows it. The worker refetches its
 * cached copies of the pages that show it (src-sw.ts, OUTBOX_SYNCED), so
 * one reopened offline later shows it; without a controlling worker there
 * is nothing cached. Every open tab, this one included, takes the server's
 * copy of the page on screen when it shows one of them (showSynced), so its
 * counts and lines are the server's, worker or not. A failure needs none of
 * it: its region is put back here (endIntent).
 */
function announceSynced(paths: string[]): void {
  navigator.serviceWorker?.controller?.postMessage({
    type: PAGE_MESSAGES.outboxSynced,
    paths,
  } satisfies OutboxSyncedMessage);
  channel?.postMessage({ drain: false, synced: paths } satisfies OutboxChange);
  showSynced(paths);
}

/**
 * freshness.js fetches the server's copy of a page that shows a saved
 * write (OUTBOX_SYNCED_EVENT): the outbox draws only the controls, and the
 * page's counts and lines ("Worn once", the laundry, a trip's summary) come
 * with the server's markup.
 */
function showSynced(paths: readonly string[]): void {
  if (!showsSyncedWrite(paths, location.pathname)) return;
  console.info(
    `[outbox] ${location.pathname.split('/')[1] || 'today'} shows ${paths.length} saved change(s): asking for the server's copy`,
  );
  document.dispatchEvent(
    new CustomEvent(OUTBOX_SYNCED_EVENT, { detail: { paths } }),
  );
}

/**
 * The one way a drain starts, whatever woke it: an enqueue, reconnecting,
 * a load, the app back in front, another tab's put, the backoff. Offline
 * it waits for connectivity.js's change to online, which schedules again.
 */
function schedule(reason: string): Promise<void> {
  if (offline()) return Promise.resolve();
  return drain(reason);
}

// ---- Signing out --------------------------------------------------------------

/**
 * Sign-out and account deletion drain first (online by definition), for at
 * most SIGN_OUT_DRAIN_MS so a slow link never strands the tap; what is left,
 * failed, unreachable or still in flight, is named in a confirm and
 * discarded (owner decision 2, 2026-11-13). False when the person keeps
 * them: nothing is posted.
 *
 * A deletion drains but never asks or discards: its own confirm and password
 * check come after this hold and may refuse, which must leave the queue
 * alone. What a deleted account leaves queued is deleted unsent by the next
 * page of another account (claimForAccount).
 */
async function drainBeforeLeaving(
  account: string,
  discardLeftovers: boolean,
): Promise<boolean> {
  if ((await recordsOf(account)).filter(isUnsaved).length === 0) return true;
  let waited: ReturnType<typeof setTimeout> | undefined;
  const drained = await Promise.race([
    schedule('sign-out').then(() => true),
    new Promise<false>((resolve) => {
      waited = setTimeout(() => resolve(false), SIGN_OUT_DRAIN_MS);
    }),
  ]);
  clearTimeout(waited);
  if (!drained) {
    console.info(
      `[outbox] sign-out: still syncing after ${SIGN_OUT_DRAIN_MS / 1000} s`,
    );
  }
  const left = (await recordsOf(account)).filter(isUnsaved);
  if (left.length === 0 || !discardLeftovers) return true;
  const discard = await confirmAction({
    question: counted('Discard', left.length),
  });
  if (!discard) return false;
  // Tombstones, not deletions (#1042): another tab of this account still
  // showing one of these ticks reverts it instead of taking it for saved.
  // Held first, so no tab's drain sends them, then dropped in the drain's
  // turn, after only the replay in flight (discardAtSignOut, #1157).
  const dropped = await discardAtSignOut(
    exclusively,
    left.map((record) => record.id),
    signOutDiscard,
    Date.now,
  );
  console.info(`[outbox] ${dropped} unsynced change(s) discarded at sign-out`);
  return true;
}

// Held in the capture phase, before the form's own confirm (deletion's),
// submit-once.js and pwa.js see it, then resubmitted as it was (released):
// the post then leaves like any other, its confirm asked, its buttons
// disabled, and the worker told (data-ends-session, SESSION_ENDING).
document.addEventListener(
  'submit',
  (event) => {
    const form = event.target;
    const account = pageAccount();
    if (!(form instanceof HTMLFormElement) || !account) return;
    const action = form.getAttribute('action') ?? '';
    if (!LEAVES_ACCOUNT.has(action)) return;
    // released/deciding: the queueable-form hold's (Queueing, above): a
    // resubmit let through once, a decision pending.
    if (released.delete(form)) return;
    // Held while the store is read: what is queued is known only there.
    event.preventDefault();
    event.stopPropagation();
    if (deciding.has(form)) return;
    deciding.add(form);
    const submitter = event.submitter;
    void drainBeforeLeaving(account, action === SIGN_OUT)
      .then((leave) => {
        if (!leave) return;
        released.add(form);
        form.requestSubmit(submitter);
      })
      .finally(() => deciding.delete(form));
  },
  true,
);

// ---- The page's day (#708) ------------------------------------------------------

/** A live htmx answer's own day (`data-as-of-day`, Wore today's and Washed's). */
function answeredOn(element: Element): string | undefined {
  const answered = element.closest<HTMLElement>('[data-as-of-day]');
  return answered ? parseIsoDate(answered.dataset.asOfDay) : undefined;
}

/** A URL as htmx keys its history snapshots: path and query. */
function historyPath(url: string): string {
  const { pathname, search } = new URL(url, location.href);
  return pathname + search;
}

/**
 * When the body on screen arrived, the page's day where nothing stamps
 * `#freshness` (#990): the document's load only until the first boosted
 * navigation. Kept by the listeners at the end of this file.
 */
const arrivals = new BodyArrivals(
  historyPath(location.href),
  performance.timeOrigin,
);

/**
 * The day what `element` shows is of, for its day labels: a live answer's
 * own, else the page's (src/page-day.ts's pageDay: the stamp freshness.js
 * keeps on `#freshness`, from the load, the cached copy's arrival or its
 * last revalidation, kept in htmx's history snapshots; else, without
 * freshness.js (PWA_ENABLED off), when the body arrived).
 */
function pageDayOf(element: Element, timeZone: string): string {
  return (
    answeredOn(element) ??
    pageDay(
      document.getElementById(FRESHNESS_ID)?.getAttribute(FETCHED_AT) ??
        undefined,
      arrivals.current,
      timeZone,
    )
  );
}

/**
 * The day a Wore today row's state is judged on, which its record keys and
 * a tap logs: a live answer's own (queue refuses one of another day), else
 * the tap's day, today. `data-worn-on` is the last day worn, whatever the
 * copy's day, so a copy from yesterday still shows today's state as far as
 * it knows, and a wear logged elsewhere since is harmless: setWoreToday is
 * idempotent.
 */
function wearDayOf(region: HTMLElement, timeZone: string): string {
  return answeredOn(region) ?? todayIn(timeZone, new Date());
}

/**
 * A region's record key: its own, plus its judged day for a wear (one
 * record per garment and day, `wear:41:2026-11-12`; src/offline-writes.ts)
 * or the minted client id for an ask (`request:trip:7:<uuid>`; undefined
 * before the tap mints it, so only a tap's draft reads it: shownKey).
 * Undefined for a wear on a page without the household's time zone (no
 * `#app-status`): it keys no record, and queue refuses its tap.
 */
function regionKey(region: HTMLElement): string | undefined {
  const key = region.dataset.outboxKey ?? '';
  const kind = kindOf(region);
  if (kind === 'request') {
    const clientId = askClientId(region);
    return clientId ? requestRecordKey(key, clientId) : undefined;
  }
  if (kind !== 'wear') return key;
  const { timeZone } = appStatus();
  return timeZone ? `${key}:${wearDayOf(region, timeZone)}` : undefined;
}

/**
 * Words every `<time data-day-label>` against its day (src/web/day-time.tsx),
 * fills every `<input data-value-today>` left at its default with today (the
 * outfit page's Plan sheet), and sets each Wore today row to its state on
 * its judged day (wear-section.tsx: the undo when Wore today wore it, the
 * calendar's badge when an entry did). Before the queued intents
 * (renderRegions), on every load, swap, return to the app and stamp change;
 * idempotent. A row whose intent is shown (flipped) already shows the other
 * state: its new server state is then what it shows.
 */
function showPageDay(): void {
  const timeZone = appStatus().timeZone;
  if (!timeZone) return;
  const today = todayIn(timeZone, new Date());
  const { lang } = document.documentElement;
  for (const time of document.querySelectorAll<HTMLTimeElement>(
    'time[data-day-label]',
  )) {
    const day = parseIsoDate(time.dateTime);
    const kind = time.dataset.dayLabel === 'date' ? 'date' : 'relative';
    if (!day) continue;
    time.textContent = dayText(day, pageDayOf(time, timeZone), kind, lang);
  }
  // The default, not the value: a day the person picked stays.
  for (const input of document.querySelectorAll<HTMLInputElement>(
    'input[data-value-today]',
  )) {
    input.defaultValue = today;
  }
  for (const region of document.querySelectorAll<HTMLElement>(REGION)) {
    if (kindOf(region) === 'wear') showWornState(region, timeZone);
  }
}

/** One Wore today row on its judged day; focus kept on its control. */
function showWornState(region: HTMLElement, timeZone: string): void {
  const state = wornState(
    region.dataset.wornOn,
    region.dataset.wornBy,
    wearDayOf(region, timeZone),
  );
  // Before any change: hiding the row or swapping its form drops focus to
  // the body (a live tap's answer has htmx's focus on the server's button).
  const focused = region.contains(document.activeElement);
  const badge = region.nextElementSibling;
  const shownBadge =
    badge instanceof HTMLElement && badge.matches('[data-worn-by-entry]')
      ? badge
      : undefined;
  region.hidden = state === 'entry';
  if (shownBadge) shownBadge.hidden = state !== 'entry';
  const showsUndo =
    region.querySelector<HTMLInputElement>(':scope > form input[name="worn"]')
      ?.value === '0';
  const flipped = region.dataset[INTENT_MARK] === 'flipped';
  if (wearRowFlips(state, showsUndo, flipped)) {
    if (flipped) delete region.dataset[INTENT_MARK];
    else flip(region);
  }
  if (!focused || region.contains(document.activeElement)) return;
  if (region.hidden) shownBadge?.focus();
  else focusShown(region);
}

// ---- Wiring -------------------------------------------------------------------

document.addEventListener('click', (event) => {
  if (!(event.target instanceof Element)) return;
  if (!event.target.closest('[data-outbox-dismiss]')) return;
  const account = pageAccount();
  if (!account) return;
  void (async () => {
    const dismissed = (await recordsOf(account)).filter(
      (r) => r.state === 'failed',
    );
    await remove(dismissed);
    console.info(`[outbox] ${dismissed.length} failure(s) dismissed`);
  })().catch((error: unknown) => {
    console.warn('[outbox] could not dismiss', error);
  });
});

const actionStore: StuckActionStore<OutboxRecord> = {
  async find(id) {
    const account = pageAccount();
    return account
      ? (await recordsOf(account)).find((r) => r.id === id)
      : undefined;
  },
  settle,
  discard: (record) => settle(record, discarding(Date.now())),
};

// The kept text's Copy. A refusal selects it instead, to copy by hand.
document.addEventListener('click', (event) => {
  if (!(event.target instanceof Element)) return;
  const body = event.target
    .closest('[data-outbox-copy]')
    ?.parentElement?.querySelector('[data-outbox-text]');
  if (!body) return;
  navigator.clipboard.writeText(body.textContent ?? '').then(
    () =>
      showToast({
        text: text('textOutboxCopied'),
        kind: 'success',
        ttlMs: SAVED_TOAST_MS,
      }),
    (error: unknown) => {
      console.warn('[outbox] the copy was refused', error);
      window.getSelection()?.selectAllChildren(body);
    },
  );
});

// A stuck write's notice: Try again clears its count and drains; Discard
// leaves its tombstone, and every tab's next read puts its regions back to
// the server's state (regionEnd).
document.addEventListener('click', (event) => {
  if (!(event.target instanceof Element)) return;
  const retry = event.target.closest('[data-outbox-retry]');
  const discard = event.target.closest('[data-outbox-discard]');
  const id =
    retry?.getAttribute('data-outbox-retry') ??
    discard?.getAttribute('data-outbox-discard');
  const account = pageAccount();
  if (!id || !account) return;
  if (busyActions.has(id)) return;
  busyActions.add(id);
  void refresh();
  void (async () => {
    const announce = (name: string, record: OutboxRecord) =>
      showToast({
        text: text(name)
          .replace('{label}', () => record.label)
          .replace('{action}', () => text(ACTION_TEXT[record.kind])),
        kind: 'info',
        ttlMs: SAVED_TOAST_MS,
      });
    const name = (record: OutboxRecord) =>
      `${record.key} (key ${id.slice(0, 8)})`;
    try {
      if (retry) {
        const record = await retryStuck(actionStore, exclusively, id);
        if (!record) return;
        console.info(`[outbox] ${name(record)} retried by the user`);
        announce('textOutboxTriedAgain', record);
        busyActions.delete(id);
        await schedule('try again');
      } else {
        const record = await discardStuck(actionStore, exclusively, id);
        if (!record) return;
        console.info(`[outbox] ${name(record)} discarded by the user`);
        announce('textOutboxDiscarded', record);
      }
    } finally {
      busyActions.delete(id);
      void refresh();
    }
  })().catch((error: unknown) => {
    console.warn('[outbox] could not act on a stuck write', error);
  });
});

// Another tab wrote: what is shown is re-read; a put is drained here too
// when this tab can reach the server (the lock keeps it to one drainer).
channel?.addEventListener('message', (event: MessageEvent<OutboxChange>) => {
  void refresh();
  if (event.data.synced) showSynced(event.data.synced);
  if (event.data.drain) void schedule('another tab');
});

document.addEventListener('connectivity:change', (event) => {
  const { state } = (event as CustomEvent<{ state: string }>).detail;
  void refresh();
  if (state === 'online') void schedule('online');
});

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  // Back the next morning, Wore today is judged on the new day.
  showPageDay();
  // Without BroadcastChannel, another tab may have written meanwhile.
  void refresh();
  void schedule('visible');
});

// A boosted navigation or a swap brings regions (and #app-status) anew; a
// boosted navigation's body is from the server, now (arrivals).
document.addEventListener('htmx:afterSettle', (event) => {
  const { target, xhr } = (event as CustomEvent<HtmxSwapEvent>).detail;
  if (target === document.body && xhr) {
    arrivals.arrived(historyPath(location.href), Date.now());
  }
  showPageDay();
  void refresh();
});

// A URL pushed or replaced keeps the body's arrival, for its snapshot.
for (const type of ['htmx:pushedIntoHistory', 'htmx:replacedInHistory']) {
  document.addEventListener(type, (event) => {
    const { path } = (event as CustomEvent<{ path: string }>).detail;
    arrivals.pushed(historyPath(path));
  });
}

// Back or forward: htmx's snapshot arrived when it was first shown; one it
// no longer holds is fetched again, so arrives now. The restored body
// brings its regions anew.
document.addEventListener('htmx:historyRestore', (event) => {
  const { path, cacheMiss } = (event as CustomEvent<HtmxRestoreEvent>).detail;
  if (cacheMiss) arrivals.arrived(historyPath(path), Date.now());
  else arrivals.restored(historyPath(path));
  showPageDay();
  void refresh();
});

// The page's stamp moved (freshness.ts: another display, a revalidation
// that found the copy current, a re-stamped copy): so may its day.
document.addEventListener(FRESHNESS_CHANGE_EVENT, () => {
  showPageDay();
  void refresh();
});

async function start(): Promise<void> {
  showPageDay();
  if (!pageAccount()) return;
  try {
    await claimForAccount();
  } catch (error) {
    console.warn('[outbox] unavailable', error);
  }
  await refresh();
  void schedule('load');
}

void start();
