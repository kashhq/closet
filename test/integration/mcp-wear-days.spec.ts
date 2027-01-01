import { asc, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { garment, garmentWear } from '../../src/db/schema';
import { addDays } from '../../src/calendar-date';
import { createGarment } from './garments';
import { createTestApp, type TestApp } from './harness';
import { callTool, createAccessToken, tool } from './mcp';

/**
 * mark_worn and mark_washed for an earlier day of the API's window, and
 * mark_worn's undo (worn false).
 */

describe('MCP wear and wash days', () => {
  let t: TestApp;
  let token: string;

  const day = (back: number) => addDays(t.today(), -back);
  const newTop = (name: string) => createGarment(t, { name, category: 'tops' });
  const wears = (garmentId: number) =>
    t.db
      .select({
        day: garmentWear.day,
        entry: garmentWear.outfitCalendarId,
        wornAt: garmentWear.wornAt,
      })
      .from(garmentWear)
      .where(eq(garmentWear.garmentId, garmentId))
      .orderBy(asc(garmentWear.day), asc(garmentWear.id));
  const needsWash = async (garmentId: number) => {
    const { garments } = await tool<{
      garments: { id: number; needsWash: boolean }[];
    }>(t, token, 'laundry_status');
    return garments.find((g) => g.id === garmentId)?.needsWash ?? false;
  };

  beforeAll(async () => {
    t = await createTestApp();
    token = await createAccessToken(t);
  });

  afterAll(() => t?.cleanup());

  it('records a wear of an earlier day, with no instant, and undoes it once', async () => {
    const id = await newTop('Blue shirt');
    const args = { garmentId: id, date: day(1) };
    expect(await tool(t, token, 'mark_worn', args)).toEqual({
      garmentId: id,
      day: day(1),
      worn: true,
      changed: true,
    });
    expect(await wears(id)).toEqual([
      { day: day(1), entry: null, wornAt: null },
    ]);
    const { garments } = await tool<{
      garments: { id: number; lastWorn: string | null }[];
    }>(t, token, 'get_wardrobe');
    expect(garments.find((g) => g.id === id)?.lastWorn).toBe(day(1));

    const undo = { ...args, worn: false };
    expect(await tool(t, token, 'mark_worn', undo)).toMatchObject({
      worn: false,
      changed: true,
    });
    expect(await tool(t, token, 'mark_worn', undo)).toMatchObject({
      worn: false,
      changed: false,
    });
    expect(await wears(id)).toEqual([]);
  });

  it('takes 7 days back, and refuses 8 and tomorrow, writing nothing', async () => {
    const id = await newTop('Window shirt');
    for (const date of [day(8), day(-1)]) {
      for (const [name, args] of [
        ['mark_worn', { garmentId: id, date }],
        ['mark_worn', { garmentId: id, date, worn: false }],
        ['mark_washed', { garmentIds: [id], date }],
      ] as const) {
        const answer = await callTool(t, token, name, args);
        expect(answer.isError, `${name} ${date}`).toBe(true);
      }
    }
    expect(await wears(id)).toEqual([]);
    const [row] = await t.db
      .select({ washed: garment.lastWashedOn })
      .from(garment)
      .where(eq(garment.id, id));
    expect(row.washed).toBeNull();

    await tool(t, token, 'mark_worn', { garmentId: id, date: day(7) });
    expect(await wears(id)).toMatchObject([{ day: day(7) }]);
  });

  it('undoes an entry’s wears only by its entryId, keeping the single wear', async () => {
    const id = await newTop('Office shirt');
    const outfit = await tool<{ id: number }>(t, token, 'create_outfit', {
      name: 'Office',
      garmentIds: [id],
    });
    await tool(t, token, 'schedule_outfit', {
      outfitId: outfit.id,
      date: t.today(),
    });
    const { entries } = await tool<{ entries: { id: number }[] }>(
      t,
      token,
      'get_calendar',
      { from: t.today(), to: t.today() },
    );
    const entryId = entries[0].id;
    await tool(t, token, 'mark_worn', { entryId });

    // Only the entry's wear that day: not the garment's to take back.
    expect(
      await tool(t, token, 'mark_worn', { garmentId: id, worn: false }),
    ).toMatchObject({ worn: false, changed: false });
    expect(await wears(id)).toMatchObject([{ entry: entryId }]);

    await tool(t, token, 'mark_worn', { garmentId: id });
    expect(await tool(t, token, 'mark_worn', { entryId, worn: false })).toEqual(
      {
        entryId,
        worn: false,
        changed: true,
        garmentsRecorded: 1,
      },
    );
    expect(await wears(id)).toMatchObject([{ day: t.today(), entry: null }]);
    expect(
      await tool(t, token, 'mark_worn', { entryId, worn: false }),
    ).toMatchObject({ changed: false });

    const dated = await callTool(t, token, 'mark_worn', {
      entryId,
      date: t.today(),
    });
    expect(dated.isError).toBe(true);
    expect(await wears(id)).toHaveLength(1);
  });

  it('dates a wash: a later wear stays due, and a wash never moves back', async () => {
    const [monday, sunday] = await Promise.all([
      newTop('Worn after the wash'),
      newTop('Worn on wash day'),
    ]);
    await tool(t, token, 'mark_worn', { garmentId: monday, date: day(1) });
    await tool(t, token, 'mark_worn', { garmentId: sunday, date: day(2) });
    const garmentIds = [monday, sunday];
    const wash = async (date: string) => {
      const { washed, changed } = await tool<{
        washed: number[];
        changed: number[];
      }>(t, token, 'mark_washed', { garmentIds, date });
      return { washed: new Set(washed), changed: new Set(changed) };
    };
    const both = new Set(garmentIds);
    expect(await wash(day(2))).toEqual({ washed: both, changed: both });
    expect(await needsWash(monday)).toBe(true);
    expect(await needsWash(sunday)).toBe(false);

    expect(await wash(day(3))).toEqual({ washed: both, changed: new Set() });
    expect(await needsWash(monday)).toBe(true);
    expect(await needsWash(sunday)).toBe(false);
  });
});
