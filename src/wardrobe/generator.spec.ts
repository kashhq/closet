import { describe, expect, it } from 'vitest';
import type { DayForecast } from '../weather/forecast';
import { type WeatherNeeds, weatherNeeds } from '../weather/match';
import {
  colorsGoTogether,
  generateAvoidingRecent,
  generateIdeas,
  type RestingOutfit,
  type Idea,
  type IdeaGarment,
  type IdeaRequest,
  judgeOutfit,
  keyOf,
  MAX_ACCENT_COLORS,
  neutralFor,
  OUTFIT_ORDER,
  placeKeyer,
  topToToe,
  REST_DAYS,
  rotationWeight,
} from './generator';
import { OCCASION_HINTS } from './occasions';
import { avoidedPairRule, type OutfitRule } from './outfit-rules';
import {
  builtInCategoriesOf,
  categoryRole,
  GarmentCategory,
  type Formality,
  type GarmentColor,
  type GarmentRole,
  type Pattern,
  typesOf,
  type Warmth,
} from './properties';

/**
 * The outfit generator (#9): templates, the pool as given, the hard rules
 * (colours, patterns, avoided pairs, saved outfits, locked garments), the
 * weather and formality as a score, rotation, and stable seeded pages.
 */

let nextId = 1;

function garment(
  role: GarmentRole,
  options: {
    colors?: GarmentColor[];
    pattern?: Pattern | null;
    formality?: Formality | null;
    warmth?: Warmth;
    idleDays?: number | null;
    waterResistant?: boolean;
    type?: string;
  } = {},
): IdeaGarment {
  const warmth = options.warmth ?? (role === 'layer' ? 3 : 2);
  return {
    id: nextId++,
    role,
    category: builtInCategoriesOf(role)[0],
    type: options.type ?? null,
    colors: options.colors ?? ['black'],
    pattern: options.pattern ?? 'solid',
    formality: options.formality ?? null,
    weather: {
      role,
      warmth,
      waterResistant: options.waterResistant ?? false,
      rainGear: false,
    },
    idleDays: options.idleDays === undefined ? 5 : options.idleDays,
  };
}

/** A small, plain closet: 4 tops, 3 bottoms, 2 shoes. */
function closet(): IdeaGarment[] {
  return [
    garment('top', { colors: ['white'] }),
    garment('top', { colors: ['grey'] }),
    garment('top', { colors: ['black'] }),
    garment('top', { colors: ['beige'] }),
    garment('bottom', { colors: ['blue'] }),
    garment('bottom', { colors: ['black'] }),
    garment('bottom', { colors: ['beige'] }),
    garment('footwear', { colors: ['white'] }),
    garment('footwear', { colors: ['brown'] }),
  ];
}

/** A day at `feelsLike` °C every hour. */
function steadyDay(feelsLike: number, rain = false): DayForecast {
  return {
    day: '2026-09-26',
    code: rain ? 63 : 1,
    high: feelsLike,
    low: feelsLike,
    precipitationChance: rain ? 80 : 0,
    hours: Array.from({ length: 24 }, (_, hour) => ({
      hour,
      feelsLike,
      precipitationChance: rain ? 80 : 0,
      code: rain ? 63 : 1,
    })),
  };
}

function needsAt(feelsLike: number): WeatherNeeds {
  return weatherNeeds(steadyDay(feelsLike), 'all-day', 0)!;
}

function page(request: Partial<IdeaRequest> & { pool: IdeaGarment[] }) {
  return generateIdeas({ seed: 1, offset: 0, limit: 10, ...request });
}

const ids = (idea: Idea) => idea.garments.map((g) => g.id);
const roles = (idea: Idea) => idea.garments.map((g) => g.role);

describe('generateIdeas', () => {
  it('fills a template: top, bottom and footwear, in outfit order', () => {
    const { ideas } = page({ pool: closet() });
    expect(ideas).toHaveLength(10);
    for (const idea of ideas) {
      expect(roles(idea)).toEqual(['top', 'bottom', 'footwear']);
      expect(idea.score).toBe(0);
      expect(idea.problems).toEqual([]);
    }
  });

  it('never repeats a combination', () => {
    const { ideas } = page({ pool: closet(), limit: 50 });
    // 4 tops x 3 bottoms x 2 shoes: every combination once, then no more.
    expect(ideas).toHaveLength(24);
    expect(new Set(ideas.map((idea) => keyOf(idea.garments))).size).toBe(24);
  });

  it('is a function of the pool as a set: the rows in another order give the same ideas', () => {
    const pool = closet();
    const shuffled = [...pool.slice(4), ...pool.slice(0, 4)].reverse();
    expect(
      generateIdeas({ seed: 7, pool: shuffled, offset: 0, limit: 8 }).ideas.map(
        ids,
      ),
    ).toEqual(
      generateIdeas({ seed: 7, pool, offset: 0, limit: 8 }).ideas.map(ids),
    );
  });

  it('pages are stable for a seed and differ across seeds', () => {
    const pool = closet();
    const whole = generateIdeas({ seed: 7, pool, offset: 0, limit: 12 });
    const pages = [0, 4, 8].map(
      (offset) => generateIdeas({ seed: 7, pool, offset, limit: 4 }).ideas,
    );
    expect(pages.flat().map(ids)).toEqual(whole.ideas.map(ids));
    // Asked again, and after a later page was read: the same page.
    expect(generateIdeas({ seed: 7, pool, offset: 4, limit: 4 })).toEqual(
      generateIdeas({ seed: 7, pool, offset: 4, limit: 4 }),
    );
    expect(pages[0].map(ids)).not.toEqual(
      generateIdeas({ seed: 8, pool, offset: 0, limit: 4 }).ideas.map(ids),
    );
  });

  it('says when another page follows', () => {
    const pool = closet();
    expect(generateIdeas({ seed: 1, pool, offset: 20, limit: 4 }).more).toBe(
      false,
    );
    expect(generateIdeas({ seed: 1, pool, offset: 16, limit: 4 }).more).toBe(
      true,
    );
    expect(
      generateIdeas({ seed: 1, pool, offset: 24, limit: 4 }).ideas,
    ).toEqual([]);
  });

  it('draws only from the pool, and never accessories, bags or uncategorised garments', () => {
    const pool = [
      ...closet(),
      garment('accessory'),
      garment('bag'),
      garment('none'),
    ];
    const allowed = new Set(
      pool.filter((g) => !['accessory', 'bag', 'none'].includes(g.role)),
    );
    const { ideas } = page({ pool, limit: 30 });
    for (const idea of ideas) {
      for (const worn of idea.garments) expect(allowed.has(worn)).toBe(true);
    }
  });

  it('never draws socks, underwear, swimwear or sleepwear; sports tops and running shorts are drawn (#685)', () => {
    const undrawn = Object.values(GarmentCategory).flatMap((category) =>
      typesOf(category)
        .filter((type) => type.drawn === false)
        .map((type) => ({
          ...garment(categoryRole(category), { type: type.value }),
          category,
        })),
    );
    expect(undrawn.map((g) => g.type).sort()).toEqual([
      'sleepwear',
      'sleepwear',
      'sleepwear',
      'socks',
      'swimwear',
      'swimwear',
      'swimwear',
      'underwear',
    ]);
    const sporty = [
      garment('top', { type: 'sports-top', colors: ['grey'] }),
      garment('bottom', { type: 'running-shorts' }),
    ];
    const { ideas } = page({
      pool: [...closet(), ...undrawn, ...sporty],
      limit: 200,
    });
    const drawn = new Set(ideas.flatMap(ids));
    for (const g of undrawn) expect(drawn.has(g.id)).toBe(false);
    for (const g of sporty) expect(drawn.has(g.id)).toBe(true);
  });

  it('with a locked garment (?with=), every idea holds it', () => {
    const pool = closet();
    const jeans = pool[4];
    const { ideas } = page({ pool, locked: [jeans], limit: 30 });
    expect(ideas).toHaveLength(8); // 4 tops x 2 shoes
    for (const idea of ideas) expect(ids(idea)).toContain(jeans.id);
  });

  it('a locked accessory rides along; a locked garment outside the pool still appears', () => {
    const pool = closet();
    const watch = garment('accessory');
    const dirtyTee = garment('top', { colors: ['white'] });
    const { ideas } = page({ pool, locked: [watch, dirtyTee], limit: 30 });
    expect(ideas.length).toBeGreaterThan(0);
    for (const idea of ideas) {
      expect(ids(idea)).toContain(watch.id);
      expect(ids(idea)).toContain(dirtyTee.id);
      expect(roles(idea)).toEqual(['top', 'bottom', 'footwear', 'accessory']);
    }
  });

  it('never puts an avoided pair together', () => {
    const pool = closet();
    const [white, , , , blueBottom] = pool;
    const { ideas } = page({
      pool,
      avoid: [[blueBottom.id, white.id]],
      limit: 50,
    });
    expect(ideas).toHaveLength(22); // 24 less the two shoes with that pair
    for (const idea of ideas) {
      expect(
        ids(idea).includes(white.id) && ids(idea).includes(blueBottom.id),
      ).toBe(false);
    }
  });

  it('skips a combination equal to a saved outfit, compared on what it draws', () => {
    const pool = closet();
    const [tee, , , , jeans, , , sneakers] = pool;
    const belt = garment('accessory');
    const { ideas } = page({
      pool,
      saved: [[tee, jeans, sneakers, belt]],
      limit: 50,
    });
    expect(ideas).toHaveLength(23);
    expect(ideas.map((idea) => keyOf(idea.garments))).not.toContain(
      keyOf([tee, jeans, sneakers]),
    );
  });

  it(`keeps to ${MAX_ACCENT_COLORS} colours beyond the neutrals and one pattern`, () => {
    const pool = [
      garment('top', { colors: ['red'] }),
      garment('top', { colors: ['white'], pattern: 'stripes' }),
      garment('bottom', { colors: ['green'] }),
      garment('bottom', { colors: ['black'], pattern: 'check' }),
      garment('footwear', { colors: ['yellow'] }),
      garment('footwear', { colors: ['white'] }),
    ];
    const { ideas } = page({ pool, limit: 50 });
    // red + green + yellow and stripes + check never; the rest go.
    expect(ideas).toHaveLength(5);
    for (const idea of ideas)
      expect(colorsGoTogether(idea.garments)).toBe(true);
  });

  it('counts a colour once however many garments carry it', () => {
    expect(
      colorsGoTogether([
        { role: 'layer', colors: ['blue'], pattern: null },
        { role: 'top', colors: ['blue', 'white'], pattern: 'solid' },
        { role: 'top', colors: ['green'], pattern: null },
      ]),
    ).toBe(true);
    expect(
      colorsGoTogether([
        { role: 'top', colors: ['pattern', 'blue'], pattern: null },
        { role: 'bottom', colors: ['white'], pattern: 'floral' },
      ]),
    ).toBe(false);
  });

  it('counts blue as a neutral on bottoms only (jeans go with anything)', () => {
    expect(neutralFor('bottom', 'blue')).toBe(true);
    expect(neutralFor('top', 'blue')).toBe(false);
    expect(neutralFor('layer', 'blue')).toBe(false);
    expect(neutralFor('top', 'grey')).toBe(true);
    expect(neutralFor('bottom', 'green')).toBe(false);
    // A red tee under a green jacket, with jeans: two colours, fine.
    type Worn = Parameters<typeof colorsGoTogether>[0][number];
    const jeans: Worn = { role: 'bottom', colors: ['blue'], pattern: null };
    const redTee: Worn = { role: 'top', colors: ['red'], pattern: null };
    const greenJacket: Worn = {
      role: 'layer',
      colors: ['green'],
      pattern: null,
    };
    expect(colorsGoTogether([greenJacket, redTee, jeans])).toBe(true);
    // The same blue as a shirt is a third colour.
    expect(
      colorsGoTogether([greenJacket, redTee, { ...jeans, role: 'top' }]),
    ).toBe(false);
  });

  it('uses the one-piece template, and footwear only when the closet has some', () => {
    const dress = garment('one-piece', { colors: ['blue'] });
    const tee = garment('top');
    const shorts = garment('bottom');
    const withShoes = page({
      pool: [dress, tee, shorts, garment('footwear')],
      limit: 10,
    });
    expect(withShoes.ideas.map(roles)).toContainEqual([
      'one-piece',
      'footwear',
    ]);
    const noShoes = page({ pool: [dress, tee, shorts], limit: 10 });
    expect(noShoes.ideas.map(roles).sort()).toEqual([
      ['one-piece'],
      ['top', 'bottom'],
    ]);
  });

  it('has no ideas without a template to fill', () => {
    expect(page({ pool: [garment('top'), garment('footwear')] })).toEqual({
      ideas: [],
      more: false,
    });
    // A locked dress rules out separates.
    expect(
      page({ pool: closet(), locked: [garment('one-piece')] }).ideas.map(roles),
    ).toEqual([
      ['one-piece', 'footwear'],
      ['one-piece', 'footwear'],
    ]);
  });

  describe('outfit rules (#21)', () => {
    const holds = (idea: Idea, garment: IdeaGarment) =>
      ids(idea).includes(garment.id);
    const colored = (idea: Idea, color: GarmentColor) =>
      idea.garments.filter((g) => g.colors.includes(color));

    it('never A with B, by garment: as an avoided pair is', () => {
      const pool = closet();
      const [white, , , , blueBottom] = pool;
      const never: OutfitRule = {
        kind: 'never',
        a: { by: 'garment', garmentId: white.id },
        b: { by: 'garment', garmentId: blueBottom.id },
      };
      const { ideas } = page({ pool, rules: [never], limit: 50 });
      expect(ideas).toHaveLength(22); // 24 less the two shoes with that pair
      for (const idea of ideas) {
        expect(holds(idea, white) && holds(idea, blueBottom)).toBe(false);
        expect(idea.brokenRules).toEqual([]);
      }
    });

    it('never A with B, by colour: either way round', () => {
      const never: OutfitRule = {
        kind: 'never',
        a: { by: 'color', color: 'beige' },
        b: { by: 'color', color: 'white' },
      };
      const { ideas } = page({ pool: closet(), rules: [never], limit: 50 });
      // Of 24: the beige top with white shoes (3), the beige bottom with
      // the white top (2) or with white shoes under another top (2).
      expect(ideas).toHaveLength(17);
      for (const idea of ideas) {
        expect(
          colored(idea, 'beige').length > 0 &&
            colored(idea, 'white').length > 0,
        ).toBe(false);
      }
    });

    it('never A with B, by category and type', () => {
      const tee = garment('top', { type: 't-shirt' });
      const shirt = garment('top', { type: 'shirt', colors: ['white'] });
      const jeans = garment('bottom', { colors: ['blue'] });
      const sneakers = garment('footwear', { type: 'sneakers' });
      const loafers = garment('footwear', { type: 'loafers' });
      const never: OutfitRule = {
        kind: 'never',
        a: { by: 'category', category: GarmentCategory.TOPS, type: 'shirt' },
        b: {
          by: 'category',
          category: GarmentCategory.FOOTWEAR,
          type: 'sneakers',
        },
      };
      const { ideas } = page({
        pool: [tee, shirt, jeans, sneakers, loafers],
        rules: [never],
      });
      expect(ideas.map((idea) => keyOf(idea.garments)).sort()).toEqual(
        [
          keyOf([tee, jeans, sneakers]),
          keyOf([tee, jeans, loafers]),
          keyOf([shirt, jeans, loafers]),
        ].sort(),
      );
    });

    it('never A with B, by pattern and a whole category', () => {
      const breton = garment('top', { pattern: 'stripes', colors: ['white'] });
      const plain = garment('top', { colors: ['grey'] });
      const bottoms = [
        garment('bottom'),
        garment('bottom', { colors: ['blue'] }),
      ];
      const never: OutfitRule = {
        kind: 'never',
        a: { by: 'pattern', pattern: 'stripes' },
        b: { by: 'category', category: GarmentCategory.BOTTOMS, type: null },
      };
      const { ideas } = page({
        pool: [breton, plain, ...bottoms, garment('footwear')],
        rules: [never],
      });
      expect(ideas).toHaveLength(2);
      for (const idea of ideas) expect(holds(idea, plain)).toBe(true);
    });

    it('always B with A: every idea holding A holds B', () => {
      const pool = closet();
      const black = pool[2];
      const brown = pool[8];
      const always: OutfitRule = {
        kind: 'always',
        a: { by: 'garment', garmentId: black.id },
        b: { by: 'color', color: 'brown' },
      };
      const { ideas } = page({ pool, rules: [always], limit: 50 });
      // 24 less the black top's three with white shoes, which the repair
      // turns into the three it already makes with brown ones.
      expect(ideas).toHaveLength(21);
      const withBlack = ideas.filter((idea) => holds(idea, black));
      expect(withBlack).toHaveLength(3);
      for (const idea of withBlack) expect(holds(idea, brown)).toBe(true);
    });

    it('an always-rule nothing drawable answers is moot: it never empties the ideas', () => {
      const pool = closet();
      const black = pool[2];
      const [blueBottom, , beigeBottom] = pool.slice(4);
      const askFor = (b: OutfitRule['b']): OutfitRule => ({
        kind: 'always',
        a: { by: 'garment', garmentId: black.id },
        b,
      });
      // No green garment at all.
      const none = page({
        pool,
        rules: [askFor({ by: 'color', color: 'green' })],
        limit: 50,
      });
      expect(none.ideas).toHaveLength(24);
      // The beige bottom's slot is taken by a locked bottom.
      const locked = page({
        pool,
        locked: [blueBottom],
        rules: [askFor({ by: 'garment', garmentId: beigeBottom.id })],
        limit: 50,
      });
      expect(locked.ideas).toHaveLength(8); // 4 tops x 2 shoes
      expect(locked.ideas.some((idea) => holds(idea, black))).toBe(true);
    });

    it('an always-rule whose only B clashes with the rest of the outfit is moot (PR #501)', () => {
      const striped = garment('top', { pattern: 'stripes', colors: ['white'] });
      const bottom = garment('bottom');
      const stripedShoes = garment('footwear', { pattern: 'stripes' });
      const plainShoes = garment('footwear');
      const always: OutfitRule = {
        kind: 'always',
        a: { by: 'garment', garmentId: striped.id },
        b: { by: 'garment', garmentId: stripedShoes.id },
      };
      // Two loud patterns clash, so the striped shoes can never join the
      // striped top: the rule leaves the plain-shoed outfit standing.
      const { ideas } = page({
        pool: [striped, bottom, stripedShoes, plainShoes],
        rules: [always],
      });
      expect(ideas.map((idea) => keyOf(idea.garments))).toEqual([
        keyOf([striped, bottom, plainShoes]),
      ]);
    });

    it('an always-rule is still kept when one of its Bs fits the outfit', () => {
      const striped = garment('top', { pattern: 'stripes', colors: ['white'] });
      const bottom = garment('bottom');
      const stripedBrown = garment('footwear', {
        pattern: 'stripes',
        colors: ['brown'],
      });
      const plainBrown = garment('footwear', { colors: ['brown'] });
      const plainBlack = garment('footwear');
      const always: OutfitRule = {
        kind: 'always',
        a: { by: 'garment', garmentId: striped.id },
        b: { by: 'color', color: 'brown' },
      };
      const { ideas } = page({
        pool: [striped, bottom, stripedBrown, plainBrown, plainBlack],
        rules: [always],
      });
      expect(ideas.map((idea) => keyOf(idea.garments))).toEqual([
        keyOf([striped, bottom, plainBrown]),
      ]);
    });

    it('locks that break a never-rule are still shown, each idea flagged with the rule', () => {
      const pool = closet();
      const [white, , , , blueBottom] = pool;
      const never: OutfitRule = {
        kind: 'never',
        a: { by: 'garment', garmentId: white.id },
        b: { by: 'garment', garmentId: blueBottom.id },
      };
      const flagged = page({
        pool,
        locked: [white, blueBottom],
        rules: [never],
      });
      expect(flagged.ideas).toHaveLength(2); // the two shoes
      for (const idea of flagged.ideas) {
        expect(idea.problems).toEqual(['breaks-rule']);
        expect(idea.brokenRules).toEqual([never]);
        expect(holds(idea, white) && holds(idea, blueBottom)).toBe(true);
      }
      // An avoided pair is the same never-rule.
      const avoided = page({
        pool,
        locked: [white, blueBottom],
        avoid: [[blueBottom.id, white.id]],
      });
      expect(avoided.ideas.map((idea) => idea.brokenRules)).toEqual([
        [avoidedPairRule(blueBottom.id, white.id)],
        [avoidedPairRule(blueBottom.id, white.id)],
      ]);
    });
  });

  describe('weather', () => {
    const coat = () => garment('layer', { warmth: 4, colors: ['black'] });

    it('adds a layer when it is cold, and none when it is warm', () => {
      const pool = [...closet(), coat()];
      const cold = page({ pool, needs: needsAt(6) });
      for (const idea of cold.ideas) expect(roles(idea)[0]).toBe('layer');
      const warm = page({ pool, needs: needsAt(22) });
      for (const idea of warm.ideas) expect(roles(idea)).not.toContain('layer');
    });

    it('never adds a layer without a forecast', () => {
      const { ideas } = page({ pool: [...closet(), coat()], limit: 30 });
      for (const idea of ideas) expect(roles(idea)).not.toContain('layer');
    });

    it('puts ideas that fit first, then near misses best first, their problems named', () => {
      const pool = [
        garment('top', { warmth: 2 }),
        garment('top', { warmth: 5, colors: ['grey'] }),
        garment('bottom', { warmth: 2 }),
        garment('footwear', { warmth: 2 }),
      ];
      const { ideas } = page({ pool, needs: needsAt(22) });
      expect(ideas.map((idea) => idea.score)).toEqual([0, 2]);
      expect(ideas[1].problems).toEqual(['too-warm']);
    });

    it('asks for water resistance in the rain', () => {
      const rain = weatherNeeds(steadyDay(18, true), 'all-day', 0)!;
      const boots = garment('footwear', { waterResistant: true });
      const pool = [garment('top'), garment('bottom'), garment('footwear')];
      const dry = page({ pool: [...pool, boots], needs: rain });
      expect(ids(dry.ideas[0])).toContain(boots.id);
      expect(dry.ideas[1].problems).toContain('needs-water-resistance');
    });
  });

  describe('formality', () => {
    it("prefers the occasion's range and names a miss", () => {
      const work = OCCASION_HINTS.work.formality;
      const pool = [
        garment('top', { formality: 3 }),
        garment('top', { formality: 1, colors: ['grey'] }),
        garment('bottom', { formality: 3 }),
        garment('footwear', { formality: 3 }),
      ];
      const { ideas } = page({ pool, formality: work });
      expect(ideas.map((idea) => idea.score)).toEqual([0, 2]);
      expect(ideas[1].problems).toEqual(['too-casual']);
      const lounge = page({
        pool,
        formality: OCCASION_HINTS.workout.formality,
      });
      expect(lounge.ideas[0].problems).toEqual(['too-dressy']);
    });
  });

  describe('rotation', () => {
    it('favours what has been worn least recently', () => {
      const rested = garment('top', { idleDays: null, colors: ['white'] });
      const worn = garment('top', { idleDays: 0, colors: ['grey'] });
      expect(rotationWeight(rested)).toBeGreaterThan(rotationWeight(worn));
      const pool = [
        rested,
        worn,
        ...Array.from({ length: 12 }, () => garment('bottom')),
        garment('footwear'),
      ];
      // The first ideas of many seeds: the rested tee leads far more often.
      let restedFirst = 0;
      for (let seed = 0; seed < 200; seed += 1) {
        const [first] = generateIdeas({
          seed,
          pool,
          offset: 0,
          limit: 1,
        }).ideas;
        if (ids(first).includes(rested.id)) restedFirst += 1;
      }
      expect(restedFirst).toBeGreaterThan(140);
    });

    it(`marks garments unworn ${REST_DAYS} days or more as rested`, () => {
      const tee = garment('top', { idleDays: REST_DAYS });
      const jeans = garment('bottom', { idleDays: null });
      const shoes = garment('footwear', { idleDays: 3 });
      const [idea] = page({ pool: [tee, jeans, shoes] }).ideas;
      expect(idea.rested).toEqual([tee.id, jeans.id]);
    });
  });

  it('lists garments in OUTFIT_ORDER', () => {
    expect(OUTFIT_ORDER.slice(0, 5)).toEqual([
      'layer',
      'one-piece',
      'top',
      'bottom',
      'footwear',
    ]);
  });

  it('groups a list by role top to toe, keeping its order, a custom category last', () => {
    const items = [
      { id: 1, category: 'footwear' },
      { id: 2, category: 'kilts' },
      { id: 3, category: 'tops' },
      { id: 4, category: 'outerwear' },
      { id: 5, category: 'tops' },
    ];
    expect(
      topToToe(items, (item) => item.category).map(({ role, items }) => [
        role,
        items.map((item) => item.id),
      ]),
    ).toEqual([
      ['layer', [4]],
      ['top', [3, 5]],
      ['footwear', [1]],
      ['none', [2]],
    ]);
  });
});

describe('judgeOutfit (#1476)', () => {
  it('scores an outfit exactly as the idea of those garments was scored', () => {
    const pool = [
      ...closet(),
      garment('top', { formality: 1, idleDays: null }),
      garment('layer', { warmth: 4, formality: 4 }),
    ];
    const judgement = {
      needs: needsAt(4),
      formality: OCCASION_HINTS.work.formality,
    };
    const { ideas } = page({ pool, ...judgement, limit: 20 });
    expect(ideas.length).toBeGreaterThan(5);
    for (const idea of ideas) {
      // Handed over in any order: it is listed top to toe.
      expect(judgeOutfit([...idea.garments].reverse(), judgement)).toEqual(
        idea,
      );
    }
  });

  it('flags a never-rule among its garments, as locked garments flag an idea', () => {
    const [tee, jeans, shoes] = [
      garment('top'),
      garment('bottom'),
      garment('footwear'),
    ];
    const judged = judgeOutfit([tee, jeans, shoes], {
      avoid: [[tee.id, jeans.id]],
    });
    expect(judged.problems).toEqual(['breaks-rule']);
    expect(judged.brokenRules).toEqual([avoidedPairRule(tee.id, jeans.id)]);
    expect(judged).toEqual(
      page({ pool: [shoes], locked: [tee, jeans], avoid: [[tee.id, jeans.id]] })
        .ideas[0],
    );
  });
});

describe('placeKeyer', () => {
  it('names a garment that is in neither the pool nor the locks', () => {
    const known = garment('top');
    const stray = garment('bottom');
    const keyOfPlaces = placeKeyer(new Map([['top', [known]]]), []);
    expect(keyOfPlaces([known])).toBe('top0');
    expect(() => keyOfPlaces([known, stray])).toThrow(
      `garment ${stray.id} is in neither`,
    );
  });
});

describe('generateAvoidingRecent', () => {
  const pool = closet();
  const all = page({ pool, limit: 50 }).ideas.map((idea) => idea.garments);
  const resting = (
    outfits: readonly IdeaGarment[][],
    as: Partial<RestingOutfit> = {},
  ): RestingOutfit[] =>
    outfits.map((garments) => ({
      garments,
      kept: true,
      lately: false,
      ...as,
    }));
  const ask = (
    memory: RestingOutfit[],
    offset = 0,
    saved: IdeaGarment[][] = [],
  ) =>
    generateAvoidingRecent({ seed: 1, pool, saved, offset, limit: 2 }, memory);
  const keys = (ideas: Idea[]) => ideas.map((idea) => keyOf(idea.garments));

  it('offers a new combination while there is one', () => {
    const memory = [
      ...resting(all.slice(0, 12)),
      ...resting(all.slice(12, 23), { lately: true }),
    ];
    // Exactly the page a memory that bars them all for good gives.
    expect(ask(memory)).toEqual(ask([], 0, all.slice(0, 23)));
    expect(keys(ask(memory).ideas)).toEqual([keyOf(all[23])]);
  });

  it('then rested ones, then those worn lately, never barred ones', () => {
    const saved = all.slice(0, 2);
    const lately = resting(all.slice(3), { lately: true });
    const memory = [...resting([all[2]]), ...lately];
    expect(keys(ask(memory, 0, saved).ideas)).toEqual([keyOf(all[2])]);

    const found = keys(ask(lately, 0, [...saved, all[2]]).ideas);
    expect(found).toHaveLength(2);
    for (const barred of all.slice(0, 3)) {
      expect(found).not.toContain(keyOf(barred));
    }
  });

  it('pages one sequence: a later page ends it, or continues the resting ones', () => {
    // One fresh idea: page 2 is its end, not the resting ones from the start.
    expect(ask(resting(all.slice(1)), 2).ideas).toEqual([]);
    // None fresh: page 2 follows page 1 among the resting ones.
    for (const memory of [resting(all), resting(all, { lately: true })]) {
      const first = keys(ask(memory).ideas);
      const second = keys(ask(memory, 2).ideas);
      expect(second).toHaveLength(2);
      expect(first).not.toContain(second[0]);
    }
  });

  describe('an idea that is a kept outfit', () => {
    const belt = garment('accessory');
    const bag = garment('bag');
    const [outfit] = all;
    const only = (others: IdeaGarment[], pooled: IdeaGarment[]) =>
      generateAvoidingRecent(
        { seed: 1, pool: [...outfit, ...pooled], offset: 0, limit: 5 },
        resting([[...outfit, ...others]]),
      ).ideas;

    it('takes its accessories from the pool, and leaves the others off', () => {
      expect(keys(only([belt, bag], [belt, bag]))).toEqual([
        keyOf([...outfit, belt, bag]),
      ]);
      expect(keys(only([belt, bag], [bag]))).toEqual([keyOf([...outfit, bag])]);
      expect(keys(only([belt], []))).toEqual([keyOf(outfit)]);
    });

    it('takes none from a one-off, nor one a never-rule forbids', () => {
      const request = {
        seed: 1,
        pool: [...outfit, belt],
        offset: 0,
        limit: 5,
      };
      const oneOff = resting([[...outfit, belt]], {
        kept: false,
        lately: true,
      });
      expect(keys(generateAvoidingRecent(request, oneOff).ideas)).toEqual([
        keyOf(outfit),
      ]);
      const clash = generateAvoidingRecent(
        { ...request, avoid: [[belt.id, outfit[0].id]] },
        resting([[...outfit, belt]]),
      );
      expect(keys(clash.ideas)).toEqual([keyOf(outfit)]);
    });

    it('takes the one the pool holds whole, whichever comes first', () => {
      const memory = resting([
        [...outfit, belt],
        [...outfit, bag],
      ]);
      const request = { seed: 1, pool: [...outfit, bag], offset: 0, limit: 5 };
      for (const order of [memory, [...memory].reverse()]) {
        expect(keys(generateAvoidingRecent(request, order).ideas)).toEqual([
          keyOf([...outfit, bag]),
        ]);
      }
    });
  });
});
