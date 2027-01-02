import type { Db } from '../../db/client';
import { selectScalars } from '../../db/select-scalars';
import type { Idea } from '../../wardrobe/generator';
import {
  compareOccasions,
  DEFAULT_OCCASION,
  dressesDay,
  type Occasion,
} from '../../wardrobe/occasions';
import { tripOutfitsForDay } from '../../wardrobe/packing';
import { addDays, type IsoDate, todayIn } from '../../calendar-date';
import type { CalendarEntry } from '../calendar/calendar-view';
import {
  type DayEntry,
  entriesOfDaySql,
  entriesSql,
} from '../calendar/queries';
import {
  type AwayTrip,
  awayTripsSql,
  dayTripSql,
  readDayTrip,
} from '../trips/away';
import {
  type TripDayOutfitView,
  tripDayOutfitViewsSql,
} from '../trips/day-outfits';
import {
  leftToPack,
  packingCount,
  type TripToPack,
  tripsToPackSql,
} from '../trips/to-pack';
import { dailySeed, ideasFor, type IdeasWeather } from '../gallery/ideas';
import type { IdeasEmptyReason } from '../gallery/ideas';
import {
  closetCanDress,
  type ClosetKind,
  closetKindsSql,
  type PoolGarment,
} from '../gallery/queries';
import { weatherWithForecastSql } from '../weather/queries';
import type { ReadOptions } from '../weather/location-cache';
import type { UserWeather, WeatherService } from '../weather/service';
import { dayContext, type IdeasSource } from './day-context';
import { somethingWornSql } from './queries';
import { type NeedsToDecide, needsToDecideSql } from '../wishlist/inbox';
import { sessionRoundsSql, type WaitingSessions } from '../wishlist/rounds';
import { type TodayRequests, todayRequestsSql } from '../requests/queries';
import {
  type PendingProposals,
  pendingProposalsSql,
} from '../housekeeping/queries';

/**
 * Today (#15; plan section 9): the household's day for one person, as a
 * row per occasion. The page (routes.tsx), the MCP tool get_today and the
 * push reminders (src/web/push/reminders.ts) all read it here, so the
 * three never disagree about what is planned or suggested.
 *
 * - A row per occasion planned today, holding its entries (occasion order).
 * - On a trip, the outfits it packed for today (tripOutfitsForDay), beside
 *   the rows: not planned until "Wore it".
 * - While nothing that dresses the day is planned or packed (DAY_OCCASIONS:
 *   all day, work, daytime), an all-day row of suggestions first: a page of
 *   TODAY_IDEAS from ideasFor for today's forecast, the day's seed
 *   (dailySeed, as the gallery opens with), so a reload shows the same
 *   three and Refresh walks the pages.
 * - The day's weather (settings and forecast), read once beside the
 *   entries: the page's line and the ideas' matching share it. On a trip it
 *   is the destination's and the ideas draw from the suitcase (dayContext).
 * - A trip starting today or within PACK_AHEAD_DAYS says what is left to
 *   pack (tripsToPackSql), until everything on it is ticked.
 *
 * Whether anything was worn today is read only when asked (`worn`, in the
 * same statement): the page never shows it (#158); get_today asks, and the
 * evening reminder reads it for every evening person at once (eveningDays).
 * So are the agent's needs waiting on the owner's choice (`needs`, #333) and
 * the styling sessions with something waiting (#337, #1359),
 * which only the page shows, as one card: the sessions' while any waits,
 * else the needs'. So is
 * the first-run gate (`firstRun`, #666): until the closet can be dressed
 * as an outfit the page leads with adding garments and offers no plan,
 * and no ideas are drawn (none could be). So are the requests to the agent
 * still to show (`requests`, #1286: open, claimed, answered not seen),
 * and the agent's housekeeping proposals still pending (`housekeeping`,
 * #1384), and yesterday's plan (`yesterday`), which the page asks about
 * while nothing was marked worn.
 */

/** Ideas a suggestions row shows at once. */
export const TODAY_IDEAS = 3;

/** Refresh stops at this page and starts over. */
export const MAX_TODAY_PAGE = 20;

/** A trip starting this many days ahead or sooner asks to be packed. */
const PACK_AHEAD_DAYS = 3;

/**
 * Yesterday's unmarked plan is asked about only of someone with a wear in
 * this many days before it: never of someone who does not log wears.
 */
const WEAR_LOG_DAYS = 14;

export interface PlannedRow {
  kind: 'planned';
  occasion: Occasion;
  entries: CalendarEntry[];
}

export interface IdeasRow {
  kind: 'ideas';
  occasion: Occasion;
  ideas: Idea<PoolGarment>[];
  /** 1-based page of the day's ideas. */
  page: number;
  /** The page Refresh shows: the next, or the first again after the last. */
  nextPage: number;
  weather: IdeasWeather | null;
  emptyReason: IdeasEmptyReason | undefined;
  /** The trip the day is away on: these are its suitcase's ideas and weather. */
  tripId?: number;
}

type TodayRow = PlannedRow | IdeasRow;

/** Yesterday's plan, for the page's line about what was never marked worn. */
export interface Yesterday {
  day: IsoDate;
  /**
   * The entries to ask about: all of the day's while nothing was worn on it
   * and the person logs wears (WEAR_LOG_DAYS), else none.
   */
  unmarked: DayEntry[];
  /** The entries marked worn: where a tap on the line lands. */
  worn: DayEntry[];
}

/**
 * Where a closet that cannot be dressed yet stands (#666): nothing in it,
 * or garments but not an outfit's worth (no top and bottom, no dress).
 */
export type FirstRun = 'empty' | 'incomplete';

function firstRunOf(kinds: readonly ClosetKind[]): FirstRun | null {
  if (kinds.length === 0) return 'empty';
  return closetCanDress(kinds) ? null : 'incomplete';
}

export interface TodayModel {
  today: IsoDate;
  rows: TodayRow[];
  /** The day's; null with WEATHER_ENABLED=false, and on a trip whose destination is not located. */
  weather: UserWeather | null;
  /** The trip today's weather and ideas follow. */
  tripId?: number;
  /** Whether anything was worn today (somethingWornSql); read only when asked (`worn`). */
  wornToday?: boolean;
  /** The agent's needs with options to choose (needsToDecideSql); null for none; read only when asked (`needs`). */
  needs?: NeedsToDecide | null;
  /** The styling sessions with something waiting (sessionRoundsSql); null for none; read with `needs`. */
  sessions?: WaitingSessions | null;
  /** "Ask your agent"'s card (todayRequestsSql, #1286); read only when asked (`requests`). */
  requests?: TodayRequests;
  /** The agent's housekeeping proposals still pending (pendingProposalsSql, #1384); null for none; read with `requests`. */
  housekeeping?: PendingProposals | null;
  /** The first-run path's stage; null once the closet can be dressed; read only when asked (`firstRun`). */
  firstRun?: FirstRun | null;
  /** Read only when asked (`yesterday`); absent on the first-run path. */
  yesterday?: Yesterday;
  /** The trips today is a day of (#684): the page says "Away". */
  away: AwayTrip[];
  /** Their outfits for today (tripOutfitsForDay); none on the first-run path. */
  tripOutfits: TripDayOutfitView[];
  /**
   * The trips about to start with something left to pack, or nothing
   * planned at all; none on the first-run path.
   */
  toPack: TripToPack[];
}

export interface TodayOptions {
  /**
   * The person's weather when the caller read it already (the morning
   * reminders' batch refresh, refreshForecastsFor, #173); else read here.
   */
  ownWeather?: UserWeather;
  /** How a destination's forecast is read: a job's `fresh` wait and abort signal. */
  weatherRead?: ReadOptions;
  /** Also read whether anything was worn today (get_today; the page never shows it). */
  worn?: boolean;
  /** Also read the agent's needs and latest round waiting on the owner (the page's card). */
  needs?: boolean;
  /** Also read the first-run gate over the closet's kinds (the page). */
  firstRun?: boolean;
  /** Also read the requests to the agent and the pending housekeeping proposals Today's card shows (the page). */
  requests?: boolean;
  /** Also read yesterday's plan and whether to ask about it (the page). */
  yesterday?: boolean;
}

export interface TodayDeps {
  db: Db;
  weather: WeatherService | undefined;
  timeZone: string;
}

/**
 * The day's entries, the person's settings with their forecast row, and
 * (when asked) whether anything was worn, the agent's needs waiting on a
 * choice, the closet's kinds (the first-run gate, #666), the requests
 * to the agent (#1286) and the trip today is a day of, in one
 * statement (#172; the
 * entries and the weather were two, in parallel), so the ideas start with
 * the weather in hand. Only a forecast that must be fetched reads again
 * (userWeatherFrom).
 */
/** The reads only some callers ask for (TodayOptions): each left out of the statement unless asked. */
function askedReads(
  ownerId: number,
  today: IsoDate,
  { worn, needs, firstRun, requests, yesterday }: TodayOptions,
) {
  const dayBefore = addDays(today, -1);
  return {
    worn: worn ? somethingWornSql(ownerId, today) : undefined,
    needs: needs ? needsToDecideSql(ownerId) : undefined,
    sessions: needs ? sessionRoundsSql(ownerId) : undefined,
    closet: firstRun ? closetKindsSql(ownerId) : undefined,
    requests: requests ? todayRequestsSql(ownerId) : undefined,
    housekeeping: requests ? pendingProposalsSql(ownerId) : undefined,
    yesterdayEntries: yesterday
      ? entriesOfDaySql(ownerId, dayBefore)
      : undefined,
    yesterdayWorn: yesterday ? somethingWornSql(ownerId, dayBefore) : undefined,
    logsWears: yesterday
      ? somethingWornSql(
          ownerId,
          addDays(dayBefore, -WEAR_LOG_DAYS),
          addDays(dayBefore, -1),
        )
      : undefined,
  };
}

async function readDay(
  deps: TodayDeps,
  ownerId: number,
  today: IsoDate,
  now: Date,
  options: TodayOptions,
) {
  const { ownWeather } = options;
  const read = await selectScalars(deps.db, {
    entries: entriesSql(ownerId, today, today, { washOn: today }),
    weather:
      ownWeather || !deps.weather
        ? undefined
        : weatherWithForecastSql(ownerId, now, deps.weather.timeZone),
    ...askedReads(ownerId, today, options),
    away: awayTripsSql(ownerId, today, today),
    tripOutfits: tripDayOutfitViewsSql(ownerId, today),
    trip: dayTripSql(ownerId, today),
    toPack: tripsToPackSql(ownerId, today, addDays(today, PACK_AHEAD_DAYS)),
  });
  const context = await dayContext(
    deps.weather,
    {
      trip: readDayTrip(read.trip),
      column: read.weather ?? null,
      ownWeather,
      read: options.weatherRead,
    },
    now,
  );
  return { ...read, ...context };
}

/** A row per occasion, from entries already in occasion order. */
function plannedRows(entries: readonly CalendarEntry[]): PlannedRow[] {
  const rows: PlannedRow[] = [];
  for (const entry of entries) {
    const last = rows.at(-1);
    if (last?.occasion === entry.occasion) {
      last.entries.push(entry);
    } else {
      rows.push({
        kind: 'planned',
        occasion: entry.occasion,
        entries: [entry],
      });
    }
  }
  return rows;
}

function yesterdayOf(
  today: IsoDate,
  read: Awaited<ReturnType<typeof readDay>>,
): Yesterday | undefined {
  const entries = read.yesterdayEntries;
  if (!entries) return undefined;
  const ask = read.logsWears === true && read.yesterdayWorn === false;
  return {
    day: addDays(today, -1),
    unmarked: ask ? entries : [],
    worn: entries.filter((entry) => entry.worn),
  };
}

export async function todayFor(
  deps: TodayDeps,
  ownerId: number,
  now: Date,
  options: TodayOptions = {},
): Promise<TodayModel> {
  const today = todayIn(deps.timeZone, now);
  const read = await readDay(deps, ownerId, today, now, options);
  const {
    entries,
    weather,
    ideas,
    worn,
    needs,
    sessions,
    closet,
    requests,
    housekeeping,
    away,
    tripOutfits: packed,
    toPack: upcoming,
  } = read;
  const firstRun = closet && firstRunOf(closet);
  // Occasion order, the calendar's; a stable sort keeps the planned first.
  entries.sort((a, b) => compareOccasions(a.occasion, b.occasion));
  const rows: TodayRow[] = plannedRows(entries);
  // The first-run page offers adding garments and nothing else.
  const tripOutfits = firstRun ? [] : tripOutfitsForDay(packed, today);
  // Kept with nothing on its lists too: there is all of the packing to do.
  const toPack = firstRun
    ? []
    : upcoming.filter((t) => leftToPack(t) || packingCount(t).total === 0);
  const dressed = [...entries, ...tripOutfits].some((o) =>
    dressesDay(o.occasion),
  );
  // A closet that cannot be dressed draws no idea: the statement is saved.
  if (!dressed && !firstRun) {
    // All day sorts first among occasions, so it opens the list.
    const row = await todayIdeas(
      deps,
      ownerId,
      now,
      DEFAULT_OCCASION,
      1,
      ideas,
    );
    if (row) rows.unshift(row);
  }
  return {
    today,
    rows,
    weather,
    tripId: ideas.tripId,
    wornToday: worn,
    needs,
    sessions,
    firstRun,
    requests,
    housekeeping,
    yesterday: firstRun ? undefined : yesterdayOf(today, read),
    away,
    tripOutfits,
    toPack,
  };
}

/**
 * A page of today's ideas for `occasion` (Refresh's fragment asks for the
 * next). A page past the end (the closet changed since the page was drawn)
 * starts over at the first. `source`: where the day's ideas come from
 * (dayContext); at home the caller may leave it out and ideasFor reads the
 * person's weather. Null on a trip whose suitcase makes no new outfit: no
 * row, never one from the closet left at home.
 */
export async function todayIdeas(
  deps: TodayDeps,
  ownerId: number,
  now: Date,
  occasion: Occasion,
  page: number,
  source: IdeasSource = {},
): Promise<IdeasRow | null> {
  const today = todayIn(deps.timeZone, now);
  const ask = (asked: number) =>
    ideasFor(
      { db: deps.db, weather: deps.weather },
      ownerId,
      {
        ...source,
        today,
        day: today,
        occasion,
        seed: dailySeed(today),
        offset: (asked - 1) * TODAY_IDEAS,
        limit: TODAY_IDEAS,
      },
      now,
    );
  let shown = page;
  let result = await ask(shown);
  if (result.ideas.length === 0 && shown > 1) {
    shown = 1;
    result = await ask(shown);
  }
  if (result.ideas.length === 0 && source.suitcaseOf !== undefined) {
    return null;
  }
  return {
    kind: 'ideas',
    occasion,
    ideas: result.ideas,
    page: shown,
    nextPage: result.more && shown < MAX_TODAY_PAGE ? shown + 1 : 1,
    weather: result.weather,
    emptyReason: result.emptyReason,
    tripId: source.tripId,
  };
}

/**
 * Refresh on a day away: the trip and the weather read again, so the next
 * page draws from what the first did. A day at home never pays this read
 * (the page's Refresh says which it is).
 */
export async function awayIdeas(
  deps: TodayDeps,
  ownerId: number,
  now: Date,
  occasion: Occasion,
  page: number,
): Promise<IdeasRow | null> {
  const read = await selectScalars(deps.db, {
    trip: dayTripSql(ownerId, todayIn(deps.timeZone, now)),
    weather: deps.weather
      ? weatherWithForecastSql(ownerId, now, deps.weather.timeZone)
      : undefined,
  });
  const { ideas } = await dayContext(
    deps.weather,
    { trip: readDayTrip(read.trip), column: read.weather ?? null },
    now,
  );
  return todayIdeas(deps, ownerId, now, occasion, page, ideas);
}
