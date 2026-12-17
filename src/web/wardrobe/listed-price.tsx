import { isOnSale } from '../../wardrobe/money';
import { t } from '../i18n';
import { priceLabel } from './garment';

/**
 * A listed price in its currency, and on a sale (isOnSale: a regular price
 * above it) the regular price struck through beside it, "$80.00 $120.00".
 * The one rendering of a listing (#1452): the garment page, the inbox's and
 * the need page's option cards (PriceAgainstBudget). Its caller has already
 * read the listing with `private` (#680); a reader without it has none, so
 * this is never reached for a VIEW grantee.
 */
export function ListedPrice(props: {
  listedPrice: string;
  regularPrice?: string | null;
  currency: string;
  class?: string;
}) {
  const { listedPrice, regularPrice, currency } = props;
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
    </span>
  );
}
