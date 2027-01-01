import type { Occasion } from '../../wardrobe/occasions';

/**
 * Today's places (#15). `/` is Today: the home screen, the manifest's
 * start_url and where every push reminder opens (src/web/push/reminders.ts).
 */
export const TODAY_PATH = '/';

/** Refresh: a row of today's ideas (always a fragment). */
export const TODAY_IDEAS_PATH = '/today/ideas';

/** "Wear this" on one of today's ideas. */
export const WEAR_THIS_PATH = '/today/wear';

/**
 * The one-shot flag "Wear this" lands on Today with: the entry it wore,
 * whose Undo takes focus and whose result is said (#679).
 */
export const WORE_FLAG = 'wore';

export function todayAfterWear(entryId: number): string {
  return `${TODAY_PATH}?${WORE_FLAG}=${entryId}`;
}

/**
 * The one-shot flags a housekeeping proposal's decision (#1384) lands on
 * Today with: how many garments its confirm archived, how many profile
 * changes it wrote (#1492), or that it was dismissed; each says its toast.
 */
export const ARCHIVED_FLAG = 'archived';
export const PROFILE_FLAG = 'profile';
export const DISMISSED_FLAG = 'dismissed';

export type ProposalDecided =
  | { archived: number }
  | { profile: number }
  | 'dismissed';

export function todayAfterProposal(decided: ProposalDecided): string {
  if (decided === 'dismissed') return `${TODAY_PATH}?${DISMISSED_FLAG}=1`;
  return 'archived' in decided
    ? `${TODAY_PATH}?${ARCHIVED_FLAG}=${decided.archived}`
    : `${TODAY_PATH}?${PROFILE_FLAG}=${decided.profile}`;
}

export function todayIdeasUrl(
  occasion: Occasion,
  page: number,
  away: boolean,
): string {
  return `${TODAY_IDEAS_PATH}?occasion=${occasion}&page=${page}${away ? '&away=1' : ''}`;
}
