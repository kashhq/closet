import type { Db } from '../../db/client';
import { selectScalars } from '../../db/select-scalars';
import {
  type DayForecast,
  FORECAST_DAYS,
  forecastDay,
} from '../../weather/forecast';
import {
  assessOutfit,
  type FitProblem,
  matchGarment,
  type MatchGarment,
  type WeatherNeeds,
  weatherNeeds,
  withRainGear,
} from '../../weather/match';
import { type DayNormals, normalsOn, typicalDay } from '../../weather/normals';
import { type ZonedLocation, zonedIn } from '../../weather/location';
import type { TemperatureUnit } from '../../weather/temperature';
import { addDays, type IsoDate } from '../../calendar-date';
import {
  forecastRowSql,
  normalsRowSql,
  readCacheRow,
  readTemperaturePrefs,
  type TemperaturePrefs,
  temperaturePrefsSql,
  rainGearFor,
} from '../weather/queries';
import type {
  CachedForecast,
  CachedNormals,
  WeatherService,
} from '../weather/service';
import { byDayAndOccasion, wornOutfits } from './model';
import {
  outfitsWornOnTripSql,
  type PlannedOutfit,
  plannedOutfitsSql,
  type TripRow,
} from './queries';

/**
 * A trip's weather (#10 over #14; plan section 7, "a trip's destination,
 * geocoded, gives that trip its forecast"): the destination's forecast
 * through the same service and cache as the home's (forecastFor, one row
 * per rounded location), for the trip's days the 16-day forecast reaches,
 * each with what it asks of an all-day outfit (the matching, the person's
 * own offset). Days past the forecast get the place's climate normals
 * instead (normalsFor; "typical", never called a forecast), each judged
 * through a typical day (src/weather/normals.ts, typicalDay) the same way,
 * and the page says from when each later day will have its forecast.
 * Nothing is fetched for a trip without a located destination or one that
 * is over; one that starts past the forecast fetches only the normals.
 * Each day also says which of its planned outfits do not suit it
 * (`outfitProblems`): each judged for its own occasion's hours, not the
 * day's all-day ones, against the forecast or the typical day. An outfit
 * without a day, on a day gone by or already worn is not judged.
 * Read by the trip page's fragment and get_trip; never rendered into the
 * page itself (a forecast refreshed hourly would make the page wait on
 * Open-Meteo).
 *
 * A trip day is a civil date at the destination (#678): the forecast and the
 * normals are asked in the destination's zone (trip.location.timeZone, set
 * with the place; APP_TIMEZONE for a trip located before), so the all-day
 * window is its 8 to 22. Which days are left is still home's today (the
 * known limit: "today while travelling is home's", docs/decisions.md), so
 * across the date line the forecast can lack a trip day the span holds:
 * home's today in Tokyo is already over, home's fifteenth day in Honolulu
 * not yet forecast. Such a day shows its typical weather, never a hole.
 */

/** A planned outfit that does not suit its day's weather. */
export interface TripOutfitProblems {
  /** The trip_outfit row's id. */
  tripOutfitId: number;
  name: string | null;
  problems: FitProblem[];
}

export interface TripWeatherDay {
  forecast: DayForecast;
  /** What the day asks of an all-day outfit; null without its hours. */
  needs: WeatherNeeds | null;
  outfitProblems: TripOutfitProblems[];
}

/** A day past the forecast: what the destination is usually like then. */
export interface TripTypicalDay {
  day: IsoDate;
  normals: DayNormals;
  /** What a typical day asks of an all-day outfit (typicalDay, the offset). */
  needs: WeatherNeeds | null;
  outfitProblems: TripOutfitProblems[];
}

/** The first trip day past the forecast, and the day its forecast arrives. */
interface TripForecastLater {
  day: IsoDate;
  from: IsoDate;
}

export type TripForecast =
  | { kind: 'no-location' }
  | { kind: 'over' }
  | {
      kind: 'forecast';
      days: TripWeatherDay[];
      /**
       * Some trip days are within the forecast, but Open-Meteo has never
       * answered it for the place (`days` is empty). The typical days past
       * it are their own answer and still show.
       */
      unavailable: boolean;
      /**
       * The days past the forecast with the place's normals, in order; empty
       * when none are past it or the normals are not available.
       */
      typical: TripTypicalDay[];
      /** The first trip day past the forecast; null when every day is covered. */
      later: TripForecastLater | null;
      unit: TemperatureUnit;
      /** The person's offset (°C), already in `needs`. */
      offset: number;
      /** When the forecast was fetched; null when no day is within it. */
      fetchedAt: Date | null;
    };

interface DaySpan {
  first: IsoDate;
  last: IsoDate;
}

/**
 * The trip's days from today the forecast reaches (null: none), and the
 * first day past it with the day its forecast arrives (FORECAST_DAYS - 1
 * days before it; null: every day is covered).
 */
function tripSpan(
  trip: { startsOn: IsoDate; endsOn: IsoDate },
  today: IsoDate,
): { within: DaySpan | null; later: TripForecastLater | null } {
  const horizon = addDays(today, FORECAST_DAYS - 1);
  const first = trip.startsOn > today ? trip.startsOn : today;
  const last = trip.endsOn < horizon ? trip.endsOn : horizon;
  const pastHorizon = addDays(horizon, 1);
  const laterDay = trip.startsOn > pastHorizon ? trip.startsOn : pastHorizon;
  return {
    within: first <= last ? { first, last } : null,
    later:
      trip.endsOn < pastHorizon
        ? null
        : { day: laterDay, from: addDays(laterDay, -(FORECAST_DAYS - 1)) },
  };
}

export async function tripForecast(
  deps: { db: Db; weather: WeatherService },
  ownerId: number,
  trip: TripRow,
  today: IsoDate,
): Promise<TripForecast> {
  if (trip.endsOn < today) return { kind: 'over' };
  const { location } = trip;
  if (!location) return { kind: 'no-location' };
  const place = zonedIn(location, deps.weather.timeZone);
  const { within, later } = tripSpan(trip, today);
  const read = await readWeather(deps, ownerId, place, {
    trip,
    today,
    forecast: within !== null,
    normals: later !== null,
  });
  const { prefs, cached } = read;
  const { offset, unit } = prefs;
  const { days, missing } = forecastDays(cached, within, offset);
  // A day the destination's forecast lacks (the date line) reads the
  // normals too; their row was read with the forecast's only when later
  // days needed them, else it is read now, once.
  const normals =
    missing.length > 0 && later === null
      ? await deps.weather.normalsFor(place)
      : read.normals;
  const typical = typicalDays(
    normals,
    [...missing, ...laterDays(later, trip.endsOn)],
    offset,
  );
  const judged = judgedOutfits(read.planned, offset);
  const dayOutfits = days.map((d) => judged(d.forecast));
  const typicalOutfits = typical.map((d) =>
    judged(typicalDay(d.day, d.normals)),
  );
  // The rain gear on the trip's packing list (planned to come, packed or
  // not, whatever its state at home), read once and only when a day or an
  // outfit's hours ask for water resistance; none on the list means they
  // need it (rainGearFor).
  const rainGear = await rainGearFor(
    deps.db,
    ownerId,
    [
      ...[...days, ...typical].map((d) => d.needs),
      ...[...dayOutfits, ...typicalOutfits].flat().map((o) => o.needs),
    ],
    { tripId: trip.id },
  );
  const withGear = (needs: WeatherNeeds | null) =>
    needs && withRainGear(needs, rainGear);
  return {
    kind: 'forecast',
    days: days.map((d, n) => ({
      ...d,
      needs: withGear(d.needs),
      outfitProblems: problemsOf(dayOutfits[n], rainGear),
    })),
    unavailable: within !== null && !cached,
    typical: typical.map((d, n) => ({
      ...d,
      needs: withGear(d.needs),
      outfitProblems: problemsOf(typicalOutfits[n], rainGear),
    })),
    later,
    unit,
    offset,
    fetchedAt: cached?.fetchedAt ?? null,
  };
}

/** A planned outfit with what its own hours of one day ask. */
interface JudgedOutfit {
  outfit: PlannedOutfit;
  needs: WeatherNeeds | null;
}

/** A day's outfits, in the trip page's order, each with what it is asked. */
function judgedOutfits(planned: readonly PlannedOutfit[], offset: number) {
  const ordered = [...planned].sort(byDayAndOccasion);
  return (day: DayForecast): JudgedOutfit[] =>
    ordered
      .filter((outfit) => outfit.day === day.day)
      .map((outfit) => ({
        outfit,
        needs: weatherNeeds(day, outfit.occasion ?? 'all-day', offset),
      }));
}

/** Those that do not fit; nothing is said without the hours to judge by. */
function problemsOf(
  judged: readonly JudgedOutfit[],
  rainGear: readonly MatchGarment[],
): TripOutfitProblems[] {
  return judged.flatMap(({ outfit, needs }) => {
    if (!needs) return [];
    const { problems } = assessOutfit(
      withRainGear(needs, rainGear),
      outfit.garments.map(matchGarment),
    );
    return problems.length === 0
      ? []
      : [{ tripOutfitId: outfit.id, name: outfit.name, problems }];
  });
}

/**
 * The person's offset and unit (never where they are: the forecast is the
 * destination's) and the cache rows of the parts the trip needs, in one
 * statement (#166), handed to the service as the rows it knows; nothing is
 * read or fetched for a part of the trip that is not there. The same
 * statement reads the outfits still to be worn, today's and later.
 */
async function readWeather(
  deps: { db: Db; weather: WeatherService },
  ownerId: number,
  location: ZonedLocation,
  needs: {
    trip: TripRow;
    today: IsoDate;
    forecast: boolean;
    normals: boolean;
  },
): Promise<{
  planned: PlannedOutfit[];
  prefs: TemperaturePrefs;
  cached: CachedForecast | null;
  normals: CachedNormals | null;
}> {
  const read = await selectScalars(deps.db, {
    prefs: temperaturePrefsSql(ownerId),
    forecast: needs.forecast ? forecastRowSql(location) : undefined,
    normals: needs.normals ? normalsRowSql(location) : undefined,
    planned: plannedOutfitsSql(needs.trip.id, ownerId, needs.today),
    worn: outfitsWornOnTripSql(needs.trip.id, ownerId),
  });
  const [cached, normals] = await Promise.all([
    needs.forecast
      ? deps.weather.forecastFor(location, undefined, {
          row: readCacheRow(read.forecast ?? null),
        })
      : null,
    needs.normals
      ? deps.weather.normalsFor(location, {
          row: readCacheRow(read.normals ?? null),
        })
      : null,
  ]);
  const worn = wornOutfits(needs.trip, read.planned, read.worn, needs.today);
  return {
    planned: read.planned.filter((outfit) => !worn.has(outfit.id)),
    prefs: readTemperaturePrefs(read.prefs),
    cached,
    normals,
  };
}

/**
 * The forecast's days in `span`, each with what it asks, and the span's days
 * it lacks (the destination's forecast starts on its own today); none
 * without a forecast, whose days are `unavailable` instead.
 */
function forecastDays(
  cached: CachedForecast | null,
  span: DaySpan | null,
  offset: number,
): { days: Omit<TripWeatherDay, 'outfitProblems'>[]; missing: IsoDate[] } {
  const days: Omit<TripWeatherDay, 'outfitProblems'>[] = [];
  const missing: IsoDate[] = [];
  if (!cached || !span) return { days, missing };
  for (let day = span.first; day <= span.last; day = addDays(day, 1)) {
    const found = forecastDay(cached.forecast, day);
    if (found) {
      days.push({
        forecast: found,
        needs: weatherNeeds(found, 'all-day', offset),
      });
    } else {
      missing.push(day);
    }
  }
  return { days, missing };
}

/** The trip's days from `later` to `last`, both included. */
function laterDays(later: TripForecastLater | null, last: IsoDate): IsoDate[] {
  const days: IsoDate[] = [];
  for (let day = later?.day; day && day <= last; day = addDays(day, 1)) {
    days.push(day);
  }
  return days;
}

/** The `wanted` days with normals, each with what a typical day asks. */
function typicalDays(
  cached: CachedNormals | null,
  wanted: readonly IsoDate[],
  offset: number,
): Omit<TripTypicalDay, 'outfitProblems'>[] {
  const days: Omit<TripTypicalDay, 'outfitProblems'>[] = [];
  if (!cached) return days;
  for (const day of wanted) {
    const dayNormals = normalsOn(cached.normals, day);
    if (dayNormals) {
      days.push({
        day,
        normals: dayNormals,
        needs: weatherNeeds(typicalDay(day, dayNormals), 'all-day', offset),
      });
    }
  }
  return days;
}
