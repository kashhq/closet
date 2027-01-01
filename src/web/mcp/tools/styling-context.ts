import * as z from 'zod';
import { addDays, todayIn } from '../../../calendar-date';
import { selectScalars } from '../../../db/select-scalars';
import { brandKey, brandSpelling } from '../../../wardrobe/brands';
import { MEASUREMENTS } from '../../../wardrobe/measurements';
import { BUDGET_BANDS } from '../../../wardrobe/style';
import { capsuleOverviewSql } from '../../capsules/queries';
import { LOOK_PAGE_SIZE } from '../../inspiration/page-size';
import { listInspirations } from '../../inspiration/queries';
import { suggestedOutfitsColumns } from '../../outfits/proposals';
import {
  type BodyMeasurements,
  type BrandSize,
  brandSizeLookup,
  brandSizesSql,
  findMeasurements,
} from '../../sizes/queries';
import type { StyleProfileFields } from '../../../wardrobe/style';
import type { GarmentSummary } from '../../wardrobe/queries';
import { listSessions } from '../../wishlist/session-actions';
import { readInbox } from '../../wishlist/inbox';
import { lookingForSql } from '../../wishlist/queries';
import type { GrantedAccess } from '../../sharing/access';
import { actorOf, defineTool, type ToolContext, wardrobeFor } from '../tool';
import { capsulesOverviewOut } from './capsules';
import { ownerIdInput } from './common';
import { readWardrobe, wardrobeOut } from './garments';
import { lookSummaryOut } from './inspiration';
import { sessionOut } from './sessions';
import { sizesOut } from './sizes';
import { styleProfileColumns, styleProfileOut } from './style';
import {
  HISTORY_SHOWN,
  readAgentFeedback,
  suggestionsOut,
} from './suggestions';
import { forecastOut } from './weather';

/**
 * get_styling_context (#1450): the owner's styling context in one read, so
 * an agent starts a round from Closet and keeps no copy of its own. It
 * composes the reads of the tools it stands for (get_style_profile,
 * get_sizes, get_wardrobe, list_capsules with get_capsule's toBuy,
 * list_sessions, list_suggestions, get_suggestion_feedback,
 * list_inspiration, get_weather), never a query of its own, and answers
 * each part as that tool does. Scoped as they are: `ownerId` addresses the
 * closet and the capsules (VIEW or more, prices per role); the profile,
 * sizes, sessions, suggestions, feedback, looks and weather are always the
 * caller's own. The feedback is read, never acknowledged: only
 * finish_round moves the token's cursor. `lookingFor` (#1535) is the
 * addressed wardrobe's, beside its closet: what the owner has not found yet
 * and wants styled with. `missing` names what styling
 * needs and nobody filled in, for the agent to ask about.
 */

export const STYLING_SECTIONS = [
  'profile',
  'sizes',
  'closet',
  'capsules',
  'lookingFor',
  'sessions',
  'suggestions',
  'feedback',
  'inspiration',
  'weather',
  'missing',
] as const;
type Section = (typeof STYLING_SECTIONS)[number];

/** The forecast's days: this week, from today. */
const WEEK_DAYS = 7;

/** One empty field styling needs, phrased for the agent to ask the owner. */
interface MissingField {
  field: string;
  ask: string;
  /** The names it is about: measurements, brands. */
  names?: string[];
  /** The garments it is about, for update_garment. */
  count?: number;
  garmentIds?: number[];
}

const isEmpty = (list: readonly unknown[] | null) => !list || list.length === 0;

/** The profile's empty fields and an empty week (styleProfileOut's read). */
function missingInProfile(
  profile: StyleProfileFields | null,
  weekOccasions: number,
): MissingField[] {
  const missing: MissingField[] = [];
  if (isEmpty(profile?.styles ?? null))
    missing.push({
      field: 'profile.styles',
      ask: 'No styles set: which styles do you dress in?',
    });
  if (!profile?.budget)
    missing.push({
      field: 'profile.budget',
      ask: `Budget band unset: what do you usually spend on a piece (${BUDGET_BANDS.join(', ')})?`,
    });
  if (isEmpty(profile?.palette ?? null))
    missing.push({
      field: 'profile.palette',
      ask: 'No palette set: which colours do you like to wear?',
    });
  if (weekOccasions === 0)
    missing.push({
      field: 'profile.week',
      ask: 'No week template: what does your usual week hold (work days, workouts, evenings out)?',
    });
  return missing;
}

/** Unset measurements, and the closet's brands with no size noted. */
function missingInSizes(
  { lengths }: BodyMeasurements,
  brands: readonly BrandSize[],
  closet: readonly GarmentSummary[],
): MissingField[] {
  const missing: MissingField[] = [];
  const unset = MEASUREMENTS.filter((name) => lengths[name] === null);
  if (unset.length > 0)
    missing.push({
      field: 'sizes.measurements',
      ask: `No ${unset.join(', ')} measurement: what are they?`,
      names: unset,
    });
  const sizeOf = brandSizeLookup(brands);
  // One name per brand, as the closet first spells it (brandKey matches any case).
  const unsized = new Map<string, string>();
  for (const { brand } of closet) {
    if (!brand || sizeOf(brand)?.size) continue;
    const key = brandKey(brand);
    if (!unsized.has(key)) unsized.set(key, brandSpelling(brand));
  }
  if (unsized.size > 0) {
    const names = [...unsized.values()];
    missing.push({
      field: 'sizes.brands',
      ask: `No size noted for ${names.join(', ')}, brands in the closet: what size do you wear in each?`,
      names,
    });
  }
  return missing;
}

/** Closet garments without a field styling reads, by field. */
const GARMENT_GAPS = [
  {
    field: 'garments.photo',
    lacks: (garment: GarmentSummary) => garment.photo === null,
    ask: (n: number) =>
      `${n} garments without a photo: can you add one in the app?`,
  },
  {
    field: 'garments.size',
    lacks: (garment: GarmentSummary) => !garment.size,
    ask: (n: number) => `${n} garments without a size: what size is each?`,
  },
  {
    field: 'garments.materials',
    lacks: (garment: GarmentSummary) => isEmpty(garment.materials),
    ask: (n: number) =>
      `${n} garments without materials: what is each made of (or read the label in its photo)?`,
  },
  {
    field: 'garments.colors',
    lacks: (garment: GarmentSummary) => isEmpty(garment.colors),
    ask: (n: number) =>
      `${n} garments without colours: which colours is each (or read them from its photo)?`,
  },
] as const;

function missingInCloset(closet: readonly GarmentSummary[]): MissingField[] {
  return GARMENT_GAPS.flatMap(({ field, lacks, ask }) => {
    const garmentIds = closet.filter(lacks).map(({ id }) => id);
    return garmentIds.length === 0
      ? []
      : [
          {
            field,
            ask: ask(garmentIds.length),
            count: garmentIds.length,
            garmentIds,
          },
        ];
  });
}

export const stylingContextTools = [
  defineTool({
    name: 'get_styling_context',
    title: 'Get the styling context',
    description: `Everything a styling round starts from, in one read, each part as its own tool answers it: profile (get_style_profile), sizes (get_sizes), closet (get_wardrobe), capsules (as get_capsule), lookingFor (what the owner still looks for, to style with), sessions (your open ones, as list_sessions), suggestions (list_suggestions), feedback (get_suggestion_feedback since your last round: it marks nothing told, so pass its \`until\` to finish_round), inspiration (list_inspiration's first page) and weather (this week's, as get_weather; null when the weather is off). And \`missing\`: every empty field styling needs (profile fields, measurements, sizes for the closet's brands, garments without a photo, size, materials or colours), each with \`ask\`, a question for the owner (or finish_round's questions) instead of guessing. \`sections\` picks parts; all by default. \`ownerId\` reads a shared wardrobe's closet, capsules and lookingFor; the rest is your own. No photos: get_garment_photo, get_outfit_preview.`,
    input: z.object({
      ownerId: ownerIdInput,
      sections: z
        .array(z.enum(STYLING_SECTIONS))
        .min(1)
        .max(STYLING_SECTIONS.length)
        .optional()
        .describe('The parts to answer; omit for all of them.'),
    }),
    writes: false,
    async run({ ownerId, sections }, ctx) {
      const asked = [...new Set<Section>(sections ?? STYLING_SECTIONS)];
      const access = await wardrobeFor(ctx, ownerId, 'view');
      const reads = sharedReads(ctx, access, new Set(asked));
      // Every part starts at once; a read two parts share is sent once.
      const parts = await Promise.all(
        asked.map(
          async (section): Promise<[Section, unknown]> => [
            section,
            await PARTS[section](reads),
          ],
        ),
      );
      ctx.webLogger.debug(
        `Styling context read by user ${ctx.userId} (MCP, token ${ctx.tokenId}, wardrobe ${access.ownerId}): ${asked.join(', ')}`,
      );
      return {
        ...(ownerId !== undefined && { ownerId: access.ownerId }),
        ...Object.fromEntries(parts),
      };
    },
  }),
];

/**
 * The reads more than one part takes, each sent at most once and only when
 * a part asks: one statement of scalar subqueries (the profile and the
 * brand sizes always, they cost nothing beside the rest; the capsules and
 * the agent's outfits when asked), the measurements, the closet with its
 * wears.
 */
function sharedReads(
  ctx: ToolContext,
  access: GrantedAccess,
  asked: ReadonlySet<Section>,
) {
  return {
    ctx,
    access,
    scalars: once(() =>
      selectScalars(ctx.db, {
        ...styleProfileColumns(ctx.userId),
        brands: brandSizesSql(ctx.userId),
        capsules: asked.has('capsules')
          ? capsuleOverviewSql(access.ownerId, access.role)
          : undefined,
        lookingFor: asked.has('lookingFor') ? lookingForSql(access) : undefined,
        ...(asked.has('suggestions') &&
          suggestedOutfitsColumns(ctx.userId, undefined, HISTORY_SHOWN)),
      }),
    ),
    measurements: once(() => findMeasurements(ctx.db, ctx.userId)),
    closet: once(() => readWardrobe(ctx, access, 'closet')),
  };
}
type SharedReads = ReturnType<typeof sharedReads>;

function once<T>(read: () => Promise<T>): () => Promise<T> {
  let started: Promise<T> | undefined;
  return () => (started ??= read());
}

/** Each part as the tool it stands for answers it. */
const PARTS: Record<Section, (reads: SharedReads) => Promise<unknown>> = {
  profile: async ({ scalars }) => styleProfileOut(await scalars()),
  sizes: async ({ scalars, measurements }) =>
    sizesOut(await measurements(), (await scalars()).brands),
  closet: async ({ closet }) => wardrobeOut(await closet()),
  capsules: async ({ scalars, access }) =>
    capsulesOverviewOut((await scalars()).capsules!, access.role),
  lookingFor: async ({ scalars }) => (await scalars()).lookingFor!,
  // Open only: a past session is get_suggestion_feedback's and list_sessions'.
  sessions: async ({ ctx }) => {
    const page = await listSessions(ctx.db, actorOf(ctx), {
      state: 'open',
      before: null,
    });
    return page.sessions.map(sessionOut);
  },
  suggestions: async ({ ctx, scalars }) => {
    const [inbox, read] = await Promise.all([
      readInbox(ctx.db, {
        ownerId: ctx.userId,
        viewerId: ctx.userId,
        role: 'OWN',
      }),
      scalars(),
    ]);
    return suggestionsOut(
      inbox,
      { outfits: read.outfits!, olderOutfits: read.olderOutfits },
      undefined,
    );
  },
  feedback: ({ ctx }) =>
    readAgentFeedback(ctx, { all: false, sessionId: null }),
  inspiration: async ({ ctx }) => {
    const { looks, next } = await listInspirations(ctx.db, ctx.userId, {
      limit: LOOK_PAGE_SIZE,
    });
    return { looks: looks.map(lookSummaryOut), next };
  },
  weather: async ({ ctx }) => (await weekForecast(ctx)) ?? null,
  missing: async ({ scalars, measurements, closet }) => {
    const [read, lengths, { garments }] = await Promise.all([
      scalars(),
      measurements(),
      closet(),
    ]);
    const { profile, week } = styleProfileOut(read);
    return [
      ...missingInProfile(profile, week.rhythm.length),
      ...missingInSizes(lengths, read.brands, garments),
      ...missingInCloset(garments),
    ];
  },
};

/** This week's forecast for an all-day outfit, as get_weather answers it without dates; undefined with the weather off. */
function weekForecast(ctx: ToolContext) {
  if (!ctx.weather) return undefined;
  const now = new Date();
  const today = todayIn(ctx.timeZone, now);
  return forecastOut(ctx, ctx.weather, {
    now,
    today,
    first: today,
    last: addDays(today, WEEK_DAYS - 1),
    occasion: 'all-day',
  });
}
