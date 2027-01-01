import type { EntryStatus } from '../../../wardrobe/status';
import type { FieldErrors } from '../../auth/validation';
import { HttpError } from '../../errors';
import { t } from '../../i18n';
import type { WardrobeAccess } from '../../sharing/access';
import { normalizeCategory } from '../garment';
import { type GarmentChanges, readNewGarment } from '../garment-changes';
import {
  type GarmentField,
  type GarmentFields,
  type GarmentFormValues,
  withPresets,
} from '../garment-input';
import {
  createGarment,
  createGarmentWithPendingPhoto,
  discardUnclaimedPhoto,
  type WardrobeDeps,
  type WithGarment,
} from '../writes';
import {
  type FetchedLink,
  fetchLink,
  keepLinkPhoto,
  type LinkImport,
  type LinkImportDeps,
  LinkImportError,
  linkImportRefusal,
  reasonLed,
} from './import';
import type { ExtractionConfidence } from './extract';
import { importedForm } from './prefill';
import type { WriteOrigin } from '../../write-origin';

/** What the caller says instead of the page. */
export interface LinkOverrides {
  url: string;
  /** Where it lands (MCP's default is the wishlist, the API's the closet). */
  destination: EntryStatus;
  /** A wishlist item's replaced garment (stored only if the owner's; replacementOf). */
  replacesGarmentId?: number;
  /**
   * The fields the caller gives over the page's prefill, as an edit gives
   * them (#1441: the garment's full details, update_garment's rules: absent
   * keeps the page's value, null clears it). Its `sourceUrl` is the product
   * link stored instead of `url` (an import from an image link that records
   * the product page, #1440).
   */
  changes: GarmentChanges;
  /** An image to keep as the photo instead of the page's first (fetchLink). */
  photoUrl?: string;
}

export interface LinkSaveOptions {
  /** More rows the save writes with the garment (suggest_garment's provenance, #337). */
  withGarment?: WithGarment;
  /**
   * The saved garment must carry a product link (suggest_garment's "suggested
   * before" is judged by it): an image link without `changes.sourceUrl` is
   * refused after the fetch (only the response says it is an image), the
   * photo discarded.
   */
  requireProductLink?: boolean;
}

/** Who saves, for the log lines: the surface's name. */
export type LinkSaveSurface = 'MCP' | 'API';

/** The save, or the garment form's refusal (the fetched photo discarded). */
export interface LinkSaved {
  ok: true;
  id: number;
  /** Warnings first: what the import says about itself, as the page shows it. */
  notices: string[];
  /** How much of a product the page gave; null when the link was an image. */
  confidence: ExtractionConfidence | null;
}

export type LinkSave =
  | LinkSaved
  | { ok: false; errors: FieldErrors<GarmentField> };

/**
 * The link import (#6) and the garment form's save in one step, with
 * nobody to review the form: MCP's add_garment_from_link and suggest_garment,
 * and the API's POST /garments/link-imports (#192c). Two halves, which
 * suggest_garment's `options` call apart to overlap the fetches (#1524):
 * fetchGarmentLink fetches through the outbound fetcher and stores nothing;
 * saveFetchedLink stores the first readable photo as `userId`'s pending
 * photo; importedForm prefills the form as the page
 * does; the overrides replace fields (a new category or type brings its
 * presets, as the form's chips do); then the form's own post goes through
 * readGarmentForm and the save that claims the photo
 * (createGarmentWithPendingPhoto). A refused form discards the photo it
 * fetched and is answered for the caller to word. The photo choices the
 * page would offer are not: the first is kept, and the garment's photo
 * changes it afterwards.
 *
 * The caller has authorized `ownerId`'s wardrobe (MANAGE or owner) and
 * counted the fetch against its rate limit. A refused fetch is a 400 or
 * 422 whose message leads with its reason (`blocked-by-site`: a shop that
 * refuses automated fetches, so another retailer, not a retry; #347): the
 * page's 502 (the shop's failure) would be a 5xx without detail on the API.
 */
export async function saveGarmentFromLink(
  deps: WardrobeDeps & Pick<LinkImportDeps, 'fetcher'>,
  userId: number,
  access: Pick<WardrobeAccess, 'ownerId' | 'isOwner'>,
  overrides: LinkOverrides,
  surface: LinkSaveSurface,
  madeBy: WriteOrigin,
  options: LinkSaveOptions = {},
): Promise<LinkSave> {
  const fetched = await fetchGarmentLink(deps, userId, overrides, surface);
  return saveFetchedLink(
    deps,
    userId,
    access,
    fetched,
    overrides,
    surface,
    madeBy,
    options,
  );
}

/** saveGarmentFromLink's fetch: nothing is stored, so a result never saved leaves nothing behind. */
export function fetchGarmentLink(
  deps: WardrobeDeps & Pick<LinkImportDeps, 'fetcher'>,
  userId: number,
  overrides: Pick<LinkOverrides, 'url' | 'photoUrl'>,
  surface: LinkSaveSurface,
): Promise<FetchedLink> {
  return orLinkRefusal(
    deps,
    userId,
    surface,
    fetchLink(deps, overrides.url, overrides.photoUrl),
  );
}

/** saveGarmentFromLink after its fetch; `overrides` are the ones it was fetched with. */
export async function saveFetchedLink(
  deps: WardrobeDeps,
  userId: number,
  { ownerId, isOwner }: Pick<WardrobeAccess, 'ownerId' | 'isOwner'>,
  fetched: FetchedLink,
  overrides: LinkOverrides,
  surface: LinkSaveSurface,
  madeBy: WriteOrigin,
  { withGarment, requireProductLink }: LinkSaveOptions = {},
): Promise<LinkSave> {
  const imported = await orLinkRefusal(
    deps,
    userId,
    surface,
    keepLinkPhoto(deps, fetched, userId),
  );
  // Every outcome but a save leaves the fetched photo unclaimed: a refused
  // form, a thrown refusal (a type outside the category, checkedType), a
  // rolled-back `withGarment`. Each discards it, so a failed call never
  // spends the user's pending-photo allowance.
  const photo = imported.photo;
  let saved: LinkSave | undefined;
  try {
    saved = await saveForm(deps, userId, ownerId, isOwner, imported, {
      overrides,
      surface,
      madeBy,
      withGarment,
      requireProductLink,
    });
    return saved;
  } finally {
    if (photo && !saved?.ok) {
      await discardUnclaimedPhoto(deps, photo, { userId, ownerId });
    }
  }
}

/** `read`, a link import's refusal logged and thrown as the caller is answered it. */
async function orLinkRefusal<T>(
  { logger }: Pick<WardrobeDeps, 'logger'>,
  userId: number,
  surface: LinkSaveSurface,
  read: Promise<T>,
): Promise<T> {
  try {
    return await read;
  } catch (error) {
    if (!(error instanceof LinkImportError)) throw error;
    logger.warn(
      `Link import by user ${userId} (${surface}) refused (${error.reason}, the ${error.of})`,
    );
    throw linkImportRefusal(error);
  }
}

/**
 * The prefilled form read with the overrides and saved. Its caller
 * discards the photo unless this saves.
 */
async function saveForm(
  deps: WardrobeDeps,
  userId: number,
  ownerId: number,
  isOwner: boolean,
  imported: LinkImport,
  {
    overrides,
    surface,
    madeBy,
    withGarment,
    requireProductLink,
  }: {
    overrides: LinkOverrides;
    surface: LinkSaveSurface;
    madeBy: WriteOrigin;
    withGarment: WithGarment | undefined;
    requireProductLink: boolean | undefined;
  },
): Promise<LinkSave> {
  const { logger } = deps;
  if (unreadWithoutName(imported, overrides)) {
    // A title-only read prefills nothing but the link, so saving would be a
    // bare field refusal: say what happened and what to send, and save nothing
    // (the page's photos were not fetched for it; a photoUrl's is discarded).
    logger.warn(
      `Link import by user ${userId} (${surface}) read only a title: nothing saved without a name`,
    );
    const message = t('linkImport.TITLE_ONLY_SEND_NAME');
    throw new HttpError(422, reasonLed('title-only', message), {
      validation: [{ path: 'body/name', message }],
    });
  }
  if (
    requireProductLink &&
    imported.kind === 'image' &&
    overrides.changes.sourceUrl == null
  ) {
    logger.warn(
      `Link import by user ${userId} (${surface}) was an image and no product link was given: nothing saved`,
    );
    throw new HttpError(400, t('linkImport.IMAGE_NEEDS_SOURCE_URL'));
  }
  const form = importedForm(imported, overrides.url);
  const photo = form.link.photo;
  const read = readNewGarment(
    prefilledBase(form.values, overrides),
    prefilledGsm(form.values),
    overrides.changes,
    { owner: isOwner },
    overrides.destination,
  );
  if (!read.ok) return { ok: false, errors: read.errors };
  const id = await saveImported(deps, ownerId, userId, read.fields, {
    photo,
    destination: overrides.destination,
    madeBy,
    withGarment,
  });
  if (id === undefined) {
    // Claimed or evicted between the import and the save (the same user's
    // tenth import meanwhile): nothing was written.
    throw new HttpError(409, t('linkImport.PHOTO_GONE'));
  }
  logger.info(
    `Garment ${id} added from a link by user ${userId} into wardrobe ${ownerId} (${overrides.destination}, ${surface}): ${imported.kind}${photo ? `, photo ${photo}` : ', no photo'}`,
  );
  return {
    ok: true,
    id,
    notices: [...form.link.warnings, ...form.link.notices],
    confidence: imported.kind === 'page' ? imported.product.confidence : null,
  };
}

/** A page read as `title-only` and the caller named no garment. */
function unreadWithoutName(
  imported: LinkImport,
  overrides: LinkOverrides,
): boolean {
  return (
    imported.kind === 'page' &&
    imported.product.confidence === 'title-only' &&
    !overrides.changes.name?.trim()
  );
}

/**
 * The imported garment saved in `ownerId`'s wardrobe, claiming its pending
 * photo when it has one; undefined when that photo was claimed or evicted
 * meanwhile (nothing was written).
 */
async function saveImported(
  deps: WardrobeDeps,
  ownerId: number,
  userId: number,
  fields: GarmentFields,
  {
    photo,
    destination,
    madeBy,
    withGarment,
  }: {
    photo: string | undefined;
    destination: EntryStatus;
    madeBy: WriteOrigin;
    withGarment: WithGarment | undefined;
  },
): Promise<number | undefined> {
  if (!photo) {
    return createGarment(
      deps,
      ownerId,
      fields,
      destination,
      madeBy,
      withGarment,
    );
  }
  const claimed = await createGarmentWithPendingPhoto(
    deps,
    ownerId,
    userId,
    fields,
    photo,
    destination,
    madeBy,
    withGarment,
  );
  return claimed?.id;
}

/**
 * The prefilled form the changes apply to: the replaced garment set, a new
 * category's presets filled where the page left them unset, as choosing it
 * on the form would (withChanges presets only for a new type), and the
 * page's regular price dropped when the caller replaces the price or
 * currency it belongs to (it could refuse the save as below the listed one).
 */
function prefilledBase(
  values: GarmentFormValues,
  { replacesGarmentId, changes }: LinkOverrides,
): GarmentFormValues {
  const category =
    changes.category === undefined
      ? values.category
      : normalizeCategory(changes.category);
  const repriced =
    changes.regularPrice === undefined &&
    (changes.listedPrice !== undefined || changes.currency !== undefined);
  return {
    ...values,
    prices: repriced ? { ...values.prices, regularPrice: '' } : values.prices,
    replaces:
      replacesGarmentId === undefined
        ? values.replaces
        : String(replacesGarmentId),
    properties:
      category === values.category
        ? values.properties
        : withPresets(values.properties, category),
  };
}

/** The prefill's weight in grams: the import shows a stated weight in gsm (productValues). */
function prefilledGsm({ properties }: GarmentFormValues): number | null {
  const { fabricWeight, fabricWeightUnit } = properties;
  return fabricWeight !== '' && fabricWeightUnit === 'gsm'
    ? Number(fabricWeight)
    : null;
}
