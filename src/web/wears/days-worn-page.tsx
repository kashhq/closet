import type { IsoDate } from '../../calendar-date';
import { dayUrl } from '../calendar/urls';
import { cardClass } from '../card';
import { shortDayYearLabel } from '../date-labels';
import { PostForm } from '../form';
import { FormField, inputAttributes } from '../form-field';
import { t } from '../i18n';
import { PageShell } from '../layout/page-shell';
import { SavedToast, StripFlags } from '../layout/parts';
import type { ViewContext } from '../view-context';
import { categoryLabel } from '../wardrobe/garment';
import { garmentUrl } from '../wardrobe/urls';
import type { WornDay, WornDaysRead } from './queries';
import { daysWornUrl } from './urls';

export const DAYS_PER_PAGE = 50;

/** What a post did, carried by its redirect for the toast. */
export const DAYS_DONE = ['added', 'already', 'removed'] as const;
export type DaysDone = (typeof DAYS_DONE)[number];

const TOASTS = {
  added: 'wear.days.ADDED',
  already: 'wear.days.ALREADY',
  removed: 'wear.days.REMOVED',
} as const;

const DAY_FIELD_ID = 'days-worn-day';

/**
 * GET /wardrobe/:id/wears, "Days worn": the distinct days a garment was
 * worn, newest first, with a forgotten day added and a day-level wear
 * removed. A calendar entry's wear is undone on its calendar day, which the
 * row links to. Nothing here queues offline (PostForm's guard).
 */
export function DaysWornPage(props: {
  ctx: ViewContext;
  garmentId: number;
  garment: NonNullable<WornDaysRead['garment']>;
  /** Up to DAYS_PER_PAGE + 1: the extra one says there are earlier days. */
  days: WornDay[];
  /** The page's `?before=`, kept by Remove. */
  before: IsoDate | undefined;
  /** The household's today, the latest day to add. */
  today: IsoDate;
  done: DaysDone | undefined;
}) {
  const { ctx, garmentId, garment, before, done } = props;
  const shown = props.days.slice(0, DAYS_PER_PAGE);
  const earlier =
    props.days.length > DAYS_PER_PAGE ? shown.at(-1)?.day : undefined;
  const name = garment.name ?? categoryLabel(garment.category);
  return (
    <PageShell
      ctx={ctx}
      name="days-worn"
      title={t('wear.days.TITLE')}
      bar={{
        title: t('wear.days.TITLE'),
        back: garmentUrl(garmentId, undefined),
      }}
      overlays={
        done && (
          <>
            <SavedToast id="days-worn-toast" text={t(TOASTS[done])} />
            <StripFlags names={['done']} />
          </>
        )
      }
    >
      <div class="flex flex-col gap-4">
        <p class="font-medium break-words">{name}</p>
        <PostForm action={daysWornUrl(garmentId)} class="flex items-end gap-2">
          <input type="hidden" name="worn" value="1" />
          <div class="flex-1 min-w-0">
            <FormField id={DAY_FIELD_ID} label={t('wear.days.ADD_A_DAY')}>
              <input
                {...inputAttributes(DAY_FIELD_ID, 'w-full')}
                type="date"
                name="day"
                max={props.today}
                required
              />
            </FormField>
          </div>
          <button type="submit" class="btn btn-primary">
            {t('wear.days.ADD')}
          </button>
        </PostForm>
        {shown.length === 0 ? (
          <p class="text-sm text-muted">
            {t(before ? 'wear.days.NO_EARLIER' : 'wear.NOT_WORN')}
          </p>
        ) : (
          <ul class="flex flex-col gap-2" data-worn-days="">
            {shown.map((row) => (
              <li>
                <DayRow row={row} garmentId={garmentId} before={before} />
              </li>
            ))}
          </ul>
        )}
        {earlier && (
          <a
            href={daysWornUrl(garmentId, { before: earlier })}
            class="btn btn-ghost btn-sm self-center"
          >
            {t('wear.days.EARLIER')}
          </a>
        )}
      </div>
    </PageShell>
  );
}

function DayRow(props: {
  row: WornDay;
  garmentId: number;
  before: IsoDate | undefined;
}) {
  const { row } = props;
  const date = shortDayYearLabel(row.day);
  return (
    <div class={cardClass('content', 'flex-row items-center gap-3 p-3')}>
      <div class="flex flex-col gap-1 flex-1 min-w-0">
        <time datetime={row.day} class="font-medium">
          {date}
        </time>
        {row.outfits.length > 0 && (
          <a href={dayUrl(row.day)} class="link text-sm break-words">
            {t('wear.days.ON_CALENDAR', {
              outfits: row.outfits
                .map((outfit) => outfit || t('UNTITLED_OUTFIT'))
                .join(', '),
            })}
          </a>
        )}
        {row.dayLevel && (
          <span class="text-xs text-muted">{t('wear.days.LOGGED')}</span>
        )}
      </div>
      {row.dayLevel && (
        <PostForm
          action={daysWornUrl(props.garmentId, { before: props.before })}
        >
          <input type="hidden" name="day" value={row.day} />
          <input type="hidden" name="worn" value="0" />
          <button
            type="submit"
            class="btn btn-ghost btn-sm"
            aria-label={t('wear.days.REMOVE_DAY', { day: date })}
          >
            {t('wear.days.REMOVE')}
          </button>
        </PostForm>
      )}
    </div>
  );
}
