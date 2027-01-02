import { daysBetween, type IsoDate } from '../../calendar-date';
import { t, type Translated } from '../i18n';
import { packingCount, type TripToPack } from './to-pack';
import { tripUrl } from './urls';

function startsIn(startsOn: IsoDate, today: IsoDate): Translated {
  const days = daysBetween(today, startsOn);
  if (days === 0) return t('today.pack.TODAY');
  if (days === 1) return t('today.pack.TOMORROW');
  return t('today.pack.IN_DAYS', { days });
}

/**
 * Today's line for a trip about to start, linking to its packing list:
 * "Pack for Lisbon · tomorrow · 9 of 15 packed". A long place is cut, never
 * the count. The cut is on a span: on the link it would clip the touch hit
 * area. `data-pack` is the trip's id, for the specs.
 */
export function PackLink(props: { trip: TripToPack; today: IsoDate }) {
  const { trip, today } = props;
  const place = trip.destination ?? trip.name;
  const { packed, total } = packingCount(trip);
  return (
    <a
      href={tripUrl(trip.id)}
      class="link link-hover flex min-h-11 max-w-full items-center self-start text-sm"
      data-pack={String(trip.id)}
      title={trip.name}
    >
      {total === 0 ? (
        <span class="truncate">{t('today.pack.NOTHING', { place })}</span>
      ) : (
        <>
          <span class="truncate">{t('today.pack.FOR', { place })}</span>
          <span class="shrink-0 whitespace-pre">
            {t('today.pack.PROGRESS', {
              when: startsIn(trip.startsOn, today),
              packed,
              total,
            })}
          </span>
        </>
      )}
    </a>
  );
}
