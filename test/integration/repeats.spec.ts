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
 * What counts as an outfit already had (savedSlotsSql): ones still coming
 * and the agent's that are not the owner's always, kept ones while anything
 * new is left, ones worn lately while anything else is left, older one-offs
 * not at all, so a small closet keeps getting ideas.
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

  const proposal = (id: number, reaction: 'declined' | 'proposed' | 'loved') =>
    asFixture(t.db, (tx) =>
      tx
        .update(outfit)
        .set({ proposedAt: new Date(), reaction })
        .where(eq(outfit.id, id)),
    );

  it('offers kept outfits once nothing new is left, rested ones before ones worn lately', async () => {
    const [a, b, c] = tees;
    await pick([a, jeans], 'person', addDays(TODAY, -90));
    await pick([b, jeans], 'person', addDays(TODAY, -5));
    await pick([c, jeans], 'idea', addDays(TODAY, -5));
    expect(await offered()).toEqual([a]);

    // A proposal the owner loved is theirs, so it comes back as theirs do.
    const loved = await pick([a, jeans], 'agent', addDays(TODAY, -2));
    await proposal(loved.id, 'loved');
    expect(await offered()).toEqual([a, b, c]);
  });

  it('never offers an outfit still coming or a proposal not the owner’s, and says why nothing is left', async () => {
    const [a, b, c] = tees;
    // Coming on the app's own clock too, which the pages read.
    await pick([a, jeans], 'person', addDays(t.today(), 2));
    await proposal((await pick([b, jeans], 'agent')).id, 'proposed');
    await proposal((await pick([c, jeans], 'agent')).id, 'declined');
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

describe('a closet whose every combination is saved', () => {
  let t: TestApp;
  /** Each of the 16 saved outfits' ids, a belt in every one. */
  let savedIds: number[];
  let belt: number;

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

  const outfitIds = async () =>
    (
      await t.db.select({ id: outfit.id }).from(outfit).orderBy(asc(outfit.id))
    ).map((row) => row.id);

  beforeAll(async () => {
    t = await createTestApp();
    const pairs: Record<string, number[]> = {};
    for (const [category, count] of [
      ['tops', 4],
      ['bottoms', 2],
      ['footwear', 2],
    ] as const) {
      pairs[category] = [];
      for (let i = 0; i < count; i += 1) {
        pairs[category].push(await garmentIn(`${category} ${i}`, category));
      }
    }
    belt = await garmentIn('Belt', 'accessories');
    for (const top of pairs.tops) {
      for (const bottom of pairs.bottoms) {
        for (const shoes of pairs.footwear) {
          await pickIdea(t.db, t.owner.id, {
            garmentIds: [top, bottom, shoes, belt],
            origin: 'person',
            plan: undefined,
            madeBy: BY_PERSON,
          });
        }
      }
    }
    savedIds = await outfitIds();
    expect(savedIds).toHaveLength(16);
  });

  afterAll(() => t?.cleanup());

  it('shows Today an idea: a saved outfit, belt and all', async () => {
    const res = await t.inject({ method: 'GET', url: '/' });
    const cards = [...res.body.matchAll(/data-idea="([\d,]+)"/g)].map((m) =>
      m[1].split(',').map(Number),
    );
    expect(cards).toHaveLength(3);
    for (const card of cards) expect(card).toContain(belt);
  });

  it('plans the week from the saved outfits, and Undo keeps them', async () => {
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
    // The wash limit of the four tops, as with nothing saved.
    expect(result.planned).toHaveLength(4);
    const entries = await t.db
      .select({ outfitId: outfitCalendar.outfitId })
      .from(outfitCalendar);
    const planned = entries.map((entry) => entry.outfitId);
    expect(new Set(planned).size).toBe(4);
    for (const id of planned) expect(savedIds).toContain(id);
    expect(await outfitIds()).toEqual(savedIds);

    const undo = await t.inject({
      method: 'POST',
      url: `/calendar/plan-week/${result.weekPlanId}/undo`,
    });
    expect(undo.statusCode).toBe(303);
    expect(await t.db.$count(outfitCalendar)).toBe(0);
    expect(await outfitIds()).toEqual(savedIds);
  });
});
