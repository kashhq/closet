import { describe, expect, it } from 'vitest';
import {
  MERGED_FIELDS,
  type MergeableGarment,
  mergedFields,
  mergedNotes,
  mergeRefusal,
} from './merge';

type Row = MergeableGarment & Record<(typeof MERGED_FIELDS)[number], unknown>;

function row(id: number, fields: Partial<Row> = {}): Row {
  const empty = Object.fromEntries(
    MERGED_FIELDS.map((field) => [field, null]),
  ) as Record<(typeof MERGED_FIELDS)[number], unknown>;
  return {
    ...empty,
    id,
    category: 'shirt',
    status: 'closet',
    notes: null,
    condition: 'good',
    conditionNote: null,
    quantity: 1,
    lastWashedOn: null,
    washedAt: null,
    away: null,
    awayNote: null,
    replacesGarmentId: null,
    photoId: null,
    ...fields,
  };
}

describe('mergedFields', () => {
  it('keeps the kept garment’s values and fills only its nulls from the duplicate', () => {
    const keep = row(1, { name: 'Puffer', brand: null, warmth: 4 });
    const drop = row(2, { name: 'Old puffer', brand: 'Arc', warmth: 2 });
    expect(mergedFields(keep, drop, 'keep')).toMatchObject({
      name: 'Puffer',
      brand: 'Arc',
      warmth: 4,
    });
  });

  it('moves a price with its own currency: the duplicate’s group only when the kept one’s is wholly empty', () => {
    const checked = new Date('2026-12-01T10:00:00Z');
    const listedEur = row(1, {
      listedPrice: '80.00',
      currency: 'EUR',
      priceCheckedAt: checked,
    });
    const paidUsd = row(2, {
      listedPrice: null,
      regularPrice: '99.00',
      currency: 'USD',
      pricePaid: '60.00',
      paidCurrency: 'USD',
      rating: '4.50',
      reviewCount: 12,
    });
    expect(mergedFields(listedEur, paidUsd, 'keep')).toMatchObject({
      // The kept listing stays whole: never the duplicate's regular price
      // or currency beside it.
      listedPrice: '80.00',
      regularPrice: null,
      currency: 'EUR',
      priceCheckedAt: checked,
      pricePaid: '60.00',
      paidCurrency: 'USD',
      rating: '4.50',
      reviewCount: 12,
    });

    const unpriced = row(3, { reviewCount: 3 });
    expect(mergedFields(unpriced, listedEur, 'keep')).toMatchObject({
      listedPrice: '80.00',
      currency: 'EUR',
      priceCheckedAt: checked,
      pricePaid: null,
      paidCurrency: null,
    });
    // A partly set group is the kept garment's: a review count without a
    // rating never takes the duplicate's rating.
    expect(mergedFields(unpriced, paidUsd, 'keep')).toMatchObject({
      pricePaid: '60.00',
      paidCurrency: 'USD',
      rating: null,
      reviewCount: 3,
    });
  });

  it('joins two different notes, the kept one first, and keeps one when they agree', () => {
    expect(mergedNotes('Dry clean', 'Gift')).toBe('Dry clean\n\nGift');
    expect(mergedNotes('Gift', 'Gift')).toBe('Gift');
    expect(mergedNotes(null, 'Gift')).toBe('Gift');
    expect(mergedNotes('Gift', null)).toBe('Gift');
  });

  it('takes the larger quantity, never the sum', () => {
    expect(
      mergedFields(row(1, { quantity: 1 }), row(2, { quantity: 3 }), 'keep')
        .quantity,
    ).toBe(3);
    expect(
      mergedFields(row(1, { quantity: 2 }), row(2, { quantity: 2 }), 'keep')
        .quantity,
    ).toBe(2);
  });

  it('keeps the kept condition always; its note, else the duplicate’s where the condition takes one', () => {
    const repair = row(2, {
      condition: 'needs_repair',
      conditionNote: 'Zip sticks',
    });
    // `good` takes no note (garment_condition_note_check).
    expect(mergedFields(row(1), repair, 'keep')).toMatchObject({
      conditionNote: null,
    });
    const worn = row(1, { condition: 'replace_soon', conditionNote: null });
    expect(mergedFields(worn, repair, 'keep').conditionNote).toBe('Zip sticks');
    const noted = row(1, {
      condition: 'replace_soon',
      conditionNote: 'Pilling',
    });
    expect(mergedFields(noted, repair, 'keep').conditionNote).toBe('Pilling');
  });

  it('takes the later wash, its day and instant together', () => {
    const morning = new Date('2026-12-10T09:00:00Z');
    const evening = new Date('2026-12-10T20:00:00Z');
    const keep = row(1, { lastWashedOn: '2026-12-10', washedAt: morning });
    expect(
      mergedFields(keep, row(2, { lastWashedOn: '2026-12-12' }), 'keep'),
    ).toMatchObject({ lastWashedOn: '2026-12-12', washedAt: null });
    expect(
      mergedFields(
        keep,
        row(2, { lastWashedOn: '2026-12-10', washedAt: evening }),
        'keep',
      ),
    ).toMatchObject({ lastWashedOn: '2026-12-10', washedAt: evening });
    // A timeless wash the same day never moves a known one (washMoves).
    expect(
      mergedFields(keep, row(2, { lastWashedOn: '2026-12-10' }), 'keep'),
    ).toMatchObject({ lastWashedOn: '2026-12-10', washedAt: morning });
    expect(
      mergedFields(keep, row(2, { lastWashedOn: '2026-12-01' }), 'keep'),
    ).toMatchObject({ lastWashedOn: '2026-12-10', washedAt: morning });
  });

  it('takes away with its note as a pair', () => {
    const lent = row(2, { away: 'lent', awayNote: 'Sam' });
    expect(mergedFields(row(1), lent, 'keep')).toMatchObject({
      away: 'lent',
      awayNote: 'Sam',
    });
    expect(
      mergedFields(row(1, { away: 'repair', awayNote: null }), lent, 'keep'),
    ).toMatchObject({ away: 'repair', awayNote: null });
  });

  it('never points what it replaces at the duplicate or itself', () => {
    expect(
      mergedFields(row(1, { replacesGarmentId: 2 }), row(2), 'keep')
        .replacesGarmentId,
    ).toBeNull();
    expect(
      mergedFields(
        row(1, { replacesGarmentId: 2 }),
        row(2, { replacesGarmentId: 9 }),
        'keep',
      ).replacesGarmentId,
    ).toBe(9);
    expect(
      mergedFields(row(1), row(2, { replacesGarmentId: 1 }), 'keep')
        .replacesGarmentId,
    ).toBeNull();
    expect(
      mergedFields(
        row(1, { replacesGarmentId: 7 }),
        row(2, { replacesGarmentId: 9 }),
        'keep',
      ).replacesGarmentId,
    ).toBe(7);
  });

  it('shows the chosen photo when both have one, else whichever has one', () => {
    const keep = row(1, { photoId: 10 });
    const drop = row(2, { photoId: 20 });
    expect(mergedFields(keep, drop, 'keep').photoId).toBe(10);
    expect(mergedFields(keep, drop, 'drop').photoId).toBe(20);
    expect(mergedFields(row(1), drop, 'keep').photoId).toBe(20);
    expect(mergedFields(keep, row(2), 'drop').photoId).toBe(10);
    expect(mergedFields(row(1), row(2), 'drop').photoId).toBeNull();
  });
});

describe('mergeRefusal', () => {
  it('refuses a wishlist item on either side, two categories and notes past the cap', () => {
    expect(mergeRefusal(row(1), row(2), 100)).toBeUndefined();
    expect(mergeRefusal(row(1, { status: 'wishlist' }), row(2), 100)).toBe(
      'wishlist',
    );
    expect(mergeRefusal(row(1), row(2, { status: 'wishlist' }), 100)).toBe(
      'wishlist',
    );
    expect(mergeRefusal(row(1), row(2, { status: 'archived' }), 100)).toBe(
      undefined,
    );
    expect(mergeRefusal(row(1), row(2, { category: 'coat' }), 100)).toBe(
      'category',
    );
    const long = 'x'.repeat(60);
    expect(
      mergeRefusal(row(1, { notes: long }), row(2, { notes: `${long}!` }), 100),
    ).toBe('notes-too-long');
  });
});
