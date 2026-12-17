import { type IsoDate, todayIn } from '../../calendar-date';
import { isOnSale } from '../../wardrobe/money';
import { DayTime } from '../day-time';
import { t, tAround } from '../i18n';
import { priceLabel } from './garment';

/**
 * A listed price in its currency, and on a sale (isOnSale: a regular price
 * above it) the regular price struck through beside it, "$80.00 $120.00",
 * then the day the listing was read, "as of Dec 3, 2026" (#1467), so a price
 * an agent saw weeks ago does not look as current as today's.
 * The one rendering of a listing (#1452): the garment page, the inbox's and
 * the need page's option cards (PriceAgainstBudget). Its caller has already
 * read the listing with `private` (#680); a reader without it has none, so
 * this is never reached for a VIEW grantee.
 */
export function ListedPrice(props: {
  listedPrice: string;
  regularPrice?: string | null;
  currency: string;
  /** The household's day of `priceCheckedAt` (priceCheckedOn); nothing shows without it. */
  checkedOn?: IsoDate | null;
  class?: string;
}) {
  const { listedPrice, regularPrice, currency, checkedOn } = props;
  return (
    <span class={props.class}>
      {priceLabel(listedPrice, currency)}
      {regularPrice && isOnSale(listedPrice, regularPrice) && (
        <>
          {' '}
          {/* A strike-through is not read aloud: the hidden word says it. */}
          <s class="text-muted font-normal" data-regular-price="">
            <span class="sr-only">{t('REGULAR_PRICE_WAS')} </span>
            {priceLabel(regularPrice, currency)}
          </s>
        </>
      )}
      {checkedOn && (
        <>
          {' '}
          <PriceCheckedOn day={checkedOn} />
        </>
      )}
    </span>
  );
}

/**
 * The household's day (APP_TIMEZONE, never UTC) a listing was read, for
 * ListedPrice's `checkedOn`. `checkedAt` is a string when it came through
 * `json_build_object` (listingJsonPairs), a Date from a column select.
 */
export function priceCheckedOn(
  checkedAt: Date | string | null | undefined,
  timeZone: string,
): IsoDate | null {
  return checkedAt ? todayIn(timeZone, new Date(checkedAt)) : null;
}

function PriceCheckedOn(props: { day: IsoDate }) {
  const [before, after] = tAround('PRICE_AS_OF', 'day');
  return (
    <span class="text-muted font-normal" data-price-checked="">
      {before}
      <DayTime day={props.day} kind="date" />
      {after}
    </span>
  );
}
