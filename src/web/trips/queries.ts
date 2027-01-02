import {
  and,
  asc,
  desc,
  eq,
  gte,
  inArray,
  isNotNull,
  type SQL,
  sql,
} from 'drizzle-orm';
import type { Db, Queryable } from '../../db/client';
import { createOnce } from '../../db/create-once';
import { lockedOwnerId, ownerLockCte, ownerLocked } from '../../db/owner-lock';
import {
  garment,
  outfit,
  outfitCalendar,
  outfitSlot,
  trip,
  tripGarmentPacked,
  tripItem,
  tripOutfit,
} from '../../db/schema';
import type { Occasion } from '../../wardrobe/occasions';
import type { GarmentWeatherFields } from '../../weather/match';
import type { OutfitOrigin } from '../../wardrobe/outfit-origin';
import { tripMovedBy } from '../../wardrobe/trip-move';
import type { PickedLocation } from '../../weather/location';
import { addDays, daysBetween, type IsoDate } from '../../calendar-date';
import { pickIdea, type PickResult } from '../outfits/pick';
import { refuseUnholdable } from '../outfits/gone-garments';
import {
  holdRefusalColumns,
  outfitMayBeHeld,
  type PieceToBuy,
} from '../outfits/references';
import { intArray, lockedTripCte, lockTrip, prunePacked } from './packed';
import { removeAutoEntries } from '../week-plan/queries';
import type { WriteOrigin } from '../write-origin';
import { type AgentLabel, agentLabelSql, OWNER_READS } from '../write-origin';

/**
 * Trips' reads and writes (#10; docs/plans/2026-09-26-wardrobe-features.md,
 * section 4). The owner's own, like outfits: every function is scoped to
 * the `ownerId` it is given, and another user's trip is a miss like a
 * missing one. They trust that id: a surface reaches them through
 * trip-actions.ts, which takes the Actor and throws the refusals. One writer per piece of state:
 * the trip (createTrip, createTripAt, updateTrip, setTripDestination,
 * deleteTrip), its outfits (addTripOutfit, pickForTrip, moveTripOutfit, removeTripOutfit), its extras
 * (addTripItems, copyTripItems, setItemsPacked, removeTripItem); the
 * garments' packed marks are packed.ts's. Every write to a trip takes the
 * trip's row lock first (lockTrip), so they take turns.
 */

/** What the trip form writes: trimmed, a blank destination and notes null. */
export interface TripFields {
  name: string;
  destination: string | null;
  startsOn: IsoDate;
  endsOn: IsoDate;
  notes: string | null;
}

export interface TripRow extends TripFields {
  id: number;
  /**
   * The destination picked from the geocoding search, rounded, with its zone
   * (null: APP_TIMEZONE's days, #678); null until then.
   */
  location: PickedLocation | null;
}

const tripColumns = {
  id: trip.id,
  name: trip.name,
  destination: trip.destination,
  latitude: trip.latitude,
  longitude: trip.longitude,
  timeZone: trip.timeZone,
  startsOn: trip.startsOn,
  endsOn: trip.endsOn,
  notes: trip.notes,
};

/** A trip as it is read: its columns, or ownTripSql's JSON (the same shape). */
export type TripSelect = {
  latitude: number | null;
  longitude: number | null;
  timeZone: string | null;
} & Omit<TripRow, 'location'>;

export function tripRow({
  latitude,
  longitude,
  timeZone,
  ...fields
}: TripSelect): TripRow {
  // trip_location_check keeps the two together, trip_time_zone_check the
  // zone with them.
  return {
    ...fields,
    location:
      latitude !== null && longitude !== null
        ? { latitude, longitude, timeZone }
        : null,
  };
}

/** The trip's days, first to last. */
export function tripDays(trip: {
  startsOn: IsoDate;
  endsOn: IsoDate;
}): IsoDate[] {
  const days: IsoDate[] = [];
  for (let day = trip.startsOn; day <= trip.endsOn; day = addDays(day, 1)) {
    days.push(day);
  }
  return days;
}

/**
 * The day a trip's ideas are for (the gallery, suggest-style tools): the
 * day asked when it is one of the trip's, else today while the trip is on,
 * else its first day.
 */
export function ideasDayOf(
  trip: { startsOn: IsoDate; endsOn: IsoDate },
  asked: IsoDate | undefined,
  today: IsoDate,
): IsoDate {
  if (asked && asked >= trip.startsOn && asked <= trip.endsOn) return asked;
  return today >= trip.startsOn && today <= trip.endsOn ? today : trip.startsOn;
}

/** The owner's trip, or undefined. */
export async function findTrip(
  db: Queryable,
  id: number,
  ownerId: number,
): Promise<TripRow | undefined> {
  const [row] = await db
    .select(tripColumns)
    .from(trip)
    .where(ownsTripWhere(id, ownerId));
  return row && tripRow(row);
}

/**
 * findTrip as a scalar subquery (null when the trip is not the owner's),
 * so a page reads the trip in one statement with what it shows beside it
 * (selectScalars: tripModel, the add page, the forecast fragment). JSON
 * gives the dates as ISO strings and the numerics as numbers: TripSelect.
 */
export function ownTripSql(
  id: number,
  ownerId: number,
): SQL<TripSelect | null> {
  return sql<TripSelect | null>`(
    select json_build_object(
      'id', ${trip.id},
      'name', ${trip.name},
      'destination', ${trip.destination},
      'latitude', ${trip.latitude},
      'longitude', ${trip.longitude},
      'timeZone', ${trip.timeZone},
      'startsOn', ${trip.startsOn},
      'endsOn', ${trip.endsOn},
      'notes', ${trip.notes}
    )
    from ${trip}
    where ${ownsTripWhere(id, ownerId)}
  )`;
}

function ownsTripWhere(id: number, ownerId: number): SQL {
  return and(eq(trip.id, id), eq(trip.ownerId, ownerId))!;
}

/**
 * Whether the trip is the owner's, as a condition uncorrelated with the
 * enclosing query: the reads of a trip's rows (its extras, its outfits'
 * days) carry it, so another user's trip reads nothing.
 */
function ownsTrip(id: number, ownerId: number): SQL {
  return sql`exists (select 1 from ${trip} where ${ownsTripWhere(id, ownerId)})`;
}

export interface TripSummary extends TripRow {
  outfits: number;
  extras: number;
}

// The trip row of the outer query, written out: in a single-table select
// Drizzle renders a column without its table (AGENTS.md Gotchas), so
// `${trip.id}` inside these subqueries would read the subquery's own id.
const OUTER_TRIP_ID = sql.raw('"trip"."id"');

/**
 * The owner's trips with their outfit and extras counts: those not over by
 * `today` first, soonest first, then the past ones, latest first. One
 * statement (trip_owner_id_starts_on_index). The page reads them all; the
 * API a `page` at a time (its offset cursor: the order moves with `today`,
 * so no keyset would hold across days anyway).
 */
export async function listTrips(
  db: Db,
  ownerId: number,
  today: IsoDate,
  page?: { offset: number; limit: number },
): Promise<TripSummary[]> {
  const query = db
    .select({
      ...tripColumns,
      outfits: sql<number>`(select count(*)::int from ${tripOutfit} o where o.trip_id = ${OUTER_TRIP_ID})`,
      extras: sql<number>`(select count(*)::int from ${tripItem} i where i.trip_id = ${OUTER_TRIP_ID})`,
    })
    .from(trip)
    .where(eq(trip.ownerId, ownerId))
    .orderBy(
      sql`${trip.endsOn} < ${today}`,
      sql`case when ${trip.endsOn} < ${today} then null else ${trip.startsOn} end`,
      desc(trip.startsOn),
      asc(trip.id),
    )
    .$dynamic();
  const rows = await (page
    ? query.limit(page.limit).offset(page.offset)
    : query);
  return rows.map(({ outfits, extras, ...row }) => ({
    ...tripRow(row),
    outfits,
    extras,
  }));
}

export async function createTrip(
  db: Queryable,
  ownerId: number,
  fields: TripFields,
): Promise<number> {
  const lock = ownerLockCte(db, ownerId);
  const [row] = await db
    .with(lock)
    .insert(trip)
    .values({ ownerId: lockedOwnerId(lock), ...fields })
    .returning({ id: trip.id });
  return row.id;
}

/**
 * A new trip, as the page's POST /trips and the API's create it, in one
 * transaction (#684): the insert (taking the owner's lock first); when the
 * form's picker or the API's `place` chose one and its `locate` allows it,
 * its destination located through setTripDestination, so the trip page
 * shows the forecast on first view and a failed create leaves nothing a
 * retry could duplicate (the caller names the destination after the place
 * either way, as the trip page's Find does); and the planner's unworn auto
 * entries on its days removed
 * (removeAutoEntries, the re-plan's rule: the planner never dresses a day
 * away; a person's or an agent's entry stays), from `today` on only:
 * a trip logged after the fact keeps the past plans a person can still
 * mark worn. `away` is how many went, `located` whether the place was.
 * createTrip alone is the bare insert the seed and fixtures write.
 */
export function createTripAt(
  db: Db,
  ownerId: number,
  fields: TripFields,
  place: NewTripPlace | null,
  today: IsoDate,
): Promise<NewTrip> {
  return db.transaction(async (tx) => {
    const id = await createTrip(tx, ownerId, fields);
    return finishNewTrip(tx, id, ownerId, fields, place, today);
  });
}

/**
 * A new trip's picked place (addTrip's): `locate` is asked once the trip
 * row is inserted, so a clientId retry or a 410 never asks it, and false
 * leaves the trip unlocated (the destination budget's charge, #863).
 */
export interface NewTripPlace {
  name: string;
  location: PickedLocation;
  locate: () => Promise<boolean>;
}

/** A trip createTripAt or createTripOnce wrote, or the retry's first. */
export interface NewTrip {
  id: number;
  away: number;
  located: boolean;
}

/** What a new trip carries beyond its row, in the creating transaction. */
async function finishNewTrip(
  tx: Queryable,
  id: number,
  ownerId: number,
  fields: TripFields,
  place: NewTripPlace | null,
  today: IsoDate,
): Promise<NewTrip> {
  const located = place !== null && (await place.locate());
  // Just inserted under the owner's lock this transaction holds: never false.
  if (located) await setTripDestination(tx, id, ownerId, place);
  const away = await removeAwayAutoEntries(tx, ownerId, fields, today);
  return { id, away, located };
}

/**
 * createTripAt for a create that carries the client's own id (the API's, a
 * retried offline create): see createOnce. A retry answers the first trip
 * as it was saved (`away` 0, `located` false, nothing else written, its
 * place's `locate` never asked), whatever the retry's
 * dates or place say; 'gone' for the id of a trip deleted since.
 */
export async function createTripOnce(
  db: Db,
  ownerId: number,
  fields: TripFields,
  place: NewTripPlace | null,
  today: IsoDate,
  clientId: string,
): Promise<{ row: NewTrip; created: boolean } | 'gone'> {
  return createOnce(
    () =>
      db.transaction(async (tx) => {
        const lock = ownerLockCte(tx, ownerId);
        const [row] = await tx
          .with(lock)
          .insert(trip)
          .values({ ownerId: lockedOwnerId(lock), ...fields, clientId })
          .onConflictDoNothing({ target: [trip.ownerId, trip.clientId] })
          .returning({ id: trip.id });
        return row
          ? finishNewTrip(tx, row.id, ownerId, fields, place, today)
          : undefined;
      }),
    async () => {
      const id = await tripIdOfClientId(db, ownerId, clientId);
      return id === undefined ? undefined : { id, away: 0, located: false };
    },
  );
}

/**
 * The owner's trip created with `clientId`, if one is: createTripOnce's
 * retry, and plan_trip_outfit's before it searches a new trip's place, so
 * a retry spends no search (#1501).
 */
export async function tripIdOfClientId(
  db: Queryable,
  ownerId: number,
  clientId: string,
): Promise<number | undefined> {
  const [first] = await db
    .select({ id: trip.id })
    .from(trip)
    .where(and(eq(trip.ownerId, ownerId), eq(trip.clientId, clientId)));
  return first?.id;
}

/**
 * The planner's unworn auto entries on a trip's days from `today` on, removed
 * (removeAutoEntries, the re-plan's rule); a trip wholly past sends nothing.
 * createTripAt's and updateTrip's, in their transaction. How many went.
 */
async function removeAwayAutoEntries(
  tx: Queryable,
  ownerId: number,
  days: Pick<TripFields, 'startsOn' | 'endsOn'>,
  today: IsoDate,
): Promise<number> {
  if (days.endsOn < today) return 0;
  // ISO dates compare correctly as strings.
  const from = days.startsOn < today ? today : days.startsOn;
  const removed = await removeAutoEntries(tx, ownerId, {
    from,
    to: days.endsOn,
  });
  return removed.entries;
}

/**
 * Every dated outfit of the trip `days` later (earlier when negative), each
 * row keeping its id, occasion and agent stamp. How many moved. In two
 * updates: the outfit-and-day index is checked row by row, so one would
 * collide where an outfit is on two nearby days. The first parks the rows
 * `clear` days on, past both the old dates and the new, for any `length`.
 */
async function moveTripDays(
  tx: Queryable,
  tripId: number,
  days: number,
  length: number,
): Promise<number> {
  const clear = Math.abs(days) + length;
  const shift = async (by: number) => {
    const { rowCount } = await tx
      .update(tripOutfit)
      .set({ day: sql`${tripOutfit.day} + ${by}::int` })
      .where(and(eq(tripOutfit.tripId, tripId), isNotNull(tripOutfit.day)));
    return rowCount ?? 0;
  };
  await shift(clear);
  return shift(days - clear);
}

/**
 * The trip form's save. A new destination name clears the location, which
 * described the old one (the trip page offers the search again). Dates that
 * move the whole trip (tripMovedBy) move its outfits' days with it
 * (moveTripDays: two more statements, only then). Otherwise the trip's
 * outfits on days the new dates leave out lose their day and stay on the
 * trip ("Any day"), so trip_outfit.day is always one of the trip's days;
 * one that would then be the outfit's second undated row goes, since the
 * outfit is on the trip already. New dates remove the planner's unworn
 * auto entries on them from `today` on, as a create does
 * (removeAwayAutoEntries, #684: one more statement, only then). 'not-found' when the trip is not the
 * owner's.
 *
 * Two statements in its transaction (#166), a move aside: the trip locked
 * and its destination and dates read, then every write to the trip in one. The writes judge the trip's
 * outfits, so they read them after the lock, never in its statement
 * (lockedTripCte). They touch disjoint rows: an outfit's rows leaving the
 * dates are all deleted but its first, which loses its day unless the
 * outfit has an undated row already (then that one goes too); so no row
 * is both deleted and undated, and no two undated rows collide.
 */
export function updateTrip(
  db: Queryable,
  id: number,
  ownerId: number,
  fields: TripFields,
  today: IsoDate,
): Promise<
  | {
      undated: number;
      moved: number;
      locationCleared: boolean;
      away: number;
    }
  | 'not-found'
> {
  return db.transaction(async (tx) => {
    const lock = ownerLockCte(tx, ownerId);
    const [current] = await tx
      .with(lock)
      .select({
        destination: trip.destination,
        startsOn: trip.startsOn,
        endsOn: trip.endsOn,
      })
      .from(trip)
      .where(and(ownsTripWhere(id, ownerId), ownerLocked(tx, lock)))
      .for('update', { of: trip });
    if (!current) return 'not-found';
    const locationCleared = current.destination !== fields.destination;
    const { startsOn, endsOn } = fields;
    const redated = current.startsOn !== startsOn || current.endsOn !== endsOn;
    const movedBy = tripMovedBy(current, fields);
    // Before the writes below, which then find no day outside the dates.
    const moved = movedBy
      ? await moveTripDays(tx, id, movedBy, daysBetween(startsOn, endsOn) + 1)
      : 0;
    const outside = (row: string) =>
      sql`(${sql.raw(row)}.day < ${startsOn} or ${sql.raw(row)}.day > ${endsOn})`;
    // Another row of the outfit keeps it on the trip: an undated one, or
    // an earlier one leaving the dates too.
    const kept = sql`exists (
      select 1 from ${tripOutfit} u
      where u.trip_id = o.trip_id and u.outfit_id = o.outfit_id and u.id <> o.id
      and (u.day is null or (${outside('u')} and u.id < o.id))
    )`;
    const leaving = sql`o.trip_id = ${id} and o.day is not null and ${outside('o')}`;
    const { rows } = await tx.execute<{ undated: number }>(sql`
      with saved as (
        update ${trip} set
          name = ${fields.name},
          destination = ${fields.destination},
          starts_on = ${startsOn},
          ends_on = ${endsOn},
          notes = ${fields.notes}
          ${locationCleared ? sql`, latitude = null, longitude = null, time_zone = null` : sql.empty()}
        where ${eq(trip.id, id)}
      ),
      removed as (
        delete from ${tripOutfit} o where ${leaving} and ${kept}
      ),
      undated as (
        update ${tripOutfit} o set day = null
        where ${leaving} and not ${kept}
        returning 1
      )
      select count(*)::int as undated from undated`);
    const away = redated
      ? await removeAwayAutoEntries(tx, ownerId, fields, today)
      : 0;
    return { undated: rows[0].undated, moved, locationCleared, away };
  });
}

/**
 * The destination picked from the geocoding search: its name, rounded
 * location and zone together, the one writer of all three (updateTrip only
 * clears them), so a zone never outlives its place (#678;
 * trip-location-writers.spec.ts). False when the trip is not the owner's.
 */
export async function setTripDestination(
  db: Queryable,
  id: number,
  ownerId: number,
  place: { name: string; location: PickedLocation },
): Promise<boolean> {
  const lock = ownerLockCte(db, ownerId);
  const updated = await db
    .with(lock)
    .update(trip)
    .set({
      destination: place.name,
      latitude: place.location.latitude,
      longitude: place.location.longitude,
      timeZone: place.location.timeZone,
    })
    .where(and(ownsTripWhere(id, ownerId), ownerLocked(db, lock)))
    .returning({ id: trip.id });
  return updated.length > 0;
}

/** Deletes the owner's trip; its outfits' links, extras and marks cascade (the outfits stay). */
export async function deleteTrip(
  db: Db,
  id: number,
  ownerId: number,
): Promise<boolean> {
  const lock = ownerLockCte(db, ownerId);
  const deleted = await db
    .with(lock)
    .delete(trip)
    .where(and(ownsTripWhere(id, ownerId), ownerLocked(db, lock)))
    .returning({ id: trip.id });
  return deleted.length > 0;
}

/** Where an outfit goes on a trip: one of its days, an occasion, both optional. */
export interface TripSlot {
  day?: IsoDate;
  occasion?: Occasion;
}

export type TripOutfitAdded = 'added' | 'already';

/** A day the trip does not have: its dates as locked, for the refusal to name (trip-actions.ts). */
export interface NotATripDay {
  notATripDay: { startsOn: IsoDate; endsOn: IsoDate };
}

/** Why a trip outfit write wrote nothing: no such trip of the owner's, or a day outside it. */
export type TripRefusal = 'no-trip' | NotATripDay;

/**
 * Inserts the trip outfit once (the partial unique indexes: the same outfit
 * on the same day, or without a day, is there already). The caller holds
 * the trip's lock and has checked the outfit is the owner's and the day the
 * trip's. Only pickForTrip's: its outfit is a pick of closet garments, so
 * complete (src/web/outfits/references.ts); a saved outfit goes through
 * addTripOutfit, which judges that.
 */
async function insertTripOutfit(
  tx: Queryable,
  tripId: number,
  outfitId: number,
  slot: TripSlot & { madeBy: WriteOrigin },
): Promise<TripOutfitAdded> {
  const inserted = await tx
    .insert(tripOutfit)
    .values({
      tripId,
      outfitId,
      day: slot.day ?? null,
      occasion: slot.occasion ?? null,
      plannedByTokenId: slot.madeBy.agentTokenId,
    })
    .onConflictDoNothing()
    .returning({ id: tripOutfit.id });
  return inserted.length > 0 ? 'added' : 'already';
}

/**
 * Whether a trip outfit may be for `day`: any day (none given) or one of
 * the trip's. addTripOutfit's statement asks the same in SQL.
 */
function isTripDay(
  trip: { startsOn: IsoDate; endsOn: IsoDate },
  day: IsoDate | undefined,
): boolean {
  return day === undefined || (day >= trip.startsOn && day <= trip.endsOn);
}

/** The trip locked, and `day` one of its days (when given). */
async function lockTripFor(
  tx: Queryable,
  tripId: number,
  ownerId: number,
  day: IsoDate | undefined,
): Promise<TripRefusal | undefined> {
  const locked = await lockTrip(tx, tripId, ownerId);
  if (!locked) return 'no-trip';
  return isTripDay(locked, day) ? undefined : notATripDay(locked);
}

function notATripDay(trip: {
  startsOn: IsoDate;
  endsOn: IsoDate;
}): NotATripDay {
  return { notATripDay: { startsOn: trip.startsOn, endsOn: trip.endsOn } };
}

/**
 * Adds the owner's saved outfit to their trip, for a day and occasion when
 * given (the add page, plan_trip_outfit). Idempotent: the same outfit on the
 * same day (or without one) again adds nothing and keeps the occasion it
 * has ('already'), the calendar's rule. The refusal is told in the order
 * the checks were made one by one: the trip, the day, the outfit; and an
 * outfit that may not be held (#335, outfitMayBeHeld: a piece not bought
 * yet, or the agent's proposal not the owner's yet) is refused
 * (refuseUnholdable), nothing added.
 *
 * Two statements in a transaction (lockedTripCte): the first locks the
 * trip, then the owner's outfit FOR KEY SHARE (what the insert's foreign
 * key takes anyway), and reads both; the second inserts only where the
 * outfit may be held (outfitMayBeHeld). **The completeness check must not share the lock's
 * statement:** an edit adding a piece holds the outfit FOR UPDATE
 * (updateOutfit), and a statement that waited for it still judges the
 * slots by the snapshot it took before the wait, so it would pack the
 * outfit the edit just made incomplete. The second statement's snapshot
 * is taken after the lock, so it sees the edit; an edit after it waits for
 * this commit and then finds the outfit held (slotMayNameSql).
 *
 * The outfit is read from outside the trip, so the first statement's
 * snapshot may still hold one deleted meanwhile: a row locked after a wait
 * is read again, so a deleted outfit drops out and the answer is
 * 'no-outfit', never the foreign key's 500. `exists (select 1 from
 * locked)` is a one-time filter that takes the owner's and the trip's
 * locks before the outfit's, the order every trip write keeps (deleteOutfit
 * takes the owner's lock first too, so the two take turns on it).
 */
export function addTripOutfit(
  db: Queryable,
  input: {
    tripId: number;
    ownerId: number;
    outfitId: number;
    madeBy: WriteOrigin;
  } & TripSlot,
): Promise<TripOutfitAdded | TripRefusal | 'no-outfit'> {
  return db.transaction(async (tx) => {
    const { rows } = await tx.execute<{
      startsOn: IsoDate;
      endsOn: IsoDate;
      owned: boolean;
    }>(sql`
      with ${lockedTripCte(tx, input.tripId, input.ownerId)},
      owned as (
        select ${outfit.id} as id from ${outfit}
        where ${and(eq(outfit.id, input.outfitId), eq(outfit.ownerId, input.ownerId))}
        and exists (select 1 from locked)
        for key share
      )
      select to_char(locked.starts_on, 'YYYY-MM-DD') as "startsOn",
        to_char(locked.ends_on, 'YYYY-MM-DD') as "endsOn",
        exists (select 1 from owned) as owned
      from locked`);
    const [found] = rows;
    if (!found) return 'no-trip';
    if (!isTripDay(found, input.day)) return notATripDay(found);
    if (!found.owned) return 'no-outfit';
    const outfitId = sql`${input.outfitId}::int`;
    const {
      rows: [written],
    } = await tx.execute<{
      added: boolean;
      toBuy: PieceToBuy[];
      pending: boolean;
    }>(sql`
      with added as (
        insert into ${tripOutfit} (trip_id, outfit_id, day, occasion, planned_by_token_id)
        select ${input.tripId}::int, ${outfitId}, ${input.day ?? null}::date,
          ${input.occasion ?? null}::text, ${input.madeBy.agentTokenId}::int
        where ${outfitMayBeHeld(outfitId)}
        on conflict do nothing
        returning 1
      )
      select exists (select 1 from added) as added,
        ${holdRefusalColumns(outfitId)}`);
    refuseUnholdable(input.outfitId, written);
    return written.added ? 'added' : 'already';
  });
}

/**
 * The gallery's pick for a trip (`?for=trip:ID[:day]`) and plan_trip_outfit
 * with garments: the idea becomes an outfit, once (pickIdea: reused when the
 * owner has one of exactly these garments), and goes on the trip, in one
 * transaction under the owner's lock and then the trip's (lockTrip takes
 * both, the order every trip write keeps; pickIdea's owner lock is then
 * held already). 'not-found' when a garment is not in
 * the owner's closet; nothing is written on any refusal.
 */
export function pickForTrip(
  db: Queryable,
  ownerId: number,
  input: {
    tripId: number;
    garmentIds: readonly number[];
    name?: string;
    origin: OutfitOrigin;
    madeBy: WriteOrigin;
  } & TripSlot,
): Promise<
  { outfit: PickResult; added: TripOutfitAdded } | TripRefusal | 'not-found'
> {
  return db.transaction(async (tx) => {
    const refused = await lockTripFor(tx, input.tripId, ownerId, input.day);
    if (refused) return refused;
    const picked = await pickIdea(tx, ownerId, {
      garmentIds: input.garmentIds,
      name: input.name,
      origin: input.origin,
      madeBy: input.madeBy,
    });
    if (picked === 'not-found') return 'not-found';
    const added = await insertTripOutfit(tx, input.tripId, picked.id, input);
    return { outfit: picked, added };
  });
}

/** A trip outfit where a move left it. */
export interface TripOutfitMoved {
  outfitId: number;
  day: IsoDate | null;
  occasion: Occasion | null;
  changed: boolean;
}

/**
 * Moves an outfit of the owner's trip to another day or occasion (null: any
 * day, any time; absent: as it is), the row kept, so nothing leaves the
 * packing list and nothing is pruned. A change is the person's, whoever
 * added the row: the agent's stamp goes, and unplan_outfit leaves it be.
 * A save that changes nothing writes nothing. 'already' when the outfit has
 * another row on that day (or without one): the two partial unique indexes'
 * rule, asked in the update rather than caught from them.
 *
 * The row and the other rows are read in statements after the one that
 * locks (lockedTripCte's rule), and every writer of trip outfits takes that
 * lock, so neither the day nor the collision can change before the commit.
 */
export function moveTripOutfit(
  db: Queryable,
  input: {
    tripId: number;
    tripOutfitId: number;
    ownerId: number;
    day?: IsoDate | null;
    occasion?: Occasion | null;
  },
): Promise<TripOutfitMoved | 'not-found' | 'already' | NotATripDay> {
  return db.transaction(async (tx) => {
    const locked = await lockTrip(tx, input.tripId, input.ownerId);
    if (!locked) return 'not-found';
    const row = await findTripOutfit(tx, input);
    if (!row) return 'not-found';
    const { outfitId } = row;
    const day = input.day === undefined ? row.day : input.day;
    const occasion =
      input.occasion === undefined ? row.occasion : input.occasion;
    if (!isTripDay(locked, day ?? undefined)) return notATripDay(locked);
    if (day === row.day && occasion === row.occasion) {
      return { outfitId, day, occasion, changed: false };
    }
    const { rowCount } = await tx
      .update(tripOutfit)
      .set({ day, occasion, plannedByTokenId: null })
      .where(
        and(
          eq(tripOutfit.id, input.tripOutfitId),
          sql`not exists (
            select 1 from ${tripOutfit} o
            where o.trip_id = ${input.tripId} and o.outfit_id = ${outfitId}
            and o.day is not distinct from ${day}::date
            and o.id <> ${input.tripOutfitId}
          )`,
        ),
      );
    if (!rowCount) return 'already';
    return { outfitId, day, occasion, changed: true };
  });
}

/**
 * Takes an outfit off the owner's trip (the outfit itself stays), and with
 * it the packed marks of garments no other outfit of the trip holds. Two
 * statements in its transaction (#166): the trip locked and the row
 * deleted (by its id, which a stale read cannot mistake), then the prune,
 * which judges the trip's outfits and so reads them after the lock
 * (lockedTripCte). `agentsOnly` (unplan_outfit): only a row an agent added
 * is deleted; one the person added is 'not-an-agents', nothing written.
 */
export function removeTripOutfit(
  db: Db,
  input: {
    tripId: number;
    tripOutfitId: number;
    ownerId: number;
    agentsOnly?: boolean;
  },
): Promise<
  { outfitId: number; unpacked: number } | 'not-found' | 'not-an-agents'
> {
  return db.transaction(async (tx) => {
    const { rows } = await tx.execute<{ outfitId: number }>(sql`
      with ${lockedTripCte(tx, input.tripId, input.ownerId)}
      delete from ${tripOutfit}
      where ${and(
        eq(tripOutfit.id, input.tripOutfitId),
        eq(tripOutfit.tripId, input.tripId),
        input.agentsOnly ? isNotNull(tripOutfit.plannedByTokenId) : undefined,
      )}
      and exists (select 1 from locked)
      returning ${tripOutfit.outfitId} as "outfitId"`);
    const [removed] = rows;
    if (!removed) {
      return input.agentsOnly && (await findTripOutfit(tx, input))
        ? 'not-an-agents'
        : 'not-found';
    }
    const unpacked = await prunePacked(tx, [input.tripId]);
    return { outfitId: removed.outfitId, unpacked };
  });
}

/** A trip outfit, as its "Wore it" and its move need it: which outfit, where on the trip. */
export async function findTripOutfit(
  db: Queryable,
  input: { tripId: number; tripOutfitId: number; ownerId: number },
): Promise<
  | {
      outfitId: number;
      name: string | null;
      day: IsoDate | null;
      occasion: Occasion | null;
      trip: { startsOn: IsoDate; endsOn: IsoDate };
    }
  | undefined
> {
  const [row] = await db
    .select({
      outfitId: tripOutfit.outfitId,
      name: outfit.name,
      day: tripOutfit.day,
      occasion: tripOutfit.occasion,
      startsOn: trip.startsOn,
      endsOn: trip.endsOn,
    })
    .from(tripOutfit)
    .innerJoin(outfit, eq(outfit.id, tripOutfit.outfitId))
    .innerJoin(trip, eq(trip.id, tripOutfit.tripId))
    .where(
      and(
        eq(tripOutfit.id, input.tripOutfitId),
        eq(tripOutfit.tripId, input.tripId),
        eq(trip.ownerId, input.ownerId),
      ),
    );
  return (
    row && {
      outfitId: row.outfitId,
      name: row.name,
      day: row.day,
      occasion: row.occasion,
      trip: { startsOn: row.startsOn, endsOn: row.endsOn },
    }
  );
}

/** A trip outfit's outfit and day (null: any day). */
export interface TripOutfitDay {
  outfitId: number;
  day: IsoDate | null;
}

/**
 * The owner's trip's outfits and their days, as a scalar subquery: the add
 * page reads it with the trip and offers those on the chosen day disabled
 * (outfitsOnDay). Every row, since which day is chosen depends on the
 * trip's dates: a trip holds a handful.
 */
export function tripOutfitDaysSql(
  tripId: number,
  ownerId: number,
): SQL<TripOutfitDay[]> {
  return sql<TripOutfitDay[]>`(
    select coalesce(
      json_agg(json_build_object('outfitId', ${tripOutfit.outfitId}, 'day', ${tripOutfit.day})),
      '[]'
    )
    from ${tripOutfit}
    where ${tripOutfit.tripId} = ${tripId} and ${ownsTrip(tripId, ownerId)}
  )`;
}

/** The outfits on the trip for `day` (null: without a day). */
export function outfitsOnDay(
  outfits: readonly TripOutfitDay[],
  day: IsoDate | null,
): Set<number> {
  return new Set(outfits.flatMap((o) => (o.day === day ? [o.outfitId] : [])));
}

/**
 * The outfits of the owner's marked worn on a day of their trip, each with
 * its worn entry (an outfit is on a day once:
 * outfit_calendar_owner_id_day_outfit_id_unique), as a scalar subquery: the
 * trip page's worn control and its Undo.
 */
export function outfitsWornOnTripSql(
  tripId: number,
  ownerId: number,
): SQL<{ outfitId: number; day: IsoDate; entryId: number }[]> {
  return sql<{ outfitId: number; day: IsoDate; entryId: number }[]>`(
    select coalesce(
      json_agg(json_build_object('outfitId', ${outfitCalendar.outfitId}, 'day', ${outfitCalendar.day}, 'entryId', ${outfitCalendar.id})),
      '[]'
    )
    from ${outfitCalendar}
    inner join ${trip} on ${and(
      eq(trip.id, tripId),
      eq(trip.ownerId, ownerId),
      sql`${outfitCalendar.day} between ${trip.startsOn} and ${trip.endsOn}`,
    )}
    where ${and(
      eq(outfitCalendar.ownerId, ownerId),
      isNotNull(outfitCalendar.wornAt),
    )}
  )`;
}

/** A dated trip outfit as the trip's weather judges it (tripForecast). */
export interface PlannedOutfit {
  /** The trip_outfit row's id. */
  id: number;
  outfitId: number;
  name: string | null;
  day: IsoDate;
  occasion: Occasion | null;
  garments: GarmentWeatherFields[];
}

/**
 * The trip's outfits of a day from `from` on, each with what the matching
 * reads of its garments (once each, however many slots hold it), as a
 * scalar subquery: tripForecast reads it with the weather's cache rows.
 */
export function plannedOutfitsSql(
  tripId: number,
  ownerId: number,
  from: IsoDate,
): SQL<PlannedOutfit[]> {
  return sql<PlannedOutfit[]>`(
    select coalesce(
      json_agg(json_build_object(
        'id', ${tripOutfit.id},
        'outfitId', ${outfit.id},
        'name', ${outfit.name},
        'day', ${tripOutfit.day},
        'occasion', ${tripOutfit.occasion},
        'garments', (
          select coalesce(
            json_agg(json_build_object(
              'category', ${garment.category},
              'type', ${garment.type},
              'fabricWeight', ${garment.fabricWeight},
              'warmth', ${garment.warmth},
              'waterResistant', ${garment.waterResistant}
            )),
            '[]'
          )
          from ${garment}
          where ${eq(garment.ownerId, ownerId)} and ${garment.id} in (
            select ${outfitSlot.garmentId} from ${outfitSlot}
            where ${eq(outfitSlot.outfitId, outfit.id)}
          )
        )
      )),
      '[]'
    )
    from ${tripOutfit}
    inner join ${outfit} on ${eq(outfit.id, tripOutfit.outfitId)}
    where ${and(
      eq(tripOutfit.tripId, tripId),
      eq(outfit.ownerId, ownerId),
      gte(tripOutfit.day, from),
    )}
  )`;
}

// ---- Extras -------------------------------------------------------------------

export interface TripItemRow {
  id: number;
  label: string;
  packed: boolean;
}

/** The trip's extras in the order added. */
export function tripItems(
  db: Queryable,
  tripId: number,
): Promise<TripItemRow[]> {
  return db
    .select({ id: tripItem.id, label: tripItem.label, packed: tripItem.packed })
    .from(tripItem)
    .where(eq(tripItem.tripId, tripId))
    .orderBy(asc(tripItem.id));
}

/**
 * The owner's trip's extras in the order added, as a scalar subquery: the
 * trip page reads them with the rest of the trip (tripModel).
 */
export function tripItemsSql(
  tripId: number,
  ownerId: number,
): SQL<TripItemRow[]> {
  return sql<TripItemRow[]>`(
    select coalesce(
      json_agg(
        json_build_object('id', ${tripItem.id}, 'label', ${tripItem.label}, 'packed', ${tripItem.packed})
        order by ${tripItem.id}
      ),
      '[]'
    )
    from ${tripItem}
    where ${tripItem.tripId} = ${tripId} and ${ownsTrip(tripId, ownerId)}
  )`;
}

/**
 * Inserts `labels` (in their order, so their ids ascend in it) on the
 * locked trip of the statement's `locked` CTE (lockedTripCte), unpacked; a
 * label the trip has, in any case, is skipped by the unique index. The
 * CTE `added`, a row per extra added.
 */
function addedItemsCte(labels: SQL): SQL {
  return sql`added as (
    insert into ${tripItem} (trip_id, label)
    select locked.id, given.label from locked, ${labels} as given(label, n)
    order by given.n
    on conflict do nothing
    returning 1
  )`;
}

/**
 * Adds extras (labels trimmed, never blank) unpacked; a label already on the
 * trip, in any case, adds nothing. The count added; 'not-found' when the
 * trip is not the owner's. One statement (lockedTripCte).
 */
export async function addTripItems(
  db: Queryable,
  tripId: number,
  ownerId: number,
  labels: readonly string[],
): Promise<number | 'not-found'> {
  const given = labels
    .map((label) => label.trim())
    .filter((label) => label.length > 0);
  const list = sql`unnest(array[${sql.join(
    given.map((label) => sql`${label}`),
    sql`, `,
  )}]::text[]) with ordinality`;
  const { rows } = await db.execute<{ found: boolean; added: number }>(sql`
    with ${lockedTripCte(db, tripId, ownerId)}, ${addedItemsCte(list)}
    select exists (select 1 from locked) as found,
      (select count(*)::int from added) as added`);
  const [{ found, added }] = rows;
  return found ? added : 'not-found';
}

/**
 * "Copy extras from a previous trip": the other trip's labels, unpacked, in
 * its order, those this trip has already skipped (so copying twice adds
 * nothing). Both trips must be the owner's, and not the same one; the count
 * added. One statement: the other trip's extras are read where they are
 * copied (lockedTripCte locks only this one, as the copy writes only here).
 */
export async function copyTripItems(
  db: Queryable,
  input: { fromTripId: number; toTripId: number; ownerId: number },
): Promise<number | 'not-found'> {
  const { fromTripId, toTripId, ownerId } = input;
  const from = sql`(
    select ${tripItem.label}, ${tripItem.id}
    from ${tripItem}
    where ${tripItem.tripId} = ${fromTripId} and ${ownsTrip(fromTripId, ownerId)}
    and ${fromTripId}::int <> ${toTripId}::int
  )`;
  const { rows } = await db.execute<{ found: boolean; added: number }>(sql`
    with ${lockedTripCte(db, toTripId, ownerId)}, ${addedItemsCte(from)}
    select exists (select 1 from locked)
        and ${ownsTrip(fromTripId, ownerId)}
        and ${fromTripId}::int <> ${toTripId}::int as found,
      (select count(*)::int from added) as added`);
  const [{ found, added }] = rows;
  return found ? added : 'not-found';
}

/**
 * The extras' autosave: checked ones packed, shown and unchecked ones not
 * (an id in both ends unpacked); ids of another trip's extras are ignored.
 * Answers the counts changed and the trip's extras as they now are (the
 * summary the autosave answers), in one statement (lockedTripCte): the
 * extras read from before the change, with the changed rows' new values.
 * 'not-found' when the trip is not the owner's.
 */
export async function setItemsPacked(
  db: Queryable,
  input: {
    tripId: number;
    ownerId: number;
    packed: readonly number[];
    unpacked: readonly number[];
  },
): Promise<
  { packed: number; unpacked: number; items: TripItemRow[] } | 'not-found'
> {
  const { tripId } = input;
  const unpacked = intArray(input.unpacked);
  const shown = intArray([...input.packed, ...input.unpacked]);
  const { rows } = await db.execute<{
    found: boolean;
    packed: number;
    unpacked: number;
    items: TripItemRow[];
  }>(sql`
    with ${lockedTripCte(db, tripId, input.ownerId)},
    changed as (
      update ${tripItem} set packed = not (${tripItem.id} = any(${unpacked}))
      where ${tripItem.tripId} = ${tripId} and exists (select 1 from locked)
      and ${tripItem.id} = any(${shown})
      -- only the rows it changes
      and ${tripItem.packed} = (${tripItem.id} = any(${unpacked}))
      returning ${tripItem.id} as id, ${tripItem.packed} as packed
    )
    select exists (select 1 from locked) as found,
      (select count(*)::int from changed where packed) as packed,
      (select count(*)::int from changed where not packed) as unpacked,
      (
        select coalesce(
          json_agg(
            json_build_object('id', i.id, 'label', i.label, 'packed', coalesce(changed.packed, i.packed))
            order by i.id
          ),
          '[]'
        )
        from ${tripItem} i left join changed on changed.id = i.id
        where i.trip_id = ${tripId} and exists (select 1 from locked)
      ) as items`);
  const [{ found, ...change }] = rows;
  return found ? change : 'not-found';
}

/** Removes one extra of the owner's trip; false when it is not theirs. */
export async function removeTripItem(
  db: Db,
  input: { tripId: number; itemId: number; ownerId: number },
): Promise<boolean> {
  const lock = ownerLockCte(db, input.ownerId);
  const removed = await db
    .with(lock)
    .delete(tripItem)
    .where(
      and(
        eq(tripItem.id, input.itemId),
        eq(tripItem.tripId, input.tripId),
        sql`exists (select 1 from ${trip} where ${trip.id} = ${tripItem.tripId} and ${trip.ownerId} = ${input.ownerId})`,
        ownerLocked(db, lock),
      ),
    )
    .returning({ id: tripItem.id });
  return removed.length > 0;
}

/** Another trip to copy extras from: its name and how many it has. */
export interface TripCopySource {
  id: number;
  name: string;
  extras: number;
}

/**
 * The owner's other trips that have extras, latest first: "Copy extras
 * from", as a scalar subquery the trip page reads with the trip.
 */
export function tripsWithItemsSql(
  ownerId: number,
  exceptTripId: number,
): SQL<TripCopySource[]> {
  const others = sql`(
    select ${trip.id}, ${trip.name}, ${trip.startsOn}, count(${tripItem.id})::int as extras
    from ${trip}
    inner join ${tripItem} on ${eq(tripItem.tripId, trip.id)}
    where ${and(eq(trip.ownerId, ownerId), sql`${trip.id} <> ${exceptTripId}`)}
    group by ${trip.id}
  )`;
  return sql<TripCopySource[]>`(
    select coalesce(
      json_agg(
        json_build_object('id', other.id, 'name', other.name, 'extras', other.extras)
        order by other.starts_on desc, other.id desc
      ),
      '[]'
    )
    from ${others} other
  )`;
}

// ---- The changes feed ------------------------------------------------------------

/** A trip's outfit as stored: the outfit, and the day and occasion it is for. */
interface StoredTripOutfit {
  id: number;
  outfitId: number;
  day: IsoDate | null;
  occasion: Occasion | null;
  /** The agent that put it on the trip (#682), null for the person. */
  agent: AgentLabel | null;
}

/** A trip as the changes feed carries it (tripsByIds, trip-resource.ts). */
export interface SyncedTripRow extends TripRow {
  outfits: StoredTripOutfit[];
  extras: TripItemRow[];
  /** Every packed mark, by garment id: a mark whose garment left the list is ignored by the reads. */
  packedGarmentIds: number[];
}

/**
 * The trips with these ids, each with its outfits, extras and packed marks,
 * in one statement whatever their owners (the changes feed's page,
 * src/web/sync/feed.ts, which read the ids from the owner's own wardrobe
 * in the same snapshot: trips are owner-only). Each of the three tables is
 * the trip's sync child, so a tick or an outfit added resends the trip.
 */
export async function tripsByIds(
  db: Queryable,
  ids: readonly number[],
): Promise<SyncedTripRow[]> {
  const rows = await db
    .select({
      ...tripColumns,
      outfits: sql<StoredTripOutfit[]>`(
        select coalesce(json_agg(json_build_object(
          'id', ${tripOutfit.id},
          'outfitId', ${tripOutfit.outfitId},
          'day', ${tripOutfit.day},
          'occasion', ${tripOutfit.occasion},
          'agent', ${agentLabelSql(tripOutfit.plannedByTokenId, OWNER_READS)}
        ) order by ${tripOutfit.id}), '[]')
        from ${tripOutfit} where ${tripOutfit.tripId} = ${trip.id}
      )`,
      extras: sql<TripItemRow[]>`(
        select coalesce(json_agg(json_build_object(
          'id', ${tripItem.id}, 'label', ${tripItem.label}, 'packed', ${tripItem.packed}
        ) order by ${tripItem.id}), '[]')
        from ${tripItem} where ${tripItem.tripId} = ${trip.id}
      )`,
      packedGarmentIds: sql<number[]>`array(
        select ${tripGarmentPacked.garmentId} from ${tripGarmentPacked}
        where ${tripGarmentPacked.tripId} = ${trip.id}
        order by ${tripGarmentPacked.garmentId}
      )`,
    })
    .from(trip)
    .where(inArray(trip.id, [...ids]));
  return rows.map(({ outfits, extras, packedGarmentIds, ...columns }) => ({
    ...tripRow(columns),
    outfits,
    extras,
    packedGarmentIds,
  }));
}
