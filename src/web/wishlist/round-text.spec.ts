import { describe, expect, it } from 'vitest';
import { roundPushBody, roundWaiting, roundWhat } from './round-text';

// Every shape of a round here, not only the ones the integration specs'
// rounds happen to reach: a round of outfits alone was covered only when the
// gate's clock shift closed an earlier round first (agent-round-close.spec.ts).
describe('roundWhat', () => {
  it.each([
    [{ outfits: 3, pieces: 7 }, '3 outfits, 7 pieces'],
    [{ outfits: 1, pieces: 1 }, '1 outfit, 1 piece'],
    [{ outfits: 2, pieces: 0 }, '2 outfits'],
    [{ outfits: 1, pieces: 0 }, '1 outfit'],
    [{ outfits: 0, pieces: 7 }, '7 pieces'],
    [{ outfits: 0, pieces: 1 }, '1 piece'],
  ])('says %o as "%s"', (counts, text) => {
    expect(roundWhat(counts)).toBe(text);
  });
});

describe('a session’s round', () => {
  const counts = { outfits: 3, pieces: 7 };

  it('says what waits on Today’s row and names the session in the push body', () => {
    expect(roundWaiting(counts)).toBe('3 outfits, 7 pieces to consider');
    expect(roundPushBody('Office layers', counts)).toBe(
      'Office layers: 3 outfits, 7 pieces',
    );
  });
});
