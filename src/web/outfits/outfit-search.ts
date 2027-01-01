import { Type } from '@sinclair/typebox';
import { KEYWORD_MAX } from '../wardrobe/keyword-search';

/**
 * The saved-outfit lists' search, `?q=` (the Saved tab and the pickers,
 * matched by savedOutfitsSql): navigation
 * state, so lenient, never a 400. Spread into a page's querystring schema.
 */
export const OutfitSearchQuery = { q: Type.Optional(Type.String()) };

/** The text searched for, trimmed and cut at the box's length; '' is no search. */
export function parseOutfitSearch(q: string | undefined): string {
  return Array.from((q ?? '').trim())
    .slice(0, KEYWORD_MAX)
    .join('');
}

/** A saved-outfit list's `?q=` query part, encoded; false for no search. */
export function searchPart(search: string): string | false {
  return search !== '' && new URLSearchParams({ q: search }).toString();
}
