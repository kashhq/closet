/**
 * When an app brought back to the foreground asks for the server's copy of
 * the page left on screen (freshness.md). A phone keeps an installed app's
 * page alive for days, so a resumed page may be yesterday's with nothing
 * saying so. views/assets/page/freshness.ts asks once per return, through
 * this rule; a switch to another app and back asks nothing.
 *
 * Pure (no DOM, no timers): unit-tested in resume-check.spec.ts. Timers
 * freeze in the background, so it compares timestamps.
 */
import { todayIn } from '../../calendar-date';

/** How long in the background before what is on screen is asked about. */
export const RESUME_REFRESH_AFTER_MS = 10 * 60_000;

export interface Return {
  /** When the page was hidden, and when it came back (epoch ms). */
  hiddenAt: number;
  visibleAt: number;
  /** When the server produced or last confirmed what is on screen. */
  fetchedAt: number;
  /** APP_TIMEZONE: the household's. */
  timeZone: string;
}

/**
 * Due after RESUME_REFRESH_AFTER_MS away, and at any length of absence once
 * the household's date has moved past the one of the copy on screen.
 */
export function refreshDue({
  hiddenAt,
  visibleAt,
  fetchedAt,
  timeZone,
}: Return): boolean {
  return (
    visibleAt - hiddenAt >= RESUME_REFRESH_AFTER_MS ||
    todayIn(timeZone, new Date(fetchedAt)) !==
      todayIn(timeZone, new Date(visibleAt))
  );
}
