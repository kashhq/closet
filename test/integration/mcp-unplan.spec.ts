import { randomUUID } from 'node:crypto';
import { asc, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { addDays } from '../../src/calendar-date';
import {
  file,
  outfit,
  outfitCalendar,
  selfie,
  tripGarmentPacked,
  tripOutfit,
} from '../../src/db/schema';
import { insertPhotoRow } from '../../src/web/files/queries';
import { setEntryWorn } from '../../src/web/wears/queries';
import { deviceToken } from './api';
import { createGarment } from './garments';
import { asFixture, createTestApp, type TestApp } from './harness';
import { interleave } from './interleave';
import { callTool, createAccessToken, tool } from './mcp';

/**
 * unplan_outfit: the agent takes back an entry or a trip outfit an agent
 * planned. Everything else is refused with the rows as they were.
 */
describe('MCP unplan_outfit', () => {
  let t: TestApp;
  let token: string;
  let device: string;
  let top: number;
  let bottom: number;
  let outfitId: number;
  let days = 0;

  /** A day no other test plans on, past the week planner's window. */
  const freeDay = () => addDays(t.today(), 10 + days++);

  const entryOn = async (day: string) => {
    const [row] = await t.db
      .select()
      .from(outfitCalendar)
      .where(eq(outfitCalendar.day, day));
    return row;
  };
  const agentEntry = async (day = freeDay()) => {
    await tool(t, token, 'schedule_outfit', { outfitId, date: day });
    return entryOn(day);
  };
  const outfitExists = async (id: number) =>
    (await t.db.$count(outfit, eq(outfit.id, id))) === 1;

  /** The call is refused with `message`, every row it could touch unchanged. */
  const refused = async (args: Record<string, unknown>, message: RegExp) => {
    const rows = async () => ({
      entries: await t.db
        .select()
        .from(outfitCalendar)
        .orderBy(asc(outfitCalendar.id)),
      onTrips: await t.db.select().from(tripOutfit).orderBy(asc(tripOutfit.id)),
      selfies: await t.db.select().from(selfie).orderBy(asc(selfie.id)),
      files: await t.db.select().from(file).orderBy(asc(file.id)),
      outfits: await t.db.$count(outfit),
    });
    const before = await rows();
    const unlink = vi.spyOn(t.photos, 'deleteVariants');
    const answer = await callTool(t, token, 'unplan_outfit', args);
    expect(answer.isError).toBe(true);
    expect(answer.value.error).toMatch(message);
    expect(await rows()).toEqual(before);
    expect(unlink).not.toHaveBeenCalled();
    unlink.mockRestore();
  };

  beforeAll(async () => {
    t = await createTestApp();
    token = await createAccessToken(t);
    device = (await deviceToken(t)).token;
    top = await createGarment(t, { name: 'Shirt', category: 'tops' });
    bottom = await createGarment(t, { name: 'Jeans', category: 'bottoms' });
    ({ id: outfitId } = await tool<{ id: number }>(t, token, 'create_outfit', {
      garmentIds: [top, bottom],
    }));
  });

  afterAll(() => t?.cleanup());

  it('takes an agent’s entry off the calendar, keeping its outfit, once', async () => {
    const entry = await agentEntry();
    // Another of the owner's agents: a reconnect is a new token.
    const reconnected = await createAccessToken(t, { name: 'Reconnected' });
    expect(
      await tool(t, reconnected, 'unplan_outfit', { entryId: entry.id }),
    ).toEqual({
      entryId: entry.id,
      date: entry.day,
      outfitId,
      outfitRemoved: false,
    });
    expect(await entryOn(entry.day)).toBeUndefined();
    expect(await outfitExists(outfitId)).toBe(true);
    await refused({ entryId: entry.id }, /^Calendar entry not found$/);
  });

  it('takes a one-off its entry made with it, unless the outfit moved to another day first', async () => {
    const pick = async () => {
      const extra = await createGarment(t, { name: 'Tee', category: 'tops' });
      const day = freeDay();
      const { id } = await tool<{ id: number }>(t, token, 'pick_outfit', {
        garmentIds: [extra, bottom],
        date: day,
      });
      return { id, entryId: (await entryOn(day)).id };
    };
    const dropped = await pick();
    expect(
      await tool(t, token, 'unplan_outfit', { entryId: dropped.entryId }),
    ).toMatchObject({ outfitRemoved: true });
    expect(await outfitExists(dropped.id)).toBe(false);

    const moved = await pick();
    const day = freeDay();
    await tool(t, token, 'schedule_outfit', { outfitId: moved.id, date: day });
    expect(
      await tool(t, token, 'unplan_outfit', { entryId: moved.entryId }),
    ).toMatchObject({ outfitRemoved: false });
    expect(await entryOn(day)).toMatchObject({ outfitId: moved.id });
  });

  it('refuses the person’s entry and the week planner’s', async () => {
    const day = freeDay();
    const planned = await t.api(device, {
      method: 'POST',
      url: '/api/v1/calendar-entries',
      payload: { outfitId, day },
    });
    expect(planned.statusCode, planned.body).toBe(201);
    await refused({ entryId: (await entryOn(day)).id }, /owner's own choice/);

    const [auto] = await asFixture(t.db, (tx) =>
      tx
        .insert(outfitCalendar)
        .values({
          ownerId: t.owner.id,
          outfitId,
          day: freeDay(),
          occasion: 'all-day',
          plannedBy: 'auto',
        })
        .returning({ id: outfitCalendar.id }),
    );
    await refused({ entryId: auto.id }, /plan_week with undo/);
  });

  it('refuses a worn entry, and still once it is marked not worn', async () => {
    const { id: entryId } = await agentEntry(t.today());
    await tool(t, token, 'mark_worn', { entryId });
    await refused({ entryId }, /^Marked worn/);
    await tool(t, token, 'mark_worn', { entryId, worn: false });
    await refused({ entryId }, /owner's own choice/);
  });

  it('refuses an entry the owner marks worn while the call waits', async () => {
    const entry = await agentEntry(addDays(t.today(), -1));
    const [, answer] = await interleave(
      t.db,
      (tx) =>
        setEntryWorn(tx, {
          entryId: entry.id,
          ownerId: t.owner.id,
          worn: true,
          at: new Date(),
          today: t.today(),
        }),
      () => callTool(t, token, 'unplan_outfit', { entryId: entry.id }),
    );
    expect(answer.value.error).toMatch(/^Marked worn/);
    expect(await entryOn(entry.day)).toMatchObject({ id: entry.id });
  });

  it('refuses an unworn entry holding a selfie, its row and bytes kept', async () => {
    const entry = await agentEntry();
    await asFixture(t.db, async (tx) => {
      const photoId = await insertPhotoRow(tx, {
        fileName: `${randomUUID()}.webp`,
        createdOn: new Date().toISOString(),
        createdById: t.owner.id,
      });
      await tx.insert(selfie).values({
        ownerId: t.owner.id,
        day: entry.day,
        photoId,
        outfitCalendarId: entry.id,
      });
    });
    await refused({ entryId: entry.id }, /owner's selfie/);
  });

  it('takes an agent’s outfit off a trip with the packed marks only it needed, never the person’s', async () => {
    const { tripId } = await tool<{ tripId: number }>(
      t,
      token,
      'plan_trip_outfit',
      {
        newTrip: {
          name: 'Austin',
          startsOn: addDays(t.today(), 200),
          endsOn: addDays(t.today(), 202),
        },
        outfitId,
      },
    );
    const other = await createGarment(t, { name: 'Polo', category: 'tops' });
    const { id: personal } = await tool<{ id: number }>(
      t,
      token,
      'create_outfit',
      { garmentIds: [other, bottom] },
    );
    const added = await t.inject({
      method: 'POST',
      url: `/trips/${tripId}/outfits`,
      payload: { outfitId: String(personal) },
    });
    expect(added.statusCode, added.body).toBeLessThan(400);
    await asFixture(t.db, (tx) =>
      tx
        .insert(tripGarmentPacked)
        .values([top, bottom].map((garmentId) => ({ tripId, garmentId }))),
    );
    const onTrip = async (id: number) => {
      const [row] = await t.db
        .select()
        .from(tripOutfit)
        .where(eq(tripOutfit.outfitId, id));
      return row;
    };
    const agents = await onTrip(outfitId);
    const persons = await onTrip(personal);
    expect(persons.plannedByTokenId).toBeNull();

    await refused(
      { tripId, tripOutfitId: persons.id },
      /^The owner put this outfit on the trip/,
    );
    // The ids of another trip's outfit do not match.
    await refused(
      { tripId: tripId + 1, tripOutfitId: agents.id },
      /^Trip not found$/,
    );
    const args = { tripId, tripOutfitId: agents.id };
    expect(await tool(t, token, 'unplan_outfit', args)).toEqual({
      ...args,
      outfitId,
      unpacked: 1,
    });
    expect(await onTrip(outfitId)).toBeUndefined();
    expect(await outfitExists(outfitId)).toBe(true);
    expect(
      await t.db
        .select({ garmentId: tripGarmentPacked.garmentId })
        .from(tripGarmentPacked)
        .where(eq(tripGarmentPacked.tripId, tripId)),
    ).toEqual([{ garmentId: bottom }]);
    await refused(args, /^Trip not found$/);
  });

  it('answers another user’s ids as not found', async () => {
    const entry = await agentEntry();
    const { tripId } = await tool<{ tripId: number }>(
      t,
      token,
      'plan_trip_outfit',
      {
        newTrip: {
          name: 'Oslo',
          startsOn: addDays(t.today(), 220),
          endsOn: addDays(t.today(), 221),
        },
        outfitId,
      },
    );
    const [onTrip] = await t.db
      .select()
      .from(tripOutfit)
      .where(eq(tripOutfit.tripId, tripId));
    const stranger = await createAccessToken(t, {
      cookie: await t.register('stranger@example.com'),
    });
    for (const [args, message] of [
      [{ entryId: entry.id }, 'Calendar entry not found'],
      [{ tripId, tripOutfitId: onTrip.id }, 'Trip not found'],
    ] as const) {
      const answer = await callTool(t, stranger, 'unplan_outfit', args);
      expect(answer).toEqual({ isError: true, value: { error: message } });
    }
    expect(await entryOn(entry.day)).toEqual(entry);
    expect(await t.db.$count(tripOutfit, eq(tripOutfit.id, onTrip.id))).toBe(1);
  });

  it('refuses neither form, both, and half a trip form', async () => {
    const { id: entryId } = await agentEntry();
    for (const args of [
      {},
      { entryId, tripId: 1, tripOutfitId: 1 },
      { entryId, tripOutfitId: 1 },
      { tripId: 1 },
    ]) {
      await refused(args, /^Give either entryId/);
    }
  });
});
