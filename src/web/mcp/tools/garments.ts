import { t } from '../../i18n';
import { buffer } from 'node:stream/consumers';
import { AWAY_REASONS, QUANTITY_MAX } from '../../../wardrobe/availability';
import * as z from 'zod';
import {
  CONDITIONS,
  FORMALITIES,
  GARMENT_COLORS,
  MATERIALS,
  WARMTHS,
} from '../../../wardrobe/properties';
import { CARE_WASH, REPAIR_KINDS } from '../../../wardrobe/care';
import { todayIn } from '../../../calendar-date';
import { type Projection, project } from '../../api/resource';
import { HttpError } from '../../errors';
import {
  type GarmentDetail,
  type GarmentSummary,
  garmentSummaries,
  MISSING_DETAILS,
} from '../../wardrobe/queries';
import { gridCursorText } from '../../wardrobe/grid-cursor';
import { GRID_PAGE_SIZE } from '../../wardrobe/grid-page-size';
import {
  closetLookalikesSql,
  readClosetLookalikes,
} from '../../wardrobe/lookalikes';
import { readSameLink, sameLinkSql } from '../../wardrobe/same-link';
import { selectScalars } from '../../../db/select-scalars';
import { productUrlKey } from '../../../wardrobe/suggestions';
import { garmentContext } from '../../wardrobe/garment-context';
import {
  Garment,
  GarmentListItem,
  garmentListRecord,
  type GarmentListRecord,
  garmentRecord,
  type GarmentRecord,
} from '../../wardrobe/garment-resource';
import {
  BLANK_GARMENT_VALUES,
  CATEGORY_MAX,
  type GarmentFields,
  CARE_NOTE_MAX,
  NAME_MAX,
} from '../../wardrobe/garment-input';
import { type WearSummary, wearCountsByGarment } from '../../wears/queries';
import { wishlistItems } from '../../wishlist/queries';
import { putGarmentAway } from '../../wears/wear-actions';
import {
  actorOf,
  defineTool,
  ImageAnswer,
  originOf,
  type ToolContext,
  wardrobeFor,
} from '../tool';
import type { Actor, GrantedAccess } from '../../sharing/access';
import type { EntryStatus } from '../../../wardrobe/status';
import type { WithGarment } from '../../wardrobe/writes';
import {
  awayOut,
  centsPriceInput,
  fetchedLinkInput,
  isoDate,
  ownerIdInput,
  pageCursorInput,
  refusedForm,
  readPageCursor,
  rowId,
} from './common';
import {
  detailsChanges,
  GarmentDetailsInput,
  lookingForChanges,
  LookingForInput,
} from './garment-details';
import {
  checkSuggestionRoom,
  logSuggestedPick,
  markSuggestedPick,
} from '../../wishlist/suggestion-actions';
import {
  MAX_OPTIONS_PER_GROUP,
  PICK_NOTE_MAX,
} from '../../../wardrobe/suggestions';
import { defaultedSessionOut, sessionFor, sessionIdInput } from './sessions';
import {
  type AuthorizedGarment,
  type GarmentAddress,
  garmentIn,
  garmentPhotoIn,
  searchGarments,
  searchLookalikeGroups,
} from '../../wardrobe/garment-access';
import {
  addGarment,
  addGarmentCopies,
  addGarmentWithLinkPhoto,
  editGarment,
  garmentToMend,
  logRepair,
  replaceGarmentPhotoFromLink,
} from '../../wardrobe/garment-actions';
import { type NewRepair, readRepairForm } from '../../wardrobe/repairs';
import { searchFilters } from '../../wardrobe/garment-search';
import {
  readGarmentEdit,
  readNewGarment,
} from '../../wardrobe/garment-changes';
import {
  addGarmentFromLink,
  LinkOverrideInput,
  spendLinkImport,
} from './link-import';
import { readPiecesConflicts } from '../../style/constraints';
import { CONFLICTS_DESCRIPTION, conflictsByGarment } from './style';

/**
 * The garment resources as an agent reads them (#711): the API's records
 * (garment-resource.ts), nulls kept, never a mapping of the tools' own. No
 * photo URLs (an agent cannot fetch a signed /file URL: get_garment_photo
 * answers the picture); `agent` is the agent's bare name, as every tool's.
 */
/** What every garment resource says it is (garment-resource.ts's `identity`). */
const GARMENT_IDENTITY_FOR_MCP = {
  id: 'keep',
  name: 'keep',
  category: 'keep',
  role: 'keep',
  status: 'keep',
  brand: 'keep',
  colors: 'keep',
  size: 'keep',
  listedPrice: 'keep',
  currency: 'keep',
  pricePaid: 'keep',
  paidCurrency: 'keep',
  quantity: 'keep',
  condition: 'keep',
  photo: 'omit',
} as const;

export const GARMENT_SUMMARY_FOR_MCP = {
  ...GARMENT_IDENTITY_FOR_MCP,
  // get_garment's: a hit answers what it is.
  photoMissingSince: 'omit',
  type: 'keep',
  warmth: 'keep',
  formality: 'keep',
} as const satisfies Projection<GarmentListRecord>;

export const GARMENT_FOR_MCP = {
  ...GARMENT_IDENTITY_FOR_MCP,
  photoMissingSince: 'keep',
  notes: 'keep',
  acquiredOn: 'keep',
  replacesGarmentId: 'keep',
  lookingFor: 'keep',
  lookingForBudget: 'keep',
  sourceUrl: 'keep',
  regularPrice: 'keep',
  priceCheckedAt: 'keep',
  retailer: 'keep',
  styleCode: 'keep',
  colorName: 'keep',
  sizeFit: 'keep',
  rating: 'keep',
  reviewCount: 'keep',
  conditionNote: 'keep',
  properties: 'keep',
  careLabel: 'keep',
  repairs: 'keep',
  agent: 'own',
  capsules: 'keep',
  care: 'keep',
  // Sharing publicly is the person's to do, never an agent's (#959).
  publicShareUrl: 'omit',
} as const satisfies Projection<GarmentRecord>;

/** A search or capsule hit, as the tools answer it. */
export function summaryForAgent(
  garment: GarmentSummary,
  cutoutsEnabled: boolean,
) {
  return project(
    garmentListRecord(garment, cutoutsEnabled),
    GarmentListItem,
    GARMENT_SUMMARY_FOR_MCP,
    awayOut(garment),
  );
}

/**
 * A garment in full, as its page and GET /api/v1/garments/{id} read it
 * (garmentContext: one statement beside the garment, #172): the owner's
 * records (care, cost per wear, the repair log) only on their own closet
 * garment, never a grantee's.
 */
async function garmentForAgent(
  ctx: ToolContext,
  garment: GarmentDetail,
  access: Pick<GrantedAccess, 'ownerId' | 'isOwner' | 'role'>,
) {
  const context = await garmentContext(
    ctx.db,
    garment,
    { ...access, viewerId: ctx.userId },
    todayIn(ctx.timeZone, new Date()),
  );
  // No public link: GARMENT_FOR_MCP omits it.
  const record = garmentRecord(garment, context, ctx.cutouts.enabled, null);
  return project(record, Garment, GARMENT_FOR_MCP, {
    agent: record.agent?.name ?? null,
    hasPhoto: record.photo !== null,
    // The care label's notes, also answered here since get_garment began.
    washingDetails: record.careLabel.notes,
  });
}

/** update_garment's repair (#1501): the repair log's form, as the API's RepairInput. */
const RepairArgs = z.strictObject({
  kind: z.enum(REPAIR_KINDS),
  note: z.string().trim().min(1).max(CARE_NOTE_MAX).describe('What was done.'),
  on: isoDate()
    .optional()
    .describe('The day it was done, today or before (default today).'),
  cost: centsPriceInput()
    .optional()
    .describe('What it cost, in the household currency.'),
});

/**
 * update_garment's repair, judged before anything is written, as the page
 * and the API judge it: the owner's own garment, never a wishlist item
 * (garmentToMend), then the entry (readRepairForm: a day after today).
 * logRepair, the page's and the API's writer, judges the garment again
 * under the owner lock.
 */
async function repairToLog(
  ctx: ToolContext,
  actor: Actor,
  address: GarmentAddress,
  repair: z.output<typeof RepairArgs>,
): Promise<AuthorizedGarment & { entry: NewRepair }> {
  const mended = await garmentToMend(ctx.db, actor, address);
  const today = todayIn(ctx.timeZone, new Date());
  const form = readRepairForm(
    {
      kind: repair.kind,
      note: repair.note,
      day: repair.on ?? today,
      cost: repair.cost?.toFixed(2),
    },
    today,
  );
  if (!form.ok) throw refusedForm(form.errors);
  return { ...mended, entry: form.entry };
}

const SearchInput = z.object({
  ownerId: ownerIdInput,
  keyword: z
    .string()
    .max(NAME_MAX)
    .optional()
    .describe(
      'Words, each matching the name, brand, colour, type, category or notes (punctuation ignored: "jcrew" finds J.Crew); notes-only matches come last. A VIEW share is never searched by its notes.',
    ),
  category: z
    .string()
    .max(CATEGORY_MAX)
    .optional()
    .describe(
      'tops, bottoms, dresses, outerwear, footwear, accessories, bags, other, or a custom one.',
    ),
  type: z
    .string()
    .max(40)
    .optional()
    .describe('A type of `category` (needs it).'),
  color: z.enum(GARMENT_COLORS).optional(),
  size: z.string().max(40).optional(),
  warmth: z.union(WARMTHS.map((w) => z.literal(w))).optional(),
  formality: z.union(FORMALITIES.map((f) => z.literal(f))).optional(),
  material: z.enum(MATERIALS).optional(),
  wash: z
    .enum(CARE_WASH)
    .optional()
    .describe('Only garments whose care label says to wash them this way.'),
  capsuleId: rowId().optional().describe('Members of this capsule only.'),
  needsWash: z
    .boolean()
    .default(false)
    .describe(
      'Only garments with a copy that needs a wash (your own wardrobe or one shared with you to MANAGE).',
    ),
  needsAttention: z
    .boolean()
    .default(false)
    .describe('Only garments that need repair or replacing soon.'),
  needsTagging: z
    .boolean()
    .default(false)
    .describe(
      "Only closet garments still missing their type (where the category has types), warmth (where the role has one) or formality: the app's tagging queue. get_garment_photo shows each; update_garment tags it.",
    ),
  missing: z
    .array(z.enum(MISSING_DETAILS))
    .max(MISSING_DETAILS.length)
    .optional()
    .describe(
      'Only garments missing any of these: photo, size, materials, colors, brand, or care (no care instruction at all; shoes and bags have no care label). Fill what you can with update_garment; ask the owner the rest.',
    ),
  likelyDuplicates: z
    .boolean()
    .default(false)
    .describe(
      "Answers `groups` instead of a page: closet garments that look catalogued twice, by the app's own duplicate check (same category, type and colours, brands not differing; a blank brand matches any), each group listed together, every group at once (closet only, whatever includeArchived says; the other filters narrow which garments are judged). Merging one into another is propose_housekeeping's merge, each pair a garment and the one to keep.",
    ),
  includeArchived: z
    .boolean()
    .default(false)
    .describe(
      'Also garments no longer in the closet (archived). The wishlist is list_wishlist.',
    ),
  before: pageCursorInput,
});
/**
 * get_wardrobe's garment: what it is and, on the caller's own wardrobe,
 * how it is worn. No photo, no link; a grantee gets no wear data (the
 * owner's own records, as get_garment).
 */
function wardrobeGarmentOut(
  garment: GarmentSummary,
  wears?: Pick<WearSummary, 'worn' | 'lastWorn'>,
) {
  return {
    id: garment.id,
    name: garment.name,
    category: garment.category,
    type: garment.type,
    colors: garment.colors ?? [],
    materials: garment.materials ?? [],
    warmth: garment.warmth,
    formality: garment.formality,
    brand: garment.brand,
    condition: garment.condition,
    copies: garment.quantity,
    ...awayOut(garment),
    ...(wears && { wears: wears.worn, lastWorn: wears.lastWorn }),
  };
}

/**
 * get_wardrobe's read: the garments of `scope` (no page limit) and, on the
 * caller's own wardrobe, every garment's wears in one grouped read (none
 * for a grantee). get_styling_context reads its closet through it too.
 */
export async function readWardrobe(
  ctx: ToolContext,
  access: GrantedAccess,
  scope: 'closet' | 'owned',
) {
  const { garments } = await garmentSummaries(ctx.db, access, {
    scope,
    needsWash: false,
    attention: false,
  });
  const wears = access.isOwner
    ? await wearCountsByGarment(ctx.db, access.ownerId)
    : undefined;
  return { garments, wears };
}

/** get_wardrobe's answer from its read (readWardrobe). */
export function wardrobeOut({
  garments,
  wears,
}: Awaited<ReturnType<typeof readWardrobe>>) {
  return {
    total: garments.length,
    garments: garments.map((garment) =>
      wardrobeGarmentOut(
        garment,
        wears && (wears.get(garment.id) ?? { worn: 0, lastWorn: null }),
      ),
    ),
  };
}

/**
 * A new garment as add_garment_from_link and create_garment answer it, with
 * the garment form's two notices after the fact, as a tool call has no form
 * to show them on before saving: a closet save's duplicate check (#20), and
 * the other garments with its product link (same-link.ts). A suggestion has
 * no `sameLink`: suggest_garment's refusals cover repeats. One statement,
 * none when neither applies.
 */
async function savedGarmentOut(
  ctx: ToolContext,
  access: GrantedAccess,
  id: number,
) {
  const garment = await garmentIn(ctx.db, access, id);
  const inCloset = garment.status === 'closet';
  const fields = {
    category: garment.category,
    type: garment.type ?? '',
    colors: garment.colors ?? [],
    brand: garment.brand ?? '',
  };
  const linkKey =
    garment.suggestedAt === null && garment.sourceUrl
      ? productUrlKey(garment.sourceUrl)
      : undefined;
  const found = await selectScalars(ctx.db, {
    lookalikes: inCloset
      ? closetLookalikesSql(access.ownerId, fields)
      : undefined,
    sameLink: linkKey ? sameLinkSql(access.ownerId) : undefined,
  });
  const sameLink = linkKey
    ? readSameLink(linkKey, found.sameLink ?? [], {
        wishlist: true,
        exceptId: garment.id,
      })
    : [];
  return {
    garment: await garmentForAgent(ctx, garment, access),
    ...(inCloset && {
      lookalikes: readClosetLookalikes(fields, found.lookalikes ?? [], {
        exceptId: garment.id,
      }).map(({ id, name, category, quantity }) => ({
        id,
        name,
        category,
        quantity,
      })),
    }),
    ...(sameLink.length > 0 && { sameLink }),
  };
}

/** A suggestion's own inputs, checked present (placementOf). */
interface SuggestionPlacement {
  groupId: number;
  /** Omitted: the caller's only open session (sessionFor). */
  sessionId: number | undefined;
  sourceUrl: string;
  note: string | null;
  rank: number | null;
}

type Destination = 'closet' | 'wishlist' | 'suggestion';

/** create_garment's inputs that belong to some destinations only. */
const PLACED_INPUTS = {
  // A suggestion is always the caller's own.
  ownerId: ['closet', 'wishlist'],
  // Only a wishlist item replaces (an option names its need instead).
  replacesGarmentId: ['wishlist'],
  // Only a wishlist item is still looked for; an option is a real product.
  lookingFor: ['wishlist'],
  lookingForBudget: ['wishlist'],
  groupId: ['suggestion'],
  sessionId: ['suggestion'],
  note: ['suggestion'],
  rank: ['suggestion'],
} as const satisfies Record<string, readonly Destination[]>;

type PlacedInputs = {
  [K in keyof typeof PLACED_INPUTS]?: K extends 'note'
    ? string
    : K extends 'lookingFor'
      ? boolean
      : number;
};

/**
 * Where create_garment's garment lands: its entry status, and for a
 * suggestion the need, session and product link it needs. An input of
 * another destination (PLACED_INPUTS), or a suggestion's missing one, is
 * a 400 before anything is read.
 */
function placementOf(
  args: PlacedInputs & {
    destination: Destination;
    sourceUrl?: string | null;
  },
): { entry: EntryStatus; pick: SuggestionPlacement | undefined } {
  const { destination } = args;
  const misplaced = (
    Object.keys(PLACED_INPUTS) as (keyof typeof PLACED_INPUTS)[]
  ).filter(
    (key) =>
      args[key] !== undefined &&
      !(PLACED_INPUTS[key] as readonly Destination[]).includes(destination),
  );
  if (misplaced.length > 0) {
    throw new HttpError(
      400,
      t('refusal.createGarment.misplaced', {
        fields: misplaced.join(', '),
        destination,
      }),
    );
  }
  return destination === 'suggestion'
    ? { entry: 'wishlist', pick: suggestionPlacement(args) }
    : { entry: destination, pick: undefined };
}

/** A suggestion's need and product link, each required (a 400 naming the missing), and its session if named. */
function suggestionPlacement({
  groupId,
  sessionId,
  sourceUrl,
  note,
  rank,
}: PlacedInputs & { sourceUrl?: string | null }): SuggestionPlacement {
  if (groupId === undefined || !sourceUrl) {
    const missing = Object.entries({ groupId, sourceUrl })
      .filter(([, value]) => value === undefined || value === null)
      .map(([key]) => key);
    throw new HttpError(
      400,
      t('refusal.createGarment.suggestionNeeds', {
        fields: missing.join(', '),
      }),
    );
  }
  return {
    groupId,
    sessionId,
    sourceUrl,
    note: note ?? null,
    rank: rank ?? null,
  };
}

/**
 * A suggestion's placement with its session: the one named, else the
 * caller's only open one, `told` naming that default for the answer (none:
 * not a suggestion, nothing told).
 */
async function placedInSession(
  ctx: ToolContext,
  placement: SuggestionPlacement | undefined,
): Promise<{
  pick: (SuggestionPlacement & { sessionId: number }) | undefined;
  told: ReturnType<typeof defaultedSessionOut>;
}> {
  if (!placement) return { pick: undefined, told: undefined };
  const session = await sessionFor(ctx, placement.sessionId);
  return {
    pick: { ...placement, sessionId: session.id },
    told: defaultedSessionOut(session),
  };
}

/**
 * create_garment's save: addGarment, or with a photo link the budget spent
 * and addGarmentWithLinkPhoto (the photo claimed in the garment's own
 * transaction).
 */
async function saveCreatedGarment(
  ctx: ToolContext,
  actor: Actor,
  ownerId: number,
  {
    fields,
    photoUrl,
    note,
    withGarment,
  }: {
    fields: GarmentFields;
    photoUrl: string | undefined;
    note: Parameters<typeof addGarment>[4];
    withGarment: WithGarment | undefined;
  },
): Promise<number> {
  const deps = {
    db: ctx.db,
    photos: ctx.photos,
    logger: ctx.webLogger,
    cutouts: ctx.cutouts,
    fetcher: ctx.fetcher,
  };
  if (photoUrl === undefined) {
    return addGarment(
      deps,
      actor,
      ownerId,
      fields,
      note,
      originOf(ctx),
      withGarment,
    );
  }
  await spendLinkImport(ctx);
  return addGarmentWithLinkPhoto(
    deps,
    actor,
    ownerId,
    fields,
    photoUrl,
    note,
    originOf(ctx),
    withGarment,
  );
}

export const garmentTools = [
  defineTool({
    name: 'search_garments',
    title: 'Search garments',
    description: `Searches a wardrobe's closet like its grid (never the wishlist: list_wishlist): every filter optional, newest first, ${GRID_PAGE_SIZE} a page: pass the answer's \`next\` (a string, null on the last page) back as \`before\` for the next. Answers each garment's id, name, category, role, type, brand, colours, size, warmth, formality, quantity, condition, listed price and price paid with their currencies (never on a VIEW share) and status; get_garment has the rest. With likelyDuplicates, \`groups\` of those instead, unpaged.`,
    input: SearchInput,
    writes: false,
    async run(args, ctx) {
      if (args.likelyDuplicates) {
        const groups = await searchLookalikeGroups(
          ctx.db,
          actorOf(ctx),
          args.ownerId,
          searchFilters(args),
        );
        return {
          groups: groups.map((garments) => ({
            garments: garments.map((garment) =>
              summaryForAgent(garment, ctx.cutouts.enabled),
            ),
          })),
        };
      }
      const { total, garments, next } = await searchGarments(
        ctx.db,
        actorOf(ctx),
        {
          ownerId: args.ownerId,
          filters: searchFilters(args),
          before: readPageCursor(args.before),
          limit: GRID_PAGE_SIZE,
        },
      );
      return {
        total,
        garments: garments.map((garment) =>
          summaryForAgent(garment, ctx.cutouts.enabled),
        ),
        next: next === null ? null : gridCursorText(next),
      };
    },
  }),

  defineTool({
    name: 'get_wardrobe',
    title: 'Get the whole closet',
    description:
      "A wardrobe's whole closet in one compact answer, no paging (search_garments pages and filters): each garment's id, name, category, type, colours, materials, warmth, formality, brand, condition (good, needs_repair, replace_soon), copies, away (lent or repair, only while it is; your own wardrobe) and, on your own wardrobe, the days it was worn and when it was last worn (0 and null: never). Archived garments only with `includeArchived`; never the wishlist (list_wishlist). No photos: get_garment_photo. Read this before proposing anything to buy.",
    input: z.object({
      ownerId: ownerIdInput,
      includeArchived: z
        .boolean()
        .default(false)
        .describe('Also garments no longer in the closet (archived).'),
    }),
    writes: false,
    async run({ ownerId, includeArchived }, ctx) {
      const access = await wardrobeFor(ctx, ownerId, 'view');
      return wardrobeOut(
        await readWardrobe(ctx, access, includeArchived ? 'owned' : 'closet'),
      );
    },
  }),

  defineTool({
    name: 'get_garment',
    title: 'Get a garment',
    description: `One garment in full: its status (closet, archived, or wishlist: not bought yet) and fields, every property, its care label, product link, its prices (listed, regular, paid, each with its currency) and notes (never on a VIEW share), its retailer, style code, maker's colour name, size fit, rating and review count, what it replaces (a wishlist item), quantity and condition, the capsules it is in, and on your own wardrobe your wears and washes, what it cost (repairs included; null without a price paid in the household currency), its cost per wear and its repair log, and agent when an agent added it. No photo: get_garment_photo has it; photoMissingSince is set while nothing of the photo is stored.`,
    input: z.object({ id: rowId(), ownerId: ownerIdInput }),
    writes: false,
    async run({ id, ownerId }, ctx) {
      const access = await wardrobeFor(ctx, ownerId, 'view');
      const garment = await garmentIn(ctx.db, access, id);
      return garmentForAgent(ctx, garment, access);
    },
  }),

  defineTool({
    name: 'get_garment_photo',
    title: "Get a garment's photo",
    description:
      "A garment's photo as an image: its 400px thumbnail (the background removed when the app has done so), to see what it is and tag it (search_garments with needsTagging lists what needs tags, update_garment writes them). Your own garments and a wardrobe shared with you. A garment without a photo is refused.",
    input: z.object({ id: rowId(), ownerId: ownerIdInput }),
    writes: false,
    async run({ id, ownerId }, ctx) {
      const access = await wardrobeFor(ctx, ownerId, 'view');
      const { garment, photo } = await garmentPhotoIn(
        ctx.db,
        ctx.webLogger,
        access,
        id,
      );
      const thumb = await buffer(await ctx.photos.getVariant(photo, 'thumb'));
      return new ImageAnswer(
        { id: garment.id, name: garment.name, category: garment.category },
        thumb,
        'image/webp',
      );
    },
  }),

  defineTool({
    name: 'set_garment_away',
    title: 'Say where a garment is',
    description:
      "WRITES: records that one of your own garments is lent or at the repair shop, or (away: null) back in the closet. While away, outfit_ideas leaves it out and the reads mark it. Set-state: a call replaces the note, so give it again to keep it. Not for what is wrong with a garment (update_garment's condition). Refused for a wishlist item.",
    input: z.object({
      id: rowId(),
      away: z
        .enum(AWAY_REASONS)
        .nullable()
        .describe('lent, repair (at the repair shop) or null: back.'),
      note: z
        .string()
        .trim()
        .max(CARE_NOTE_MAX)
        .nullable()
        .optional()
        .describe('Who has it, or which shop: kept only while away.'),
    }),
    writes: true,
    idempotent: true,
    async run({ id, away, note }, ctx) {
      const kept = away && (note || null);
      await putGarmentAway(
        { db: ctx.db, logger: ctx.webLogger },
        actorOf(ctx),
        { id, ownerId: undefined, unseen: 'wardrobe' },
        away && { reason: away, note: kept },
      );
      return { id, away, note: kept };
    },
  }),

  defineTool({
    name: 'update_garment',
    title: 'Update a garment',
    description:
      "WRITES: changes a garment's details (create_garment's fields: prices with their currencies, properties, care label...) and its condition, with the garment form's rules: anything not given stays, null clears a field (never category), a blank text is refused. Record facts in their fields, never in notes. A refused value changes nothing. A property the garment's role does not have (a sleeve on shoes) is not kept and is named in `ignored`. `photoUrl` replaces the photo with the image at that link (rate limited with the link imports), fetched after the other changes are saved: a refused photo answers an error with those changes and the repair kept (a retry is safe). `repair` logs a repair or alteration (its cost counts in cost per wear), answered as repairId; the same entry again is the one logged, not a second. Judged before anything is written: refused on a share, MANAGE included (Forbidden), a wishlist item and a day after today. Needs your own wardrobe or a MANAGE share. Does not archive or delete.",
    input: z.object({
      id: rowId(),
      ownerId: ownerIdInput,
      ...GarmentDetailsInput,
      condition: z
        .enum(CONDITIONS)
        .optional()
        .describe('good, needs_repair or replace_soon.'),
      conditionNote: z
        .string()
        .max(CARE_NOTE_MAX)
        .nullable()
        .optional()
        .describe(
          'What is wrong: kept only while the condition is needs_repair or replace_soon. Absent keeps the stored note; null clears it.',
        ),
      ...LookingForInput,
      photoUrl: fetchedLinkInput()
        .optional()
        .describe(
          'A link to an image (not a page) to replace the photo with, e.g. the product photo of what the owner has.',
        ),
      repair: RepairArgs.optional().describe(
        "A repair or alteration to log (the owner's own garment only).",
      ),
    }),
    writes: true,
    // A repair is logged once: a retry answers the entry already there
    // (addRepair's `once`).
    idempotent: true,
    openWorld: true,
    async run(
      {
        id,
        ownerId,
        photoUrl,
        condition,
        conditionNote,
        lookingFor,
        lookingForBudget,
        repair,
        ...details
      },
      ctx,
    ) {
      const actor = actorOf(ctx);
      const address = { id, ownerId, unseen: 'wardrobe' } as const;
      const deps = { db: ctx.db, logger: ctx.webLogger };
      const mend = repair && (await repairToLog(ctx, actor, address, repair));
      const edits = Object.values({
        photoUrl,
        condition,
        conditionNote,
        lookingFor,
        lookingForBudget,
        ...details,
      }).some((given) => given !== undefined);
      if (mend && !edits) {
        // A repair alone: nothing of the garment's own changes, so the
        // garment read to judge it is the answer's, its context (the
        // cost with the new repair) read after the entry.
        const repairId = await logRepair(deps, actor, address, mend.entry, {
          once: true,
        });
        return {
          garment: await garmentForAgent(ctx, mend.garment, mend.access),
          ignored: [],
          repairId,
        };
      }
      const { access, garment, edit } = await editGarment(
        deps,
        actor,
        address,
        (stored) => {
          const read = readGarmentEdit(
            stored.garment,
            {
              ...detailsChanges(details),
              condition,
              conditionNote,
              ...lookingForChanges({ lookingFor, lookingForBudget }),
            },
            { owner: stored.access.isOwner },
          );
          if (!read.ok) throw refusedForm(read.errors);
          return read;
        },
      );
      const { fields, ignored } = edit;
      // Before the photo, so a refused photo keeps the entry as it keeps
      // the fields; the retry finds it (`once`) rather than logging another.
      const logged = mend && {
        repairId: await logRepair(deps, actor, address, mend.entry, {
          once: true,
        }),
      };
      if (photoUrl === undefined && fields.listedPrice === undefined) {
        // Every written value is stored as given, so the answer is the
        // garment read before with them, not a second read (#372); a new
        // listed price is read back for its check time, stamped by the
        // database.
        const saved: GarmentDetail = { ...garment, ...fields };
        return {
          garment: await garmentForAgent(ctx, saved, access),
          ignored,
          ...logged,
        };
      }
      if (photoUrl === undefined) {
        const saved = await garmentIn(ctx.db, access, id);
        return {
          garment: await garmentForAgent(ctx, saved, access),
          ignored,
          ...logged,
        };
      }
      // After the fields (a refused one fetches nothing), and the budget
      // only once editGarment has authorized the garment. The answer is
      // read again below: the fields' stamps (the listing's check time)
      // are the database's.
      await spendLinkImport(ctx);
      await replaceGarmentPhotoFromLink(
        {
          db: ctx.db,
          photos: ctx.photos,
          logger: ctx.webLogger,
          cutouts: ctx.cutouts,
          fetcher: ctx.fetcher,
        },
        actor,
        address,
        photoUrl,
      );
      // Read again: the answer's photoMissingSince is the new photo's.
      const saved = await garmentIn(ctx.db, access, id);
      return {
        garment: await garmentForAgent(ctx, saved, access),
        ignored,
        ...logged,
      };
    },
  }),

  defineTool({
    name: 'add_garment_copy',
    title: 'Add copies of a garment',
    description: `WRITES: counts more identical copies of a closet garment (its quantity: three of the same white tee are one garment with 3 copies) instead of adding a new garment. The garment's photo, wears, washes and repairs stay as they are; new copies start clean. At most ${QUANTITY_MAX} copies a garment. Needs your own wardrobe or a MANAGE share. Not for a wishlist item (not bought yet) or an archived garment.`,
    input: z.object({
      id: rowId(),
      ownerId: ownerIdInput,
      copies: z
        .number()
        .int()
        .min(1)
        .max(QUANTITY_MAX - 1)
        .default(1)
        .describe('How many more (default 1).'),
    }),
    writes: true,
    idempotent: false,
    async run(args, ctx) {
      const { access } = await addGarmentCopies(
        { db: ctx.db, logger: ctx.webLogger },
        actorOf(ctx),
        { id: args.id, ownerId: args.ownerId, unseen: 'wardrobe' },
        args.copies,
      );
      const saved = await garmentIn(ctx.db, access, args.id);
      return {
        garment: await garmentForAgent(ctx, saved, access),
      };
    },
  }),

  defineTool({
    name: 'list_wishlist',
    title: 'List the wishlist',
    description:
      "A wardrobe's wishlist: what its owner is thinking of buying, newest first, each with its brand, category, listed price and currency (never on a VIEW share), product link, the closet garment it would replace, and lookingFor (with lookingForBudget, and openNeedId when options are being collected for it) when it is a kind of piece the owner has not found yet, not a product. None of it is in the closet (search_garments never lists it).",
    input: z.object({ ownerId: ownerIdInput }),
    writes: false,
    async run({ ownerId }, ctx) {
      const access = await wardrobeFor(ctx, ownerId, 'view');
      const items = await wishlistItems(ctx.db, access);
      return {
        items: items.map((item) => ({
          id: item.id,
          name: item.name,
          brand: item.brand,
          category: item.category,
          listedPrice: item.listedPrice,
          currency: item.currency,
          lookingFor: item.lookingFor,
          lookingForBudget: item.lookingForBudget,
          openNeedId: item.openNeedId ?? undefined,
          sourceUrl: item.sourceUrl,
          replaces: item.replaces && {
            id: item.replaces.id,
            name: item.replaces.name,
            status: item.replaces.status,
          },
        })),
      };
    },
  }),

  defineTool({
    name: 'add_garment_from_link',
    title: 'Add a garment from a product link',
    description:
      "WRITES: fetches a product page (or an image link), extracts its details and first photo as the app's link import does, and saves it. Lands on the wishlist unless `destination` is `closet`, only for something already owned. Give `category` when the page is unclear; any update_garment detail overrides the extraction, `sourceUrl` the link kept, `photoUrl` the photo. Saved to the closet, `lookalikes` are closet garments that look alike: ask the owner (they merge in the app). `sameLink` names garments with this product link: ask the owner. A wishlist one they bought: propose_housekeeping `bought` (after a closet save it duplicates: ask which to keep). `confidence`, what the page gave: `product`, `page` or `title-only` (only the link: give the rest, or another retailer's link). Needs your own wardrobe or a MANAGE share. Rate limited: 10 imports a minute. A refused fetch names its reason first: `blocked-by-site` (it will again: create_garment, or another retailer). A need's suggestion is suggest_garment's.",
    input: z.object({
      url: fetchedLinkInput(),
      ownerId: ownerIdInput,
      destination: z
        .enum(['wishlist', 'closet'])
        .default('wishlist')
        .describe('wishlist (considering it; the default) or closet (owned).'),
      replacesGarmentId: rowId()
        .optional()
        .describe(
          "A wishlist item's closet garment it would replace (search_garments with needsAttention finds the worn-out ones).",
        ),
      ...GarmentDetailsInput,
      ...LinkOverrideInput,
    }),
    writes: true,
    idempotent: false,
    openWorld: true,
    async run(args, ctx) {
      const {
        url,
        ownerId,
        destination,
        replacesGarmentId,
        sourceUrl,
        photoUrl,
        ...details
      } = args;
      // The wardrobe before the rate limit, so a refused call spends none of
      // it; addGarmentFromLink saves into the wardrobe authorized here.
      const access = await wardrobeFor(ctx, ownerId, 'manage');
      await spendLinkImport(ctx);
      const saved = await addGarmentFromLink(ctx, access, {
        url,
        destination,
        replacesGarmentId,
        changes: { ...detailsChanges(details), sourceUrl },
        photoUrl,
      });
      return {
        ...(await savedGarmentOut(ctx, access, saved.id)),
        notices: saved.notices,
        confidence: saved.confidence,
      };
    },
  }),

  defineTool({
    name: 'create_garment',
    title: 'Create a garment from its details',
    description: `WRITES: saves a garment from the details you give, without fetching a page: for something with no page, or a shop that answers \`blocked-by-site\`. \`destination\` is required: \`closet\` for what the owner owns, \`wishlist\` for what they consider buying, \`suggestion\` for one of your options for a need, with \`groupId\`, \`sessionId\`, \`note\` and \`rank\` as suggest_garment takes them, the product link in \`sourceUrl\` (required) and suggest_garment's refusals. Facts go in their fields, never notes. \`photoUrl\` is an image link (prefer a product-only shot), fetched before the save, rate limited with the link imports: a refused photo saves nothing. \`lookalikes\` (closet saves) and \`sameLink\` as add_garment_from_link's. Closet and wishlist need your own wardrobe or a MANAGE share (ownerId); a suggestion is always on your own wishlist and answers ${CONFLICTS_DESCRIPTION}. Does not buy, archive or delete.`,
    input: z.object({
      ...GarmentDetailsInput,
      category: GarmentDetailsInput.category.unwrap(),
      ownerId: ownerIdInput,
      destination: z
        .enum(['closet', 'wishlist', 'suggestion'])
        .describe(
          'closet (owned), wishlist (considering it) or suggestion (your option for a need).',
        ),
      replacesGarmentId: rowId()
        .optional()
        .describe(
          "A wishlist item's closet garment it would replace: `destination` wishlist only.",
        ),
      ...LookingForInput,
      photoUrl: fetchedLinkInput()
        .optional()
        .describe(
          'A link to an image (not a page) to keep as the photo: prefer a product-only one (flat-lay, ghost mannequin).',
        ),
      groupId: rowId()
        .optional()
        .describe('The need, from create_option_group: `suggestion` only.'),
      sessionId: sessionIdInput().describe(
        "The need's styling session: `suggestion` only; omit it while exactly one session is open.",
      ),
      note: z
        .string()
        .trim()
        .min(1)
        .max(PICK_NOTE_MAX)
        .optional()
        .describe(
          `Why this option, in at most ${PICK_NOTE_MAX} characters (fit and sizing, price against the budget, what it pairs with): \`suggestion\` only.`,
        ),
      rank: z
        .number()
        .int()
        .min(1)
        .max(MAX_OPTIONS_PER_GROUP)
        .optional()
        .describe(
          'Your place for it among the need’s options, 1 your pick: `suggestion` only.',
        ),
    }),
    writes: true,
    idempotent: false,
    openWorld: true,
    async run(args, ctx) {
      const {
        ownerId,
        destination,
        replacesGarmentId,
        lookingFor,
        lookingForBudget,
        photoUrl,
        groupId,
        sessionId,
        note,
        rank,
        ...details
      } = args;
      const { entry, pick: placement } = placementOf({
        destination,
        ownerId,
        replacesGarmentId,
        // false anywhere is what it is already.
        lookingFor: lookingFor || undefined,
        lookingForBudget: lookingForBudget ?? undefined,
        groupId,
        sessionId,
        note,
        rank,
        sourceUrl: details.sourceUrl,
      });
      const actor = actorOf(ctx);
      const { pick, told } = await placedInSession(ctx, placement);
      // The wardrobe (and a suggestion's room) before the budget and the
      // fetch, so a refused call spends neither. A suggestion is always on
      // the caller's own wishlist.
      const access = await wardrobeFor(
        ctx,
        pick ? undefined : ownerId,
        'manage',
      );
      if (pick) {
        await checkSuggestionRoom(
          ctx.db,
          actor,
          pick.groupId,
          pick.sourceUrl,
          pick.sessionId,
        );
      }
      const read = readNewGarment(
        {
          ...BLANK_GARMENT_VALUES,
          replaces:
            replacesGarmentId === undefined ? '' : String(replacesGarmentId),
        },
        null,
        {
          ...detailsChanges(details),
          ...lookingForChanges({ lookingFor, lookingForBudget }),
        },
        { owner: access.isOwner },
        entry,
      );
      if (!read.ok) throw refusedForm(read.errors);
      const provenance = pick && {
        tokenId: ctx.tokenId,
        groupId: pick.groupId,
        note: pick.note,
        rank: pick.rank,
      };
      const id = await saveCreatedGarment(ctx, actor, access.ownerId, {
        fields: read.fields,
        photoUrl,
        note: {
          destination: entry,
          ...(replacesGarmentId !== undefined && { replacesGarmentId }),
        },
        // A suggestion is marked in the garment's transaction, judged again
        // under the owner lock (suggest_garment's order): a need decided or
        // filled meanwhile rolls the garment back.
        withGarment:
          pick &&
          provenance &&
          ((tx, garmentId) =>
            markSuggestedPick(
              tx,
              actor,
              garmentId,
              provenance,
              pick.sourceUrl,
              pick.sessionId,
            )),
      });
      if (!provenance) return savedGarmentOut(ctx, access, id);
      logSuggestedPick({ logger: ctx.webLogger }, actor, id, provenance);
      // An option is warned of the profile's constraints, as suggest_garment's (#1385).
      const conflicts = conflictsByGarment(
        await readPiecesConflicts(ctx.db, ctx.userId, [id]),
      );
      return {
        ...(await savedGarmentOut(ctx, access, id)),
        conflicts: conflicts(id),
        ...told,
      };
    },
  }),
];
