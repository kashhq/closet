import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as random from '../random';
import { generateIdeas, type IdeaGarment, MAX_DRAWS } from './generator';
import {
  BEST_OUTFITS,
  bestOutfits,
  goesWith,
  OUTFIT_COUNT_CAP,
  outfitCount,
} from './goes-with';
import type { OutfitRule } from './outfit-rules';
import {
  builtInCategoriesOf,
  type Formality,
  type GarmentColor,
  type GarmentRole,
} from './properties';

/**
 * When the generator stops drawing (#168). Every page it gives is the one
 * MAX_DRAWS draws would (generator-output.spec.ts pins that); these prove it
 * stops as soon as no further draw can change the page, counting the
 * draws through the seeded sequence's `weighted` (one per template, one per
 * open role).
 */

let draws = 0;
/** Sequences the always-rules' repair keyed (one a mended base). */
let repairs = 0;

vi.mock('../random', async (importOriginal) => {
  const actual = await importOriginal<typeof random>();
  return {
    ...actual,
    seededRandom: (...key: (string | number)[]) => {
      if (key[0] === 'generator-repair') repairs += 1;
      const sequence = actual.seededRandom(...key);
      return {
        ...sequence,
        weighted: (weights: readonly number[]) => {
          draws += 1;
          return sequence.weighted(weights);
        },
      };
    },
  };
});

beforeEach(() => {
  draws = 0;
  repairs = 0;
});

let nextId = 1;

function garment(
  role: GarmentRole,
  colors: GarmentColor[] = ['black'],
  formality: Formality | null = 2,
): IdeaGarment {
  return {
    id: nextId++,
    role,
    category: builtInCategoriesOf(role)[0],
    type: null,
    colors,
    pattern: 'solid',
    formality,
    weather: { role, warmth: 2, waterResistant: false, rainGear: false },
    idleDays: null,
  };
}

/** Tops, bottoms and shoes enough that the draws never walk every base. */
function closet(formality: Formality = 2): IdeaGarment[] {
  return [
    ...Array.from({ length: 20 }, () => garment('top', ['white'], formality)),
    ...Array.from({ length: 15 }, () => garment('bottom', ['blue'], formality)),
    ...Array.from({ length: 10 }, () =>
      garment('footwear', ['black'], formality),
    ),
  ];
}

const DRAWS_PER_BASE = 4; // the template, then top, bottom and footwear

describe('when the generator stops drawing (#168)', () => {
  it('draws until a page and one more fit', () => {
    const page = generateIdeas({
      seed: 1,
      pool: closet(),
      formality: { min: 2, max: 3 },
      offset: 0,
      limit: 6,
    });
    expect(page.ideas).toHaveLength(6);
    expect(page.more).toBe(true);
    expect(draws).toBe(7 * DRAWS_PER_BASE);
  });

  it('never draws for locks that break a hard rule', () => {
    const red = garment('top', ['red']);
    const green = garment('bottom', ['green']);
    const yellow = garment('footwear', ['yellow']);
    const page = generateIdeas({
      seed: 1,
      pool: closet(),
      locked: [red, green, yellow],
      offset: 0,
      limit: 6,
    });
    expect(page).toEqual({ ideas: [], more: false });
    expect(draws).toBe(0);
  });

  it('never draws when a never-rule leaves a role nothing beside the locks (#21)', () => {
    // Every bottom is blue, and the locked top is red.
    const red = garment('top', ['red']);
    const never: OutfitRule = {
      kind: 'never',
      a: { by: 'color', color: 'red' },
      b: { by: 'color', color: 'blue' },
    };
    const page = generateIdeas({
      seed: 1,
      pool: closet(),
      locked: [red],
      rules: [never],
      offset: 0,
      limit: 6,
    });
    expect(page).toEqual({ ideas: [], more: false });
    expect(draws).toBe(0);
  });

  it('mends each base that breaks an always-rule once, before judging it (#21)', () => {
    const top = garment('top');
    const bottom = garment('bottom');
    const shoes = [
      garment('footwear'),
      garment('footwear'),
      garment('footwear'),
    ];
    const loafers = garment('footwear', ['brown']);
    const always: OutfitRule = {
      kind: 'always',
      a: { by: 'garment', garmentId: top.id },
      b: { by: 'garment', garmentId: loafers.id },
    };
    const page = generateIdeas({
      seed: 1,
      pool: [bottom, ...shoes, loafers],
      locked: [top],
      rules: [always],
      offset: 0,
      limit: 6,
    });
    // The four bases are drawn; the three without the loafers are mended
    // into the one with them, judged once.
    expect(page.ideas.map((idea) => idea.garments)).toEqual([
      [top, bottom, loafers],
    ]);
    expect(repairs).toBe(3);
  });

  it('stops once every combination was drawn', () => {
    const small = [
      garment('top'),
      garment('top'),
      garment('bottom'),
      garment('footwear'),
      garment('footwear'),
    ];
    const page = generateIdeas({ seed: 1, pool: small, offset: 0, limit: 50 });
    expect(page.ideas).toHaveLength(4);
    expect(draws).toBeLessThan(MAX_DRAWS / 10);
  });

  it('stops at the best score any idea can reach, when none can fit', () => {
    // A dressy wishlist blazer judged at its own formality (4) against a
    // closet of 2s: every idea misses by the same 3 steps a garment, so
    // the first page and one more at that floor settle it.
    const blazer = garment('layer', ['black'], 4);
    const page = generateIdeas({
      seed: 1,
      pool: closet(2),
      locked: [blazer],
      formality: { min: 4, max: 4 },
      offset: 0,
      limit: 1,
    });
    expect(page.ideas[0].score).toBe(6);
    expect(draws).toBe(2 * DRAWS_PER_BASE);
  });

  it('checks a layer that never makes the item\'s formality in a few draws ("Goes with my closet")', () => {
    const item = garment('top', ['white'], 3);
    const casualLayers = [
      garment('layer', ['grey'], 1),
      garment('layer', ['beige'], 1),
    ];
    const found = goesWith({
      item,
      closet: [...closet(3), ...casualLayers],
      avoid: [],
      rules: [],
      seed: item.id,
    });
    const layers = found.roles.find((role) => role.role === 'layer')!;
    expect(layers.goes).toBe(2);
    expect(layers.best.every((p) => !p.atFormality)).toBe(true);
    // Three a base with the top locked: the template, a bottom, a shoe. The
    // item's own search walks every draw (it counts outfits); each layer
    // check stops within a few, where it used to walk every draw too.
    expect(draws).toBeLessThan(MAX_DRAWS * 3 + 100);
  });

  it('ends a layer check at its first outfit at the best score, not a second', () => {
    // One bottom and one shoe of the item's formality: one outfit of 48 is
    // at the floor, so a search for two of them walks every base.
    const item = garment('top', ['white'], 3);
    const others = [
      ...Array.from({ length: 5 }, () => garment('bottom', ['black'], 1)),
      ...Array.from({ length: 7 }, () => garment('footwear', ['black'], 1)),
    ];
    const pair = [
      garment('bottom', ['black'], 3),
      garment('footwear', ['black'], 3),
    ];
    const without = [...others, ...pair];
    const layers = Array.from({ length: 10 }, () =>
      garment('layer', ['grey'], 3),
    );
    const search = (closet: IdeaGarment[]) => {
      draws = 0;
      const found = goesWith({ item, closet, avoid: [], rules: [], seed: 1 });
      return { found, draws };
    };
    const bare = search(without);
    const layered = search([...without, ...layers]);
    const role = layered.found.roles.find((r) => r.role === 'layer')!;
    expect(role.goes).toBe(layers.length);
    expect(role.best.every((p) => p.atFormality)).toBe(true);
    // The item's own search walks every base; ten checks cost less than ten
    // such walks by far.
    expect(layered.draws - bare.draws).toBeLessThan(
      (bare.draws * layers.length) / 2,
    );
  });

  // With the top locked: the template, a bottom, a shoe.
  const DRAWS_WITH_TOP = 3;

  it('counts to one past the cap and no further, where goesWith walks every draw (#1523)', () => {
    const item = garment('top', ['white'], 2);
    const request = { item, closet: closet(), avoid: [], rules: [], seed: 1 };
    // 150 outfits (15 bottoms, 10 shoes), all at the item's formality: 51
    // distinct ones take a few repeats more than 51 draws.
    const bound = OUTFIT_COUNT_CAP * 2 * DRAWS_WITH_TOP;
    expect(outfitCount(request).capped).toBe(true);
    expect(draws).toBeGreaterThan(OUTFIT_COUNT_CAP * DRAWS_WITH_TOP);
    expect(draws).toBeLessThan(bound);
    draws = 0;
    expect(bestOutfits(request).best).toHaveLength(BEST_OUTFITS);
    expect(draws).toBeLessThan(bound);
  });

  it('draws past the cap until the best few are settled (#1523)', () => {
    // One shoe of 40 at the item's formality: 51 outfits are found before
    // three of them hold it.
    const item = garment('top', ['white'], 3);
    const shoes = Array.from({ length: 39 }, () =>
      garment('footwear', ['black'], 1),
    );
    const rare = garment('footwear', ['black'], 3);
    const bottoms = Array.from({ length: 20 }, () =>
      garment('bottom', ['blue'], 3),
    );
    const request = {
      item,
      closet: [...bottoms, ...shoes, rare],
      avoid: [],
      rules: [],
      seed: 1,
    };
    outfitCount(request);
    const counted = draws;
    draws = 0;
    const { best } = bestOutfits(request);
    expect(best).toHaveLength(BEST_OUTFITS);
    for (const idea of best) {
      expect(idea.garments.map((g) => g.id)).toContain(rare.id);
    }
    expect(draws).toBeGreaterThan(counted);
    expect(draws).toBeLessThan(MAX_DRAWS * DRAWS_WITH_TOP);
  });

  it('keeps goesWith on the full walk: it counts partners over every outfit (#1523)', () => {
    // More bases than MAX_DRAWS draws can meet, and no layer to check.
    const item = garment('top', ['white'], 2);
    const large = [...closet(), ...closet(), ...closet(), ...closet()];
    goesWith({ item, closet: large, avoid: [], rules: [], seed: 1 });
    expect(draws).toBe(MAX_DRAWS * DRAWS_WITH_TOP);
  });
});
