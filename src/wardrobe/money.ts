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

/** What is still to spend on a list of pieces to buy (spendOf). */
export interface Spend {
  /** One sum per currency, never converted or summed across: the household's first, then by code. */
  totals: { currency: string; amount: string }[];
  /** Pieces with no listed price, counted apart, never as zero in a total. */
  unpriced: number;
}

/**
 * The listed prices of `pieces` summed per currency (a capsule's members
 * to buy, #1454), each once per copy: the listed price is a piece's, and
 * `quantity` is the copies to buy (never below 1: the column's check, the
 * form reading a blank as one). A price without its currency is the
 * household's, as everywhere. Only for a reader who sees prices.
 */
export function spendOf(
  pieces: readonly {
    listedPrice?: string | null;
    currency?: string | null;
    quantity: number;
  }[],
): Spend {
  const cents = new Map<string, number>();
  let unpriced = 0;
  for (const { listedPrice, currency, quantity } of pieces) {
    if (listedPrice === null || listedPrice === undefined) {
      unpriced += 1;
      continue;
    }
    const code = currency ?? HOUSEHOLD_CURRENCY;
    cents.set(code, (cents.get(code) ?? 0) + toCents(listedPrice) * quantity);
  }
  const rank = (code: string) => (code === HOUSEHOLD_CURRENCY ? '' : code);
  const totals = [...cents]
    .sort(([a], [b]) => rank(a).localeCompare(rank(b)))
    .map(([currency, amount]) => ({ currency, amount: fromCents(amount) }));
  return { totals, unpriced };
}
