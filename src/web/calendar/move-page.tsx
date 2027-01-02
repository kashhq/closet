import { type Occasion, OCCASIONS } from '../../wardrobe/occasions';
import type { IsoDate } from '../../calendar-date';
import { dayLabel, occasionLabel } from '../date-labels';
import { FormField } from '../form-field';
import { t } from '../i18n';
import { FormPage } from '../layout/form-page';
import { PageShell } from '../layout/page-shell';
import type { ViewContext } from '../view-context';
import type { CalendarEntry } from './calendar-view';
import { dayUrl, entryMoveUrl } from './urls';

export interface MoveEntryModel {
  entry: CalendarEntry;
  /** What the fields show: the entry's slot, or what a refused post chose. */
  chosen: { day: IsoDate; occasion: Occasion };
  /** Why the post was refused. */
  refused?: string;
}

const DAY_ID = 'entry-day';
const OCCASION_ID = 'entry-occasion';

/**
 * GET /calendar/:id/edit: an entry to another day or occasion, one native
 * post. A worn entry is that day's record: the page says so and offers no
 * Save.
 */
export function MoveEntryPage(props: {
  ctx: ViewContext;
  model: MoveEntryModel;
}) {
  const { ctx, model } = props;
  const { entry, chosen, refused } = model;
  const title = t('moveEntry.TITLE');
  const back = dayUrl(entry.day);
  const about = (
    <p class="text-sm text-muted truncate">
      {entry.outfit.name || t('UNTITLED_OUTFIT')} · {dayLabel(entry.day)}
    </p>
  );
  if (entry.worn) {
    return (
      <PageShell ctx={ctx} name="form" width="narrow" bar={{ title, back }}>
        {about}
        <p role="alert" class="alert alert-info alert-soft py-2 text-sm">
          {t('moveEntry.REFUSED_WORN')}
        </p>
      </PageShell>
    );
  }
  return (
    <FormPage
      ctx={ctx}
      title={title}
      back={back}
      action={entryMoveUrl(entry.id)}
      submitLabel={t('SAVE')}
      intro={about}
    >
      {refused && (
        <p role="alert" class="alert alert-error alert-soft py-2 text-sm">
          {refused}
        </p>
      )}
      <FormField id={DAY_ID} label={t('moveEntry.DAY')}>
        <input
          type="date"
          id={DAY_ID}
          name="day"
          value={chosen.day}
          required
          class="input input-bordered w-full"
        />
      </FormField>
      <FormField id={OCCASION_ID} label={t('OCCASION')}>
        <select
          id={OCCASION_ID}
          name="occasion"
          class="select select-bordered w-full"
        >
          {OCCASIONS.map((option) => (
            <option value={option} selected={option === chosen.occasion}>
              {occasionLabel(option)}
            </option>
          ))}
        </select>
      </FormField>
    </FormPage>
  );
}
