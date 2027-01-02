import { isCurrency } from '../../../wardrobe/money';
import { Card } from '../../card';
import { PostForm } from '../../form';
import { shortDayLabel } from '../../date-labels';
import { BoughtItLink } from '../../wishlist/bought-it';
import { t } from '../../i18n';
import { PageShell } from '../../layout/page-shell';
import { EmptyState } from '../../layout/parts';
import type { ViewContext } from '../../view-context';
import { categoryLabel, priceLabel } from '../garment';
import type { SameLinkMatch } from '../same-link';
import { garmentUrl } from '../urls';
import type { ReviewItem } from './queries';
import { orderItemUrl } from './urls';

/**
 * GET /wardrobe/orders: "From your orders" (#25), the owner's review list,
 * reached from the Wardrobe's ⋯ menu. What the forwarded order emails
 * named, the newest order first, each waiting to be added to the closet or
 * dismissed: never in the closet until then. Nothing of an email is shown
 * but what its product page said (name, brand, price) and its store.
 */
export function OrderReviewPage(props: {
  ctx: ViewContext;
  items: ReviewItem[];
  /** The wishlist item an order item's link names, by order item id. */
  wished: ReadonlyMap<number, SameLinkMatch>;
}) {
  const { ctx, items, wished } = props;
  return (
    <PageShell
      ctx={ctx}
      name="orders"
      bar={{ title: t('orders.TITLE'), back: '/wardrobe' }}
      body={{ gap: 4 }}
    >
      <p class="text-sm text-muted">{t('orders.INTRO')}</p>
      {items.length === 0 ? (
        <EmptyState message={t('orders.EMPTY')}>
          <a href="/wardrobe" class="btn btn-outline btn-sm">
            {t('orders.BACK_TO_CLOSET')}
          </a>
        </EmptyState>
      ) : (
        <ul class="flex flex-col gap-3" id="order-items">
          {items.map((item) => (
            <OrderItemCard item={item} wished={wished.get(item.id)} />
          ))}
        </ul>
      )}
    </PageShell>
  );
}

function OrderItemCard({
  item,
  wished,
}: {
  item: ReviewItem;
  wished: SameLinkMatch | undefined;
}) {
  const store = new URL(item.productUrl).hostname.replace(/^www\./, '');
  return (
    <Card
      as="li"
      variant="content"
      bodyClass="p-3 gap-1"
      id={`order-item-${item.id}`}
    >
      <p class="card-title text-sm">{item.name ?? store}</p>
      <p class="text-xs text-muted truncate">
        {[
          item.brand,
          store,
          t('orders.ORDERED_ON', { date: shortDayLabel(item.orderedOn) }),
        ]
          .filter(Boolean)
          .join(' · ')}
      </p>
      {wished && (
        <p class="text-sm">
          {t('orders.ON_WISHLIST')}{' '}
          <a
            href={garmentUrl(wished.id, undefined)}
            class="link font-medium break-words"
          >
            {wished.name ?? categoryLabel(wished.category)}
          </a>
        </p>
      )}
      <div class="flex flex-wrap items-center gap-2 mt-1">
        {item.price && (
          <span class="font-medium text-sm">
            {item.currency === null || isCurrency(item.currency)
              ? priceLabel(item.price, item.currency ?? undefined)
              : `${item.price} ${item.currency}`}
          </span>
        )}
        {/* http(s) only (the column's check); a new tab, as on the wishlist. */}
        <a
          href={item.productUrl}
          target="_blank"
          rel="noopener noreferrer"
          class="link link-primary text-xs"
        >
          {t('VIEW_PRODUCT')}
        </a>
        <div class="flex flex-wrap justify-end gap-2 ml-auto">
          <PostForm action={orderItemUrl(item.id, 'dismiss')}>
            <button type="submit" class="btn btn-sm btn-ghost">
              {t('orders.DISMISS')}
            </button>
          </PostForm>
          <PostForm action={orderItemUrl(item.id, 'add')}>
            <button
              type="submit"
              class={`btn btn-sm ${wished ? 'btn-outline' : 'btn-primary'}`}
            >
              {t('orders.ADD_TO_CLOSET')}
            </button>
          </PostForm>
          {wished && (
            <BoughtItLink
              href={garmentUrl(wished.id, undefined, '/bought', {
                order: item.id,
              })}
              class="btn btn-sm btn-primary"
              noteClass="basis-full"
            />
          )}
        </div>
      </div>
    </Card>
  );
}
