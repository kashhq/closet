import { type DayDestination, destinationQuery } from '../outfits/destination';
import { type OutfitList, withOutfitList } from '../outfits/outfit-list';
import { searchPart } from '../outfits/outfit-search';
import type { IsoDate } from '../../calendar-date';
import type { Occasion } from '../../wardrobe/occasions';

/**
 * The calendar's addresses, built from parsed values (a real date, a
 * 'YYYY-MM', a known occasion), so nothing needs encoding. `/calendar` is
 * the dock's tab (layout/sections.ts) and a stale-while-revalidate tab root
 * (page-cache.ts).
 */

export const CALENDAR_PATH = '/calendar';
/** The month of collages (R6): `?month=YYYY-MM`, this month without. */
export const CALENDAR_MONTH_PATH = `${CALENDAR_PATH}/month`;
/** The plan page: Change (#69), Today's "+ Plan another outfit" and links cached before R6. */
export const CALENDAR_PLAN_PATH = `${CALENDAR_PATH}/plan`;
/** The plan page's next page of saved outfits (#660): its sentinel's GET, always a fragment. */
export const CALENDAR_PLAN_MORE_PATH = `${CALENDAR_PLAN_PATH}/more`;
/** Undo of a removed entry (#686): puts it back on its day. */
export const CALENDAR_RESTORE_PATH = `${CALENDAR_PATH}/restore`;

/** The form that moves an entry to another day or occasion. */
export function entryEditUrl(entryId: number): string {
  return `${CALENDAR_PATH}/${entryId}/edit`;
}

export function entryMoveUrl(entryId: number): string {
  return `${CALENDAR_PATH}/${entryId}/move`;
}

/** One-shot: the outfit was on the day already, for this occasion (keptOccasion). */
export const ALREADY_PLANNED_FLAG = 'alreadyPlanned';

/** The flag as a query parameter, '' without an occasion to name. */
export function alreadyPlannedParam(kept: Occasion | undefined): string {
  return kept ? `${ALREADY_PLANNED_FLAG}=${kept}` : '';
}

/** The week holding `day`; the current week without one. */
export function weekUrl(day?: IsoDate): string {
  return day ? `${CALENDAR_PATH}?week=${day}` : CALENDAR_PATH;
}

/** The week holding `day`, scrolled to it (the agenda's `#day-D` sections). */
export function dayUrl(day: IsoDate): string {
  return `${weekUrl(day)}#${dayAnchor(day)}`;
}

export function dayAnchor(day: IsoDate): string {
  return `day-${day}`;
}

/** A month's page for its 'YYYY-MM'. */
export function monthUrl(month: string): string {
  return `${CALENDAR_MONTH_PATH}?month=${month}`;
}

/** The plan page for a day (and the entry it would change, #69). */
export function planPageUrl(destination: DayDestination, search = ''): string {
  const query = [destinationQuery(destination), searchPart(search)]
    .filter(Boolean)
    .join('&');
  return `${CALENDAR_PLAN_PATH}?${query}`;
}

/** The plan page's saved outfits of `list` below `before`, for the same day (and entry) and search. */
export function planMoreUrl(
  destination: DayDestination,
  list: OutfitList,
  search: string,
  before: number,
): string {
  const query = [
    destinationQuery(destination),
    searchPart(search),
    `before=${before}`,
  ]
    .filter(Boolean)
    .join('&');
  return withOutfitList(`${CALENDAR_PLAN_MORE_PATH}?${query}`, list);
}
