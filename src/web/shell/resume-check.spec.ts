import { describe, expect, it } from 'vitest';
import { refreshDue, RESUME_REFRESH_AFTER_MS } from './resume-check';

const timeZone = 'America/New_York';
const noon = Date.parse('2026-09-28T16:00:00Z');

describe('refreshDue', () => {
  it('asks after long enough away, not after a short switch', () => {
    const away = (ms: number) =>
      refreshDue({
        hiddenAt: noon,
        visibleAt: noon + ms,
        fetchedAt: noon,
        timeZone,
      });

    expect(away(20_000)).toBe(false);
    expect(away(RESUME_REFRESH_AFTER_MS - 1)).toBe(false);
    expect(away(RESUME_REFRESH_AFTER_MS)).toBe(true);
  });

  // 23:59 and 00:01 in New York; both are the 29th in UTC.
  it.each([
    ['America/New_York', true],
    ['UTC', false],
  ])('judges a new day by the household’s date (%s)', (zone, due) => {
    const before = Date.parse('2026-09-29T03:59:00Z');
    const after = Date.parse('2026-09-29T04:01:00Z');

    expect(
      refreshDue({
        hiddenAt: before,
        visibleAt: after,
        fetchedAt: before,
        timeZone: zone,
      }),
    ).toBe(due);
  });
});
