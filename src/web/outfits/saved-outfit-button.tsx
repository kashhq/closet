import { cardClass } from '../card';
import type { Child } from 'hono/jsx';
import { PostForm } from '../form';
import { OUTFIT_ROW_GRID } from '../layout/columns';
import { t } from '../i18n';
import { PageSentinel } from '../page-sentinel';
import { collagePieces, OutfitCollage } from './collage';
import { OutfitListTabs } from './outfit-list-tabs';
import { type OutfitList, withOutfitList } from './outfit-list';
import { NoOutfitMatches, OutfitSearchBox } from './outfit-search-box';
import type { GarmentOutfit } from './queries';
import { buyFirstNote } from './to-buy';

/**
 * One saved outfit as a submit button of a picking form (its id is the
 * submitter's value, `outfitId`): the calendar's plan page and a trip's add
 * page (#10). The whole outfit as its `row` collage over the name, as a
 * trip's own rows show it (#360). Disabled, saying why, when picking it
 * would change nothing (`note`: already on the day, already on the trip) or
 * be refused: an incomplete outfit (#335) is neither planned nor packed
 * until its pieces are bought. Disabled reads through the card (flat, on
 * the plinth colour) and its dimmed picture; the name and the reason stay
 * at full strength (text is never dimmed: Conventions). The picture is
 * hidden from assistive tech, as the old thumbs' empty alts were: the
 * button's name is the outfit's, and the note says what is to buy.
 */
function SavedOutfitButton(props: {
  outfit: GarmentOutfit;
  note: string | undefined;
}) {
  const { outfit } = props;
  const note = props.note ?? buyFirstNote(outfit.garments);
  return (
    <button
      type="submit"
      name="outfitId"
      value={String(outfit.id)}
      class={cardClass(
        'content',
        'group gap-2 p-2 text-left disabled:bg-base-200 disabled:cursor-not-allowed',
      )}
      disabled={note !== undefined}
    >
      <span class="flex min-w-0 group-disabled:opacity-50" aria-hidden="true">
        <OutfitCollage
          garments={collagePieces(outfit.garments, { warn: false })}
          size="row"
        />
      </span>
      <span class="flex flex-col min-w-0">
        <span class="font-medium truncate">
          {outfit.name || t('UNTITLED_OUTFIT')}
        </span>
        {note && <span class="text-xs text-muted">{note}</span>}
      </span>
    </button>
  );
}

/**
 * One page of a picker's SavedOutfitButtons and, when there are more
 * (`more`: the next page's address, #660), the sentinel that fetches it.
 * The pickers' next-page routes (GET /calendar/plan/more, GET
 * /trips/:id/outfits/new/more) answer with this alone, so the page lands
 * inside the same form.
 */
export function SavedOutfitButtons(props: {
  outfits: GarmentOutfit[];
  noteOf: (outfit: GarmentOutfit) => string | undefined;
  more: string | undefined;
}) {
  return (
    <>
      {props.outfits.map((outfit) => (
        <SavedOutfitButton outfit={outfit} note={props.noteOf(outfit)} />
      ))}
      {props.more !== undefined && (
        <PageSentinel
          as="div"
          class="col-span-full flex justify-center py-4"
          href={props.more}
          trigger="revealed"
          marker="picker"
        />
      )}
    </>
  );
}

/**
 * The pickers' "Saved" section (the calendar's plan page, a trip's add
 * page): the two lists' tabs (#659: `list` is the one shown, `hrefOf` the
 * page's address without it, for a search), the search box (a GET of
 * `searchAction` with `searchFields`, outside the picking form), and the
 * first page of the owner's outfits of that list matching `search` as
 * SavedOutfitButtons of one native PostForm to `action`, which carries the
 * page's hidden fields (`children`), or the line saying there are none. The buttons are `OUTFIT_ROW_GRID`'s items, and a next
 * page's land beside them, its sentinel spanning the row.
 */
export function SavedOutfitPicker(props: {
  heading: Child;
  action: string;
  list: OutfitList;
  search: string;
  hrefOf: (search: string) => string;
  searchAction: string;
  searchFields: Child;
  outfits: GarmentOutfit[];
  noteOf: (outfit: GarmentOutfit) => string | undefined;
  /** The next page's address (SavedOutfitButtons' `more`); none on the last. */
  more: string | undefined;
  children: Child;
}) {
  const { search, outfits } = props;
  const clearHref = withOutfitList(props.hrefOf(''), props.list);
  return (
    <section class="flex flex-col gap-2">
      <h2 class="text-xs font-semibold uppercase tracking-wide text-muted">
        {props.heading}
      </h2>
      <OutfitListTabs list={props.list} href={props.hrefOf(search)} />
      {(outfits.length > 0 || search !== '') && (
        <OutfitSearchBox
          action={props.searchAction}
          search={search}
          // With no match, the line saying so holds the way back.
          clearHref={
            search !== '' && outfits.length > 0 ? clearHref : undefined
          }
        >
          {props.searchFields}
          {props.list !== 'kept' && (
            <input type="hidden" name="show" value={props.list} />
          )}
        </OutfitSearchBox>
      )}
      {outfits.length > 0 ? (
        <PostForm action={props.action} class={OUTFIT_ROW_GRID}>
          {props.children}
          <SavedOutfitButtons
            outfits={outfits}
            noteOf={props.noteOf}
            more={props.more}
          />
        </PostForm>
      ) : (
        <NoSavedOutfits
          list={props.list}
          search={search}
          clearHref={clearHref}
        />
      )}
    </section>
  );
}

/** Why the picker lists nothing: the search matched none, or the list is empty. */
function NoSavedOutfits(props: {
  list: OutfitList;
  search: string;
  clearHref: string;
}) {
  if (props.search !== '') {
    return (
      <NoOutfitMatches search={props.search} clearHref={props.clearHref} />
    );
  }
  return (
    <p class="text-sm text-muted">
      {props.list === 'kept'
        ? t('CALENDAR_PLAN_NO_OUTFITS')
        : t('outfits.NO_ONE_OFFS')}
    </p>
  );
}
