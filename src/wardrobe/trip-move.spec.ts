import { describe, expect, it } from 'vitest';
import { tripMovedBy } from './trip-move';

describe('tripMovedBy', () => {
  const trip = { startsOn: '2026-12-29', endsOn: '2027-01-02' };

  it.each([
    ['later, across a year', '2027-01-05', '2027-01-09', 7],
    ['earlier', '2026-12-28', '2027-01-01', -1],
    ['not at all', '2026-12-29', '2027-01-02', 0],
    ['longer', '2027-01-05', '2027-01-10', 0],
    ['shorter from the same first day', '2026-12-29', '2027-01-01', 0],
  ])('dates %s', (_, startsOn, endsOn, days) => {
    expect(tripMovedBy(trip, { startsOn, endsOn })).toBe(days);
  });
});
