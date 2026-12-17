import { type SQL, sql } from 'drizzle-orm';
import { garment } from '../../db/schema';
import { can, type WardrobeRole } from '../sharing/access';

/**
 * A garment's prices and notes are the `private` capability's (#680, owner
 * decision 2026-11-25): a VIEW grantee never reads them, on a page, the API,
 * the changes feed or MCP. The prices are the listed and regular price, the
 * price paid, their currencies and when the listing was read (#1441). This
 * is the one file that names their columns (guards.conf `@garment-private`):
 * every reader takes them from here by the reader's role, so a reader
 * without `private` never selects them, and its rows, and every answer made
 * from them, leave them out: absent, never null. Every role with `manage`
 * has `private` (CAPABILITIES), so a write's stored base always holds them
 * and an edit never clears them unseen.
 */

const PRIVATE_COLUMNS = {
  listedPrice: garment.listedPrice,
  regularPrice: garment.regularPrice,
  currency: garment.currency,
  pricePaid: garment.pricePaid,
  paidCurrency: garment.paidCurrency,
  priceCheckedAt: garment.priceCheckedAt,
  notes: garment.notes,
};
type PrivateColumns = typeof PRIVATE_COLUMNS;
const PRIVATE_KEYS = Object.keys(PRIVATE_COLUMNS) as (keyof PrivateColumns)[];

/** The private fields as a reader has them: absent without `private`. */
export interface PrivateFields {
  /** numeric(10, 2) as text, always two decimals ('24.90'), in `currency`. */
  listedPrice?: string | null;
  /** The "was" price, in `currency`; never below the listed one. */
  regularPrice?: string | null;
  /** ISO 4217 of the listed and regular price. */
  currency?: string | null;
  /** What one copy cost, in `paidCurrency`. */
  pricePaid?: string | null;
  paidCurrency?: string | null;
  /** When the listed price was last read; stamped by the writers. */
  priceCheckedAt?: Date | null;
  notes?: string | null;
}

/** Whether `role` reads a garment's prices and notes. */
export function seesPrivate(role: WardrobeRole): boolean {
  return can(role, 'private');
}

/**
 * The private columns for a select: all with `private`, none without. An
 * owner-only reader (insights, wears, the agent's feedback, the outfits)
 * asks as `'OWN'`, and gets all.
 */
export function privateColumns(role: 'OWN'): PrivateColumns;
export function privateColumns(role: WardrobeRole): Partial<PrivateColumns>;
export function privateColumns(role: WardrobeRole): Partial<PrivateColumns> {
  return seesPrivate(role) ? PRIVATE_COLUMNS : {};
}

/**
 * The private columns of a batched read across wardrobes (the changes
 * feed's garmentsByIds), each null on a row where `reads` is false: the
 * feed's `managesWardrobeSql`, which answers `manage`, and so `private`
 * only while every role with `manage` has `private` (access.spec.ts holds
 * that; share.spec.ts the SQL form to the resolver). The API leaves a null
 * price or notes out (asResource), so it is absent there too.
 */
export function privateColumnsWhere(reads: SQL<boolean>): {
  [K in keyof PrivateFields]-?: SQL<PrivateFields[K]>;
} {
  const where = (column: PrivateColumns[keyof PrivateColumns]) =>
    sql`case when ${reads} then ${column} end`;
  return {
    listedPrice: where(garment.listedPrice).mapWith(garment.listedPrice),
    regularPrice: where(garment.regularPrice).mapWith(garment.regularPrice),
    currency: where(garment.currency).mapWith(garment.currency),
    pricePaid: where(garment.pricePaid).mapWith(garment.pricePaid),
    paidCurrency: where(garment.paidCurrency).mapWith(garment.paidCurrency),
    // The column's own decoding (a Date), as a plain select of it has.
    priceCheckedAt: where(garment.priceCheckedAt).mapWith(
      garment.priceCheckedAt,
    ),
    notes: where(garment.notes).mapWith(garment.notes),
  };
}

/**
 * The listing (listed and regular price, their currency, when it was read)
 * as `json_build_object` pairs with a trailing comma, or nothing without
 * `private`, so the keys are absent: written before another pair,
 * `json_build_object('id', …, ${listingJsonPairs(role)} 'sourceUrl', …)`.
 * A wishlist item's or an option's price (the inbox's picks and own items,
 * a capsule's pieces to buy). `priceCheckedAt` arrives as an ISO string.
 */
export function listingJsonPairs(role: WardrobeRole): SQL {
  return seesPrivate(role)
    ? sql`'listedPrice', ${garment.listedPrice}::text, 'regularPrice', ${garment.regularPrice}::text, 'currency', ${garment.currency}, 'priceCheckedAt', ${garment.priceCheckedAt},`
    : sql``;
}

/**
 * What one copy cost (the price paid, its currency) as `json_build_object`
 * pairs with a trailing comma: the owner's wear line (wears/queries.ts),
 * read as `'OWN'`.
 */
export function paidJsonPairs(role: WardrobeRole): SQL {
  return seesPrivate(role)
    ? sql`'pricePaid', ${garment.pricePaid}::text, 'paidCurrency', ${garment.paidCurrency},`
    : sql``;
}

/**
 * price_checked_at for a write of `listedPrice`: now when the listed price
 * is set (an insert) or changes (an update), kept when an update writes it
 * unchanged (the edit form posts every field), null when it is cleared. The
 * one stamp of the column besides #1443's refresh (storedFields,
 * queries.ts).
 */
export function priceCheckedAtFor(
  listedPrice: string | null,
  write: 'insert' | 'update',
): SQL<Date | null> | null {
  if (listedPrice === null) return null;
  if (write === 'insert') return sql`now()`;
  return sql`case when ${garment.listedPrice} = ${listedPrice}::numeric then ${garment.priceCheckedAt} else now() end`;
}

/** A garment as a reader with `private` read it: every field there, null for none. */
export type WithPrivateFields<T extends PrivateFields> = T &
  Required<PrivateFields>;

/**
 * `garment`, refused unless it was read with its private fields: what an
 * edit (the form, update_garment, the API's PATCH) stands on, since every
 * field it posts back is written and an omitted one would become a cleared
 * one. Throws, an invariant: the edit needs `manage`, which has `private`,
 * so a read without them is a reader that left out the role.
 */
export function withPrivateFields<T extends PrivateFields>(
  garment: T,
): WithPrivateFields<T> {
  if (PRIVATE_KEYS.some((key) => !(key in garment))) {
    throw new Error(
      'A garment read without its prices and notes cannot be edited',
    );
  }
  return garment as WithPrivateFields<T>;
}

/**
 * A clone's source as its form starts: what the reader could not read is
 * none (a VIEW grantee's clone has no prices or notes, #680).
 */
export function withoutUnread<T extends PrivateFields>(
  garment: T,
): WithPrivateFields<T> {
  const unread = Object.fromEntries(
    PRIVATE_KEYS.map((key) => [key, garment[key] ?? null]),
  ) as Required<PrivateFields>;
  return { ...garment, ...unread };
}
