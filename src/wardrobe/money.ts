/**
 * Money in cents. Prices arrive as the numeric column's strings ('49.90',
 * at most two decimals), so sums and comparisons in cents never pick up a
 * float's error. Used by insights' costs and an agent need's budget fit.
 */

/**
 * The household's one currency: a need's budget and the style profile's
 * price band are in it, and a price given without a currency is in it. A
 * garment's prices carry their own (garment.currency for the listed and
 * regular price, garment.paid_currency for the price paid, #1441); sums and
 * budget comparisons take only prices in this one, never converting.
 */
export const HOUSEHOLD_CURRENCY = 'USD';

/** An ISO 4217 code as stored: three capital letters, which the checks hold. */
export const CURRENCY_PATTERN = /^[A-Z]{3}$/;

// The runtime's ISO 4217 list: "ABC" has the shape and is no currency.
const KNOWN_CURRENCIES: ReadonlySet<string> = new Set(
  Intl.supportedValuesOf('currency'),
);

/** Whether `code` is an ISO 4217 currency as stored ('EUR', never 'eur'). */
export function isCurrency(code: string): boolean {
  return CURRENCY_PATTERN.test(code) && KNOWN_CURRENCIES.has(code);
}

/** '49.90' as 4990. */
export function toCents(price: string): number {
  return Math.round(Number(price) * 100);
}

/** 4990 as '49.90', the form priceLabel reads. */
export function fromCents(cents: number): string {
  return (cents / 100).toFixed(2);
}

/**
 * Whether a listing is on sale: a regular ("was") price above the listed
 * one. Equal is no sale (#1441 allows it, so a refresh can move the
 * listing up to the regular price without a message). Used by every place
 * a listed price shows (ListedPrice, src/web/wardrobe/listed-price.tsx).
 */
export function isOnSale(
  listedPrice: string,
  regularPrice: string | null | undefined,
): boolean {
  return regularPrice != null && toCents(regularPrice) > toCents(listedPrice);
}
