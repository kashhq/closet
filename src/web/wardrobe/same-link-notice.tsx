import { t } from '../i18n';
import { BoughtItLink } from '../wishlist/bought-it';
import { categoryLabel } from './garment';
import type { SameLinkMatch } from './same-link';
import { garmentUrl } from './urls';

function matchKey({ status }: SameLinkMatch, buy: boolean) {
  if (status === 'closet') return 'sameLink.IN_CLOSET';
  return buy ? 'sameLink.ON_WISHLIST' : 'sameLink.ALREADY_ON_WISHLIST';
}

/**
 * "This is on your wishlist" (same-link.ts): what the new form's product
 * link names already. On the closet's form a wishlist item offers "Bought
 * it", which moves that item (and settles its need) instead of adding a
 * second record.
 */
export function SameLinkNotice(props: {
  matches: readonly SameLinkMatch[];
  toCloset: boolean;
  viewOwner: number | undefined;
  /** The order item the form adds from (#25), which "Bought it" settles too. */
  orderItem: number | undefined;
}) {
  const { matches, toCloset, viewOwner, orderItem } = props;
  if (matches.length === 0) return null;
  return (
    <div
      role="note"
      id="garment-same-link"
      class="alert alert-info alert-soft flex flex-col items-stretch gap-3 text-sm mb-4"
    >
      {matches.map((match) => {
        const buy = toCloset && match.status === 'wishlist';
        return (
          <div class="flex flex-col gap-2">
            <p>
              {t(matchKey(match, buy))}{' '}
              <a
                href={garmentUrl(match.id, viewOwner)}
                class="link font-medium break-words"
              >
                {match.name ?? categoryLabel(match.category)}
              </a>
            </p>
            {buy && (
              <BoughtItLink
                href={garmentUrl(match.id, viewOwner, '/bought', {
                  order: orderItem,
                })}
                class="btn btn-primary btn-sm self-start"
              />
            )}
          </div>
        );
      })}
      {matches.some((match) => match.status === 'closet') && (
        <p class="text-xs">{t('sameLink.ANOTHER_COLOR')}</p>
      )}
    </div>
  );
}
