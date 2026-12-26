import { HttpError } from '../../errors';
import { t } from '../../i18n';
import { SOURCE_URL_MAX } from '../../wardrobe/garment-input';
import {
  type LinkOverrides,
  type LinkSaved,
  type LinkSaveOptions,
  fetchGarmentLink,
  saveFetchedLink,
} from '../../wardrobe/link-import/save';
import type { FetchedLink } from '../../wardrobe/link-import/import';
import type { WardrobeAccess } from '../../sharing/access';
import { originOf, type ToolContext } from '../tool';
import { fetchedLinkInput, refusedForm } from './common';

/**
 * add_garment_from_link's and suggest_garment's overrides of the link
 * import's product link and photo (#1440; LinkOverrides).
 */
export const LinkOverrideInput = {
  sourceUrl: fetchedLinkInput()
    .max(SOURCE_URL_MAX)
    .optional()
    .describe(
      'The product link to keep instead of `url` (an absolute http(s) URL, never blank): e.g. `url` is an image link and this the product page.',
    ),
  photoUrl: fetchedLinkInput()
    .optional()
    .describe(
      "A link to an image (not a page) to keep as the photo instead of the page's first.",
    ),
};

/**
 * A call whose client disconnected while it waited for the link-import
 * window (#1490): nothing more is fetched or written, and suggest_garment's
 * `options` end the call on it rather than try the next. 499, nginx's
 * "client closed request": nobody reads the answer, the log line names it.
 */
export class CallAbandoned extends HttpError {
  constructor() {
    super(499, t('refusal.rateLimit.abandoned'), {
      logDetail: 'client disconnected during the link-import wait',
    });
  }
}

/**
 * One fetch spent from the tools' link-import budget (MCP_LINK_IMPORT_LIMIT,
 * routes.ts), a spent window waited out once inside the call (#1490), else
 * the 429 with the seconds until the window ends, or CallAbandoned when
 * the client went during the wait: after the call is authorized (a
 * refused call spends none), before anything is fetched, and never inside
 * a transaction (the wait would hold its connection and lock).
 * suggest_garment's `options` read the 429 as its items' `rate_limited`.
 */
export async function spendLinkImport(ctx: ToolContext): Promise<void> {
  const turn = await ctx.allowLinkImport();
  if (turn.allowed) return;
  if ('abandoned' in turn) throw new CallAbandoned();
  throw new HttpError(429, t('refusal.rateLimit.linkImport'), {
    retryAfterSeconds: turn.retryAfterSeconds,
  });
}

/** What the link import's two halves take of the tool's services. */
const importDeps = (ctx: ToolContext) => ({
  db: ctx.db,
  photos: ctx.photos,
  logger: ctx.webLogger,
  cutouts: ctx.cutouts,
  fetcher: ctx.fetcher,
});

/**
 * add_garment_from_link and suggest_garment's save: the link import and
 * the garment form's save in one step (the halves of saveGarmentFromLink,
 * which the API's link import calls), a refused form as the tool's 400.
 * Lands where the caller says (add_garment_from_link defaults to the
 * wishlist, #18).
 */
export async function addGarmentFromLink(
  ctx: ToolContext,
  access: Pick<WardrobeAccess, 'ownerId' | 'isOwner'>,
  overrides: LinkOverrides,
  options: LinkSaveOptions = {},
): Promise<SavedFromLink> {
  const fetched = await fetchGarmentFromLink(ctx, overrides);
  return saveFetchedGarment(ctx, access, fetched, overrides, options);
}

export type SavedFromLink = Pick<LinkSaved, 'id' | 'notices' | 'confidence'>;

/** addGarmentFromLink's fetch, spent for by the caller (spendLinkImport); nothing is stored. */
export function fetchGarmentFromLink(
  ctx: ToolContext,
  overrides: LinkOverrides,
): Promise<FetchedLink> {
  return fetchGarmentLink(importDeps(ctx), ctx.userId, overrides, 'MCP');
}

/**
 * addGarmentFromLink's save of what fetchGarmentFromLink fetched.
 * suggest_garment (#337) writes the suggestion's provenance in the
 * garment's transaction (`withGarment`: markSuggestion, whose refusal rolls
 * the garment back).
 */
export async function saveFetchedGarment(
  ctx: ToolContext,
  access: Pick<WardrobeAccess, 'ownerId' | 'isOwner'>,
  fetched: FetchedLink,
  overrides: LinkOverrides,
  options: LinkSaveOptions = {},
): Promise<SavedFromLink> {
  const saved = await saveFetchedLink(
    importDeps(ctx),
    ctx.userId,
    access,
    fetched,
    overrides,
    'MCP',
    originOf(ctx),
    options,
  );
  if (!saved.ok) throw refusedForm(saved.errors);
  return {
    id: saved.id,
    notices: saved.notices,
    confidence: saved.confidence,
  };
}
