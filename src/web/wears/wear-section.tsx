import {
  AWAY_REASONS,
  dirtyCopies,
  washLimit,
} from '../../wardrobe/availability';
import { perWearCost, totalCost } from '../../wardrobe/insights';
import { AutosaveForm } from '../autosave';
import type { IsoDate } from '../../calendar-date';
import { DayTime } from '../day-time';
import { t, tAround } from '../i18n';
import { StyleThisLink } from '../styling/style-this';
import { categoryLabel, priceLabel } from '../wardrobe/garment';
import type { GarmentDetail } from '../wardrobe/queries';
import { garmentUrl } from '../wardrobe/urls';
import { CARE_NOTE_MAX } from '../wardrobe/garment-input';
import { markLabel } from '../layout/garment-mark';
import { queuedTarget } from '../../offline-writes';
import {
  OutboxAlternate,
  OutboxPending,
  outboxRegion,
  queueForm,
} from '../outbox';
import type { LaundryState, WearGarment, WearRecord } from './queries';
import { daysWornUrl } from './urls';

/** What Wore today and Washed answer: the wear line and the buttons. */
const WEAR_STATUS_ID = 'garment-wear-status';

/** The tap a wear status answers: Wore today (or its undo), or Washed. */
export type WearTap = 'wear' | 'wash';

/**
 * Each tap's button keeps one id in every state (Wore today and its undo
 * share theirs), so htmx gives focus back to the replacement after the swap
 * (#679): it refocuses the element with the focused one's id.
 */
const TAP_BUTTON_ID: Record<WearTap, (garmentId: number) => string> = {
  wear: (garmentId) => `garment-${garmentId}-wore-today`,
  wash: (garmentId) => `garment-${garmentId}-washed`,
};

/**
 * What the section shows: the garment's wash state, for anyone who does
 * the laundry (#680: the owner and a MANAGE partner), and the owner's own
 * wear record (how often, cost per wear) for the owner alone.
 */
export interface WearPanel {
  laundry: LaundryState;
  /** The owner's; undefined for a MANAGE partner, whose line is the wash state alone. */
  record: WearRecord | undefined;
  /** The shared wardrobe the garment is in, for the taps' URLs; undefined for one's own. */
  viewOwner: number | undefined;
  /**
   * The household's date a live answer was rendered on (APP_TIMEZONE): set
   * on the htmx answer of Wore today and Washed alone, never on the page,
   * which must read the same tomorrow (#708). Without it the page's script
   * words the page's days against the copy's stamp and judges Wore today on
   * the tap's day (src/page-day.ts).
   */
  answeredOn?: IsoDate;
}

// Wore today and Washed answer the wear status (htmx) or, posted without
// script, the garment page (303); never "where it is" (WhereaboutsSection),
// which is autosaved: a save queued there would die with a swap. Offline
// both queue (#178, src/web/outbox.tsx): each is a region with its other
// state beside it, and the wear line's counts stay the server's until the
// sync.
const SWAP = {
  'hx-target': `#${WEAR_STATUS_ID}`,
  'hx-swap': 'outerHTML',
} as const;

/**
 * The garment page's wear line and primary actions, for whoever does the
 * laundry (the owner and a MANAGE partner, #680): the owner's "Worn 12
 * times · 2 since washed · last worn yesterday · $4.00 a wear" (a
 * partner's "2 since washed · last worn yesterday"), the wash state ("2 of
 * 3 need a wash"), then Style this, Wore today (or its undo, the same day)
 * and Washed. POST /wardrobe/:id/wear and /washed answer `WearStatus`
 * (src/web/wears/routes.tsx). Where it is sits lower on the page, with the
 * condition (WhereaboutsSection), the owner's alone.
 */
export function WearSection(props: { garment: WearGarment; panel: WearPanel }) {
  return (
    <section id="garment-wear" aria-label={t('wear.SECTION')}>
      <WearStatus garment={props.garment} panel={props.panel} />
    </section>
  );
}

/**
 * The wear line, the wash state and the row of primary actions. `after` is
 * the tap this answers: when Washed answers without its button (nothing is
 * worn since), focus moves to the wear line, which then says what changed,
 * rather than dropping to the page's start. Wore today is always rendered
 * (its undo is the page's script's), so htmx keeps focus on it by id.
 */
export function WearStatus(props: {
  garment: WearGarment;
  panel: WearPanel;
  after?: WearTap;
}) {
  const { garment, panel } = props;
  const { laundry, viewOwner } = panel;
  const limit = washLimit(garment.category, garment.washAfterWears);
  const dirty = dirtyCopies({
    quantity: garment.quantity,
    limit,
    wearsSinceWash: laundry.sinceWash,
  });
  const needsWash = limit !== null && dirty > 0;
  const offersWashed = washedShown(garment, laundry);
  const lostFocus = props.after === 'wash' && !offersWashed;
  return (
    <div
      id={WEAR_STATUS_ID}
      class="flex flex-col gap-3"
      tabindex={lostFocus ? -1 : undefined}
      autofocus={lostFocus}
      data-as-of-day={panel.answeredOn}
    >
      <div class="flex flex-col gap-1">
        <p class="text-sm">
          <WornLine garment={garment} panel={panel} />
        </p>
        {/* The owner's record; no date, so the page stays the same from
            day to day (#708). */}
        {panel.record !== undefined && (
          <a href={daysWornUrl(garment.id)} class="link text-sm self-start">
            {laundry.lastWorn === null
              ? t('wear.days.ADD_A_DAY')
              : t('wear.days.TITLE')}
          </a>
        )}
        {(needsWash || garment.lastWashedOn) && (
          <p class="flex flex-wrap items-center gap-2 text-xs text-muted">
            {needsWash && (
              <WashState dirty={dirty} quantity={garment.quantity} />
            )}
            {garment.lastWashedOn && (
              <span>
                <Around text="wear.LAST_WASHED" day={garment.lastWashedOn} />
              </span>
            )}
          </p>
        )}
      </div>
      <div class="flex flex-wrap gap-2">
        {/* Styling takes closet garments only, never an archived one. */}
        {garment.status === 'closet' && (
          <StyleThisLink garmentId={garment.id} viewOwner={viewOwner} />
        )}
        <WoreToday
          garment={garment}
          laundry={laundry}
          viewOwner={viewOwner}
          calendarBadge={panel.record !== undefined}
        />
        {offersWashed && <Washed garment={garment} viewOwner={viewOwner} />}
      </div>
    </div>
  );
}

/**
 * Whether the row offers Washed: once something is worn since a wash that
 * is due. The one decision: the row renders from it and WearStatus's focus
 * follows it, so the button is never gone while focus waits on it. Wore
 * today is always offered (the page's script swaps it for the calendar's
 * badge on a day a worn entry wore it, src/page-day.ts).
 */
export function washedShown(
  garment: Pick<WearGarment, 'category' | 'washAfterWears'>,
  laundry: Pick<LaundryState, 'sinceWash'>,
): boolean {
  return (
    laundry.sinceWash > 0 &&
    washLimit(garment.category, garment.washAfterWears) !== null
  );
}

/**
 * "Worn 12 times · 2 since washed · last worn yesterday · $4.00 a wear";
 * "Not worn yet". The count and the cost are the owner's record: a MANAGE
 * partner's line is "2 since washed · last worn yesterday" (#680). The
 * cost is the insights' rule (totalCost, repairs included, over
 * perWearCost), shown only with a price and a wear. The day is the
 * client's to word (DayTime).
 */
function WornLine(props: { garment: WearGarment; panel: WearPanel }) {
  const { laundry, record } = props.panel;
  if (laundry.lastWorn === null) return <>{t('wear.NOT_WORN')}</>;
  const sinceWash = t('wear.SINCE_WASH', { count: laundry.sinceWash });
  const lastWorn = <Around text="wear.LAST_WORN" day={laundry.lastWorn} />;
  if (!record) {
    return (
      <>
        {sinceWash} · {lastWorn}
      </>
    );
  }
  // The owner's line: their price paid is read with their record.
  const { pricePaid = null, paidCurrency = null, quantity } = props.garment;
  const cost = totalCost({
    pricePaid,
    paidCurrency,
    quantity,
    repairCost: record.repairCost,
  });
  const perWear = cost === null ? null : perWearCost(cost, record.worn);
  const worn =
    record.worn === 1
      ? t('wear.WORN_ONCE')
      : t('wear.WORN_TIMES', { count: record.worn });
  return (
    <>
      {worn} · {sinceWash} · {lastWorn}
      {perWear !== null &&
        ` · ${t('wear.PER_WEAR', { cost: priceLabel(perWear) })}`}
    </>
  );
}

/** A "{when}" string with its day as a DayTime. */
function Around(props: {
  text: 'wear.LAST_WORN' | 'wear.LAST_WASHED';
  day: IsoDate;
}) {
  const [before, after] = tAround(props.text, 'when');
  return (
    <>
      {before}
      <DayTime day={props.day} kind="relative" />
      {after}
    </>
  );
}

/** "Needs a wash", or "2 of 3 need a wash" for multiples. */
function WashState(props: { dirty: number; quantity: number }) {
  return (
    <span class="badge badge-info">
      {props.quantity > 1
        ? t('wear.COPIES_NEED_WASH', {
            dirty: props.dirty,
            quantity: props.quantity,
          })
        : t('wear.NEEDS_WASH')}
    </span>
  );
}

/**
 * Wore today: logs one wear of this garment alone. Once logged, the same
 * day, it offers the undo instead; a worn calendar entry that day says so
 * and needs no second wear (they would count once anyway: distinct days).
 * Not WornControl (worn-control.tsx), which marks a calendar entry: this is
 * a garment's own record, in the same words ("Wore …", "✓ Worn …", Undo).
 *
 * Which of the three shows is the page's script's (#708, src/page-day.ts,
 * applied by views/assets/outbox.ts): the server renders Wore today with the
 * undo in the template and the badge hidden, and names the last day worn
 * and how (`data-worn-on`, `data-worn-by`); the script shows the undo or the
 * badge when that day is the tap's (a live answer's own). The region's key
 * has no day either: the outbox adds that day, and refuses a tap on a live
 * answer of another day (left open overnight).
 */
function WoreToday(props: {
  garment: WearGarment;
  laundry: LaundryState;
  viewOwner: number | undefined;
  /**
   * The calendar's badge: the owner's alone (#680). A partner's wash state
   * never says a wear was an entry's (laundryStateSql), so their row is
   * always Wore today, and the badge is not rendered at all.
   */
  calendarBadge: boolean;
}) {
  const { garment, laundry, viewOwner } = props;
  // The badge is the region's sibling: the outbox's flip swaps every child
  // of a region with its template's.
  return (
    <>
      <div
        class="flex flex-1 flex-col items-center gap-1"
        {...outboxRegion(
          queuedTarget('wear', garment.id, { ownerId: viewOwner }),
          garmentName(garment),
        )}
        data-worn-on={laundry.lastWorn ?? undefined}
        data-worn-by={laundry.lastWornBy ?? undefined}
      >
        <WoreTodayForm
          garmentId={garment.id}
          viewOwner={viewOwner}
          worn={false}
        />
        <OutboxAlternate>
          <WoreTodayForm garmentId={garment.id} viewOwner={viewOwner} worn />
        </OutboxAlternate>
        <OutboxPending />
      </div>
      {/* Focusable by script only: it takes focus when the row it
          replaces had it (showWornState, views/assets/outbox.ts). */}
      {props.calendarBadge && (
        <span
          class="badge badge-success self-center"
          hidden
          tabindex={-1}
          data-worn-by-entry=""
        >
          ✓ {t('wear.WORN_TODAY_CALENDAR')}
        </span>
      )}
    </>
  );
}

/** Wore today, or its undo once worn: each posts the state it asks for. */
function WoreTodayForm(props: {
  garmentId: number;
  viewOwner: number | undefined;
  worn: boolean;
}) {
  const url = garmentUrl(props.garmentId, props.viewOwner, '/wear');
  return (
    <form
      method="post"
      action={url}
      hx-post={url}
      class="flex w-full"
      {...SWAP}
      {...queueForm('wear')}
    >
      <input type="hidden" name="worn" value={props.worn ? '0' : '1'} />
      <button
        type="submit"
        id={TAP_BUTTON_ID.wear(props.garmentId)}
        class={`btn flex-1 whitespace-nowrap ${props.worn ? 'btn-ghost' : 'btn-outline'}`}
      >
        {props.worn ? t('wear.UNDO_WORE_TODAY') : t('wear.WORE_TODAY')}
      </button>
    </form>
  );
}

/**
 * Washed: every copy, today. It has no undo, so queued offline its other
 * state is only what the sync will show, "✓ Washed".
 */
function Washed(props: {
  garment: WearGarment;
  viewOwner: number | undefined;
}) {
  const { garment, viewOwner } = props;
  const url = garmentUrl(garment.id, viewOwner, '/washed');
  return (
    <div
      class="flex flex-1 flex-col items-center gap-1"
      {...outboxRegion(
        queuedTarget('wash', garment.id, { ownerId: viewOwner }),
        garmentName(garment),
      )}
    >
      <form
        method="post"
        action={url}
        hx-post={url}
        class="flex w-full"
        {...SWAP}
        {...queueForm('wash')}
      >
        <button
          type="submit"
          id={TAP_BUTTON_ID.wash(garment.id)}
          class="btn btn-outline flex-1"
        >
          {t('wear.WASHED')}
        </button>
      </form>
      <OutboxAlternate>
        <span class="badge badge-success self-center">
          ✓ {t('wear.WASHED')}
        </span>
      </OutboxAlternate>
      <OutboxPending />
    </div>
  );
}

/** What the outbox's notices call the garment. */
function garmentName(garment: Pick<WearGarment, 'name' | 'category'>): string {
  return garment.name ?? categoryLabel(garment.category);
}

/**
 * Where it is: in the closet, lent or at the repair shop, and a note (who
 * has it, which shop), shown by CSS while a reason is checked, so it is
 * there the moment one is tapped. Saved on every change like the capsule
 * toggles (`AutosaveForm`); without script, Save. The owner's alone, like
 * the wears; POST /wardrobe/:id/away answers the form's status line.
 */
export function WhereaboutsSection(props: {
  garment: Pick<GarmentDetail, 'id' | 'away' | 'awayNote'>;
}) {
  const { garment } = props;
  return (
    <section id="garment-away" aria-labelledby="garment-away-title">
      <h2 id="garment-away-title" class="text-sm text-muted mb-2">
        {t('wear.WHERE')}
      </h2>
      <AutosaveForm
        action={garmentUrl(garment.id, undefined, '/away')}
        native
        class="group flex flex-col gap-2"
      >
        <div class="chip-row">
          <input
            type="radio"
            name="away"
            value=""
            class="btn btn-sm rounded-full"
            aria-label={t('wear.IN_CLOSET')}
            checked={garment.away === null}
            data-no-note=""
          />
          {AWAY_REASONS.map((reason) => (
            <input
              type="radio"
              name="away"
              value={reason}
              class="btn btn-sm rounded-full checked:btn-warning"
              aria-label={markLabel(`away:${reason}`)}
              checked={garment.away === reason}
            />
          ))}
        </div>
        {/* Posted in the closet too; the server keeps a note only with a
            reason (the away route). */}
        <input
          type="text"
          name="awayNote"
          value={garment.awayNote ?? ''}
          maxlength={CARE_NOTE_MAX}
          placeholder={t('wear.AWAY_NOTE_PLACEHOLDER')}
          aria-label={t('wear.AWAY_NOTE')}
          class="input input-bordered input-sm w-full group-has-[[data-no-note]:checked]:hidden"
        />
        <noscript>
          <button type="submit" class="btn btn-sm self-start">
            {t('SAVE')}
          </button>
        </noscript>
      </AutosaveForm>
    </section>
  );
}
