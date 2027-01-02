import type { FastifyPluginCallbackTypebox } from '@fastify/type-provider-typebox';
import { type Static, Type } from '@sinclair/typebox';
import { todayIn } from '../../calendar-date';
import { apiResponses } from '../api/contract';
import type { ApiOptions } from '../api/plugin';
import { refusedBody } from '../api/refused-body';
import {
  ListCursor,
  ListLimit,
  ListOf,
  offsetCursor,
  readOffsetCursor,
} from '../api/resource';
import { outfitOrGarments } from '../outfits/outfit-resource';
import { RowId } from '../schemas';
import { enforceLimit, withinLimit } from '../security/rate-limit';
import { type Actor, actorOf } from '../sharing/access';
import { API_PREFIX } from '../surface';
import { keptDestination, pickedPlace } from '../weather/place-input';
import {
  KeptDestination,
  PlaceInput,
  weatherOnly,
} from '../weather/weather-resource';
import { tripForecast } from './forecast';
import { listTrips } from './queries';
import {
  addTrip,
  addTripItem,
  copyTripExtras,
  editTrip,
  locateTrip,
  newTripPlace,
  pickIdeaForTrip,
  planTripOutfit,
  removeTrip,
  removeTripExtra,
  requireTripModel,
  requireTrip,
  rescheduleTripOutfit,
  takeOffTrip,
  tickTripGarment,
  tickTripItem,
  wearTripOutfit,
} from './trip-actions';
import {
  GarmentPacked,
  ItemPacked,
  NewTrip,
  NewTripItem,
  PackedInput,
  POINTER_OF_TRIP_FIELD,
  Trip,
  TripCreated,
  TripInput,
  TripItemAdded,
  TripItemsCopied,
  TripItemsCopy,
  TripListItem,
  TripOutfitAddedResource,
  TripOutfitChange,
  TripOutfitInput,
  TripOutfitMovedResource,
  TripOutfitRemoved,
  TripOutfitWorn,
  TripUpdated,
  TripWeather,
  toTripListItem,
  toTripResource,
  toTripWeather,
} from './trip-resource';
import {
  readTripForm,
  TripItemParams,
  TripOutfitParams,
  TripParams,
} from './validation';
import { BY_PERSON } from '../write-origin';

/** A page of GET /trips unless asked: more trips than most households keep. */
const TRIP_PAGE_SIZE = 50;

const TripListQuery = Type.Object({
  cursor: Type.Optional(ListCursor),
  limit: ListLimit(TRIP_PAGE_SIZE),
});

const TripList = ListOf(TripListItem, {
  title: 'TripList',
  description:
    'A page of your trips: those not over yet first, soonest first, then the past ones, latest first',
});

const TripPackingParams = Type.Object({ id: RowId, garmentId: RowId });

const TRIP_PATH = '/trips/:id';
const TRIP_OUTFIT_PATH = `${TRIP_PATH}/outfits/:tripOutfitId`;
const TRIP_ITEM_PATH = `${TRIP_PATH}/items/:itemId`;

const deleted = { 204: Type.Null({ description: 'Deleted' }) };

/**
 * Trips and packing on /api/v1 (#194a; plan section 6), registered by
 * apiPlugin, each calling what its page twin calls (operations.ts names the
 * twin): trip-actions.ts for one trip and a new one (addTrip), listTrips
 * for the list. The actions log every write; these routes log nothing. Trips are private (src/web/trips/AGENTS.md): only the
 * token's user's own are reached, there is no `?ownerId=`, and another's
 * trip, trip outfit or extra is the 404 of an unknown id. The ticks are
 * set-state per garment and per extra, so a queued retry is a no-op.
 */
export const tripApiRoutes: FastifyPluginCallbackTypebox<ApiOptions> = (
  app,
  { db, config, logger, weather, weatherLimits },
  done,
) => {
  const today = () => todayIn(config.timeZone, new Date());
  // What every trip write takes; each logs its own outcome (trip-actions.ts).
  const deps = { db, logger };

  /**
   * plan_trip_outfit's two paths, as the MCP tool takes them: a saved
   * outfit (planTripOutfit) or an idea's garments made one
   * (pickIdeaForTrip), each refusing itself.
   */
  async function planOnTrip(
    actor: Actor,
    tripId: number,
    input: Static<typeof TripOutfitInput>,
  ): Promise<Static<typeof TripOutfitAddedResource>> {
    const { outfitId, garmentIds, day, occasion } = input;
    const slot = { tripId, day, occasion };
    if (garmentIds === undefined) {
      if (outfitId === undefined) throw outfitOrGarments();
      const outcome = await planTripOutfit(
        deps,
        actor,
        { ...slot, outfitId },
        BY_PERSON,
      );
      return { outfitId, outfitCreated: false, added: outcome === 'added' };
    }
    if (outfitId !== undefined) throw outfitOrGarments();
    const picked = await pickIdeaForTrip(deps, actor, {
      ...slot,
      garmentIds,
      name: input.name?.trim() || undefined,
      origin: 'idea',
      madeBy: BY_PERSON,
    });
    return {
      outfitId: picked.outfit.id,
      outfitCreated: !picked.outfit.alreadySaved,
      added: picked.added === 'added',
    };
  }

  app.get(
    '/trips',
    {
      schema: {
        operationId: 'listTrips',
        tags: ['trips'],
        summary: 'Your trips, upcoming first',
        description:
          'Each with its dates, destination, phase and how many outfits and extras it holds. The order moves with the day (a trip ending yesterday is past), so read the list from its first page.',
        querystring: TripListQuery,
        response: apiResponses({ 200: TripList }),
      },
    },
    async (request) => {
      const { cursor, limit = TRIP_PAGE_SIZE } = request.query;
      const offset = cursor === undefined ? 0 : readOffsetCursor(cursor);
      const day = today();
      // One more than the page: whether another follows.
      const trips = await listTrips(db, actorOf(request).userId, day, {
        offset,
        limit: limit + 1,
      });
      const more = trips.length > limit;
      return {
        data: trips.slice(0, limit).map((trip) => toTripListItem(trip, day)),
        pagination: {
          ...(more && { nextCursor: offsetCursor(offset + limit) }),
          limit,
        },
      };
    },
  );

  app.get(
    TRIP_PATH,
    {
      schema: {
        operationId: 'getTrip',
        tags: ['trips'],
        summary: 'One of your trips, with its outfits and packing list',
        description:
          "Its days with their outfits, the outfits for any day, the packing list derived from them (copies needed, packed marks, warnings while the trip is ahead or on) and the extras. Another's trip is a 404 like an unknown id.",
        params: TripParams,
        response: apiResponses({ 200: Trip }),
      },
    },
    async (request) =>
      toTripResource(
        await requireTripModel(
          db,
          actorOf(request),
          request.params.id,
          today(),
        ),
      ),
  );

  app.post(
    '/trips',
    {
      schema: {
        operationId: 'createTrip',
        tags: ['trips'],
        summary: 'Creates a trip',
        description:
          "Judged as the trip form is: a blank name, an end before the start or more than 60 days is a 400 naming the field. With `place` (from GET /weather/places) the trip is created located, the place's label its destination, so its weather answers at once; otherwise it is created unlocated, still named after the place, and `placeUnlocated` says why: `budget` past the destination budget (10 a minute per user, shared with PUT /trips/{id}/destination), so the place can be set later; `no-weather` on an instance without weather, whose coordinates are never stored. 201 with its `Location`. With a `clientId`, a retry answers the first trip of that id (200, its `Location`) and creates nothing; the id of one deleted since is a 410 `gone`.",
        body: NewTrip,
        response: apiResponses({ 200: TripCreated, 201: TripCreated }),
      },
    },
    async (request, reply) => {
      const actor = actorOf(request);
      const { clientId, place, ...fields } = request.body;
      const form = readTripForm(fields);
      if (!form.ok) throw refusedBody(form.errors, POINTER_OF_TRIP_FIELD);
      const { id, created, placeUnlocated } = await addTrip(deps, actor, {
        fields: form.fields,
        place: newTripPlace(place ? pickedPlace(place) : null, {
          weatherEnabled: Boolean(weather),
          charge: () =>
            withinLimit(weatherLimits.destination, request, {
              logger,
              who: `user ${actor.userId}`,
            }),
        }),
        today: today(),
        clientId,
      });
      return reply
        .status(created ? 201 : 200)
        .header('Location', `${API_PREFIX}/trips/${id}`)
        .send({ id, placeUnlocated });
    },
  );

  app.put(
    TRIP_PATH,
    {
      schema: {
        operationId: 'updateTrip',
        tags: ['trips'],
        summary: "Replaces a trip's name, destination, dates and notes",
        description:
          "The trip form's save: every field is sent (one left out is cleared), judged as on create. New dates of the same length from another first day move every dated outfit with the trip; when the length changes, outfits on days the new dates leave out move to any day. A new destination forgets the located place.",
        params: TripParams,
        body: TripInput,
        response: apiResponses({ 200: TripUpdated }),
      },
    },
    async (request) => {
      const actor = actorOf(request);
      const { id } = request.params;
      const form = readTripForm(request.body);
      if (!form.ok) {
        // As the page: another's trip is a 404 whatever was sent.
        await requireTrip(db, actor, id);
        throw refusedBody(form.errors, POINTER_OF_TRIP_FIELD);
      }
      return editTrip(deps, actor, id, form.fields, today());
    },
  );

  app.delete(
    TRIP_PATH,
    {
      schema: {
        operationId: 'deleteTrip',
        tags: ['trips'],
        summary: 'Deletes a trip',
        description:
          'Its outfits stay (they are yours, apart from the trip); its extras and packed marks go. A trip already gone is a 404, which a retry may read as done.',
        params: TripParams,
        response: apiResponses(deleted),
      },
    },
    async (request, reply) => {
      await removeTrip(deps, actorOf(request), request.params.id);
      return reply.status(204).send(null);
    },
  );

  // ---- Outfits ----------------------------------------------------------------

  app.post(
    `${TRIP_PATH}/outfits`,
    {
      schema: {
        operationId: 'addTripOutfit',
        tags: ['trips'],
        summary: 'Adds an outfit to a trip',
        description:
          "A saved outfit (`outfitId`), or an idea's garments (`garmentIds`, saved as an outfit or the one you have of exactly these), for a day of the trip and an occasion, or for any day. 201 when added, 200 `added: false` when it was on that day already (a retry). GET /trips/{id} then lists it and the packing list it changes.",
        params: TripParams,
        body: TripOutfitInput,
        response: apiResponses({
          200: TripOutfitAddedResource,
          201: TripOutfitAddedResource,
        }),
      },
    },
    async (request, reply) => {
      const planned = await planOnTrip(
        actorOf(request),
        request.params.id,
        request.body,
      );
      return reply.status(planned.added ? 201 : 200).send(planned);
    },
  );

  app.patch(
    TRIP_OUTFIT_PATH,
    {
      schema: {
        operationId: 'moveTripOutfit',
        tags: ['trips'],
        summary: "Changes a trip outfit's day or occasion",
        description:
          'A field left out stays as it is; null clears it (any day, any time). The packing list and its marks stay. An outfit on that day already (or without one) is a 409, nothing changed. A change makes an outfit an agent added yours. Set-state: a repeat is `changed: false`.',
        params: TripOutfitParams,
        body: TripOutfitChange,
        response: apiResponses({ 200: TripOutfitMovedResource }),
      },
    },
    async (request) => {
      const { id, tripOutfitId } = request.params;
      const { outfitId, day, occasion, changed } = await rescheduleTripOutfit(
        deps,
        actorOf(request),
        { ...request.body, tripId: id, tripOutfitId },
      );
      return {
        outfitId,
        day: day ?? undefined,
        occasion: occasion ?? undefined,
        changed,
      };
    },
  );

  app.delete(
    TRIP_OUTFIT_PATH,
    {
      schema: {
        operationId: 'removeTripOutfit',
        tags: ['trips'],
        summary: 'Takes an outfit off a trip',
        description:
          'The outfit itself stays. Garments no other outfit of the trip holds leave the packing list with their packed marks. One already off is a 404.',
        params: TripOutfitParams,
        response: apiResponses({ 200: TripOutfitRemoved }),
      },
    },
    async (request) => {
      const { id, tripOutfitId } = request.params;
      return takeOffTrip(deps, actorOf(request), { tripId: id, tripOutfitId });
    },
  );

  app.post(
    `${TRIP_OUTFIT_PATH}/wears`,
    {
      schema: {
        operationId: 'wearTripOutfit',
        tags: ['trips'],
        summary: 'Wore it: a trip\'s "Wore it"',
        description:
          "Planned on the calendar for its occasion (all day without one) and marked worn there, once: a repeat is `changed: false`. The day is the outfit's own, once it has come, also after the trip (`day` in the answer); an outfit for any day is today's, only while the trip is on. Else a 409.",
        params: TripOutfitParams,
        response: apiResponses({ 200: TripOutfitWorn }),
      },
    },
    async (request) => {
      const { id, tripOutfitId } = request.params;
      const at = new Date();
      const wore = await wearTripOutfit(
        deps,
        actorOf(request),
        { tripId: id, tripOutfitId },
        { at, today: todayIn(config.timeZone, at) },
      );
      const { entryId, worn } = wore.worn;
      return {
        outfitId: wore.outfitId,
        day: wore.day,
        occasion: wore.occasion,
        entryId,
        changed: worn.changed,
      };
    },
  );

  // ---- Packing ----------------------------------------------------------------

  app.put(
    `${TRIP_PATH}/packing/:garmentId`,
    {
      schema: {
        operationId: 'setTripGarmentPacked',
        tags: ['trips'],
        summary: 'Ticks a garment on the packing list, or unticks it',
        description:
          'Set-state: a repeat is `changed: false`. A garment the list does not hold (no outfit of the trip has it, or it just left with one) is a 404, which a queued tick may drop.',
        params: TripPackingParams,
        body: PackedInput,
        response: apiResponses({ 200: GarmentPacked }),
      },
    },
    async (request) => {
      const { id, garmentId } = request.params;
      const { packed } = request.body;
      const { changed } = await tickTripGarment(deps, actorOf(request), {
        tripId: id,
        garmentId,
        packed,
      });
      return { garmentId, packed, changed };
    },
  );

  // ---- Extras -----------------------------------------------------------------

  app.post(
    `${TRIP_PATH}/items`,
    {
      schema: {
        operationId: 'addTripItem',
        tags: ['trips'],
        summary: 'Adds an extra to pack',
        description:
          'Unpacked. 201 when added, 200 `added: false` when the trip has that label already, in any case (a retry). GET /trips/{id} lists it with its id.',
        params: TripParams,
        body: NewTripItem,
        response: apiResponses({ 200: TripItemAdded, 201: TripItemAdded }),
      },
    },
    async (request, reply) => {
      const added =
        (await addTripItem(
          deps,
          actorOf(request),
          request.params.id,
          request.body.label,
        )) > 0;
      return reply.status(added ? 201 : 200).send({ added });
    },
  );

  app.patch(
    TRIP_ITEM_PATH,
    {
      schema: {
        operationId: 'setTripItemPacked',
        tags: ['trips'],
        summary: 'Ticks an extra, or unticks it',
        description:
          'Set-state: a repeat is `changed: false`. An extra removed meanwhile is a 404, which a queued tick may drop.',
        params: TripItemParams,
        body: PackedInput,
        response: apiResponses({ 200: ItemPacked }),
      },
    },
    async (request) => {
      const { id, itemId } = request.params;
      const { item, changed } = await tickTripItem(deps, actorOf(request), {
        tripId: id,
        itemId,
        packed: request.body.packed,
      });
      return { ...item, changed };
    },
  );

  app.delete(
    TRIP_ITEM_PATH,
    {
      schema: {
        operationId: 'removeTripItem',
        tags: ['trips'],
        summary: 'Removes an extra',
        description:
          'One already gone is a 404, which a retry may read as done.',
        params: TripItemParams,
        response: apiResponses(deleted),
      },
    },
    async (request, reply) => {
      const { id, itemId } = request.params;
      await removeTripExtra(deps, actorOf(request), { tripId: id, itemId });
      return reply.status(204).send(null);
    },
  );

  app.post(
    `${TRIP_PATH}/items/copies`,
    {
      schema: {
        operationId: 'copyTripItems',
        tags: ['trips'],
        summary: "Copies another trip's extras",
        description:
          'Its labels, unpacked, in its order; those this trip has already are skipped, so a retry adds none. Both trips yours, and not the same one, else a 404.',
        params: TripParams,
        body: TripItemsCopy,
        response: apiResponses({ 200: TripItemsCopied }),
      },
    },
    async (request) => {
      const added = await copyTripExtras(deps, actorOf(request), {
        fromTripId: request.body.fromTripId,
        toTripId: request.params.id,
      });
      return { added };
    },
  );

  // The destination's weather, only with WEATHER_ENABLED (as the page's
  // GET /trips/:id/weather and POST /trips/:id/destination). The place
  // search is GET /weather/places: a client needs no trip to search.
  if (weather) {
    app.get(
      `${TRIP_PATH}/weather`,
      {
        schema: {
          operationId: 'getTripWeather',
          tags: ['trips'],
          summary: "The destination's weather for the trip's days",
          description: weatherOnly(
            "The trip page's forecast: the located destination's forecast for the trip's days from today within the 16-day forecast, each with what it asks of an all-day outfit (your offset included), and the typical weather of the days past it. Nothing is fetched for a trip not located or over. No ETag: it moves with the day and the forecast.",
          ),
          params: TripParams,
          response: apiResponses({ 200: TripWeather }),
        },
      },
      async (request) => {
        const actor = actorOf(request);
        const trip = await requireTrip(db, actor, request.params.id);
        const forecast = await tripForecast(
          { db, weather },
          actor.userId,
          trip,
          today(),
        );
        return toTripWeather(forecast);
      },
    );

    app.put(
      `${TRIP_PATH}/destination`,
      {
        schema: {
          operationId: 'setTripDestination',
          tags: ['trips'],
          summary: "Locates the trip's destination",
          description: weatherOnly(
            "A place from GET /weather/places becomes the destination (its name too), so the trip gets the place's weather. Set-state. 10 a minute per user (each new place is a forecast to fetch).",
          ),
          params: TripParams,
          body: PlaceInput,
          response: apiResponses({ 200: KeptDestination }),
        },
      },
      async (request) => {
        const actor = actorOf(request);
        await enforceLimit(weatherLimits.destination, request, {
          logger,
          who: `user ${actor.userId}`,
        });
        const place = pickedPlace(request.body);
        await locateTrip(deps, actor, request.params.id, place);
        return keptDestination(place);
      },
    );
  }

  done();
};
