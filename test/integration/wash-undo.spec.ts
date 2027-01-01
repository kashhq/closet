import { randomUUID } from 'node:crypto';
import { asc, eq, inArray } from 'drizzle-orm';
import type { InjectOptions } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { garment, garmentWear, wardrobeShare } from '../../src/db/schema';
import { addDays } from '../../src/calendar-date';
import type { StatusUndo } from '../../src/web/announce';
import {
  asFixture,
  createTestApp,
  hxLocationPath,
  type TestApp,
  unescapeHtml,
  userIdOf,
} from './harness';
import { undoFromToast } from './toast-undo';

/**
 * Undo of a wash (POST /laundry/restore): the toast of the laundry, of
 * select mode's Mark washed and of a garment's Washed puts the earlier wash
 * back, once, by a token only the washer holds, and never over a later one.
 */
describe('Undo of a wash', () => {
  let t: TestApp;
  const daysAgo = (days: number) => addDays(t.today(), -days);

  beforeAll(async () => {
    t = await createTestApp();
  });

  afterAll(() => t?.cleanup());

  /** Closet tops of the owner's, each last washed as given (null: never). */
  const tops = async (
    ...washes: ({ day: string; at: string | null } | null)[]
  ): Promise<number[]> => {
    const rows = await asFixture(t.db, (tx) =>
      tx
        .insert(garment)
        .values(
          washes.map((wash) => ({
            shareableId: randomUUID(),
            ownerId: t.owner.id,
            name: 'Undo top',
            category: 'tops' as const,
            lastWashedOn: wash?.day ?? null,
            washedAt: wash?.at ? new Date(wash.at) : null,
          })),
        )
        .returning({ id: garment.id }),
    );
    return rows.map((row) => row.id);
  };

  const washesOf = (ids: number[]) =>
    t.db
      .select({ day: garment.lastWashedOn, at: garment.washedAt })
      .from(garment)
      .where(inArray(garment.id, ids))
      .orderBy(asc(garment.id));

  const send = (
    url: string,
    payload: InjectOptions['payload'] = {},
    headers: Record<string, string> = {},
  ) => t.inject({ method: 'POST', url, payload, headers });

  const undo = (token: string, cookie?: string) =>
    send(
      '/laundry/restore',
      { token },
      { 'hx-request': 'true', ...(cookie && { cookie }) },
    );

  /** Washes on the laundry page; the token its redirect carries. */
  const launder = async (ids: number[], query = '', cookie?: string) => {
    const res = await send(
      `/laundry${query}`,
      { ids: ids.map(String) },
      cookie ? { cookie } : {},
    );
    expect(res.statusCode).toBe(303);
    const token = new URL(res.headers.location!, 'http://x').searchParams.get(
      'undo',
    );
    return { location: res.headers.location!, token: token! };
  };

  it('puts back each garment’s own earlier wash from the laundry toast, and keeps a wear logged since', async () => {
    const earlier = { day: daysAgo(9), at: `${daysAgo(9)}T15:00:00.000Z` };
    const ids = await tops(earlier, { day: daysAgo(3), at: null }, null, {
      day: t.today(),
      at: null,
    });
    const before = await washesOf(ids);
    // The one already washed today (no instant) does not move, so it is not
    // in the snapshot.
    const { location } = await launder(ids);
    expect((await washesOf(ids)).map((w) => w.day)).toEqual(
      ids.map(() => t.today()),
    );
    await asFixture(t.db, (tx) =>
      tx
        .insert(garmentWear)
        .values({ ownerId: t.owner.id, garmentId: ids[2], day: t.today() }),
    );

    const tapped = await undoFromToast(t, location, 'laundry-toast');
    expect(tapped.action).toBe('/laundry/restore');
    expect(tapped.path).toBe('/laundry');
    expect(tapped.said).toContain('Wash undone');
    expect(await washesOf(ids)).toEqual(before);
    const page = (await t.inject({ method: 'GET', url: '/laundry' })).body;
    expect(page).toContain(`name="ids" value="${ids[2]}" checked=""`);
    expect(t.logs.ops('garments.wash.undone').at(-1)).toMatchObject({
      restored: 3,
      asked: 3,
    });

    // The token is spent.
    const again = await undo(String(tapped.fields.token));
    expect(again.statusCode).toBe(404);
    expect(String(again.headers['hx-trigger'])).toContain(
      'Too late to undo that wash',
    );
  });

  it('keeps a forgotten day added on Days worn since, which the undone wash had covered', async () => {
    const [id] = await tops({ day: daysAgo(9), at: null });
    const hamper = async () =>
      (await t.inject({ method: 'GET', url: '/laundry' })).body;
    const due = `name="ids" value="${id}" checked=""`;
    const { token } = await launder([id]);
    const added = await send(`/wardrobe/${id}/wears`, {
      day: daysAgo(3),
      worn: '1',
    });
    expect(added.statusCode).toBe(303);
    expect(await hamper()).not.toContain(due);

    expect((await undo(token)).statusCode).toBe(200);
    expect(await hamper()).toContain(due);
    const wears = await t.db
      .select({ day: garmentWear.day })
      .from(garmentWear)
      .where(eq(garmentWear.garmentId, id));
    expect(wears).toEqual([{ day: daysAgo(3) }]);
    const page = await t.inject({ method: 'GET', url: `/wardrobe/${id}` });
    expect(page.body).toContain('Worn once');
  });

  it('offers no Undo, and leaves untouched, what the wash did not move', async () => {
    const at = new Date().toISOString();
    const later = { day: addDays(t.today(), 1), at };
    const [unmoved, moved] = await tops(later, null);
    const nothing = await launder([unmoved]);
    expect(nothing.location).toBe('/laundry?washed=1');

    const { token } = await launder([unmoved, moved]);
    await undo(token);
    expect((await washesOf([unmoved, moved])).map((w) => w.day)).toEqual([
      later.day,
      null,
    ]);
  });

  it('never rolls back a later wash, and restores an instant to the microsecond', async () => {
    const [kept, rewashed] = await tops(null, null);
    await asFixture(t.db, (tx) =>
      tx.execute(
        `update garment set last_washed_on = '${daysAgo(2)}', washed_at = '${daysAgo(2)}T10:00:00.123456Z' where id = ${kept}`,
      ),
    );
    const micros = async () =>
      (
        await t.db.execute(
          `select washed_at::text as at from garment where id = ${kept}`,
        )
      ).rows[0];
    const before = await micros();
    const { token } = await launder([kept, rewashed]);
    // A second wash of one, from another device.
    await new Promise((resolve) => setTimeout(resolve, 5));
    await launder([rewashed]);
    const second = await washesOf([rewashed]);

    const res = await undo(token);
    expect(res.statusCode).toBe(200);
    expect(await micros()).toEqual(before);
    expect(await washesOf([rewashed])).toEqual(second);
    expect(t.logs.ops('garments.wash.undone').at(-1)).toMatchObject({
      restored: 1,
      asked: 2,
    });
  });

  it('says so when every garment was washed again since', async () => {
    const ids = await tops(null);
    const first = await launder(ids);
    await new Promise((resolve) => setTimeout(resolve, 5));
    await launder(ids);
    const res = await undo(first.token);
    expect(String(res.headers['hx-trigger'])).toContain('Washed again since');
    expect((await washesOf(ids))[0].day).toBe(t.today());
  });

  it('forgets a token once its time is up', async () => {
    const ids = await tops(null);
    const { token } = await launder(ids);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 31_000);
    try {
      expect((await undo(token)).statusCode).toBe(404);
    } finally {
      clock.mockRestore();
    }
    expect((await washesOf(ids))[0].day).toBe(t.today());
  });

  it('is the washer’s alone: a partner undoes their own, never past the share', async () => {
    const email = 'undo-partner@example.com';
    const partner = await t.register(email);
    const granteeId = await userIdOf(t, email);
    await asFixture(t.db, (tx) =>
      tx.insert(wardrobeShare).values({
        grantorId: t.owner.id,
        granteeId,
        permission: 'MANAGE',
        acceptedAt: new Date(),
        createdAt: new Date(),
      }),
    );
    const q = `?ownerId=${t.owner.id}`;
    const ids = await tops(null);

    const first = await launder(ids, q, partner);
    // The owner cannot spend the partner's token.
    expect((await undo(first.token)).statusCode).toBe(404);
    const undone = await undo(first.token, partner);
    expect(undone.statusCode).toBe(200);
    expect(hxLocationPath(undone)).toBe(`/laundry${q}`);
    expect((await washesOf(ids))[0].day).toBeNull();

    const second = await launder(ids, q, partner);
    await asFixture(t.db, (tx) =>
      tx.delete(wardrobeShare).where(eq(wardrobeShare.granteeId, granteeId)),
    );
    expect((await undo(second.token, partner)).statusCode).toBe(404);
    expect((await washesOf(ids))[0].day).toBe(t.today());
  });

  it('comes back to select mode with the selection still checked', async () => {
    const ids = await tops({ day: daysAgo(4), at: null }, null);
    const res = await send('/wardrobe/bulk/washed?category=tops', {
      ids: ids.map(String),
    });
    const tapped = await undoFromToast(t, res.headers.location!, 'bulk-toast');
    expect(tapped.action).toBe('/laundry/restore');
    expect(tapped.path).toBe(
      `/wardrobe?category=tops&select=1&selected=${ids[0]}%2C${ids[1]}`,
    );
    expect((await washesOf(ids)).map((w) => w.day)).toEqual([daysAgo(4), null]);
  });

  it('is offered by a garment’s Washed, and not to a replayed offline tap', async () => {
    const [tapped, replayed] = await tops(null, null);
    const res = await send(
      `/wardrobe/${tapped}/washed`,
      {},
      { 'hx-request': 'true' },
    );
    const said = JSON.parse(String(res.headers['hx-trigger'])) as {
      'closet:status': { undo: StatusUndo };
    };
    const offered = said['closet:status'].undo;
    expect(offered).toMatchObject({
      action: '/laundry/restore',
      fields: { returnTo: `/wardrobe/${tapped}` },
    });
    const back = await send(offered.action, offered.fields, {
      'hx-request': 'true',
    });
    expect(hxLocationPath(back)).toBe(`/wardrobe/${tapped}`);
    expect((await washesOf([tapped]))[0].day).toBeNull();

    const replay = await send(
      `/wardrobe/${replayed}/washed`,
      {},
      {
        'x-closet-queued': String(t.owner.id),
        'idempotency-key': randomUUID(),
      },
    );
    expect(replay.statusCode).toBe(204);
    expect(replay.headers['hx-trigger']).toBeUndefined();
  });

  it('sends no one off the site', async () => {
    const ids = await tops(null);
    const { token } = await launder(ids);
    const res = await send('/laundry/restore', {
      token,
      returnTo: '//evil.example/',
    });
    expect(res.statusCode).toBe(303);
    expect(unescapeHtml(res.headers.location!)).toBe('/laundry');
  });
});
