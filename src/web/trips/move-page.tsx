import { type Occasion, OCCASIONS } from '../../wardrobe/occasions';
import type { IsoDate } from '../../calendar-date';
import { occasionLabel, shortDayLabel } from '../date-labels';
import { FormField } from '../form-field';
import { t } from '../i18n';
import { FormPage } from '../layout/form-page';
import type { ViewContext } from '../view-context';
import { tripDays } from './queries';
import { dayAnchor, tripUrl } from './urls';

/** Where an outfit is on a trip, or where the form asks to put it. */
interface Slot {
  day: IsoDate | null;
  occasion: Occasion | null;
}

export interface MoveOutfitModel {
  tripId: number;
  tripOutfitId: number;
  outfit: Slot & {
    name: string | null;
    trip: { startsOn: IsoDate; endsOn: IsoDate };
  };
  /** What the selects show: the outfit's slot, or what a refused post chose. */
  chosen: Slot;
  /** Why the post was refused. */
  refused?: string;
}

const DAY_ID = 'trip-outfit-day';
const OCCASION_ID = 'trip-outfit-occasion';

/**
 * GET /trips/:id/outfits/:tripOutfitId/edit: an outfit of the trip to
 * another of its days or occasions, one native post.
 */
export function MoveOutfitPage(props: {
  ctx: ViewContext;
  model: MoveOutfitModel;
}) {
  const { ctx, model } = props;
  const { tripId, tripOutfitId, outfit, chosen, refused } = model;
  const days = tripDays(outfit.trip);
  // A chosen day the trip has no longer shows where the outfit is instead.
  const day =
    chosen.day === null || days.includes(chosen.day) ? chosen.day : outfit.day;
  return (
    <FormPage
      ctx={ctx}
      title={t('trips.MOVE_TITLE')}
      back={`${tripUrl(tripId)}#${dayAnchor(outfit.day)}`}
      action={tripUrl(tripId, `/outfits/${tripOutfitId}`)}
      submitLabel={t('SAVE')}
      intro={
        <p class="text-sm text-muted truncate">
          {outfit.name || t('UNTITLED_OUTFIT')}
        </p>
      }
    >
      {refused && (
        <p role="alert" class="alert alert-error alert-soft py-2 text-sm">
          {refused}
        </p>
      )}
      <FormField id={DAY_ID} label={t('trips.DAY')}>
        <select id={DAY_ID} name="day" class="select select-bordered w-full">
          <option value="" selected={day === null}>
            {t('trips.ANY_DAY')}
          </option>
          {days.map((option) => (
            <option value={option} selected={option === day}>
              {shortDayLabel(option)}
            </option>
          ))}
        </select>
      </FormField>
      <FormField id={OCCASION_ID} label={t('OCCASION')}>
        <select
          id={OCCASION_ID}
          name="occasion"
          class="select select-bordered w-full"
        >
          <option value="" selected={chosen.occasion === null}>
            {t('trips.NO_OCCASION')}
          </option>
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
