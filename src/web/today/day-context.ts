import { type PickedLocation, zonedIn } from '../../weather/location';
import type { IdeasInput } from '../gallery/ideas';
import type { DayTrip } from '../trips/away';
import type { ReadOptions } from '../weather/location-cache';
import {
  activeLocation,
  readWeatherWithForecast,
  type WeatherWithForecastJson,
} from '../weather/queries';
import {
  type UserWeather,
  userWeatherFrom,
  type WeatherService,
} from '../weather/service';

/** What Today asks ideasFor about where the day is. */
export type IdeasSource = Pick<
  IdeasInput,
  'ownWeather' | 'place' | 'tripId' | 'suitcaseOf'
>;

export interface DayContext {
  /** The weather Today says; null for none. */
  weather: UserWeather | null;
  ideas: IdeasSource;
}

/**
 * Where the person's day is. At home: their own weather and the closet. On a
 * trip: the destination's weather (none while it is not located, rather than
 * home's), unless the phone's fresh location says where they are, and ideas
 * from what is packed (the whole closet while nothing is). Home's forecast is
 * not fetched for a day that does not show it.
 */
export async function dayContext(
  service: WeatherService | undefined,
  input: {
    trip: DayTrip | null;
    /** weatherWithForecastSql's value; not read with `ownWeather`. */
    column: WeatherWithForecastJson | null;
    /** The person's weather when the caller read it already. */
    ownWeather?: UserWeather;
    /** How a destination's forecast is read. */
    read?: ReadOptions;
  },
  now: Date,
): Promise<DayContext> {
  const { trip, ownWeather } = input;
  const packing: IdeasSource = trip
    ? { tripId: trip.id, suitcaseOf: trip.packs ? trip.id : undefined }
    : {};
  if (!service) return { weather: null, ideas: packing };
  const found = ownWeather
    ? { settings: ownWeather.settings, forecast: null }
    : readWeatherWithForecast(input.column, now);
  const active = activeLocation(found.settings, now);
  if (!trip || active?.source === 'here') {
    const own = ownWeather ?? (await userWeatherFrom(service, found, now));
    return { weather: own, ideas: { ...packing, ownWeather: own } };
  }
  const place: PickedLocation | null = trip.location;
  const { settings } = found;
  return {
    weather: place && {
      settings,
      active: { location: place, source: 'trip', name: trip.destination },
      // Null when the provider never answered: no line, never a failure.
      cached: await service.forecastFor(
        zonedIn(place, service.timeZone),
        input.read,
      ),
    },
    // With a `place`, ideasFor takes only the settings of the person's own.
    ideas: {
      ...packing,
      place,
      ownWeather: { settings, active, cached: null },
    },
  };
}
