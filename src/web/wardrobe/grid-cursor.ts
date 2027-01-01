import { Type } from '@sinclair/typebox';
import { type IsoDate, parseIsoDate } from '../../calendar-date';
import { HttpError } from '../errors';
import { t } from '../i18n';
import { ROW_ID_MAX } from '../schemas';
import { KEYWORD_RANKS, type KeywordRank } from './keyword-search';

/**
 * Where a grid page ended (gridPage, garmentSummaries): the last row's id
 * and its keywordRank, 0 outside a keyword search. The rank travels in the
 * cursor and is never read back from the cursor's row: a lookup by the
 * client's id read a garment of any wardrobe (whether a stranger's private
 * name, brand or notes held a word showed in the page, #784), and an edit to
 * that garment between pages moved the keyset under the next one, skipping
 * rows. Compared only against the addressed wardrobe's rows, a forged cursor
 * reorders nothing but the caller's own view.
 */
export interface GridCursor {
  rank: KeywordRank;
  id: number;
}

/** The orders besides newest first: `?sort=`, '' for none. */
export type GridSort = '' | 'unworn';

/**
 * Where a page sorted "not worn lately" ended: the last row's sort key (the
 * day, queries.ts unwornOrder) and its id. The key travels, as the rank does.
 */
export interface UnwornCursor {
  day: IsoDate;
  id: number;
}

/** A cursor of the grid's page in either order. */
export type PageCursor = GridCursor | UnwornCursor;

/**
 * A cursor as the grid's `before=` and search_garments' `before` / `next`
 * spell it: the bare id at rank 0, so every unranked cursor (the warm
 * list's, a page cached before #673) is the id it always was, else
 * `<rank>.<id>`. The API wraps it as rankedIdCursor (api/resource.ts).
 */
export const GRID_CURSOR_PATTERN = /^(?:([1-9])\.)?([1-9][0-9]{0,9})$/;

const UNWORN_CURSOR_PATTERN =
  /^([0-9]{4}-[0-9]{2}-[0-9]{2})\.([1-9][0-9]{0,9})$/;

/**
 * The page route's `before=`, in either order's spelling. The API and the MCP
 * tools have no sort and take GRID_CURSOR_PATTERN alone.
 */
export const GridCursorParam = Type.String({
  pattern: `${GRID_CURSOR_PATTERN.source}|${UNWORN_CURSOR_PATTERN.source}`,
  maxLength: 21,
});

export function gridCursorText(cursor: PageCursor): string {
  if ('day' in cursor) return `${cursor.day}.${cursor.id}`;
  return cursor.rank === 0 ? String(cursor.id) : `${cursor.rank}.${cursor.id}`;
}

/**
 * The cursor `text` spells; one GRID_CURSOR_PATTERN matches but no page answered
 * (a rank keywordRank never gives, an id past ROW_ID_MAX) is a 400.
 */
export function readGridCursor(text: string): GridCursor {
  const match = GRID_CURSOR_PATTERN.exec(text);
  const id = match ? Number(match[2]) : 0;
  const rank = KEYWORD_RANKS.find((value) => value === Number(match?.[1] ?? 0));
  if (rank === undefined || id < 1 || id > ROW_ID_MAX) {
    throw new HttpError(400, t('api.BAD_CURSOR'));
  }
  return { rank, id };
}

/**
 * The page route's cursor for the order it was asked for; the other order's
 * spelling is a 400, like readGridCursor's refusals.
 */
export function readPageCursor(text: string, sort: GridSort): PageCursor {
  if (sort === '') return readGridCursor(text);
  const match = UNWORN_CURSOR_PATTERN.exec(text);
  const day = parseIsoDate(match?.[1]);
  const id = Number(match?.[2]);
  // Year 0000 is a calendar date to parseIsoDate, but not to Postgres.
  if (day === undefined || day.startsWith('0000') || !(id <= ROW_ID_MAX)) {
    throw new HttpError(400, t('api.BAD_CURSOR'));
  }
  return { day, id };
}
