import { daysBetween, type IsoDate } from '../calendar-date';

interface TripDates {
  startsOn: IsoDate;
  endsOn: IsoDate;
}

/**
 * How many days new dates move a whole trip: the same number of days from
 * another first day (postponed, or entered a week off). 0 when the first day
 * stays or the length changes, which moves nothing.
 */
export function tripMovedBy(from: TripDates, to: TripDates): number {
  const sameLength =
    daysBetween(from.startsOn, from.endsOn) ===
    daysBetween(to.startsOn, to.endsOn);
  return sameLength ? daysBetween(from.startsOn, to.startsOn) : 0;
}
