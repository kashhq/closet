import { CloneType, type Static, Type } from '@sinclair/typebox';
import { agentNameOf } from '../write-origin';
import { DEFAULT_OCCASION, OCCASIONS } from '../../wardrobe/occasions';
import type { MatchGarment } from '../../weather/match';
import { asResource, literals, withoutNulls } from '../api/resource';
import {
  CalendarEntryResource,
  toCalendarEntryResource,
} from '../calendar/entry-resource';
import { dailySeed } from '../gallery/ideas';
import {
  ideasCursor,
  IdeaResource,
  IdeaWeather,
  toIdeaResource,
  toIdeaWeather,
} from '../gallery/idea-resource';
import { IsoDateSchema } from '../schemas';
import {
  OutfitGarmentResource,
  outfitGarmentRecord,
} from '../outfits/outfit-resource';
import {
  toWeatherResource,
  WeatherResource,
} from '../weather/weather-resource';
import type { NeedsToDecide } from '../wishlist/inbox';
import { TODAY_SESSIONS, type WaitingSessions } from '../wishlist/rounds';
import { TODAY_IDEAS, type TodayModel } from './today';

/**
 * GET /api/v1/today (#195a): the home screen as data, mapped from the
 * model the page renders (todayFor), so a native client and the page never
 * disagree about what is planned or suggested.
 */

const TodayRow = Type.Object(
  {
    kind: literals(['planned', 'ideas'] as const),
    occasion: literals(OCCASIONS),
    entries: Type.Optional(
      Type.Array(CalendarEntryResource, {
        description: "`planned`: the occasion's entries today",
      }),
    ),
    ideas: Type.Optional(
      Type.Array(IdeaResource, {
        description: `\`ideas\`: a page of ${TODAY_IDEAS} for today, the day's seed (Wear this: POST /outfit-wears)`,
      }),
    ),
    weather: Type.Optional(IdeaWeather),
    nextCursor: Type.Optional(
      Type.String({
        description: `\`ideas\`: Refresh, the next ${TODAY_IDEAS}: GET /ideas?limit=${TODAY_IDEAS}&cursor=<this>; absent after the last, and on a trip`,
      }),
    ),
  },
  {
    title: 'TodayRow',
    description:
      'A part of the day: what is planned for an occasion, or (while nothing that dresses the day is planned) an all-day row of ideas, first',
  },
);
type TodayRow = Static<typeof TodayRow>;

const TodaySession = Type.Object(
  {
    sessionId: Type.Integer({
      description: 'The styling session (GET /styling-sessions/{id})',
    }),
    title: Type.String(),
    roundId: Type.Integer({ description: 'Its latest round' }),
    agent: Type.Optional(
      Type.String({
        description: 'The round’s agent token name; absent once gone',
      }),
    ),
    summary: Type.Optional(Type.String()),
    outfits: Type.Integer({
      minimum: 0,
      description:
        'Its outfits not decided yet (GET /outfits?proposed=true, each with its sessionId)',
    }),
    pieces: Type.Integer({
      minimum: 0,
      description: 'Its options of needs still open (GET /wishlist)',
    }),
  },
  {
    title: 'TodaySession',
    description:
      'A styling session with items of its latest round or a question still waiting, counted live',
  },
);

const TodayAgent = Type.Object(
  {
    kind: CloneType(literals(['sessions', 'needs'] as const), {
      description:
        '`sessions`: the styling sessions with something waiting; `needs`: else the agent’s needs with an option to choose (GET /wishlist)',
    }),
    agent: Type.Optional(
      Type.String({
        description: '`needs`: the agent’s token name; absent once gone',
      }),
    ),
    sessions: Type.Optional(
      Type.Array(TodaySession, {
        maxItems: TODAY_SESSIONS,
        description: `\`sessions\`: the newest ${TODAY_SESSIONS}, by their latest round`,
      }),
    ),
    moreSessions: Type.Optional(
      Type.Integer({
        minimum: 1,
        description: '`sessions`: how many more wait beyond those listed',
      }),
    ),
    needs: Type.Optional(
      Type.Integer({ minimum: 1, description: 'Needs waiting on your choice' }),
    ),
  },
  {
    title: 'TodayAgent',
    description:
      "Today's one agent card, counted live: it shrinks as you decide and goes at zero",
  },
);

const TodayTripOutfit = Type.Object(
  {
    tripId: Type.Integer(),
    tripOutfitId: Type.Integer(),
    outfitId: Type.Integer(),
    name: Type.Optional(Type.String()),
    occasion: Type.Optional(
      CloneType(literals(OCCASIONS), {
        description: 'Absent when unsaid: all day',
      }),
    ),
    garments: Type.Array(OutfitGarmentResource),
  },
  { title: 'TodayTripOutfit' },
);

const TodayTripToPack = Type.Object(
  {
    tripId: Type.Integer(),
    name: Type.String(),
    destination: Type.Optional(Type.String()),
    startsOn: IsoDateSchema,
    garments: Type.Integer({
      minimum: 0,
      description: 'Garments on its packing list',
    }),
    garmentsPacked: Type.Integer({ minimum: 0 }),
    extras: Type.Integer({ minimum: 0 }),
    extrasPacked: Type.Integer({ minimum: 0 }),
  },
  { title: 'TodayTripToPack' },
);

/** A packed outfit, nulls kept (asResource leaves them out). */
function tripOutfitRecord(outfit: TodayModel['tripOutfits'][number]) {
  return {
    tripId: outfit.tripId,
    tripOutfitId: outfit.tripOutfitId,
    outfitId: outfit.outfitId,
    name: outfit.name,
    occasion: outfit.occasion,
    garments: outfit.garments.map(outfitGarmentRecord),
  };
}

export const TodayResource = Type.Object(
  {
    today: IsoDateSchema,
    weather: Type.Optional(WeatherResource),
    agent: Type.Optional(TodayAgent),
    tripOutfits: Type.Optional(
      Type.Array(TodayTripOutfit, {
        description:
          'On a trip, the outfits packed for today not on the calendar yet; absent with none. Worn: POST /calendar-entries (today, its outfit and occasion), then PUT /calendar-entries/{id}/worn',
      }),
    ),
    tripsToPack: Type.Optional(
      Type.Array(TodayTripToPack, {
        description:
          'Trips starting today or within 3 days with something left to pack, or nothing planned (garments and extras both 0); absent with none',
      }),
    ),
    rows: Type.Array(TodayRow),
  },
  {
    title: 'Today',
    description:
      "The home screen: the household's day, your weather today (its `days` today's alone; absent with the weather off), the agent’s card while one waits, and a row per part of the day",
  },
);
type TodayResource = Static<typeof TodayResource>;

function toAgent(
  sessions: WaitingSessions | null | undefined,
  needs: NeedsToDecide | null | undefined,
): Static<typeof TodayAgent> | undefined {
  // The page's AgentCard: the waiting sessions', else the needs'.
  if (sessions) {
    const more = sessions.count - sessions.shown.length;
    return {
      kind: 'sessions',
      sessions: sessions.shown.map((row) => ({
        sessionId: row.sessionId,
        title: row.title,
        roundId: row.roundId,
        outfits: row.outfits,
        pieces: row.pieces,
        ...withoutNulls({
          agent: agentNameOf(row.agent),
          summary: row.summary,
        }),
      })),
      ...(more > 0 && { moreSessions: more }),
    };
  }
  if (needs) {
    return {
      kind: 'needs',
      needs: needs.count,
      ...withoutNulls({ agent: agentNameOf(needs.agent) }),
    };
  }
  return undefined;
}

function toTodayRow(row: TodayModel['rows'][number], model: TodayModel) {
  if (row.kind === 'planned') {
    return {
      kind: row.kind,
      occasion: row.occasion,
      entries: row.entries.map(toCalendarEntryResource),
    } satisfies TodayRow;
  }
  return {
    kind: row.kind,
    occasion: row.occasion,
    ideas: row.ideas.map(toIdeaResource),
    ...(row.weather && { weather: toIdeaWeather(row.weather) }),
    // todayIdeas' next page, as GET /ideas' cursor reads it (seed, offset).
    // None on a trip: GET /ideas draws from the closet in home's weather.
    ...(row.tripId === undefined &&
      row.nextPage > row.page && {
        nextCursor: ideasCursor({
          seed: dailySeed(model.today),
          offset: (row.nextPage - 1) * TODAY_IDEAS,
        }),
      }),
  } satisfies TodayRow;
}

export function toTodayResource(
  model: TodayModel,
  rainGear: readonly MatchGarment[],
): TodayResource {
  const agent = toAgent(model.sessions, model.needs);
  return {
    today: model.today,
    ...(model.weather && {
      weather: toWeatherResource(
        model.weather,
        [model.today],
        DEFAULT_OCCASION,
        rainGear,
      ),
    }),
    ...(agent && { agent }),
    ...(model.tripOutfits.length > 0 && {
      tripOutfits: model.tripOutfits.map((outfit) =>
        asResource(TodayTripOutfit, tripOutfitRecord(outfit)),
      ),
    }),
    ...(model.toPack.length > 0 && {
      tripsToPack: model.toPack.map(({ id, destination, ...trip }) => ({
        tripId: id,
        ...trip,
        ...withoutNulls({ destination }),
      })),
    }),
    rows: model.rows.map((row) => toTodayRow(row, model)),
  };
}
