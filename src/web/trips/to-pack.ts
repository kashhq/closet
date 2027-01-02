import { type AnyColumn, type SQL, sql } from 'drizzle-orm';
import { trip, tripGarmentPacked, tripItem } from '../../db/schema';
import type { IsoDate } from '../../calendar-date';
import { listGarmentIdsSql } from './packed';

/**
 * How far along the packing of the trips about to start is: what Today and
 * the evening reminder say before the first day away.
 */
export interface TripToPack {
  id: number;
  name: string;
  destination: string | null;
  startsOn: IsoDate;
  /** Garments on the packing list, and how many of them are marked packed. */
  garments: number;
  garmentsPacked: number;
  extras: number;
  extrasPacked: number;
}

/**
 * The owner's trips starting from `first` to `last` (inclusive), by first
 * day then id, as a scalar subquery (a JSON list). A packed mark counts only
 * while its garment is on the list, as the trip's page reads it. `ownerId`
 * may be an outer query's column (eveningDays).
 */
export function tripsToPackSql(
  ownerId: number | AnyColumn,
  first: IsoDate,
  last: IsoDate,
): SQL<TripToPack[]> {
  const listed = listGarmentIdsSql(trip.id);
  return sql<TripToPack[]>`(
    select coalesce(json_agg(json_build_object(
      'id', ${trip.id},
      'name', ${trip.name},
      'destination', ${trip.destination},
      'startsOn', ${trip.startsOn},
      'garments', (
        select count(distinct listed.id) from ${listed} as listed(id)),
      'garmentsPacked', (
        select count(*) from ${tripGarmentPacked}
        where ${tripGarmentPacked.tripId} = ${trip.id}
          and ${tripGarmentPacked.garmentId} in ${listed}),
      'extras', (
        select count(*) from ${tripItem}
        where ${tripItem.tripId} = ${trip.id}),
      'extrasPacked', (
        select count(*) from ${tripItem}
        where ${tripItem.tripId} = ${trip.id} and ${tripItem.packed})
    ) order by ${trip.startsOn}, ${trip.id}), '[]')
    from ${trip}
    where ${trip.ownerId} = ${ownerId}
      and ${trip.startsOn} between ${first} and ${last})`;
}

/** Garments and extras counted together. */
export function packingCount(row: TripToPack): {
  packed: number;
  total: number;
} {
  return {
    packed: row.garmentsPacked + row.extrasPacked,
    total: row.garments + row.extras,
  };
}

/** Something on the trip's lists is not ticked. */
export function leftToPack(row: TripToPack): boolean {
  const { packed, total } = packingCount(row);
  return packed < total;
}
