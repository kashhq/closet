import { asc, eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { addDays, type IsoDate } from '../../src/calendar-date';
import {
  garment,
  outfit,
  outfitCalendar,
  outfitSlot,
  trip,
  tripOutfit,
} from '../../src/db/schema';
import { keyOf } from '../../src/wardrobe/generator';
import type { OutfitOrigin } from '../../src/wardrobe/outfit-origin';
import { ideasFor } from '../../src/web/gallery/ideas';
import { pickIdea } from '../../src/web/outfits/pick';
import { planDays, planMyWeek } from '../../src/web/week-plan/plan';
import { BY_PERSON } from '../../src/web/write-origin';
import { asFixture, createTestApp, type TestApp } from './harness';

/**
 * What counts as an outfit already had (savedSlotsSql): kept ones and
 * one-offs still coming always, one-offs worn lately while anything else is
 * left, older ones not at all, so a small closet keeps getting ideas.
 */

const TODAY = '2026-10-05';

describe('outfits already had', () => {
  let t: TestApp;
  let tees: number[];
  let jeans: number;

  const garmentIn = async (name: string, category: string) => {
    const res = await t.inject({
      method: 'POST',
      url: '/wardrobe',
      payload: {
        name,
        category,
        props: '1',
        formality: '2',
        pattern: 'solid',
        color: ['black'],
      },
    });
    expect(res.statusCode).toBe(302);
    return Number(
      /^\/wardrobe\/(\d+)\?/.exec(String(res.headers.location))![1],
    );
  };

  const pick = async (
    garmentIds: number[],
    origin: OutfitOrigin,
    day?: IsoDate,
  ) => {
    const picked = await pickIdea(t.db, t.owner.id, {
      garmentIds,
      origin,
      plan: day ? { day, occasion: 'all-day' } : undefined,
      madeBy: BY_PERSON,
    });
    if (picked === 'not-found') throw new Error('not-found');
    return picked;
  };

  const ideas = () =>
    ideasFor(
      { db: t.db, weather: undefined },
      t.owner.id,
      {
        today: TODAY,
        day: TODAY,
        occasion: 'all-day',
        seed: 1,
        offset: 0,
        limit: 10,
      },
      new Date(`${TODAY}T12:00:00Z`),
    );

  /** The tops of today's ideas (each with the one pair of jeans). */
  const offered = async () =>
    (await ideas()).ideas
      .map((idea) => idea.garments.find((g) => g.id !== jeans)!.id)
      .sort((a, b) => a - b);

  beforeAll(async () => {
    t = await createTestApp();
    tees = [];
    for (const name of ['Tee A', 'Tee B', 'Tee C']) {
      tees.push(await garmentIn(name, 'tops'));
    }
    jeans = await garmentIn('Jeans', 'bottoms');
  });

  afterAll(() => t?.cleanup());

  beforeEach(async () => {
    await asFixture(t.db, async (tx) => {
      await tx.delete(outfitCalendar);
      await tx.delete(trip);
      await tx.delete(outfit);
    });
  });

  it('offers an old one-off again, a recent one only when nothing else is left, a coming one never', async () => {
    const [a, b, c] = tees;
    await pick([a, jeans], 'idea', addDays(TODAY, -40));
    await pick([b, jeans], 'planner', addDays(TODAY, -5));
    await pick([c, jeans], 'idea', addDays(TODAY, 3));
    expect(await offered()).toEqual([a]);

    // Nothing else left: the two worn lately come back, the coming one not.
    await pick([a, jeans], 'idea', addDays(TODAY, -28));
    expect(await offered()).toEqual([a, b]);
  });

  it('counts a trip as the calendar does', async () => {
    const [a, b, c] = tees;
    const ended = async (ends: IsoDate, top: number) => {
      const { id: outfitId } = await pick([top, jeans], 'idea');
      await asFixture(t.db, async (tx) => {
        const [row] = await tx
          .insert(trip)
          .values({
            ownerId: t.owner.id,
            name: 'Away',
            startsOn: addDays(ends, -2),
            endsOn: ends,
          })
          .returning({ id: trip.id });
        await tx.insert(tripOutfit).values({ tripId: row.id, outfitId });
      });
    };
    await ended(addDays(TODAY, -40), a);
    await ended(addDays(TODAY, -5), b);
    await ended(TODAY, c);
    expect(await offered()).toEqual([a]);
  });

  it('never offers a kept outfit or a declined proposal, and says why nothing is left', async () => {
    const [a, b, c] = tees;
    await pick([a, jeans], 'person', addDays(TODAY, -90));
    await pick([b, jeans], 'person');
    const declined = await pick([c, jeans], 'agent');
    await asFixture(t.db, (tx) =>
      tx
        .update(outfit)
        .set({ proposedAt: new Date(), reaction: 'declined' })
        .where(eq(outfit.id, declined.id)),
    );
    expect(await ideas()).toMatchObject({
      ideas: [],
      emptyReason: 'nothing-new',
    });

    for (const url of ['/outfits/ideas', '/']) {
      const res = await t.inject({ method: 'GET', url });
      expect(res.statusCode, url).toBe(200);
      expect(res.body, url).toContain('No new ideas');
      expect(res.body, url).not.toContain('Ideas need a clean top');
    }
  });

  it('still plans the week of a closet whose every outfit has been worn', async () => {
    for (const [i, top] of tees.entries()) {
      await pick([top, jeans], 'planner', addDays(TODAY, -1 - i));
    }
    const template = await t.inject({
      method: 'POST',
      url: '/auth/profile/week',
      payload: Object.fromEntries(
        [0, 1, 2, 3, 4, 5, 6].map((day) => [`day-${day}`, 'all-day']),
      ),
    });
    expect(template.statusCode).toBeLessThan(400);
    const result = await planMyWeek(t.db, t.owner.id, {
      today: TODAY,
      hour: 8,
      days: planDays(TODAY),
      forecast: { days: new Map(), offset: 0 },
    });
    // All three, each once: the week itself never repeats one.
    expect(result.planned.map((p) => keyOf(p.garments)).sort()).toEqual(
      tees.map((top) => keyOf([{ id: top }, { id: jeans }])).sort(),
    );
  });

  it('does not take a one-off that lost a garment for the outfit of what is left', async () => {
    const [a] = tees;
    const belt = await garmentIn('Belt', 'accessories');
    const old = await pick([a, jeans, belt], 'planner', addDays(TODAY, -40));
    await asFixture(t.db, (tx) =>
      tx.delete(garment).where(eq(garment.id, belt)),
    );
    const again = await pick([a, jeans], 'planner', TODAY);
    expect(again.alreadySaved).toBe(false);
    expect(again.id).not.toBe(old.id);
    const slots = await t.db
      .select({ garmentId: outfitSlot.garmentId })
      .from(outfitSlot)
      .where(eq(outfitSlot.outfitId, again.id))
      .orderBy(asc(outfitSlot.position));
    expect(slots.map((s) => s.garmentId)).toEqual([a, jeans]);
  });
});
