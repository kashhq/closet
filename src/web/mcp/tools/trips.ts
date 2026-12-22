import { createHash } from 'node:crypto';
import { t } from '../../i18n';
import * as z from 'zod';
import { NORMAL_YEARS } from '../../../weather/normals';
import { todayIn } from '../../../calendar-date';
import { type Projection, project } from '../../api/resource';
import { HttpError } from '../../errors';
import { requireOutfit } from '../../outfits/outfit-actions';
import { OUTFIT_NAME_MAX } from '../../outfits/queries';
import { type TripForecast, tripForecast } from '../../trips/forecast';
import { listTrips, type TripFields, type TripSlot } from '../../trips/queries';
import {
  addTrip,
  addTripItem,
  pickIdeaForTrip,
  planTripOutfit,
  requireTripModel,
} from '../../trips/trip-actions';
import {
  Trip,
  TripListItem,
  tripListRecord,
  type TripListRecord,
  tripRecord,
  type TripRecord,
} from '../../trips/trip-resource';
import {
  readTripForm,
  TRIP_DESTINATION_MAX,
  TRIP_ITEM_MAX,
  TRIP_NAME_MAX,
} from '../../trips/validation';
import { actorOf, defineTool, originOf, type ToolContext } from '../tool';
import { isoDate, occasionInput, refusedForm, rowId } from './common';
import { outfitGarmentForAgent } from './outfits';
import { dayWeather, typicalDayWeather } from '../../weather/weather-resource';

/**
 * Trips (#10): the same model the trip page renders (tripModel: its days
 * and outfits, the derived packing list with its warnings, the extras) and
 * the same writers. The caller's own, like outfits: no ownerId.
 */

/**
 * The trip resources as an agent reads them (#711): the API's records
 * (trip-resource.ts), nulls kept, each level projected; no photo URLs (an
 * agent cannot fetch a signed /file URL), and `agent` the agent's bare
 * name, as every tool's.
 */
export const TRIP_LIST_ITEM_FOR_MCP = {
  id: 'keep',
  name: 'keep',
  destination: 'keep',
  notes: 'omit',
  located: 'keep',
  startsOn: 'keep',
  endsOn: 'keep',
  phase: 'keep',
  // Answered as `outfits` and `extras`, list_trips' names since #10.
  outfitCount: 'omit',
  extraCount: 'omit',
} as const satisfies Projection<TripListRecord>;

export const TRIP_FOR_MCP = {
  id: 'keep',
  name: 'keep',
  destination: 'keep',
  notes: 'keep',
  located: 'keep',
  startsOn: 'keep',
  endsOn: 'keep',
  phase: 'keep',
  days: 'own',
  anyDay: 'own',
  packing: 'own',
  extras: 'keep',
} as const satisfies Projection<TripRecord>;

type TripOutfitRecord = TripRecord['anyDay'][number];
type PackingRecord = TripRecord['packing'];
type PackingGroupRecord = PackingRecord['groups'][number];

export const TRIP_DAY_FOR_MCP = {
  day: 'keep',
  outfits: 'own',
} as const satisfies Projection<TripRecord['days'][number]>;

export const TRIP_OUTFIT_FOR_MCP = {
  // Answered as `tripOutfitId`, get_trip's name since #10.
  id: 'omit',
  outfitId: 'keep',
  name: 'keep',
  day: 'keep',
  occasion: 'keep',
  wornTodayEntryId: 'keep',
  agent: 'own',
  garments: 'own',
} as const satisfies Projection<TripOutfitRecord>;

export const PACKING_FOR_MCP = {
  garments: 'keep',
  packed: 'keep',
  pieces: 'keep',
  warned: 'keep',
  groups: 'own',
} as const satisfies Projection<PackingRecord>;

export const PACKING_GROUP_FOR_MCP = {
  role: 'keep',
  garments: 'own',
} as const satisfies Projection<PackingGroupRecord>;

export const PACKING_GARMENT_FOR_MCP = {
  id: 'keep',
  name: 'keep',
  thumbUrl: 'omit',
  category: 'keep',
  quantity: 'keep',
  outfits: 'keep',
  wears: 'keep',
  copiesNeeded: 'keep',
  pack: 'keep',
  packed: 'keep',
  warnings: 'keep',
} as const satisfies Projection<PackingGroupRecord['garments'][number]>;

// The nested levels' schemas, which project shapes their kept fields by.
const TRIP_DAY = Trip.properties.days.items;
const TRIP_OUTFIT = Trip.properties.anyDay.items;
const PACKING = Trip.properties.packing;
const PACKING_GROUP = PACKING.properties.groups.items;
const PACKING_GARMENT = PACKING_GROUP.properties.garments.items;

function tripOutfitForAgent(outfit: TripOutfitRecord) {
  return project(outfit, TRIP_OUTFIT, TRIP_OUTFIT_FOR_MCP, {
    tripOutfitId: outfit.id,
    agent: outfit.agent?.name ?? null,
    garments: outfit.garments.map(outfitGarmentForAgent),
  });
}

function packingForAgent(packing: PackingRecord) {
  return project(packing, PACKING, PACKING_FOR_MCP, {
    groups: packing.groups.map((group) =>
      project(group, PACKING_GROUP, PACKING_GROUP_FOR_MCP, {
        garments: group.garments.map((row) =>
          project(row, PACKING_GARMENT, PACKING_GARMENT_FOR_MCP, {}),
        ),
      }),
    ),
  });
}

/** get_trip's weather: none without weather on, else the forecast or why there is none. */
function weatherOut(forecast: TripForecast | null) {
  if (forecast === null) return undefined;
  if (forecast.kind !== 'forecast') return { status: forecast.kind };
  return {
    forecastUnavailable: forecast.unavailable,
    fetchedAt: forecast.fetchedAt?.toISOString() ?? null,
    days: forecast.days.map((day) => dayWeather(day.forecast, day.needs)),
    laterDays: forecast.later && {
      from: forecast.later.day,
      forecastArrives: forecast.later.from,
    },
    typicalDays: forecast.typical.map(typicalDayWeather),
  };
}

/** Extras one call may add: a packing list's handful, not an import. */
const MAX_EXTRAS_PER_CALL = 20;

interface NewTripInput {
  name: string;
  startsOn: string;
  endsOn: string;
  place?: string;
}

/**
 * A uuid derived from what makes a trip the same trip (its name and days,
 * never its place: "Lisbon" and "Lisbon, Portugal" are one trip), so a
 * retried plan_trip_outfit creates it once. addTrip's
 * `clientId` is unique per owner, which already scopes it to the caller,
 * whichever of their tokens retries; a token-scoped key would make two
 * tokens' identical calls two trips.
 */
function newTripClientId(trip: NewTripInput): string {
  const hex = createHash('sha256')
    .update(
      JSON.stringify([
        'plan_trip_outfit',
        trip.name,
        trip.startsOn,
        trip.endsOn,
      ]),
    )
    .digest('hex');
  // Version 5 and the RFC variant, as the client_id uuid column reads them.
  const variant = ((parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/**
 * plan_trip_outfit's newTrip, judged before anything is written: the trip
 * form's own rules (readTripForm: an end before the start, or a trip past
 * its longest), the outfit's day inside the new trip and a saved outfit
 * that is the caller's, so a refused outfit leaves no trip behind. What
 * only the writers can judge (a piece to buy, a garment gone) still
 * refuses after the trip exists; the retry finds the same trip.
 */
async function readNewTrip(
  ctx: ToolContext,
  input: NewTripInput,
  outfit: { outfitId: number | undefined; date: string | undefined },
): Promise<TripFields> {
  const form = readTripForm({
    name: input.name,
    destination: input.place,
    startsOn: input.startsOn,
    endsOn: input.endsOn,
  });
  if (!form.ok) throw refusedForm(form.errors);
  const { startsOn, endsOn } = form.fields;
  const { date } = outfit;
  // ISO dates compare as strings.
  if (date !== undefined && (date < startsOn || date > endsOn)) {
    throw new HttpError(400, t('trips.NOT_A_TRIP_DAY', { startsOn, endsOn }));
  }
  if (outfit.outfitId !== undefined) {
    await requireOutfit(ctx.db, actorOf(ctx), outfit.outfitId);
  }
  return form.fields;
}

/**
 * addTrip for a newTrip. The place is only the destination's text: an
 * agent holds no search result's coordinates, so the trip is unlocated and
 * the person's Find locates it. A retry answers the first trip, whatever
 * its place says; one the owner deleted since is refused, not made again.
 */
async function createTrip(
  ctx: ToolContext,
  input: NewTripInput,
  outfit: { outfitId: number | undefined; date: string | undefined },
): Promise<{ id: number; created: boolean }> {
  const fields = await readNewTrip(ctx, input, outfit);
  try {
    const { id, created } = await addTrip(
      { db: ctx.db, logger: ctx.webLogger },
      actorOf(ctx),
      {
        fields,
        place: null,
        today: todayIn(ctx.timeZone, new Date()),
        clientId: newTripClientId(input),
      },
    );
    return { id, created };
  } catch (err) {
    if (err instanceof HttpError && err.statusCode === 410) {
      throw new HttpError(409, t('refusal.trip.deletedByOwner'));
    }
    throw err;
  }
}

/**
 * plan_trip_outfit's one-of checks (optional fields, never a union: MCP
 * clients refuse one): a trip named one way, an outfit at most one way, and
 * something to do, and no outfit's day, occasion or name without an outfit.
 * Answers whether an outfit is given.
 */
function refuseUnlessPlan(input: {
  tripId: number | undefined;
  newTrip: NewTripInput | undefined;
  outfitId: number | undefined;
  garmentIds: number[] | undefined;
  extras: string[] | undefined;
  /** What only an outfit takes: its day, occasion and name. */
  slot: unknown[];
}): boolean {
  const { tripId, newTrip, outfitId, garmentIds, extras, slot } = input;
  if ((tripId === undefined) === (newTrip === undefined)) {
    throw new HttpError(400, t('refusal.trip.tripOrNewTrip'));
  }
  if (outfitId !== undefined && garmentIds !== undefined) {
    throw new HttpError(400, t('refusal.trip.outfitOrGarments'));
  }
  const hasOutfit = outfitId !== undefined || garmentIds !== undefined;
  if (!hasOutfit && slot.some((given) => given !== undefined)) {
    throw new HttpError(400, t('refusal.trip.slotWithoutOutfit'));
  }
  if (!newTrip && !hasOutfit && extras === undefined) {
    throw new HttpError(400, t('refusal.trip.nothingToDo'));
  }
  return hasOutfit;
}

/**
 * plan_trip_outfit's write: a saved outfit (planTripOutfit), or an idea's
 * garments made one (pickIdeaForTrip), on the trip; each refuses itself,
 * as the add page and the gallery's pick do.
 */
async function planOnTrip(
  ctx: ToolContext,
  input: {
    tripId: number;
    outfitId: number | undefined;
    garmentIds: number[] | undefined;
    name: string | undefined;
  } & TripSlot,
): Promise<{ outfitId: number; created: boolean; added: boolean }> {
  // The caller has judged that exactly one of outfitId and garmentIds is given.
  const { tripId, day, occasion } = input;
  const actor = actorOf(ctx);
  const deps = { db: ctx.db, logger: ctx.webLogger };
  if (input.garmentIds === undefined) {
    const outfitId = input.outfitId!;
    const added = await planTripOutfit(
      deps,
      actor,
      {
        tripId,
        outfitId,
        day,
        occasion,
      },
      originOf(ctx),
    );
    return { outfitId, created: false, added: added === 'added' };
  }
  const picked = await pickIdeaForTrip(deps, actor, {
    tripId,
    garmentIds: input.garmentIds,
    name: input.name,
    day,
    occasion,
    // An idea for the trip: a one-off, whoever picked it (#659).
    origin: 'idea',
    madeBy: originOf(ctx),
  });
  return {
    outfitId: picked.outfit.id,
    created: !picked.outfit.alreadySaved,
    added: picked.added === 'added',
  };
}

/** The extras added to the trip, each once (addTripItem: a label there already adds 0). */
async function addExtras(
  ctx: ToolContext,
  tripId: number,
  labels: readonly string[],
): Promise<number> {
  const deps = { db: ctx.db, logger: ctx.webLogger };
  let added = 0;
  for (const label of labels) {
    added += await addTripItem(deps, actorOf(ctx), tripId, label);
  }
  return added;
}

/** The outfit's part of the answer: nulls and false when the call planned none. */
function plannedAnswer(
  planned: Awaited<ReturnType<typeof planOnTrip>> | undefined,
  slot: { date: string | undefined; occasion: string | undefined },
) {
  if (!planned) {
    return {
      outfitId: null,
      outfitCreated: false,
      added: false,
      day: null,
      occasion: null,
    };
  }
  return {
    outfitId: planned.outfitId,
    outfitCreated: planned.created,
    added: planned.added,
    day: slot.date ?? null,
    occasion: slot.occasion ?? null,
  };
}

export const tripTools = [
  defineTool({
    name: 'list_trips',
    title: 'List my trips',
    description:
      'Your trips: upcoming and current first (soonest first), then past ones, each with its dates, destination, phase (upcoming, current, past) and how many outfits and extras it holds. get_trip has the outfits and the packing list.',
    input: z.object({}),
    writes: false,
    async run(_args, ctx) {
      const today = todayIn(ctx.timeZone, new Date());
      const trips = await listTrips(ctx.db, ctx.userId, today);
      return {
        today,
        trips: trips.map((trip) => {
          const record = tripListRecord(trip, today);
          return project(record, TripListItem, TRIP_LIST_ITEM_FOR_MCP, {
            outfits: record.outfitCount,
            extras: record.extraCount,
          });
        }),
      };
    },
  }),

  defineTool({
    name: 'get_trip',
    title: 'Get a trip',
    description: `One of your trips as its page shows it: the days with their outfits (each for a day and an occasion, or for any day), and the packing list, derived from those outfits: every garment grouped by role, how many outfits hold it, its wears on the trip (one per day it is worn, whatever the occasions, plus one per outfit without a day), the copies needed (with a wash limit k, ceil(wears / k) since nothing is washed on the trip; one for what is never washed), the copies to pack (up to the quantity owned), whether it is marked packed, and warnings: too-few (you own fewer than the trip needs), wash (before departure, fewer clean copies now than to pack), away (lent or at the repair shop), archived. A finished trip's list has no warnings. Then the extras (charger, toiletries...) packed or not. With weather on and the destination located in the app, the destination's forecast for the trip's days within the 16-day forecast (forecastUnavailable when Open-Meteo has none for the place yet: typicalDays still come), from when the later days' forecast arrives, and meanwhile those later days' typical weather (typicalDays, each marked typical: the average of the last ${NORMAL_YEARS} years' days around that date at the destination, never a forecast: highs and lows, the feels-like range, the share of days with rain, and what such a day asks of an all-day outfit).`,
    input: z.object({ tripId: rowId().describe('The trip, from list_trips.') }),
    writes: false,
    async run({ tripId }, ctx) {
      const today = todayIn(ctx.timeZone, new Date());
      const model = await requireTripModel(ctx.db, actorOf(ctx), tripId, today);
      const { trip } = model;
      const forecast = ctx.weather
        ? await tripForecast(
            { db: ctx.db, weather: ctx.weather },
            ctx.userId,
            trip,
            today,
          )
        : null;
      const record = tripRecord(model);
      return project(record, Trip, TRIP_FOR_MCP, {
        days: record.days.map((day) =>
          project(day, TRIP_DAY, TRIP_DAY_FOR_MCP, {
            outfits: day.outfits.map(tripOutfitForAgent),
          }),
        ),
        anyDay: record.anyDay.map(tripOutfitForAgent),
        packing: packingForAgent(record.packing),
        today,
        weather: weatherOut(forecast),
      });
    },
  }),

  defineTool({
    name: 'plan_trip_outfit',
    title: 'Plan a trip: create it, add outfits and packing extras',
    description:
      'WRITES: plans one of your trips: an existing one (tripId, from list_trips) or a new one (newTrip: name, startsOn, endsOn, optionally place, the destination as text: the owner locates it with Find on the trip page, which weather-matched ideas need; the same name and dates is the same trip, tripCreated false). Optionally an outfit on it, for one of its days (date) and an occasion: a saved outfit (outfitId, from list_outfits) or an idea from suggest_outfits (garmentIds: saved as an outfit named after its garments unless you give a name, or reused when you already have one of exactly these garments); not both. An incomplete outfit (toBuy in list_outfits) is refused until its pieces are bought. Optionally extras: packing items beyond garments (charger, umbrella). Give at least a newTrip, an outfit or extras. The packing list (get_trip) follows. Safe to retry: the same outfit on the same day is on the trip once and keeps its occasion, an extra already there is not added again.',
    input: z.object({
      tripId: rowId()
        .optional()
        .describe('An existing trip, from list_trips. Not with newTrip.'),
      newTrip: z
        .object({
          name: z.string().trim().min(1).max(TRIP_NAME_MAX),
          startsOn: isoDate(),
          endsOn: isoDate().describe('At most 60 days after startsOn.'),
          place: z.string().trim().min(1).max(TRIP_DESTINATION_MAX).optional(),
        })
        .optional()
        .describe('A trip to create. Not with tripId.'),
      outfitId: rowId().optional().describe('A saved outfit of yours.'),
      garmentIds: z
        .array(rowId())
        .min(1)
        .max(8)
        .optional()
        .describe("An idea's garmentIds, from suggest_outfits."),
      date: isoDate()
        .optional()
        .describe(
          'One of the trip days (YYYY-MM-DD) for the outfit. Omit for any day.',
        ),
      occasion: occasionInput.describe(
        'The part of the day the outfit is for. Omit when it does not matter.',
      ),
      name: z.string().trim().min(1).max(OUTFIT_NAME_MAX).optional(),
      extras: z
        .array(z.string().trim().min(1).max(TRIP_ITEM_MAX))
        .min(1)
        .max(MAX_EXTRAS_PER_CALL)
        .optional()
        .describe('Packing extras to add.'),
    }),
    writes: true,
    idempotent: true,
    async run(
      { tripId, newTrip, outfitId, garmentIds, date, occasion, name, extras },
      ctx,
    ) {
      const hasOutfit = refuseUnlessPlan({
        tripId,
        newTrip,
        outfitId,
        garmentIds,
        extras,
        slot: [date, occasion, name],
      });
      const made = newTrip
        ? await createTrip(ctx, newTrip, { outfitId, date })
        : undefined;
      const onTrip = made?.id ?? tripId!;
      // The outfit before the extras: a refused outfit leaves nothing else written.
      const planned = hasOutfit
        ? await planOnTrip(ctx, {
            tripId: onTrip,
            outfitId,
            garmentIds,
            name,
            day: date,
            occasion,
          })
        : undefined;
      const extrasAdded = await addExtras(ctx, onTrip, extras ?? []);
      return {
        tripId: onTrip,
        tripCreated: made?.created ?? false,
        ...(made?.created && {
          located: false,
          hint: t('trips.LOCATE_HINT'),
        }),
        extrasAdded,
        ...plannedAnswer(planned, { date, occasion }),
      };
    },
  }),
];
