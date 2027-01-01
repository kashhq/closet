import { type AnyColumn, type SQL, sql } from 'drizzle-orm';
import { outfit, outfitCalendar, trip, tripOutfit } from '../../db/schema';
import type { IsoDate } from '../../calendar-date';
import type { TripOutfitCandidate } from '../../wardrobe/packing';
import { type OutfitGarment, outfitGarmentsSql } from '../outfits/queries';

/**
 * A trip's outfits as Today and the reminders read them on one of its days:
 * those for that day or for no day, of every one of the owner's trips that
 * covers it. Which of them to show is tripOutfitsForDay's
 * (src/wardrobe/packing.ts). Each is a scalar subquery (a JSON list), by
 * trip as the away links are ordered, folded into the statement a reader
 * already sends.
 */
export interface TripDayOutfit extends TripOutfitCandidate {
  tripId: number;
  tripOutfitId: number;
  outfitId: number;
  name: string | null;
}

export interface TripDayOutfitView extends TripDayOutfit {
  garments: OutfitGarment[];
}

function select<T>(
  ownerId: number | AnyColumn,
  day: IsoDate,
  more: SQL,
): SQL<T[]> {
  return sql<T[]>`(
    select coalesce(json_agg(json_build_object(
      'tripId', ${trip.id},
      'tripOutfitId', ${tripOutfit.id},
      'outfitId', ${outfit.id},
      'name', ${outfit.name},
      'day', ${tripOutfit.day},
      'occasion', ${tripOutfit.occasion},
      'onCalendar', exists (
        select 1 from ${outfitCalendar}
        where ${outfitCalendar.ownerId} = ${ownerId}
          and ${outfitCalendar.day} = ${day}
          and ${outfitCalendar.outfitId} = ${outfit.id}),
      'wornOnTrip', exists (
        select 1 from ${outfitCalendar}
        where ${outfitCalendar.ownerId} = ${ownerId}
          and ${outfitCalendar.day} between ${trip.startsOn} and ${trip.endsOn}
          and ${outfitCalendar.outfitId} = ${outfit.id}
          and ${outfitCalendar.wornAt} is not null)
      ${more}
    ) order by ${trip.startsOn}, ${trip.id}, ${tripOutfit.id}), '[]')
    from ${trip}
    inner join ${tripOutfit} on ${tripOutfit.tripId} = ${trip.id}
    inner join ${outfit} on ${outfit.id} = ${tripOutfit.outfitId}
    where ${trip.ownerId} = ${ownerId}
      and ${outfit.ownerId} = ${ownerId}
      and ${trip.startsOn} <= ${day}
      and ${trip.endsOn} >= ${day}
      and (${tripOutfit.day} = ${day} or ${tripOutfit.day} is null))`;
}

/** Bare: names and occasions (the evening reminder). `ownerId` may be an outer query's column. */
export function tripDayOutfitsSql(
  ownerId: number | AnyColumn,
  day: IsoDate,
): SQL<TripDayOutfit[]> {
  return select<TripDayOutfit>(ownerId, day, sql``);
}

/** With each outfit's collage garments (Today). */
export function tripDayOutfitViewsSql(
  ownerId: number,
  day: IsoDate,
): SQL<TripDayOutfitView[]> {
  return select<TripDayOutfitView>(
    ownerId,
    day,
    sql`, 'garments', ${outfitGarmentsSql({ away: true })}`,
  );
}
