import { describe, expect, it } from 'vitest';
import {
  AVOIDABLE_MATERIALS,
  BUDGETED_CATEGORIES,
  constraintConflicts,
  type ConstrainedPiece,
  type StyleConstraints,
} from './style';

const NONE: StyleConstraints = {
  budget: null,
  avoidedMaterials: null,
  categoryBudgets: null,
};

const tee: ConstrainedPiece = {
  category: 'tops',
  materials: ['cotton', 'polyester'],
  listedPrice: '80.00',
  currency: 'USD',
};

// #1385: the one check every tool's `conflicts` answers.
describe('constraintConflicts', () => {
  it('finds nothing without constraints', () => {
    expect(constraintConflicts(NONE, tee)).toEqual([]);
  });

  it('names the avoided materials a piece lists, in the profile’s order', () => {
    const avoids: StyleConstraints = {
      ...NONE,
      avoidedMaterials: ['wool', 'polyester'],
    };
    expect(constraintConflicts(avoids, tee)).toEqual([
      { kind: 'material', materials: ['polyester'] },
    ]);
    // Materials not read (an import that found none) are no conflict.
    expect(constraintConflicts(avoids, { ...tee, materials: null })).toEqual(
      [],
    );
  });

  it('judges a price by its category’s ceiling over the band', () => {
    const profile: StyleConstraints = {
      ...NONE,
      budget: 'budget',
      categoryBudgets: { tops: '100.00', footwear: '60.00' },
    };
    // 80 is over the band's 50 but within tops' 100.
    expect(constraintConflicts(profile, tee)).toEqual([]);
    expect(
      constraintConflicts(profile, { ...tee, listedPrice: '100.01' }),
    ).toEqual([
      {
        kind: 'budget',
        from: 'category',
        category: 'tops',
        ceiling: '100.00',
        listedPrice: '100.01',
        currency: 'USD',
      },
    ]);
    // A ceiling is the most: equal is within.
    expect(
      constraintConflicts(profile, { ...tee, listedPrice: '100.00' }),
    ).toEqual([]);
    // A category with no ceiling of its own has the band's.
    expect(
      constraintConflicts(profile, { ...tee, category: 'bottoms' }),
    ).toEqual([
      expect.objectContaining({
        from: 'band',
        band: 'budget',
        ceiling: '50.00',
      }),
    ]);
  });

  it('judges other and the owner’s own categories by the band alone', () => {
    const profile: StyleConstraints = { ...NONE, budget: 'mid' };
    for (const category of ['other', 'swimwear']) {
      expect(
        constraintConflicts(profile, {
          ...tee,
          category,
          listedPrice: '151.00',
        }),
      ).toEqual([expect.objectContaining({ from: 'band', band: 'mid' })]);
    }
    expect(BUDGETED_CATEGORIES).not.toContain('other');
  });

  it('never judges a price in another currency, without one, or under luxury', () => {
    const profile: StyleConstraints = {
      ...NONE,
      budget: 'budget',
      categoryBudgets: { tops: '20.00' },
    };
    expect(constraintConflicts(profile, { ...tee, currency: 'EUR' })).toEqual(
      [],
    );
    expect(constraintConflicts(profile, { ...tee, listedPrice: null })).toEqual(
      [],
    );
    expect(
      constraintConflicts(
        { ...NONE, budget: 'luxury' },
        { ...tee, listedPrice: '9000.00' },
      ),
    ).toEqual([]);
  });

  it('never offers `other` as a material to avoid', () => {
    expect(AVOIDABLE_MATERIALS).not.toContain('other');
  });
});
