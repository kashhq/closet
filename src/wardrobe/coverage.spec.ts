import { describe, expect, it } from 'vitest';
import type { DayForecast } from '../weather/forecast';
import { weatherBand, weatherNeeds } from '../weather/match';
import {
  type ClosetPiece,
  dressSituations,
  LOOKALIKE_GROUP_MAX,
  matchesTarget,
  matchPlan,
  OVER_TARGET_FACTOR,
  overRepresented,
  type PlanTarget,
} from './coverage';
import type { IdeaGarment } from './generator';
import type { Occasion } from './occasions';
import { builtInCategoriesOf, type GarmentRole } from './properties';

let nextId = 1;

/** A target: tops of any type, colour and material, one wanted. */
function target(fields: Partial<PlanTarget> = {}): PlanTarget {
  return {
    id: nextId++,
    category: 'tops',
    type: null,
    colors: [],
    materials: [],
    warmth: null,
    formality: null,
    quantity: 1,
    priority: 'medium',
    ...fields,
  };
}

/** A closet garment: a plain white cotton tee in good shape. */
function piece(fields: Partial<ClosetPiece> = {}): ClosetPiece {
  return {
    id: nextId++,
    category: 'tops',
    type: 't-shirt',
    colors: ['white'],
    materials: ['cotton'],
    warmth: 2,
    formality: 2,
    quantity: 1,
    condition: 'good',
    ...fields,
  };
}

describe('matchesTarget', () => {
  it('needs the category, and the type when the item names one', () => {
    expect(matchesTarget(target(), piece())).toBe(true);
    expect(matchesTarget(target({ category: 'bottoms' }), piece())).toBe(false);
    expect(matchesTarget(target({ type: 't-shirt' }), piece())).toBe(true);
    expect(matchesTarget(target({ type: 'shirt' }), piece())).toBe(false);
    expect(
      matchesTarget(target({ type: 'shirt' }), piece({ type: null })),
    ).toBe(false);
  });

  it('needs every colour and material the item names, and allows more', () => {
    const breton = piece({ colors: ['white', 'blue'] });
    expect(matchesTarget(target({ colors: ['blue'] }), breton)).toBe(true);
    expect(matchesTarget(target({ colors: ['white', 'blue'] }), breton)).toBe(
      true,
    );
    expect(matchesTarget(target({ colors: ['black'] }), breton)).toBe(false);
    expect(matchesTarget(target({ materials: ['cotton'] }), piece())).toBe(
      true,
    );
    expect(matchesTarget(target({ materials: ['merino'] }), piece())).toBe(
      false,
    );
  });

  it('needs warmth and formality inside the item’s ranges; unset on the garment is outside', () => {
    const heavy = target({ warmth: { min: 3, max: 5 } });
    expect(matchesTarget(heavy, piece({ warmth: 3 }))).toBe(true);
    expect(matchesTarget(heavy, piece({ warmth: 2 }))).toBe(false);
    expect(matchesTarget(heavy, piece({ warmth: null }))).toBe(false);
    const smart = target({ formality: { min: 3, max: 4 } });
    expect(matchesTarget(smart, piece({ formality: 4 }))).toBe(true);
    expect(matchesTarget(smart, piece({ formality: 1 }))).toBe(false);
    expect(matchesTarget(target(), piece({ warmth: null }))).toBe(true);
  });
});

describe('matchPlan', () => {
  it('owns an item when its copies reach the quantity, partly below it, and misses it with none', () => {
    const tees = target({ quantity: 3 });
    const socks = target({ category: 'accessories', quantity: 6 });
    const coat = target({ category: 'outerwear' });
    const [a, b, c] = matchPlan(
      [tees, socks, coat],
      [
        piece({ quantity: 3 }),
        piece({ category: 'accessories', type: null, quantity: 4 }),
      ],
    );
    expect(a).toMatchObject({
      status: 'owned',
      have: 3,
      need: 3,
      reason: null,
    });
    expect(b).toMatchObject({
      status: 'partly',
      have: 4,
      need: 6,
      reason: 'too-few-copies',
    });
    expect(c).toMatchObject({
      status: 'missing',
      have: 0,
      reason: 'nothing-matches',
      fulfilledBy: [],
    });
  });

  it('answers the items in the order they were given', () => {
    const items = [target({ category: 'bags' }), target(), target()];
    expect(matchPlan(items, [piece()]).map((m) => m.itemId)).toEqual(
      items.map((item) => item.id),
    );
  });

  it('counts a replace_soon garment as a gap to refill, and says so', () => {
    const merino = target({ type: 'sweater', colors: ['grey'] });
    const pilling = piece({
      type: 'sweater',
      colors: ['grey'],
      condition: 'replace_soon',
    });
    const [match] = matchPlan([merino], [pilling]);
    expect(match).toMatchObject({
      status: 'missing',
      have: 0,
      reason: 'replace-soon',
      replaceSoon: [pilling.id],
      fulfilledBy: [],
    });
    // Beside a good copy it is the rest of the gap.
    const good = piece({ type: 'sweater', colors: ['grey'] });
    const [two] = matchPlan([{ ...merino, quantity: 2 }], [pilling, good]);
    expect(two).toMatchObject({
      status: 'partly',
      have: 1,
      reason: 'replace-soon',
      replaceSoon: [pilling.id],
    });
  });

  it('counts a needs_repair garment as owned, flagged', () => {
    const jeans = target({ category: 'bottoms' });
    const torn = piece({ category: 'bottoms', condition: 'needs_repair' });
    const [match] = matchPlan([jeans], [torn]);
    expect(match).toMatchObject({
      status: 'owned',
      fulfilledBy: [{ garmentId: torn.id, copies: 1, needsRepair: true }],
    });
  });

  it('lets one garment fulfil one item, and names the item that took it', () => {
    const first = target();
    const second = target();
    const tee = piece();
    const [a, b] = matchPlan([first, second], [tee]);
    expect(a.status).toBe('owned');
    expect(b).toMatchObject({
      status: 'missing',
      reason: 'taken-by-other-items',
      takenBy: [{ garmentId: tee.id, itemId: first.id }],
    });
  });

  it('never splits a garment’s copies between items', () => {
    const [a, b] = matchPlan(
      [target({ quantity: 1 }), target({ quantity: 1 })],
      [piece({ quantity: 3 })],
    );
    expect(a).toMatchObject({ status: 'owned', have: 3 });
    expect(b.status).toBe('missing');
  });

  it('lets the item with fewer candidates choose first, so a specific item is not starved by a general one', () => {
    // Listed first and high priority, "any tee" would take the only heavy
    // one if items chose in order.
    const anyTee = target({ type: 't-shirt', priority: 'high' });
    const heavyTee = target({
      type: 't-shirt',
      warmth: { min: 3, max: 5 },
      priority: 'low',
    });
    const light = piece({ warmth: 2 });
    const heavy = piece({ warmth: 3 });
    const [a, b] = matchPlan([anyTee, heavyTee], [heavy, light]);
    expect(a.fulfilledBy.map((f) => f.garmentId)).toEqual([light.id]);
    expect(b.fulfilledBy.map((f) => f.garmentId)).toEqual([heavy.id]);
  });

  it('breaks a tie in candidates by priority, then by the item’s id', () => {
    const low = target({ priority: 'low' });
    const high = target({ priority: 'high' });
    const tee = piece();
    const [a, b] = matchPlan([low, high], [tee]);
    expect(b.status).toBe('owned');
    expect(a.status).toBe('missing');
    const [c, d] = matchPlan([target(), target()], [tee]);
    expect(c.status).toBe('owned');
    expect(d.status).toBe('missing');
  });

  it('prefers the closest garment: fewest extra colours and materials, then good condition, then the oldest', () => {
    const navy = target({ colors: ['blue'], materials: ['cotton'] });
    const stripe = piece({ colors: ['white', 'blue'] });
    const plain = piece({ colors: ['blue'] });
    const blend = piece({ colors: ['blue'], materials: ['cotton', 'linen'] });
    expect(
      matchPlan([navy], [stripe, blend, plain])[0].fulfilledBy[0].garmentId,
    ).toBe(plain.id);
    const torn = piece({ colors: ['blue'], condition: 'needs_repair' });
    const fine = piece({ colors: ['blue'] });
    expect(matchPlan([navy], [torn, fine])[0].fulfilledBy[0].garmentId).toBe(
      fine.id,
    );
    const older = piece({ colors: ['blue'] });
    const newer = piece({ colors: ['blue'] });
    expect(matchPlan([navy], [newer, older])[0].fulfilledBy[0].garmentId).toBe(
      older.id,
    );
  });

  it('takes garments until the quantity is reached, and no more', () => {
    const [match] = matchPlan(
      [target({ quantity: 2 })],
      [piece(), piece(), piece()],
    );
    expect(match.fulfilledBy).toHaveLength(2);
    expect(match.have).toBe(2);
  });
});

describe('overRepresented', () => {
  const runner = (fields: Partial<ClosetPiece> = {}) =>
    piece({
      category: 'footwear',
      type: 'sneakers',
      colors: ['black'],
      ...fields,
    });

  it('flags a target’s matches past twice its quantity, counted in copies', () => {
    const tees = [piece(), piece({ quantity: 2 })];
    const wanted = target({ type: 't-shirt' });
    expect(overRepresented([wanted], tees)).toEqual([
      {
        target: wanted.id,
        allowed: OVER_TARGET_FACTOR,
        counted: 3,
        garmentIds: tees.map((g) => g.id),
      },
    ]);
    // Two copies for one wanted is a spare, not too many.
    expect(overRepresented([wanted], [piece({ quantity: 2 })])).toEqual([]);
    expect(
      overRepresented([target({ type: 't-shirt', quantity: 2 })], tees),
    ).toEqual([]);
  });

  it('flags more garments of one kind than the default when no target names them', () => {
    const runners = [runner(), runner(), runner({ quantity: 3 })];
    const white = runner({ colors: ['white'] });
    expect(overRepresented([], [...runners, white])).toEqual([
      {
        target: null,
        allowed: LOOKALIKE_GROUP_MAX,
        counted: 3,
        garmentIds: runners.map((g) => g.id),
      },
    ]);
    // Two of a kind is the default's most; no colours is never a kind.
    expect(overRepresented([], runners.slice(0, 2))).toEqual([]);
    const untagged = [1, 2, 3].map(() => runner({ colors: [] }));
    expect(overRepresented([], untagged)).toEqual([]);
  });

  it('leaves a kind a target names to the target, never judged twice', () => {
    const runners = [runner(), runner(), runner()];
    const pairs = target({ category: 'footwear', quantity: 2 });
    expect(overRepresented([pairs], runners)).toEqual([]);
    const one = target({ category: 'footwear' });
    expect(overRepresented([one], runners)).toEqual([
      expect.objectContaining({ target: one.id, counted: 3 }),
    ]);
  });
});

describe('dressSituations', () => {
  function drawn(role: GarmentRole): IdeaGarment {
    return {
      id: nextId++,
      role,
      category: builtInCategoriesOf(role)[0],
      type: null,
      colors: ['black'],
      pattern: 'solid',
      formality: 2,
      weather: { role, warmth: 2, waterResistant: false, rainGear: false },
      idleDays: null,
    };
  }

  /** A day at `feelsLike` °C every hour, rainy or not. */
  function day(date: string, feelsLike: number, rain = false): DayForecast {
    const chance = rain ? 80 : 0;
    return {
      day: date,
      code: 1,
      high: feelsLike,
      low: feelsLike,
      precipitationChance: chance,
      hours: Array.from({ length: 24 }, (_, hour) => ({
        hour,
        feelsLike,
        precipitationChance: chance,
        code: 1,
      })),
    };
  }

  const on = (occasion: Occasion, forecast: DayForecast) => ({
    occasion,
    day: forecast.day,
    needs: weatherNeeds(forecast, occasion, 0)!,
  });

  const casual = {
    pool: (['top', 'bottom', 'footwear'] as const).map((role) => drawn(role)),
    avoid: [],
    rules: [],
  };

  it('judges days the matching reads alike once, and finds an outfit that fits', () => {
    const mild = [day('2026-12-01', 21), day('2026-12-02', 21.5)];
    const [first, second] = mild.map((d) => on('all-day', d));
    expect(weatherBand(first.needs)).toBe(weatherBand(second.needs));
    const situations = dressSituations([first, second], casual);
    expect(situations).toHaveLength(1);
    expect(situations[0]).toMatchObject({
      days: ['2026-12-01', '2026-12-02'],
      feelsLike: { min: 21, max: 21.5 },
    });
    expect(situations[0].idea?.problems).toEqual([]);
  });

  it('says what the closest outfit misses, in occasion order', () => {
    const [allDay, work] = dressSituations(
      [
        on('work', day('2026-12-01', 21)),
        on('all-day', day('2026-12-02', 12, true)),
      ],
      casual,
    );
    expect(allDay.occasion).toBe('all-day');
    expect(allDay.idea?.problems).toContain('needs-water-resistance');
    expect(work.occasion).toBe('work');
    expect(work.idea?.problems).toEqual(['too-casual']);
  });

  it('judges each occasion alone without the weather, and tells no outfit from no activewear', () => {
    const situations = dressSituations(
      (['all-day', 'workout'] as const).map((occasion) => ({
        occasion,
        day: null,
        needs: null,
      })),
      { pool: [drawn('top')], avoid: [], rules: [] },
    );
    expect(situations).toEqual([
      expect.objectContaining({
        occasion: 'all-day',
        days: [],
        idea: undefined,
        noActivewear: false,
      }),
      expect.objectContaining({
        occasion: 'workout',
        idea: undefined,
        noActivewear: true,
      }),
    ]);
  });
});
