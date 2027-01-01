import type { Child } from 'hono/jsx';
import { t } from '../i18n';
import { MAGNIFIER_PATH } from '../layout/glyphs';
import { Icon } from '../layout/icon';
import { needsNetwork } from '../page-contract';
import { KEYWORD_MAX } from '../wardrobe/keyword-search';

/**
 * The search box of a saved-outfit list (the Saved tab and the pickers),
 * the closet's look: a plain GET of the page `action`, Enter its submit,
 * with `children` the hidden fields that keep the rest of the page's
 * address. It asks the server, so offline it is disabled. Never put it
 * inside a picking form: Enter would pick an outfit.
 */
export function OutfitSearchBox(props: {
  action: string;
  search: string;
  /** The link back to the unsearched list; none when nothing is searched or matched. */
  clearHref: string | undefined;
  children: Child;
}) {
  return (
    <form
      method="get"
      action={props.action}
      role="search"
      class="flex items-center justify-end gap-2 px-2"
      {...needsNetwork()}
    >
      {props.children}
      {props.clearHref !== undefined && (
        <a href={props.clearHref} class="btn btn-ghost btn-sm">
          {t('outfits.CLEAR_SEARCH')}
        </a>
      )}
      <label class="input input-sm w-9 gap-1 px-2 transition-[width] duration-150 focus-within:w-full has-[input:not(:placeholder-shown)]:w-48 motion-reduce:transition-none">
        <Icon paths={MAGNIFIER_PATH} class="size-4 shrink-0" weight="1.5" />
        <input
          type="search"
          name="q"
          value={props.search}
          maxlength={KEYWORD_MAX}
          placeholder={t('outfits.SEARCH_PLACEHOLDER')}
          aria-label={t('outfits.SEARCH')}
          enterkeyhint="search"
          class="min-w-0 grow"
        />
      </label>
    </form>
  );
}

/** The search found nothing: say for what, and the way back. */
export function NoOutfitMatches(props: { search: string; clearHref: string }) {
  return (
    <p class="text-sm text-muted px-2">
      {t('outfits.NO_MATCHES', { search: props.search })}{' '}
      <a href={props.clearHref} class="link">
        {t('outfits.CLEAR_SEARCH')}
      </a>
    </p>
  );
}
