import { describe, expect, it } from 'vitest';
import { sessionOutfitsUrl } from '../outfits/urls';
import { sessionUrl } from '../wardrobe/urls';
import {
  roundCard,
  roundPushBody,
  roundReviewPath,
  roundWhat,
} from './round-text';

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

  it('names the session on Today’s row and in the push body', () => {
    expect(
      roundCard({ kind: 'token', name: 'Stylist' }, 'Office layers', counts),
    ).toBe('Stylist · Office layers: 3 outfits, 7 pieces to consider');
    expect(roundCard(null, 'Office layers', counts)).toBe(
      'Your agent · Office layers: 3 outfits, 7 pieces to consider',
    );
    expect(roundPushBody('Office layers', counts)).toBe(
      'Office layers: 3 outfits, 7 pieces',
    );
  });

  it('leads to the session’s outfits when it brought any, else its page', () => {
    expect(roundReviewPath(12, { outfits: 1, pieces: 4 })).toBe(
      sessionOutfitsUrl(12),
    );
    expect(roundReviewPath(12, { outfits: 0, pieces: 4 })).toBe(
      sessionUrl(12, undefined),
    );
  });
});
