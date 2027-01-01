import { SECTION_HOME } from '../layout/sections';
import { sessionUrl } from '../wardrobe/urls';
import { destinationQuery, type OutfitDestination } from './destination';
import { type OutfitList, withOutfitList } from './outfit-list';

/**
 * The Outfits page's addresses, built from parsed values (only the search's
 * text needs encoding). The Saved tab is the dock's Outfits tab and a
 * stale-while-revalidate tab root (page-cache.ts) when it has no query.
 */

export const SAVED_PATH = SECTION_HOME.outfits;

/** `path` with the query parts there are, each already encoded. */
function withQueryParts(path: string, parts: (string | false)[]): string {
  const query = parts.filter(Boolean).join('&');
  return query ? `${path}?${query}` : path;
}

/** The Saved tab's `?q=` part; false for no search. */
function searchPart(search: string): string | false {
  return search !== '' && new URLSearchParams({ q: search }).toString();
}

/**
 * The Saved tab, picking for a day when `destination` is one (R5: the
 * calendar's "Pick a saved outfit"), and searched for `search`. A trip's
 * outfits are added from the trip's own page, so the grid reads a day only.
 */
export function savedUrl(destination: OutfitDestination, search = ''): string {
  return withQueryParts(SAVED_PATH, [
    destination.kind === 'day' && destinationQuery(destination),
    searchPart(search),
  ]);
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
 * The Saved grid's page below `before`, for the same list, day and search as
 * the page that drew the sentinel.
 */
export function savedTilesUrl(
  destination: OutfitDestination,
  list: OutfitList,
  search: string,
  before: number,
): string {
  const url = withQueryParts(SAVED_TILES_PATH, [
    destination.kind === 'day' && destinationQuery(destination),
    searchPart(search),
    `before=${before}`,
  ]);
  return withOutfitList(url, list);
}

/** An outfit's page. */
export function outfitUrl(id: number): string {
  return `${SAVED_PATH}/${id}`;
}
