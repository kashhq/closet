import { SECTION_HOME } from '../layout/sections';
import { sessionUrl } from '../wardrobe/urls';
import { destinationQuery, type OutfitDestination } from './destination';
import { type OutfitList, withOutfitList } from './outfit-list';

/**
 * The Outfits page's addresses, built from parsed values (nothing needs
 * encoding). The Saved tab is the dock's Outfits tab and a
 * stale-while-revalidate tab root (page-cache.ts) when it has no query.
 */

export const SAVED_PATH = SECTION_HOME.outfits;

/**
 * The Saved tab, picking for a day when `destination` is one (R5: the
 * calendar's "Pick a saved outfit"). A trip's outfits are added from the
 * trip's own page, so the grid reads a day only.
 */
export function savedUrl(destination: OutfitDestination): string {
  return destination.kind === 'day'
    ? `${SAVED_PATH}?${destinationQuery(destination)}`
    : SAVED_PATH;
}

/**
 * `/outfits?session=<id>`: once Outfits filtered to one styling session's
 * cards (#1359); since #1395 a 302 to that session's outfits (sessionOutfitsUrl),
 * so cached links, Today's rows and pushes sent before still land.
 */
export const SESSION_FILTER = 'session';

/** The id of the session page's outfits section, the anchor sessionOutfitsUrl lands on. */
export const SESSION_OUTFITS_ID = 'session-outfits';

/**
 * A styling session's outfits, on its page (#1395, docs/plans/2026-12-15-
 * session-review.md section 5): the Outfits tab's session lines, a
 * session's outfits count, Today's row and the round's push lead here.
 * Outfits are the owner's alone, so the owner's page (no `?ownerId=`).
 */
export function sessionOutfitsUrl(
  sessionId: number,
  params: Record<string, string | undefined> = {},
): string {
  return `${sessionUrl(sessionId, undefined, '', params)}#${SESSION_OUTFITS_ID}`;
}

/** The Saved grid's next page (#660): its sentinel's GET, always a fragment. */
export const SAVED_TILES_PATH = `${SAVED_PATH}/tiles`;

/**
 * The Saved grid's page below `before`, for the same list and day as the
 * page that drew the sentinel.
 */
export function savedTilesUrl(
  destination: OutfitDestination,
  list: OutfitList,
  before: number,
): string {
  const query = [
    destination.kind === 'day' && destinationQuery(destination),
    `before=${before}`,
  ].filter(Boolean);
  return withOutfitList(`${SAVED_TILES_PATH}?${query.join('&')}`, list);
}

/** An outfit's page. */
export function outfitUrl(id: number): string {
  return `${SAVED_PATH}/${id}`;
}
