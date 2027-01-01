import type { Child } from 'hono/jsx';
import type { StatusUndo } from '../announce';
import { washUndoAction } from '../wears/wash-undo';
import {
  CONDITIONS,
  FITS,
  FORMALITIES,
  GARMENT_COLORS,
  LENGTHS,
  MATERIALS,
  PATTERNS,
  GarmentCategory,
  SLEEVES,
  typesOf,
  WARMTHS,
} from '../../wardrobe/properties';
import { ShownId } from '../checklist';
import { CARE_WASH } from '../../wardrobe/care';
import { garmentMarks } from '../../wardrobe/marks';
import { PostForm } from '../form';
import { Chips } from '../form-field';
import type { CapsuleRef } from '../capsules/ref';
import { type StringKey, t } from '../i18n';
import { PageSentinel } from '../page-sentinel';
import { GALLERY_GRID } from '../layout/columns';
import { MAGNIFIER_PATH } from '../layout/glyphs';
import type { ActionBarProps } from '../layout/action-bar';
import { GarmentMark } from '../layout/garment-mark';
import {
  type PageAsideFrame,
  type PageBodyFrame,
  PageFragment,
  PageShell,
  type PageShellProps,
  regionId,
} from '../layout/page-shell';
import {
  EmptyState,
  PlinthImage,
  SavedToast,
  StripFlags,
} from '../layout/parts';
import {
  dockedFiltersOpener,
  Sheet,
  SheetCancel,
  sheetOpener,
} from '../layout/sheet';
import { can, type SharedWardrobe, type WardrobeRole } from '../sharing/access';
import type { ViewContext } from '../view-context';
import { categoryLabel } from './garment';
import { type LabelledProperty, valueLabel } from './labels';
import { type GridSort, gridCursorText, type PageCursor } from './grid-cursor';
import { KEYWORD_MAX } from './keyword-search';
import type {
  FilterOptions,
  GarmentTile,
  GridPage,
  SizeGroup,
} from './queries';
import {
  capsuleUrl,
  draftUrl,
  garmentUrl,
  idListValue,
  laundryUrl,
  TAG_PATH,
  wardrobeUrl,
} from './urls';
import { BULK_PROPERTIES, type BulkProperty } from './grid-schemas';
import {
  WardrobeAddSheet,
  wardrobeBar,
  type WardrobeHeaderProps,
  WardrobeMenu,
} from './wardrobe-header';
import {
  appliesDocked,
  nativeWithout,
  needsNetwork,
  pageModule,
  searchShortcut,
  submitsVia,
} from '../page-contract';
import { Icon } from '../layout/icon';

/**
 * The grid's filters as the page echoes them into its links and forms. The
 * keys are the query parameters' names ('' for not set).
 */
export interface GridSearch {
  keyword: string;
  category: string;
  color: string;
  size: string;
  /** A type of `category`; '' without one. */
  type: string;
  warmth: string;
  formality: string;
  material: string;
  /** The care label's wash (#23). */
  wash: string;
  /** 'true' when archived garments are shown too; '' otherwise. */
  archived: string;
  /** A capsule's id: its members only. */
  capsule: string;
  /** 'true': a copy needs a wash (the owner's own wardrobe only). */
  needsWash: string;
  /** 'true': condition not good. */
  attention: string;
  /** The order, not a filter: the owner's own wardrobe only. */
  sort: GridSort;
}

/** No filter at all: the whole closet (the capsule page spreads it with its id). */
export const EMPTY_SEARCH: GridSearch = {
  keyword: '',
  category: '',
  color: '',
  size: '',
  type: '',
  warmth: '',
  formality: '',
  material: '',
  wash: '',
  archived: '',
  capsule: '',
  needsWash: '',
  attention: '',
  sort: '',
};

/**
 * The capsule picker (`?pick=`): select mode whose checkboxes are the
 * capsule's membership. Members (each tile's `member`, read with the page)
 * start checked, and every tile says it was shown (a hidden `shown`), so
 * the post changes only what the picker showed (POST /capsules/:id/garments).
 */
export interface Picking {
  capsuleId: number;
}

/**
 * The grid and what surrounds it (GridContext, read in one statement). In
 * select mode and the picker only the tiles and the capsules are read; the
 * rest render nowhere there and are empty.
 */
export interface WardrobeModel {
  search: GridSearch;
  page: GridPage;
  /** Garments matching the filters, all pages together. */
  count: number;
  options: FilterOptions;
  sharedWardrobes: SharedWardrobe[];
  /** The shared wardrobe shown; undefined for the requester's own. */
  viewOwner: number | undefined;
  canEdit: boolean;
  /**
   * Who the requester is to the wardrobe: the wash filter and Mark washed
   * with `launder` (the owner and a MANAGE partner, #680), Archive with `own`.
   */
  role: WardrobeRole;
  /** Garments still needing their type, warmth or formality (0 for a viewer). */
  toTag: number;
  /** Garments with a copy that needs a wash (0 without `launder`: a VIEW share). */
  toWash: number;
  /** Select mode (?select=1, or the picker): tiles are checkboxes. */
  selecting: boolean;
  /** Select mode as the capsule picker; the capsule's name for the bar's title. */
  picking?: Picking & { name: string };
  /** The wardrobe's capsules: the scope row's choices. */
  capsules: CapsuleRef[];
  /** After one of select mode's verbs: its toast. */
  bulkOutcome?: BulkOutcome;
  /**
   * The requester's drafts waiting for this wardrobe (#200): the prompt
   * to continue them, from the first (someone who can add only).
   */
  drafts?: { count: number; first: string };
  /**
   * Select mode at a batch's end (#200, `?checked=`): the garments the
   * draft queue saved, checked where the first page shows them.
   */
  batchSaved: ReadonlySet<number>;
  /** Select mode after a verb (#677): what it acted on, checked again. */
  selection: Selection;
}

/**
 * Select mode's selection as a verb's redirect brings it back: the ids it
 * acted on, or `all`, every garment of the filters ("Select all N").
 */
export interface Selection {
  ids: ReadonlySet<number>;
  all: boolean;
}

const NO_SELECTION: Selection = { ids: new Set(), all: false };

/** What a select-mode verb did, for its toast (the redirect's flags). */
export type BulkOutcome =
  | { verb: 'set'; count: number; skipped: number }
  | {
      verb: 'wash';
      count: number;
      /** The archived (closetOnly); the rest by why, as markWashed counts them (#819). */
      skipped: number;
      wishlist: number;
      unseen: number;
      /** The token its Undo posts (holdWashUndo). */
      undo?: string;
    }
  | {
      verb: 'archive';
      count: number;
      /** What was moved, for Undo; empty when too many to carry. */
      ids: number[];
    }
  | { verb: 'restore'; count: number; /** Not archived. */ skipped: number }
  | { verb: 'capsule'; count: number };

/** The one-shot flags select mode's verbs' redirects carry (GridQuery). */
const BULK_FLAGS = [
  'bulkUpdated',
  'bulkSkipped',
  'bulkWishlist',
  'bulkUnseen',
  'bulkArchived',
  'bulkArchivedIds',
  'bulkRestored',
  'bulkWashed',
  'bulkUndo',
  'bulkAdded',
] as const;

/** The draft queue's end (#200, batchDoneUrl): its garments, checked once. */
const BATCH_FLAGS = ['checked'] as const;

/** Tiles above the fold on a phone load eagerly; the rest when scrolled near. */
const EAGER_TILES = 8;

/**
 * The shell's name for the Closet tab: its body, `#wardrobe-body`, is what
 * filtering swaps. The page's and the fragment's frame alike. Flush: the
 * sticky scope row sits right under the tabs, edge to edge, and the grid
 * pads itself.
 */
const WARDROBE = 'wardrobe';
const WARDROBE_BODY: PageBodyFrame = { gutter: 'flush' };

// Filter links, the search form and the filter sheet replace the body and
// push the URL; their href/action keep them working without JavaScript.
// The answer brings the facets too (PageFragment's aside), whoever asked.
// So every request that answers the facets sends the filter form's own
// fields (`fromFilters`, `SEARCH_THROUGH_FILTERS`): a facet ticked and not
// yet applied is in the URL the answer pushes and checked in the facets
// it brings, never dropped (#1144). Their `href`/`action` stay the
// no-script path.
const SWAP_BODY = {
  'hx-target': `#${regionId(WARDROBE, 'body')}`,
  'hx-swap': 'outerHTML',
  'hx-push-url': 'true',
} as const;

/**
 * The filters as query parameters (empty ones are left out of URLs). It
 * also renders hidden inputs in the search form, so a key added to
 * GridSearch lands in the page: only filters belong there.
 */
export function searchParams(search: GridSearch): Record<string, string> {
  return { ...search };
}

/**
 * GET /wardrobe: the Closet tab (docs/plans/2026-09-26-redesign.md, section
 * 3, "Wardrobe"). Browsing, it is the Wardrobe's header (the switcher in
 * the title, ⋯ and ＋), the tabs, and the swappable main beside its facets
 * (no weather: it has no job on the catalog, #732): the `facets` layout,
 * whose aside is the filter sheet, docked as the left column from lg and
 * the bottom sheet on a phone (docs/plans/2026-11-16-desktop-layout.md §4,
 * #1067). Select mode and the capsule picker are tasks, not the closet:
 * their own bar (the task's title and Cancel) over the checkbox grid, no
 * tabs and no filters, so a `single` page with the select bar.
 */
export function WardrobePage(props: {
  ctx: ViewContext;
  model: WardrobeModel;
}) {
  const { ctx, model } = props;
  const header: WardrobeHeaderProps = {
    ctx,
    tab: 'closet',
    viewOwner: model.viewOwner,
    sharedWardrobes: model.sharedWardrobes,
    canEdit: model.canEdit,
    selectUrl: selectUrl(model),
  };
  const frame = {
    ctx,
    name: WARDROBE,
    title: t('WARDROBE'),
    body: WARDROBE_BODY,
  };
  if (model.selecting) {
    return (
      <PageShell
        {...frame}
        bar={taskBar(model)}
        width="wide"
        actionBar={selectBar(model)}
      >
        <WardrobeMain model={model} />
      </PageShell>
    );
  }
  const facets = wardrobeFacets(model);
  return (
    <PageShell
      {...frame}
      bar={wardrobeBar(header)}
      layout={facets.layout}
      aside={facets.content}
      asideLabel={facets.label}
      overlays={<WardrobeAddSheet {...header} />}
    >
      <WardrobeMain model={model} />
    </PageShell>
  );
}

/** The Closet tab's facets: the page's aside and its fragments' alike. */
function wardrobeFacets(
  model: WardrobeModel,
): PageAsideFrame & { layout: 'facets'; label: string } {
  return {
    layout: 'facets',
    label: t('FILTERS'),
    content: (
      <FilterSheet
        search={model.search}
        options={model.options}
        viewOwner={model.viewOwner}
        launders={can(model.role, 'launder')}
        sortable={can(model.role, 'own')}
      />
    ),
  };
}

/**
 * GET /wardrobe's answer to a fragment request (the scope row's search,
 * chips and scope menu, the facets): the main, with select mode's bar and,
 * browsing, the facets out of band (`PageFragment`), and the ⋯ menu out of
 * band, so its Select keeps the filters the grid now shows.
 */
export function WardrobeFragment({
  ctx,
  model,
}: {
  ctx: ViewContext;
  model: WardrobeModel;
}) {
  return (
    <>
      <PageFragment
        name={WARDROBE}
        {...WARDROBE_BODY}
        actionBar={selectBar(model)}
        aside={model.selecting ? undefined : wardrobeFacets(model)}
      >
        <WardrobeMain model={model} />
      </PageFragment>
      {!model.selecting && (
        <WardrobeMenu
          viewOwner={model.viewOwner}
          canEdit={model.canEdit}
          selectUrl={selectUrl(model)}
          orders={ctx.orderReview}
          oob
        />
      )}
    </>
  );
}

/** The ⋯ menu's Select: into select mode on the grid as filtered. */
function selectUrl(model: WardrobeModel): string | undefined {
  if (!model.canEdit || model.page.tiles.length === 0) return undefined;
  return wardrobeUrl(model.viewOwner, {
    ...searchParams(model.search),
    select: '1',
  });
}

/**
 * Select mode's and the picker's bar: what the task is, and Cancel back
 * to where it began (the grid as filtered, or the picker's capsule).
 */
function taskBar(model: WardrobeModel): PageShellProps['bar'] {
  const { search, viewOwner, picking } = model;
  const cancel = picking
    ? capsuleUrl(picking.capsuleId, viewOwner)
    : wardrobeUrl(viewOwner, searchParams(search));
  return {
    title: picking
      ? t('PICK_GARMENTS_FOR', { name: picking.name })
      : t('SELECT_GARMENTS'),
    actions: (
      <a href={cancel} class="btn btn-ghost btn-sm">
        {t('CANCEL')}
      </a>
    ),
  };
}

/**
 * The swappable part of the Closet tab, inside the shell's body (`#wardrobe-body`):
 * the sticky scope row (the capsule scope, the active filters, search, the
 * filter sheet's opener and the count), the slim prompts and the first page
 * of the grid; in select mode the checkbox grid and its sheets. The filter
 * sheet is the shell's aside, not the body's (`wardrobeFacets`). GET
 * /wardrobe answers htmx fragment requests with the body (WardrobeFragment),
 * so filtering and searching never re-render the app bar, the tabs and the
 * dock, and always start again from the first page.
 */
function WardrobeMain({ model }: { model: WardrobeModel }) {
  const { selecting } = model;
  return (
    <>
      {!selecting && <ScopeRow model={model} />}
      <div class="px-4 pt-3">
        {!selecting && <Prompts model={model} />}
        <Tiles model={model} />
      </div>
      {model.selecting && !model.picking && <BulkDialog />}
      {model.selecting && !model.picking && <BulkActions model={model} />}
      {model.bulkOutcome && <BulkToast model={model} />}
    </>
  );
}

/**
 * What waits for the user, one row of chips above the grid ("1 to tag", "3
 * to wash", "4 photos to add"), each a link to where it is done: photos
 * waiting to be added (#200, Continue the batch), garments to tag (an
 * editor), garments to wash (the owner). A row, not a banner each: the
 * first garment stays near the app bar on a phone (#732).
 */
function Prompts({ model }: { model: WardrobeModel }) {
  const { toTag, toWash, drafts } = model;
  if (!drafts && toTag === 0 && toWash === 0) return null;
  return (
    <div id="wardrobe-prompts" class="mb-3 chip-row">
      {drafts && (
        <Prompt
          text={
            drafts.count === 1
              ? t('drafts.WAITING_ONE')
              : t('drafts.WAITING', { count: drafts.count })
          }
          href={draftUrl(model.viewOwner, drafts.first, [])}
        />
      )}
      {toTag > 0 && (
        <Prompt
          text={
            toTag === 1
              ? t('TAG_PROMPT_ONE')
              : t('TAG_PROMPT', { count: toTag })
          }
          href={wardrobeUrl(model.viewOwner, {}, TAG_PATH)}
        />
      )}
      {toWash > 0 && (
        <Prompt
          text={
            toWash === 1
              ? t('wear.LAUNDRY_PROMPT_ONE')
              : t('wear.LAUNDRY_PROMPT', { count: toWash })
          }
          href={laundryUrl(model.viewOwner)}
        />
      )}
    </div>
  );
}

/** The first page: links, or checkboxes inside select mode's form (bulk or picker). */
function Tiles({ model }: { model: WardrobeModel }) {
  const { picking } = model;
  if (model.page.tiles.length === 0) return <NoTiles model={model} />;
  if (picking) {
    return (
      <PickForm model={model} picking={picking}>
        <Grid model={model} />
      </PickForm>
    );
  }
  if (model.selecting) {
    const batch = model.page.tiles.filter((tile) =>
      model.batchSaved.has(tile.id),
    ).length;
    return (
      <>
        {batch > 0 && (
          <>
            <p
              role="status"
              class="alert alert-success alert-soft text-sm mb-3"
            >
              {batch === 1
                ? t('drafts.DONE_ONE')
                : t('drafts.DONE', { count: batch })}
            </p>
            <StripFlags names={BATCH_FLAGS} />
          </>
        )}
        <BulkForm model={model}>
          <SelectAll count={model.count} checked={model.selection.all} />
          {carriedIds(model).map((id) => (
            <input type="hidden" name="ids" value={id} data-carried="true" />
          ))}
          <Grid model={model} />
        </BulkForm>
      </>
    );
  }
  return <Grid model={model} />;
}

/**
 * A kept selection's garments this page does not show (a later page, or a
 * filter a verb's change moved them out of): they still count and post.
 */
function carriedIds(model: WardrobeModel): number[] {
  if (model.selection.all) return [];
  const shown = new Set(model.page.tiles.map((tile) => tile.id));
  return [...model.selection.ids].filter((id) => !shown.has(id));
}

/** Boxes checked as rendered: the picker's members, or select mode's selection. */
function checkedCount(model: WardrobeModel): number {
  if (model.picking)
    return model.page.tiles.filter((tile) => tile.member).length;
  if (model.selection.all) return model.count;
  return (
    model.page.tiles.filter((tile) => isChecked(tile, model)).length +
    carriedIds(model).length
  );
}

/** A select-mode tile checked as the page renders it: a batch's garment (#200), or the selection a verb kept. */
function isChecked(
  tile: GarmentTile,
  model: { batchSaved?: ReadonlySet<number>; selection?: Selection },
): boolean {
  const selection = model.selection ?? NO_SELECTION;
  return (
    selection.all ||
    selection.ids.has(tile.id) ||
    (model.batchSaved?.has(tile.id) ?? false)
  );
}

/** Whether anything but the capsule scope narrows the grid (`sort` does not). */
function filtered(search: GridSearch): boolean {
  return Object.entries(searchParams(search)).some(
    ([name, value]) => name !== 'capsule' && name !== 'sort' && value !== '',
  );
}

/**
 * No tiles: nothing matches the filters (say so, offer to clear them and
 * keep the capsule scope), or the wardrobe (or the capsule) is empty:
 * offer the first garment.
 */
function NoTiles({ model }: { model: WardrobeModel }) {
  const { search, viewOwner } = model;
  if (filtered(search)) {
    const clear = wardrobeUrl(viewOwner, { capsule: search.capsule });
    return (
      <EmptyState message={t('NO_GARMENTS_MATCH')}>
        <a href={clear} hx-get={clear} {...SWAP_BODY} class="btn btn-sm">
          {t('CLEAR_FILTERS')}
        </a>
      </EmptyState>
    );
  }
  return (
    <EmptyState message={t('NO_GARMENTS')}>
      {model.canEdit && (
        <a
          href={wardrobeUrl(viewOwner, {}, '/wardrobe/new')}
          class="btn btn-primary btn-sm"
        >
          {t('ADD_FIRST_GARMENT')}
        </a>
      )}
    </EmptyState>
  );
}

/** One chip: what needs doing, and the link that does it. */
function Prompt(props: { text: string; href: string }) {
  return (
    <a href={props.href} class="btn btn-sm btn-soft rounded-full">
      {props.text}
    </a>
  );
}

/**
 * The tile grid: three columns on a phone (the plan's density), more on a
 * wider screen. The capsule page draws its members in the same grid.
 */
export function GarmentGrid(props: { id: string; children: Child }) {
  return (
    <div id={props.id} class={GALLERY_GRID}>
      {props.children}
    </div>
  );
}

function Grid({ model }: { model: WardrobeModel }) {
  return (
    <GarmentGrid id="wardrobe-grid">
      <GarmentTiles
        page={model.page}
        search={model.search}
        viewOwner={model.viewOwner}
        selecting={model.selecting}
        picking={model.picking}
        batchSaved={model.batchSaved}
        selection={model.selection}
        firstPage
      />
    </GarmentGrid>
  );
}

/**
 * One page of tiles and, when there are more, the sentinel that fetches the
 * next: when it scrolls into view htmx requests GET /wardrobe/tiles with the
 * same filters and `before` where the last tile left off (GridCursor), and replaces the sentinel
 * with that page (whose own sentinel continues). The tiles route answers
 * with this component alone.
 */
export function GarmentTiles(props: {
  page: GridPage;
  search: GridSearch;
  viewOwner: number | undefined;
  /** Select mode: checkbox tiles, and the next page asked for as such. */
  selecting: boolean;
  /** The capsule picker: members checked, every tile marked shown. */
  picking?: Picking;
  /** Select mode at a batch's end: its garments checked (the first page only). */
  batchSaved?: ReadonlySet<number>;
  /** Select mode after a verb: what it acted on, checked on every page. */
  selection?: Selection;
  firstPage?: boolean;
}) {
  const { page, search, viewOwner, selecting, picking } = props;
  return (
    <>
      {page.tiles.map((tile, index) => {
        const eager = props.firstPage === true && index < EAGER_TILES;
        return selecting ? (
          <SelectTile
            tile={tile}
            eager={eager}
            checked={tile.member === true || isChecked(tile, props)}
            shown={picking !== undefined}
          />
        ) : (
          <Tile tile={tile} viewOwner={viewOwner} eager={eager} />
        );
      })}
      {page.before !== undefined && (
        <PageSentinel
          as="div"
          class="col-span-full flex justify-center py-6"
          href={tilesUrl(viewOwner, search, page.before, {
            selecting,
            picking,
            selection: props.selection,
          })}
          trigger="revealed"
          marker="wardrobe"
        />
      )}
    </>
  );
}

/**
 * The grid's next page after `before`, with the same filters: the
 * sentinel's GET, and the warm list's for the closet's later pages
 * (src/web/shell/warm-list.ts), which must be the same URL for the service
 * worker's copy to answer the scroll offline.
 */
export function tilesUrl(
  viewOwner: number | undefined,
  search: GridSearch,
  before: PageCursor,
  mode: { selecting: boolean; picking?: Picking; selection?: Selection } = {
    selecting: false,
  },
): string {
  const selection = mode.selection ?? NO_SELECTION;
  return wardrobeUrl(
    viewOwner,
    {
      ...searchParams(search),
      select: mode.selecting && !mode.picking ? '1' : undefined,
      pick: mode.picking?.capsuleId,
      // A kept selection reaches the later pages too (#677).
      selected: idListValue([...selection.ids]),
      all: selection.all ? '1' : undefined,
      before: gridCursorText(before),
    },
    '/wardrobe/tiles',
  );
}

/** A tile's one line: its name, else its category. */
function tileName(tile: GarmentTile): string {
  return tile.name ?? categoryLabel(tile.category);
}

/**
 * A tile: the garment on the plinth, 4:5, no card chrome, its marks small
 * over the corners, and one line of name under it. The name is the link's
 * text, so the photo's alt is empty rather than said twice.
 */
export function Tile(props: {
  tile: GarmentTile;
  viewOwner: number | undefined;
  eager: boolean;
}) {
  const { tile } = props;
  return (
    <a
      href={garmentUrl(tile.id, props.viewOwner)}
      class="block min-w-0"
      data-tile=""
    >
      <TileContent tile={tile} eager={props.eager} class="" />
    </a>
  );
}

/**
 * A tile in select mode: a checkbox of the bulk form or the picker
 * (`ids`), the whole tile its label, the plinth ringed while checked. No
 * link: a tap selects. In the picker a hidden `shown` says the tile was on
 * screen.
 */
function SelectTile(props: {
  tile: GarmentTile;
  eager: boolean;
  checked: boolean;
  shown: boolean;
}) {
  const { tile } = props;
  return (
    <label class="group relative block min-w-0 cursor-pointer" data-tile="">
      <input
        type="checkbox"
        name="ids"
        value={String(tile.id)}
        checked={props.checked}
        class="checkbox checkbox-primary checkbox-sm absolute top-1.5 left-1.5 z-10 not-checked:bg-base-100"
        aria-label={tileName(tile)}
      />
      {props.shown && <ShownId id={tile.id} />}
      <TileContent
        tile={tile}
        eager={props.eager}
        class="group-has-[:checked]:ring-2 group-has-[:checked]:ring-primary"
      />
    </label>
  );
}

function TileContent(props: {
  tile: GarmentTile;
  eager: boolean;
  /** The plinth's extra classes (select mode's ring). */
  class: string;
}) {
  const { tile } = props;
  // An archived garment's photo (or placeholder, the plinth's first child)
  // is dimmed and badged; its name keeps its contrast (#88: dimming the
  // whole tile took the text below AA).
  const archived = tile.status === 'archived';
  return (
    <>
      <PlinthImage
        photo={tile.photo}
        category={tile.category}
        alt=""
        eager={props.eager}
        class={`aspect-[4/5] rounded-box ${archived ? '[&>:first-child]:opacity-50' : ''} ${props.class}`}
      >
        <TileMarks tile={tile} />
      </PlinthImage>
      <p class="mt-1 truncate text-xs" data-tile-name="">
        {tileName(tile)}
      </p>
    </>
  );
}

/**
 * What a tile says over its photo, small: "×3" for identical copies in the
 * bottom corner; in the top one its status mark (archived, and the care
 * state its reader read, `care`: the wash, "Wash 2/3" of a multiple, for
 * the owner and a MANAGE partner, away for the owner alone), then
 * the condition when it is not good.
 */
function TileMarks({ tile }: { tile: GarmentTile }) {
  const marks = garmentMarks(
    {
      status: tile.status,
      lookingFor: tile.lookingFor,
      away: tile.care?.away,
      needsWash: tile.care !== undefined && tile.care.dirty > 0,
    },
    { ownerView: tile.care !== undefined },
  );
  const worn = tile.condition !== 'good';
  return (
    <>
      {(marks.length > 0 || worn) && (
        <div class="absolute top-1.5 right-1.5 flex flex-col items-end gap-1">
          <GarmentMark
            marks={marks}
            wash={
              tile.care && { dirty: tile.care.dirty, copies: tile.quantity }
            }
          />
          {worn && (
            <span class="badge badge-xs badge-warning badge-outline bg-base-100">
              {valueLabel('condition', tile.condition)}
            </span>
          )}
        </div>
      )}
      {tile.quantity > 1 && (
        <span class="badge badge-xs badge-neutral absolute bottom-1.5 left-1.5">
          {t('QUANTITY_BADGE', { quantity: tile.quantity })}
        </span>
      )}
    </>
  );
}

/** An active filter as a pill; the link drops it and keeps the rest. */
function FilterPill(props: {
  search: GridSearch;
  viewOwner: number | undefined;
  drop: keyof GridSearch;
  class: string;
  label: string;
}) {
  const href = wardrobeUrl(props.viewOwner, {
    ...searchParams(props.search),
    [props.drop]: undefined,
  });
  return (
    <a
      href={href}
      {...fromFilters({ drop: props.drop })}
      class={`badge badge-sm shrink-0 gap-1 whitespace-nowrap cursor-pointer no-underline ${props.class}`}
    >
      {props.label} &times;
    </a>
  );
}

/** The property filters' pills (a type's pill only with its category's). */
function PropertyPills(props: {
  search: GridSearch;
  viewOwner: number | undefined;
}) {
  const { search } = props;
  const pills: { drop: keyof GridSearch; label: string }[] = [];
  if (search.type) {
    pills.push({ drop: 'type', label: valueLabel('type', search.type) });
  }
  if (search.warmth) {
    pills.push({
      drop: 'warmth',
      label: `${t('PROPERTY_WARMTH')}: ${valueLabel('warmth', search.warmth)}`,
    });
  }
  if (search.formality) {
    pills.push({
      drop: 'formality',
      label: valueLabel('formality', search.formality),
    });
  }
  if (search.material) {
    pills.push({
      drop: 'material',
      label: valueLabel('materials', search.material),
    });
  }
  if (search.wash) {
    pills.push({ drop: 'wash', label: valueLabel('careWash', search.wash) });
  }
  return (
    <>
      {pills.map((pill) => (
        <FilterPill
          search={search}
          viewOwner={props.viewOwner}
          drop={pill.drop}
          class="badge-primary"
          label={pill.label}
        />
      ))}
    </>
  );
}

// The filter sheet's form and its "Clear" send the search box's keyword
// along, typed or not yet searched: the page's one keyword field.
const INCLUDE_KEYWORD = "#search-form [name='keyword']";
const FILTER_SHEET_ID = 'filter-modal';
const FILTER_FORM_ID = 'filter-form';

/**
 * A scope-row request built from the filter form as it stands (its ticks,
 * applied or not; the owner and the capsule it carries) and the keyword,
 * `change` naming what this control changes: `drop` a filter (a chip's ×),
 * `set` values over the form's (the capsule menu). The request is bare
 * `/wardrobe`: an href's query would repeat the form's fields (#1144).
 * Without the filter form it is the link's href, followed natively
 * (`nativeWithout`, actions.ts: the scope row and the facets render
 * together today, browsing only, but a link must not depend on it).
 */
function fromFilters(change: {
  drop?: keyof GridSearch;
  set?: Partial<Record<keyof GridSearch, string>>;
}) {
  return {
    'hx-get': '/wardrobe',
    'hx-include': `#${FILTER_FORM_ID}, ${INCLUDE_KEYWORD}`,
    'hx-params': change.drop ? `not ${change.drop}` : undefined,
    'hx-vals': change.set ? JSON.stringify(change.set) : undefined,
    ...SWAP_BODY,
    ...nativeWithout(FILTER_FORM_ID),
  };
}

/**
 * The scope row, sticky under the app bar (the plan's replacement for the
 * fixed bar above the dock): the capsule scope, the active filters as
 * chips (each drops itself), search, the filter sheet's opener and the
 * count. Search expands in place over the chips while it has the focus,
 * and stays open while it holds a keyword. From lg the opener gives way to
 * the docked facets (#1067); search stays here at every width.
 * Every filter's chip is one tone (primary, as its checked choice in the
 * sheet); only the care filters keep the colour of the tile mark they find
 * (wash, attention) and archived its warning.
 */
function ScopeRow({ model }: { model: WardrobeModel }) {
  const { search, viewOwner } = model;
  return (
    <div
      id="scope-row"
      class="group/scope sticky top-bar z-10 flex items-center gap-2 border-b border-base-300 bg-base-100 px-4 py-2"
    >
      {model.capsules.length > 0 && (
        <CapsuleScope
          search={search}
          viewOwner={viewOwner}
          capsules={model.capsules}
        />
      )}
      {/* Stretched to the row: the scroller clips, so a chip's 44 px area
          (main.css, Touch hit areas) needs the row's height, not its own. */}
      <div class="flex min-w-0 flex-1 items-center gap-1 self-stretch overflow-x-auto group-has-[#search-form:focus-within]/scope:hidden">
        <FilterChips search={search} viewOwner={viewOwner} />
      </div>
      <SearchForm search={search} viewOwner={viewOwner} />
      <button
        type="button"
        {...dockedFiltersOpener(FILTER_SHEET_ID)}
        class="btn btn-ghost btn-sm btn-square shrink-0"
        aria-label={t('FILTERS')}
      >
        <Icon
          paths="M10.5 6h9.75M10.5 6a1.5 1.5 0 1 1-3 0m3 0a1.5 1.5 0 1 0-3 0M3.75 6H7.5m3 12h9.75m-9.75 0a1.5 1.5 0 0 1-3 0m3 0a1.5 1.5 0 0 0-3 0m-3.75 0H7.5m9-6h3.75m-3.75 0a1.5 1.5 0 0 1-3 0m3 0a1.5 1.5 0 0 0-3 0m-9.75 0h9.75"
          class="size-5"
          weight="1.5"
        />
      </button>
      {/* The number alone on screen; "64 results" to a screen reader. */}
      <span class="shrink-0 text-sm tabular-nums text-muted">
        <span aria-hidden="true">{model.count}</span>
        <span class="sr-only">
          {model.count} {t('RESULTS')}
        </span>
      </span>
    </div>
  );
}

/**
 * The capsule scope (plan section 1: "a capsule is a scope, not a place";
 * one control): the closet or one capsule, each swapping the grid with the
 * other filters kept, and the Capsules tab to manage them. Outside the
 * chips' scroller, which would clip its menu.
 */
function CapsuleScope(props: {
  search: GridSearch;
  viewOwner: number | undefined;
  capsules: CapsuleRef[];
}) {
  const { search, viewOwner } = props;
  const current = props.capsules.find(
    (capsule) => String(capsule.id) === search.capsule,
  );
  // The summary's text, which its aria-label starts from (#1210).
  const scope = current ? current.name : t('ALL_GARMENTS');
  // The closet ("All") drops the scope rather than sending it empty: the
  // pushed URL then carries no `capsule=` (the form's hidden capsule goes
  // too, through hx-params).
  const scoped = (capsule: string) => {
    const href = wardrobeUrl(viewOwner, {
      ...searchParams(search),
      capsule,
    });
    const change = capsule
      ? { set: { capsule } }
      : { drop: 'capsule' as const };
    return { href, ...fromFilters(change) };
  };
  return (
    <details class="dropdown shrink-0" id="capsule-scope">
      <summary
        class={`btn btn-sm rounded-full max-w-32 flex-nowrap ${current ? 'btn-primary' : 'btn-outline'}`}
        aria-label={t('CAPSULE_SCOPE_LABEL', { scope })}
      >
        <span class="truncate">{scope}</span>
        <span aria-hidden="true">▾</span>
      </summary>
      <ul class="dropdown-content menu bg-base-100 rounded-box border border-base-300 z-20 w-56 mt-1 p-2">
        <li>
          <a
            {...scoped('')}
            aria-current={current ? undefined : 'true'}
            class={current ? undefined : 'menu-active'}
          >
            {t('ALL_GARMENTS')}
          </a>
        </li>
        {props.capsules.map((capsule) => (
          <li>
            <a
              {...scoped(String(capsule.id))}
              aria-current={capsule === current ? 'true' : undefined}
              class={capsule === current ? 'menu-active' : undefined}
            >
              {capsule.name}
            </a>
          </li>
        ))}
        <li class="mt-1 border-t border-base-300 pt-1">
          <a href={capsuleUrl(undefined, viewOwner)}>{t('MANAGE_CAPSULES')}</a>
        </li>
      </ul>
    </details>
  );
}

/** The active filters (the capsule is the scope's), each a chip that drops itself. */
function FilterChips(props: {
  search: GridSearch;
  viewOwner: number | undefined;
}) {
  const { search } = props;
  const pill = props;
  return (
    <>
      {search.category && (
        <FilterPill
          {...pill}
          drop="category"
          class="badge-primary capitalize"
          label={categoryLabel(search.category)}
        />
      )}
      {search.color && (
        <FilterPill
          {...pill}
          drop="color"
          class="badge-primary capitalize"
          label={search.color}
        />
      )}
      {search.size && (
        <FilterPill
          {...pill}
          drop="size"
          class="badge-primary"
          label={search.size}
        />
      )}
      <PropertyPills {...pill} />
      {search.needsWash && (
        <FilterPill
          {...pill}
          drop="needsWash"
          class="badge-info"
          label={t('wear.FILTER_NEEDS_WASH')}
        />
      )}
      {search.attention && (
        <FilterPill
          {...pill}
          drop="attention"
          class="badge-warning"
          label={t('FILTER_ATTENTION')}
        />
      )}
      {search.archived && (
        <FilterPill
          {...pill}
          drop="archived"
          class="badge-warning"
          label={t('ARCHIVED')}
        />
      )}
      {search.sort && (
        <FilterPill
          {...pill}
          drop="sort"
          class="badge-neutral"
          label={t('SORT_UNWORN')}
        />
      )}
    </>
  );
}

/**
 * Search, collapsed to its icon until tapped: the field grows over the
 * chips while it has the focus (the row's group-has rule hides them) and
 * keeps some width while it holds a keyword. Enter submits the filter form
 * instead (`SEARCH_THROUGH_FILTERS`), which sends this keyword with its
 * own fields (Apply's request), so a facet ticked and not yet applied is
 * searched with, never dropped by the facets the answer brings (#1144):
 * `submitsVia`, actions.ts, with htmx loaded and the filter form on the
 * page (the search must not depend on it); else the form's native GET.
 * Its Apply, the default button, may sit in the phone's closed sheet,
 * which `requestSubmit()` does not need.
 * Not this form's `hx-include` of the filter form: its hidden filters would
 * go too, a filter sent twice (a 400). They stay for the no-script GET.
 * The page's only keyword field at every width, from lg too beside the
 * docked facets (#1067): two would each hold a keyword, and the filter
 * sheet's Apply could post only one.
 */
function SearchForm(props: {
  search: GridSearch;
  viewOwner: number | undefined;
}) {
  const { search, viewOwner } = props;
  return (
    <form
      method="get"
      action="/wardrobe"
      {...submitsVia(FILTER_FORM_ID)}
      // `/` focuses the search (views/assets/page/search-shortcut.ts; owner
      // decision 5 of the desktop plan): the module loads with this form.
      {...pageModule('search-shortcut')}
      // Not boosted: htmx would send this form's own request as well.
      hx-boost="false"
      id="search-form"
      role="search"
      class="flex shrink-0 justify-end focus-within:flex-1"
    >
      {Object.entries(searchParams(search))
        .filter(([name, value]) => name !== 'keyword' && value !== '')
        .map(([name, value]) => (
          <input type="hidden" name={name} value={value} />
        ))}
      {viewOwner !== undefined && (
        <input type="hidden" name="ownerId" value={viewOwner} />
      )}
      <label class="input input-sm w-9 gap-1 px-2 transition-[width] duration-150 focus-within:w-full has-[input:not(:placeholder-shown)]:w-32 motion-reduce:transition-none">
        <Icon paths={MAGNIFIER_PATH} class="size-4 shrink-0" weight="1.5" />
        <input
          type="text"
          name="keyword"
          value={search.keyword}
          maxlength={KEYWORD_MAX}
          placeholder={t('SEARCH_PLACEHOLDER')}
          aria-label={t('SEARCH')}
          enterkeyhint="search"
          class="min-w-0 grow"
          {...searchShortcut()}
        />
      </label>
    </form>
  );
}

/**
 * The filters as a GET form of their own, the one `filters` sheet (#1067):
 * the bottom sheet on a phone, the docked facet column from lg, the same
 * element at both (layout/sheet.tsx). Applying submits it into
 * #wardrobe-body with the search box's keyword, and the answer's facets
 * replace this one's content (PageFragment), so the form always holds what
 * the URL asks for, in the markup a history snapshot keeps too; the open
 * sheet goes with it, as it went with the body before it docked. Apply and
 * Clear keep their ids, so htmx gives the docked column's focus back to
 * the new one. "Clear" asks for the grid with only the keyword and the
 * capsule scope. Without JavaScript it is a plain GET to /wardrobe.
 */
function FilterSheet(props: {
  search: GridSearch;
  options: FilterOptions;
  viewOwner: number | undefined;
  /** The wash filter: the owner and a MANAGE partner (#680). */
  launders: boolean;
  /** The sort choice: the owner alone, since an order reveals wears. */
  sortable: boolean;
}) {
  const { search, options, viewOwner } = props;
  return (
    <Sheet
      id={FILTER_SHEET_ID}
      kind="filters"
      labelledBy="filter-modal-title"
      dismiss="close"
    >
      {/* group/filter: the chosen category reveals its type chips (TYPE_GROUP_REVEAL). */}
      <form
        method="get"
        action="/wardrobe"
        hx-get="/wardrobe"
        hx-include={INCLUDE_KEYWORD}
        {...SWAP_BODY}
        // Docked from lg each tap applies (#1400: Apply sat at the column's
        // foot), the last tap's answer winning; the phone's sheet waits for
        // Apply. Each chip and toggle keeps an id, so htmx gives the focus
        // back to it in the facets the answer brings.
        hx-sync="this:replace"
        {...appliesDocked()}
        id={FILTER_FORM_ID}
        class="group/filter"
      >
        <h3 id="filter-modal-title" class="font-bold text-lg mb-4">
          {t('FILTERS')}
        </h3>
        {viewOwner !== undefined && (
          <input type="hidden" name="ownerId" value={viewOwner} />
        )}
        {/* The capsule is the scope row's: it rides along, kept by Clear too. */}
        {search.capsule && (
          <input type="hidden" name="capsule" value={search.capsule} />
        )}
        {props.sortable && (
          <FilterGroup id="filter-sort" title={t('SORT')}>
            <Chips
              name="sort"
              idPrefix="facet"
              // 'newest' is no GridSearch value (gridSearch reads it as the
              // default), so no link or hidden input carries it.
              options={['newest', 'unworn']}
              selected={search.sort || 'newest'}
              label={(sort) =>
                t(sort === 'unworn' ? 'SORT_UNWORN' : 'SORT_NEWEST')
              }
              clearable={false}
            />
          </FilterGroup>
        )}
        <FilterGroup id="filter-category" title={t('CATEGORY')}>
          <Chips
            name="category"
            idPrefix="facet"
            options={options.categories}
            selected={search.category}
            label={(category) => sentenceCase(categoryLabel(String(category)))}
          />
        </FilterGroup>
        <FilterGroup id="filter-color" title={t('COLOR')}>
          <Chips
            name="color"
            idPrefix="facet"
            options={GARMENT_COLORS}
            selected={search.color}
            label={(color) => sentenceCase(String(color))}
          />
        </FilterGroup>
        {options.sizes.length > 0 && (
          <FilterGroup id="filter-size" title={t('SIZE')}>
            <SizeChips groups={options.sizes} selected={search.size} />
          </FilterGroup>
        )}
        <PropertyFilterGroups search={search} options={options} />
        <FilterGroup id="filter-care" title={t('CARE')}>
          {/* The wash state is `launder`'s: a VIEW share offers no wash filter. */}
          {props.launders && (
            <Toggle
              name="needsWash"
              checked={search.needsWash !== ''}
              label={t('wear.FILTER_NEEDS_WASH')}
            />
          )}
          <Toggle
            name="attention"
            checked={search.attention !== ''}
            label={t('FILTER_ATTENTION')}
          />
        </FilterGroup>
        <FilterGroup id="filter-archived" title={t('ARCHIVED')}>
          <Toggle
            name="archived"
            checked={search.archived !== ''}
            label={t('SHOW_ARCHIVED')}
          />
        </FilterGroup>
        <div class="modal-action">
          <button
            type="button"
            id="filter-clear"
            class="btn btn-ghost btn-sm"
            hx-get={wardrobeUrl(viewOwner, { capsule: search.capsule })}
            hx-include={INCLUDE_KEYWORD}
            {...SWAP_BODY}
          >
            {t('CLEAR_FILTERS')}
          </button>
          <button
            type="submit"
            id="filter-apply"
            class="btn btn-primary btn-sm"
          >
            {t('APPLY_FILTERS')}
          </button>
        </div>
      </form>
    </Sheet>
  );
}

// Each built-in category's type group shows while that category's chip is
// checked: a :has() on the form (`group/filter`), no script, so "Tops, Shirt"
// takes no Apply between. Tailwind reads whole class strings, hence the
// literal table; the Record makes a new category a type error here.
const TYPE_GROUP_REVEAL: Record<GarmentCategory, string> = {
  [GarmentCategory.ACCESSORIES]:
    'group-has-[input[name=category][value=accessories]:checked]/filter:block',
  [GarmentCategory.BAGS]:
    'group-has-[input[name=category][value=bags]:checked]/filter:block',
  [GarmentCategory.OUTERWEAR]:
    'group-has-[input[name=category][value=outerwear]:checked]/filter:block',
  [GarmentCategory.DRESSES]:
    'group-has-[input[name=category][value=dresses]:checked]/filter:block',
  [GarmentCategory.TOPS]:
    'group-has-[input[name=category][value=tops]:checked]/filter:block',
  [GarmentCategory.BOTTOMS]:
    'group-has-[input[name=category][value=bottoms]:checked]/filter:block',
  [GarmentCategory.FOOTWEAR]:
    'group-has-[input[name=category][value=footwear]:checked]/filter:block',
  [GarmentCategory.OTHER]:
    'group-has-[input[name=category][value=other]:checked]/filter:block',
};

function sentenceCase(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/**
 * The property filters, each offering only the values the wardrobe holds
 * (FilterOptions). Every category's types are rendered, in the form's
 * order, and the chosen category's group is revealed by CSS; a type its
 * category lacks is dropped by `gridSearch`. The type groups share the
 * radio name `type`, so one type is chosen at a time.
 */
function PropertyFilterGroups(props: {
  search: GridSearch;
  options: FilterOptions;
}) {
  const { search, options } = props;
  const groups: {
    name: keyof GridSearch;
    property: LabelledProperty;
    title: string;
    values: readonly (string | number)[];
  }[] = [
    {
      name: 'warmth',
      property: 'warmth',
      title: t('PROPERTY_WARMTH'),
      values: WARMTHS.filter((w) => options.warmths.includes(w)),
    },
    {
      name: 'formality',
      property: 'formality',
      title: t('PROPERTY_FORMALITY'),
      values: FORMALITIES.filter((f) => options.formalities.includes(f)),
    },
    {
      name: 'material',
      property: 'materials',
      title: t('PROPERTY_MATERIALS'),
      values: MATERIALS.filter((m) => options.materials.includes(m)),
    },
    {
      name: 'wash',
      property: 'careWash',
      title: t('care.WASH'),
      values: CARE_WASH.filter((w) => options.washes.includes(w)),
    },
  ];
  return (
    <>
      {Object.values(GarmentCategory).map((category) => {
        const types = typesOf(category)
          .map((type) => type.value)
          .filter((type) => options.types.includes(type));
        if (types.length === 0) return null;
        return (
          <FilterGroup
            id={`filter-type-${category}`}
            title={`${t('PROPERTY_TYPE')} · ${categoryLabel(category)}`}
            class={`hidden ${TYPE_GROUP_REVEAL[category]}`}
          >
            <Chips
              name="type"
              idPrefix={`facet-${category}`}
              options={types}
              selected={
                search.category === String(category) &&
                types.includes(search.type)
                  ? search.type
                  : ''
              }
              label={(type) => valueLabel('type', type)}
            />
          </FilterGroup>
        );
      })}
      {groups
        .filter((group) => group.values.length > 0)
        .map((group) => (
          <FilterGroup id={`filter-${group.name}`} title={group.title}>
            <Chips
              name={group.name}
              idPrefix="facet"
              options={group.values}
              selected={search[group.name]}
              label={(value) => valueLabel(group.property, value)}
            />
          </FilterGroup>
        ))}
    </>
  );
}

/**
 * The size chips by the categories that use them (#1400: one list mixed
 * 10, 20", 32×32, 34 mm and 40R): a labelled row per `SizeGroup`, every
 * row one radio group by name, so one size filters as before. The clear
 * chip leads the first row.
 */
function SizeChips(props: { groups: SizeGroup[]; selected: string }) {
  return (
    <>
      {props.groups.map((group, index) => {
        const label = group.categories
          .map((category) => sentenceCase(categoryLabel(category)))
          .join(', ');
        return (
          <div
            class="flex basis-full flex-col gap-1"
            role="group"
            aria-label={label}
          >
            <p class="text-xs text-muted" aria-hidden="true">
              {label}
            </p>
            <div class="chip-row">
              <Chips
                name="size"
                idPrefix="facet"
                options={group.sizes}
                selected={props.selected}
                label={String}
                clearable={index === 0}
              />
            </div>
          </div>
        );
      })}
    </>
  );
}

function FilterGroup(props: {
  id: string;
  title: string;
  class?: string;
  children: Child;
}) {
  return (
    <div
      role="group"
      aria-labelledby={`${props.id}-title`}
      class={`mb-5 ${props.class ?? ''}`}
    >
      <h4
        id={`${props.id}-title`}
        class="font-medium text-sm text-muted uppercase tracking-wide mb-2"
      >
        {props.title}
      </h4>
      <div class="chip-row">{props.children}</div>
    </div>
  );
}

// A yes-or-no filter: its query parameter is 'true' when checked.
function Toggle(props: {
  name: keyof GridSearch;
  checked: boolean;
  label: string;
}) {
  return (
    <label class="flex gap-2 items-center cursor-pointer">
      <input
        type="checkbox"
        id={`facet-${props.name}`}
        name={props.name}
        value="true"
        class="checkbox checkbox-sm"
        checked={props.checked}
      />
      <span class="text-sm">{props.label}</span>
    </label>
  );
}

const BULK_FORM_ID = 'bulk-form';
// Select mode's two sheets: its verbs (BulkActions) and "Set…" (BulkDialog).
const BULK_ACTIONS_ID = 'bulk-actions';
const BULK_SET_ID = 'bulk-dialog';

/**
 * Select mode's form: the grid's checkbox tiles (later pages arrive inside
 * it too), a native post carrying what the page needs back in its action's
 * query. Its bar (`selectBar`) is the page's action bar, outside the form:
 * the live count and the mode's actions, joined to it through `form=` and
 * `data-select-count`. The count is public/js/select-count.js, loaded with
 * the form (page-mount.ts): it re-counts the checked boxes on every change
 * and the pages the sentinel appends, and once when it loads.
 */
const PICK_FORM_ID = 'pick-form';
const SELECTED_COUNT_ID = 'selected-count';

function SelectForm(props: { id: string; action: string; children: Child }) {
  return (
    <PostForm id={props.id} action={props.action}>
      <div
        data-select-count={SELECTED_COUNT_ID}
        {...pageModule('select-count')}
      >
        {props.children}
      </div>
    </PostForm>
  );
}

/**
 * Select mode's and the picker's action bar, while there are tiles to
 * check: the live count (`#selected-count`, which select-count.js keeps)
 * and the mode's actions, the bulk verbs' sheets or the picker's Save.
 */
function selectBar(model: WardrobeModel): ActionBarProps | undefined {
  if (!model.selecting || model.page.tiles.length === 0) return undefined;
  return {
    align: 'between',
    children: (
      <>
        <span class="text-sm">
          <span id={SELECTED_COUNT_ID} class="font-semibold">
            {checkedCount(model)}
          </span>{' '}
          {t('SELECTED')}
        </span>
        {model.picking ? (
          <button
            type="submit"
            form={PICK_FORM_ID}
            class="btn btn-primary btn-sm"
          >
            {t('SAVE')}
          </button>
        ) : (
          <div class="flex gap-2">
            <button
              type="button"
              class="btn btn-sm"
              {...sheetOpener(BULK_ACTIONS_ID)}
            >
              {t('BULK_ACTIONS')}
            </button>
            <button
              type="button"
              class="btn btn-primary btn-sm"
              {...sheetOpener(BULK_SET_ID)}
            >
              {t('BULK_SET')}
            </button>
          </div>
        )}
      </>
    ),
  };
}

/**
 * Select mode's form (#677: one selection, several verbs): POST
 * /wardrobe/bulk ("Set…") by default, and each verb of the Actions sheet
 * its own `formaction`, all with the filters in the query, so the redirect
 * lands back in select mode on the same grid.
 */
function BulkForm(props: { model: WardrobeModel; children: Child }) {
  const { search, viewOwner } = props.model;
  return (
    <SelectForm
      id={BULK_FORM_ID}
      action={wardrobeUrl(viewOwner, searchParams(search), '/wardrobe/bulk')}
    >
      {props.children}
    </SelectForm>
  );
}

/**
 * "Select all N": every garment of the current filters, loaded or not. The
 * post carries `all=1` and the filters (the action's query), never the ids,
 * and the server resolves them as the grid does (gridIds). Checking it
 * checks every tile shown, and unchecking a tile unchecks it
 * (public/js/select-count.js); without script it still posts `all`.
 */
function SelectAll(props: { count: number; checked: boolean }) {
  return (
    <label class="tap-row flex items-center gap-2 text-sm mb-3 cursor-pointer w-fit">
      <input
        type="checkbox"
        name="all"
        value="1"
        checked={props.checked}
        class="checkbox checkbox-sm"
        data-select-all=""
        data-total={String(props.count)}
      />
      {t('SELECT_ALL', { count: props.count })}
    </label>
  );
}

/**
 * The verbs beside "Set…": Add to capsule (owner and MANAGE: the
 * wardrobe's capsules, the first chosen, so the field always posts), Mark
 * washed (`launder`: the owner and a MANAGE partner, #680) and on one's
 * own wardrobe Archive (the status is the owner's). Outside the form, like
 * the "Set…" dialog, each button
 * joins it through `form` and posts to its own `formaction`. Online only
 * (data-needs-network): "Select all" is resolved by the server, so none
 * of them is queued like the laundry's batch.
 */
function BulkActions({ model }: { model: WardrobeModel }) {
  const { search, viewOwner, capsules } = model;
  const verbUrl = (verb: string) =>
    wardrobeUrl(viewOwner, searchParams(search), `/wardrobe/bulk/${verb}`);
  return (
    <Sheet
      id={BULK_ACTIONS_ID}
      kind="choice"
      labelledBy={`${BULK_ACTIONS_ID}-title`}
      dismiss="close"
    >
      <h3 id={`${BULK_ACTIONS_ID}-title`} class="font-bold text-lg mb-4">
        {t('BULK_ACTIONS_TITLE')}
      </h3>
      <p class="text-sm text-muted mb-3" data-offline-note="">
        {t('BULK_NEEDS_NETWORK')}
      </p>
      <div class="flex flex-col gap-4" {...needsNetwork()}>
        {capsules.length > 0 && (
          <div class="flex items-end gap-2">
            <label class="flex-1 min-w-0">
              <span class="label text-sm mb-1">{t('CAPSULE')}</span>
              <select
                name="capsuleId"
                form={BULK_FORM_ID}
                class="select select-sm w-full"
              >
                {capsules.map((capsule) => (
                  <option value={String(capsule.id)}>{capsule.name}</option>
                ))}
              </select>
            </label>
            <button
              type="submit"
              form={BULK_FORM_ID}
              formaction={verbUrl('capsule')}
              class="btn btn-sm"
            >
              {t('BULK_ADD_TO_CAPSULE')}
            </button>
          </div>
        )}
        {can(model.role, 'launder') && (
          <div class="flex gap-2">
            <button
              type="submit"
              form={BULK_FORM_ID}
              formaction={verbUrl('washed')}
              class="btn btn-sm flex-1"
            >
              {t('BULK_MARK_WASHED')}
            </button>
            {can(model.role, 'own') && (
              <button
                type="submit"
                form={BULK_FORM_ID}
                formaction={verbUrl('archive')}
                data-confirm={t('CONFIRM_ARCHIVE_SELECTED')}
                class="btn btn-sm flex-1"
              >
                {t('BULK_ARCHIVE')}
              </button>
            )}
            {can(model.role, 'own') && search.archived === 'true' && (
              <button
                type="submit"
                form={BULK_FORM_ID}
                formaction={verbUrl('restore')}
                class="btn btn-sm flex-1"
              >
                {t('BULK_RESTORE')}
              </button>
            )}
          </div>
        )}
      </div>
      <div class="modal-action">
        <SheetCancel size="sm" />
      </div>
    </Sheet>
  );
}

/** The capsule picker: Save posts the membership and returns to the capsule. */
function PickForm(props: {
  model: WardrobeModel;
  picking: Picking;
  children: Child;
}) {
  const { model, picking } = props;
  return (
    <SelectForm
      id={PICK_FORM_ID}
      action={capsuleUrl(picking.capsuleId, model.viewOwner, '/garments')}
    >
      {props.children}
    </SelectForm>
  );
}

// Each bulk property's choices: the value field the garment form uses and
// its values ('' clears; materials add one; water resistance is yes or no).
const BULK_CHOICES: Record<
  BulkProperty,
  {
    field: string;
    label: StringKey;
    values: readonly (string | number)[];
    labelOf: (value: string | number) => string;
    clearable: boolean;
  }
> = {
  warmth: labelled('warmth', 'warmth', 'PROPERTY_WARMTH', WARMTHS),
  formality: labelled(
    'formality',
    'formality',
    'PROPERTY_FORMALITY',
    FORMALITIES,
  ),
  materials: {
    ...labelled('material', 'materials', 'PROPERTY_MATERIALS', MATERIALS),
    clearable: false,
  },
  pattern: labelled('pattern', 'pattern', 'PROPERTY_PATTERN', PATTERNS),
  fit: labelled('fit', 'fit', 'PROPERTY_FIT', FITS),
  sleeve: labelled('sleeve', 'sleeve', 'PROPERTY_SLEEVE', SLEEVES),
  length: labelled('length', 'length', 'PROPERTY_LENGTH', LENGTHS),
  waterResistant: {
    field: 'waterResistant',
    label: 'PROPERTY_WATER_RESISTANT',
    values: ['true', 'false'],
    labelOf: (value) =>
      t(value === 'true' ? 'WATER_RESISTANT_YES' : 'WATER_RESISTANT_NO'),
    clearable: false,
  },
  // Good is the reset, so no "Not set" chip.
  condition: {
    ...labelled('condition', 'condition', 'CONDITION', CONDITIONS),
    clearable: false,
  },
};

function labelled(
  field: string,
  property: LabelledProperty,
  label: StringKey,
  values: readonly (string | number)[],
) {
  return {
    field,
    label,
    values,
    labelOf: (value: string | number) => valueLabel(property, value),
    clearable: true,
  };
}

/**
 * "Set…": one property for every selected garment. The tabs are the
 * `property` radio (daisyUI radio tabs: the checked tab shows its values,
 * no script); each tab's chips are that property's field. Outside the form
 * (forms cannot nest, and the backdrop is a dialog form of its own), its
 * inputs join the bulk form through their `form` attribute.
 */
function BulkDialog() {
  return (
    <Sheet
      id={BULK_SET_ID}
      kind="form"
      labelledBy={`${BULK_SET_ID}-title`}
      dismiss="close"
    >
      <h3 id={`${BULK_SET_ID}-title`} class="font-bold text-lg mb-2">
        {t('BULK_TITLE')}
      </h3>
      <p class="text-sm text-muted mb-4">{t('BULK_HINT')}</p>
      <p class="text-sm text-muted mb-4" data-offline-note="">
        {t('BULK_NEEDS_NETWORK')}
      </p>
      <div role="tablist" class="tabs tabs-box tabs-sm flex-wrap">
        {BULK_PROPERTIES.map((property, index) => {
          const choice = BULK_CHOICES[property];
          return (
            <>
              <input
                type="radio"
                name="property"
                value={property}
                form={BULK_FORM_ID}
                role="tab"
                class="tab"
                aria-label={t(choice.label)}
                checked={index === 0}
              />
              <div class="tab-content pt-4">
                {property === 'materials' && (
                  <p class="text-xs text-muted mb-2">
                    {t('BULK_MATERIALS_ADD')}
                  </p>
                )}
                <div class="chip-row">
                  {choice.clearable && (
                    <input
                      type="radio"
                      name={choice.field}
                      value=""
                      form={BULK_FORM_ID}
                      class="btn btn-sm btn-ghost rounded-full"
                      aria-label={t('NOT_SET')}
                    />
                  )}
                  {choice.values.map((value) => (
                    <input
                      type="radio"
                      name={choice.field}
                      value={String(value)}
                      form={BULK_FORM_ID}
                      class="btn btn-sm rounded-full"
                      aria-label={choice.labelOf(value)}
                    />
                  ))}
                </div>
              </div>
            </>
          );
        })}
      </div>
      <div class="modal-action">
        <SheetCancel size="sm" />
        <button
          type="submit"
          form={BULK_FORM_ID}
          class="btn btn-primary btn-sm"
          {...needsNetwork()}
        >
          {t('APPLY')}
        </button>
      </div>
    </Sheet>
  );
}

/** Select mode's Undo: Archive's restore, or Mark washed's, back with the selection. */
function bulkUndo(
  outcome: BulkOutcome,
  { search, viewOwner, selection }: WardrobeModel,
): StatusUndo | undefined {
  if (outcome.verb === 'archive' && outcome.ids.length > 0) {
    return {
      label: t('UNDO'),
      action: wardrobeUrl(
        viewOwner,
        searchParams(search),
        '/wardrobe/bulk/restore',
      ),
      fields: { ids: outcome.ids.map(String) },
    };
  }
  if (outcome.verb === 'wash' && outcome.undo) {
    return washUndoAction(
      outcome.undo,
      wardrobeUrl(viewOwner, {
        ...searchParams(search),
        select: '1',
        selected: idListValue([...selection.ids]),
      }),
    );
  }
  return undefined;
}

/** What a select-mode verb did, once (StripFlags drops its flags from the URL). */
function BulkToast({ model }: { model: WardrobeModel }) {
  const { bulkOutcome: outcome } = model;
  if (!outcome) return null;
  return (
    <>
      <SavedToast
        id="bulk-toast"
        text={bulkOutcomeText(outcome)}
        undo={bulkUndo(outcome, model)}
      />
      <StripFlags names={BULK_FLAGS} />
    </>
  );
}

/** Each verb's toast, for one garment and for `{count}` (never "1 garments"). */
const BULK_TOASTS: Record<
  BulkOutcome['verb'] | 'setSkipped' | 'washSkipped' | 'restoreSkipped',
  { one: StringKey; many: StringKey }
> = {
  set: { one: 'BULK_RESULT_ONE', many: 'BULK_RESULT' },
  setSkipped: { one: 'BULK_RESULT_ONE_SKIPPED', many: 'BULK_RESULT_SKIPPED' },
  archive: { one: 'BULK_ARCHIVED_ONE', many: 'BULK_ARCHIVED' },
  restore: { one: 'BULK_RESTORED_ONE', many: 'BULK_RESTORED' },
  restoreSkipped: {
    one: 'BULK_RESTORED_ONE_SKIPPED',
    many: 'BULK_RESTORED_SKIPPED',
  },
  wash: { one: 'BULK_WASHED_ONE', many: 'BULK_WASHED' },
  washSkipped: {
    one: 'BULK_WASHED_ONE_SKIPPED',
    many: 'BULK_WASHED_SKIPPED',
  },
  capsule: { one: 'BULK_ADDED_ONE', many: 'BULK_ADDED' },
};

export function bulkOutcomeText(outcome: BulkOutcome): string {
  const { count } = outcome;
  const skipped = 'skipped' in outcome ? outcome.skipped : 0;
  const keys =
    BULK_TOASTS[
      skipped > 0 && 'skipped' in outcome
        ? (`${outcome.verb}Skipped` as const)
        : outcome.verb
    ];
  const text =
    count === 1 ? t(keys.one, { skipped }) : t(keys.many, { count, skipped });
  if (outcome.verb !== 'wash') return text;
  // Not archived, so not "archived skipped" (#819): a wishlist item, and an
  // id that is no garment of the owner's (another's or a deleted one, alike).
  const also = [
    outcome.wishlist > 0 &&
      t('BULK_WASHED_SKIPPED_WISHLIST', { count: outcome.wishlist }),
    outcome.unseen > 0 &&
      t('BULK_WASHED_SKIPPED_UNSEEN', { count: outcome.unseen }),
  ].filter((part) => part !== false);
  return [text, ...also].join(' · ');
}
