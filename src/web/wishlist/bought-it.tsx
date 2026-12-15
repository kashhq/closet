import type { Child } from 'hono/jsx';
import { OfflineNote } from '../form';
import { t } from '../i18n';
import { needsNetwork } from '../page-contract';

/**
 * "Bought it": a link to the purchase form (`/wardrobe/:id/bought`), which
 * is a write's page the worker never warms, so offline the tap landed on
 * "This page wasn't saved on this device" (#1398). It is `data-needs-network`
 * like a form (connectivity.ts disables the link while offline) and says why
 * beside it. Used by the garment page, a suggestion's page, the inbox and
 * Styling's refusal; the need's decision screen (group-page.tsx) adopts it
 * next.
 */
export function BoughtItLink(props: {
  href: string;
  class: string;
  /** The link's text; "Bought it" by default. */
  children?: Child;
  /** The note's own classes, where the link sits in a row (`basis-full`). */
  noteClass?: string;
}) {
  return (
    <>
      <a href={props.href} class={props.class} {...needsNetwork()}>
        {props.children ?? t('wishlist.BOUGHT_IT')}
      </a>
      <OfflineNote
        text={t('wishlist.BOUGHT_OFFLINE')}
        class={props.noteClass}
      />
    </>
  );
}
