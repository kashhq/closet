import { describe, expect, it } from 'vitest';
import {
  type PrivateFields,
  withoutUnread,
  withPrivateFields,
} from './private-fields';

const NONE = {
  listedPrice: null,
  regularPrice: null,
  currency: null,
  pricePaid: null,
  paidCurrency: null,
  priceCheckedAt: null,
  lookingForBudget: null,
  notes: null,
} satisfies Required<PrivateFields>;

describe('the private fields of an edit or a clone (#680)', () => {
  it('lets an edit stand only on a read that holds them all, nulls included', () => {
    const read = { id: 1, ...NONE, notes: 'Hem' };
    expect(withPrivateFields(read)).toBe(read);
    expect(() => withPrivateFields({ id: 1, notes: 'Hem' })).toThrow();
    const withoutPaid: Partial<typeof read> = { ...read };
    delete withoutPaid.pricePaid;
    expect(() => withPrivateFields(withoutPaid)).toThrow();
  });

  it('starts a clone with none of what its reader could not read', () => {
    const unread: { id: number } & PrivateFields = { id: 1 };
    expect(withoutUnread(unread)).toEqual({ id: 1, ...NONE });
    expect(
      withoutUnread({ id: 1, pricePaid: '9.00', paidCurrency: 'USD' }),
    ).toEqual({ id: 1, ...NONE, pricePaid: '9.00', paidCurrency: 'USD' });
  });
});
