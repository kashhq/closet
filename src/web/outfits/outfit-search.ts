import { Type } from '@sinclair/typebox';
import { KEYWORD_MAX } from '../wardrobe/keyword-search';

/**
 * The Saved tab's search, `?q=` (matched by savedOutfitsSql): navigation
 * state, so lenient, never a 400. Spread into a page's querystring schema.
 */
export const OutfitSearchQuery = { q: Type.Optional(Type.String()) };

/** The text searched for, trimmed and cut at the box's length; '' is no search. */
export function parseOutfitSearch(q: string | undefined): string {
  return Array.from((q ?? '').trim())
    .slice(0, KEYWORD_MAX)
    .join('');
}
