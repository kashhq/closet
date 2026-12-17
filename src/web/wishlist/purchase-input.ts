import { type Static, Type } from '@sinclair/typebox';
import { type IsoDate, parseIsoDate } from '../../calendar-date';
import { HOUSEHOLD_CURRENCY } from '../../wardrobe/money';
import type { FieldErrors } from '../auth/validation';
import { t } from '../i18n';
import {
  CURRENCY_INPUT_MAX,
  PRICE_INPUT_MAX,
  readCurrency,
  readPrice,
} from '../wardrobe/garment-input';
import type { Purchase } from '../wardrobe/status';

/**
 * "Bought it"'s form as posted: the day and the price paid as typed with
 * its currency (the listing's, hidden), and what only the owner may ask
 * for, the archive of the replaced garment. Posted by the wishlist's own
 * form (POST /wardrobe/:id/bought, with `?proposal=` confirming an
 * agent's bought proposal, #1384), and the reader a bought proposal's
 * purchase passes at propose (Housekeeping's checkedPurchase), so the
 * form never carries back what it refuses.
 */
export const BoughtBody = Type.Object({
  acquiredOn: Type.Optional(Type.String({ maxLength: 32 })),
  pricePaid: Type.Optional(Type.String({ maxLength: PRICE_INPUT_MAX })),
  paidCurrency: Type.Optional(Type.String({ maxLength: CURRENCY_INPUT_MAX })),
  archiveReplaced: Type.Optional(Type.Literal('1')),
});
export type BoughtBody = Static<typeof BoughtBody>;

export type BoughtField = 'acquiredOn' | 'pricePaid';

/**
 * The purchase as stored (a blank field is null: a blank price is a price
 * paid not known, never the listing), or what is wrong with it. A price's
 * blank currency is the household's.
 */
export function readPurchase(
  body: BoughtBody,
):
  | { ok: true; purchase: Purchase }
  | { ok: false; errors: FieldErrors<BoughtField> } {
  const typedDay = body.acquiredOn?.trim();
  const acquiredOn: IsoDate | null | undefined = typedDay
    ? parseIsoDate(typedDay)
    : null;
  const price = readPrice(body.pricePaid);
  const currency = readCurrency(body.paidCurrency ?? '');
  const errors: FieldErrors<BoughtField> = {
    ...(acquiredOn === undefined && {
      acquiredOn: [t('validation.INVALID_DATE')],
    }),
    ...('error' in price && { pricePaid: [price.error] }),
    ...('error' in currency && { pricePaid: [currency.error] }),
  };
  if (acquiredOn === undefined || 'error' in price || 'error' in currency)
    return { ok: false, errors };
  return {
    ok: true,
    purchase: {
      acquiredOn,
      pricePaid: price.price,
      paidCurrency:
        price.price === null ? null : (currency.currency ?? HOUSEHOLD_CURRENCY),
    },
  };
}
