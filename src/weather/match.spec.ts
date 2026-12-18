import { describe, expect, it } from 'vitest';
import type { Occasion } from '../wardrobe/occasions';
import type { GarmentRole, Warmth } from '../wardrobe/properties';
import { type DayForecast, diurnalPhase } from './forecast';
import {
  assessOutfit,
  daysMiss,
  limbTarget,
  type MatchGarment,
  matchGarment,
  needsWaterResistance,
  SHELL_CEILING,
  torsoTarget,
  type WeatherNeeds,
  weatherNeeds,
  warmthMiss,
  withRainGear,
} from './match';

/**
 * A day whose feels-like runs from `low` at 6:00 to `high` at 15:00 and back
 * (the shape of a clear day), with rain at `rainAt` hours.
 */
function day(
  low: number,
  high: number,
  rainAt: readonly number[] = [],
): DayForecast {
  const hours = Array.from({ length: 24 }, (_, hour) => {
    return {
      hour,
      feelsLike: low + (high - low) * diurnalPhase(hour),
      precipitationChance: rainAt.includes(hour) ? 80 : 10,
      code: rainAt.includes(hour) ? 63 : 1,
    };
  });
  return {
    day: '2026-09-26',
    code: rainAt.length > 0 ? 63 : 1,
    high,
    low,
    precipitationChance: rainAt.length > 0 ? 80 : 10,
    hours,
  };
}

function needs(
  forecast: DayForecast,
  occasion: Occasion,
  offset = 0,
): WeatherNeeds {
  const result = weatherNeeds(forecast, occasion, offset);
  if (!result) throw new Error('no hours in the window');
  return result;
}

const g = (
  role: GarmentRole,
  warmth: Warmth,
  waterResistant = false,
  rainGear = false,
): MatchGarment => ({ role, warmth, waterResistant, rainGear });

const TEE = g('top', 2);
const TANK = g('top', 1);
const SWEATER = g('top', 4);
const SHORTS = g('bottom', 1);
const CHINOS = g('bottom', 2);
const JEANS = g('bottom', 3);
const SNEAKERS = g('footwear', 2);
const SANDALS = g('footwear', 1);
const BOOTS = g('footwear', 4);
const JACKET = g('layer', 3);
const RAIN_JACKET = g('layer', 2, true);
const PARKA = g('layer', 5, true);
const DRESS = g('one-piece', 2);

// New York feels-like days (°C), low at 6:00, high at 15:00.
const JULY = day(25, 33);
const APRIL = day(8, 18);
const OCTOBER_RAIN = day(9, 17, [16, 17, 18, 19]);
const JANUARY = day(-6, 0);

describe('weather matching', () => {
  describe('targets', () => {
    it('steps the torso every 4 °C from a tank in the heat to a parka in the cold', () => {
      expect([34, 28, 24, 18, 14, 10, 2, -2, -6, -10].map(torsoTarget)).toEqual(
        [1, 1, 2, 3, 4, 5, 7, 8, 9, 9],
      );
    });

    it('does not call the warmest footwear too warm on a winter day', () => {
      const winter = needs(JANUARY, 'all-day');
      expect(winter.limbs).toBe(3);
      const fit = assessOutfit(winter, [SWEATER, JEANS, g('footwear', 5)]);
      expect(fit.problems).not.toContain('feet-too-warm');
    });

    it('steps legs and feet from shorts and sandals to boots in a cold snap', () => {
      expect([30, 26, 19, 12, 5, -5, -12].map(limbTarget)).toEqual([
        1, 1, 2, 3, 3, 3, 4,
      ]);
    });
  });

  describe('the occasion window', () => {
    it("reads only the occasion's hours", () => {
      const work = needs(APRIL, 'work');
      expect(work.window).toEqual({ from: 8, to: 18 });
      const evening = needs(APRIL, 'evening');
      expect(evening.window).toEqual({ from: 18, to: 23 });
      // The afternoon peak is in the work window, not the evening's.
      expect(work.feelsLike.max).toBeCloseTo(18);
      expect(evening.feelsLike.max).toBeLessThan(18);
      expect(evening.feelsLike.min).toBeGreaterThan(8);
    });

    it('is null for a day without those hours', () => {
      const late = { ...APRIL, hours: APRIL.hours.filter((h) => h.hour < 8) };
      expect(weatherNeeds(late, 'work', 0)).toBeNull();
      expect(weatherNeeds(late, 'workout', 0)).not.toBeNull();
    });
  });

  describe('a layer judged against the top under it', () => {
    it('does not blame the spread when no top or one-piece is worn yet', () => {
      const cold = needs(APRIL, 'all-day');
      const fit = assessOutfit(cold, [PARKA]);
      expect(fit.problems).not.toContain('too-cold');
      expect(fit.problems).not.toContain('too-warm');
      expect(fit.score).toBe(0);
    });

    it('still calls a parka over a warmth-1 top too cold, softly', () => {
      const fit = assessOutfit(needs(APRIL, 'all-day'), [TANK, PARKA]);
      expect(fit.problems).toContain('too-cold');
      expect(fit.score).toBeGreaterThan(0);
    });

    it('judges a one-piece under a layer like a top', () => {
      const slip = g('one-piece', 1);
      const cold = needs(APRIL, 'all-day');
      expect(assessOutfit(cold, [slip, PARKA]).problems).toContain('too-cold');
      expect(assessOutfit(cold, [DRESS, PARKA]).problems).not.toContain(
        'too-cold',
      );
    });
  });

  describe('summer (July, 25 to 33 °C)', () => {
    it('asks for a tee and shorts, and no layer for a swing inside the heat', () => {
      const allDay = needs(JULY, 'all-day');
      expect(allDay.layer).toBe(false);
      expect(allDay.torso).toBeLessThanOrEqual(2);
      expect(allDay.limbs).toBe(1);
      expect(assessOutfit(allDay, [TEE, SHORTS, SANDALS]).fits).toBe(true);
      expect(assessOutfit(allDay, [TANK, CHINOS, SNEAKERS]).fits).toBe(true);
    });

    it('calls a sweater or a parka too warm', () => {
      const allDay = needs(JULY, 'all-day');
      expect(assessOutfit(allDay, [SWEATER, SHORTS]).problems).toEqual([
        'too-warm',
      ]);
      expect(assessOutfit(allDay, [TEE, PARKA, SHORTS]).problems).toContain(
        'too-warm',
      );
      expect(assessOutfit(allDay, [TEE, SHORTS, BOOTS]).problems).toEqual([
        'feet-too-warm',
      ]);
    });

    it('takes jeans in the heat, which people wear', () => {
      expect(assessOutfit(needs(JULY, 'work'), [TEE, JEANS]).fits).toBe(true);
    });

    it('leaves rain in the heat to the umbrella: no outfit misses it (#648)', () => {
      const allDay = needs(day(25, 33, [14, 15]), 'all-day');
      expect(allDay).toMatchObject({ rain: true, umbrella: true });
      expect(assessOutfit(allDay, [TEE, SHORTS, SANDALS]).fits).toBe(true);
      // Up to SHELL_CEILING at the warmest hour, the outfit keeps it off.
      const mild = needs(day(14, SHELL_CEILING, [14, 15]), 'all-day');
      expect(mild.feelsLike.max).toBe(SHELL_CEILING);
      expect(mild.umbrella).toBe(false);
    });

    it('keeps the cool-rain requirement when only the cool morning rains (12 to 24 °C)', () => {
      const work = needs(day(12, 24, [8, 9, 10]), 'all-day');
      expect(work.feelsLike.max).toBeGreaterThan(SHELL_CEILING);
      expect(work).toMatchObject({ rain: true, umbrella: false });
      expect(needsWaterResistance(work)).toBe(true);
    });

    it('dresses a morning workout for the morning', () => {
      const workout = needs(JULY, 'workout');
      expect(workout.window).toEqual({ from: 6, to: 9 });
      expect(workout.feelsLike.max).toBeLessThan(28);
      expect(assessOutfit(workout, [TEE, SHORTS, SNEAKERS]).fits).toBe(true);
    });
  });

  describe('spring (April, 8 to 18 °C)', () => {
    it('asks for a layer that comes off across the working day', () => {
      const work = needs(APRIL, 'work');
      expect(work.layer).toBe(true);
      expect(work.torso).toBeGreaterThan(work.torsoWithoutLayer);
      const layered = assessOutfit(work, [TEE, JACKET, JEANS, SNEAKERS]);
      expect(layered).toMatchObject({ fits: true, score: 0 });
      expect(layered.torso).toEqual({ withLayer: 5, withoutLayer: 2 });
    });

    it('flags an outfit without the layer', () => {
      const work = needs(APRIL, 'work');
      const tee = assessOutfit(work, [TEE, JEANS]);
      const sweater = assessOutfit(work, [SWEATER, JEANS]);
      expect(tee.problems).toEqual(['too-cold', 'needs-layer']);
      // Warm enough on the walk in, but nothing to take off at 3 pm.
      expect(sweater.problems).toEqual(['needs-layer']);
      expect(sweater.score).toBeLessThan(tee.score);
    });

    it('calls shorts too cold, and a dress fine under a jacket', () => {
      const work = needs(APRIL, 'work');
      expect(assessOutfit(work, [TEE, JACKET, SHORTS]).problems).toEqual([
        'legs-too-cold',
      ]);
      expect(assessOutfit(work, [DRESS, JACKET, SNEAKERS]).problems).toEqual(
        [],
      );
    });

    it('dresses an evening out for the evening: no swing, a jacket', () => {
      const evening = needs(APRIL, 'evening');
      expect(evening.layer).toBe(false);
      expect(assessOutfit(evening, [TEE, JACKET, JEANS]).fits).toBe(true);
      expect(assessOutfit(evening, [TEE, CHINOS]).problems).toEqual([
        'too-cold',
      ]);
    });
  });

  describe('autumn rain (October, 9 to 17 °C, rain from 16:00)', () => {
    it('asks for water resistance when the rain falls inside the window', () => {
      const work = needs(OCTOBER_RAIN, 'work');
      expect(work).toMatchObject({ rain: true, umbrella: false });
      expect(
        assessOutfit(work, [TEE, JACKET, JEANS, SNEAKERS]).problems,
      ).toEqual(['needs-water-resistance']);
      expect(
        assessOutfit(work, [SWEATER, RAIN_JACKET, JEANS, SNEAKERS]).fits,
      ).toBe(true);
      // Water-resistant boots do it as well as a rain jacket.
      expect(
        assessOutfit(work, [TEE, JACKET, JEANS, g('footwear', 3, true)]).fits,
      ).toBe(true);
    });

    it('does not ask for it when the rain is outside the window', () => {
      expect(needs(OCTOBER_RAIN, 'workout').rain).toBe(false);
    });

    it('still asks for it with a shell in the closet and no rain accessory (#648)', () => {
      const closet = [TEE, SWEATER, RAIN_JACKET, JEANS, g('bag', 1, true)];
      const work = withRainGear(needs(OCTOBER_RAIN, 'work'), closet);
      expect(work.umbrella).toBe(false);
      expect(
        assessOutfit(work, [TEE, JACKET, JEANS, SNEAKERS]).problems,
      ).toEqual(['needs-water-resistance']);
    });

    it('leaves it to the umbrella when the closet has a water-resistant accessory', () => {
      const work = withRainGear(needs(OCTOBER_RAIN, 'work'), [
        RAIN_JACKET,
        g('accessory', 1, true, true),
      ]);
      expect(work.umbrella).toBe(true);
      expect(assessOutfit(work, [TEE, JACKET, JEANS, SNEAKERS]).fits).toBe(
        true,
      );
    });

    it('counts only a water-resistant hat or cap as rain gear, not a watch', () => {
      const accessory = (type: string) =>
        matchGarment({
          category: 'accessories',
          type,
          fabricWeight: null,
          warmth: null,
          waterResistant: true,
        });
      expect(accessory('cap').rainGear).toBe(true);
      expect(accessory('watch').rainGear).toBe(false);
      const work = needs(OCTOBER_RAIN, 'work');
      expect(withRainGear(work, [accessory('watch')]).umbrella).toBe(false);
      expect(withRainGear(work, [accessory('hat')]).umbrella).toBe(true);
    });

    it('does not count a water-resistant bag', () => {
      const work = needs(OCTOBER_RAIN, 'work');
      expect(assessOutfit(work, [SWEATER, RAIN_JACKET, JEANS]).fits).toBe(true);
      expect(
        assessOutfit(work, [TEE, JACKET, JEANS, g('bag', 1, true)]).problems,
      ).toEqual(['needs-water-resistance']);
    });
  });

  describe('winter (January, -6 to 0 °C)', () => {
    it('asks for a sweater under a coat or a parka, and calls a jacket too cold', () => {
      const allDay = needs(JANUARY, 'all-day');
      expect(allDay.torso).toBe(8);
      expect(allDay.limbs).toBe(3);
      expect(assessOutfit(allDay, [SWEATER, PARKA, JEANS, BOOTS]).fits).toBe(
        true,
      );
      // Chinos and sneakers are an ordinary winter's; shorts and sandals are not.
      expect(
        assessOutfit(allDay, [SWEATER, PARKA, CHINOS, SNEAKERS]).fits,
      ).toBe(true);
      expect(
        assessOutfit(allDay, [SWEATER, PARKA, SHORTS, SANDALS]).problems,
      ).toEqual(['legs-too-cold', 'feet-too-cold']);
      const light = assessOutfit(allDay, [TEE, JACKET, JEANS, SNEAKERS]);
      expect(light.problems).toEqual(['too-cold']);
      expect(light.score).toBeGreaterThan(0);
    });

    it('asks for heavier trousers and boots only in a cold snap', () => {
      const snap = needs(day(-16, -8), 'all-day');
      expect(snap.limbs).toBe(4);
      expect(
        assessOutfit(snap, [SWEATER, PARKA, CHINOS, SNEAKERS]).problems,
      ).toEqual(['legs-too-cold', 'feet-too-cold']);
      expect(assessOutfit(snap, [SWEATER, PARKA, JEANS, BOOTS]).fits).toBe(
        true,
      );
    });
  });

  describe('a layer on its own', () => {
    it('calls a parka too warm when the coolest hours ask for a jacket', () => {
      const work = needs(APRIL, 'work');
      expect(assessOutfit(work, [TEE, JACKET, JEANS]).fits).toBe(true);
      expect(assessOutfit(work, [TEE, PARKA, JEANS]).problems).toEqual([
        'too-warm',
      ]);
    });

    it('calls a top far lighter than its layer too cold, though the sum fits', () => {
      const raw = needs(day(2, 6), 'all-day');
      expect(assessOutfit(raw, [TEE, PARKA, JEANS]).fits).toBe(true);
      const tank = assessOutfit(raw, [TANK, PARKA, JEANS]);
      expect(tank.problems).toEqual(['too-cold']);
      expect(tank.score).toBe(1);
    });
  });

  describe('the personal offset', () => {
    const mild = day(18, 22);

    it('dresses someone who runs cold warmer, and someone who runs warm lighter', () => {
      const outfit = [TEE, CHINOS, SNEAKERS];
      expect(assessOutfit(needs(mild, 'daytime'), outfit).fits).toBe(true);
      expect(needs(mild, 'daytime', -5).torso).toBeGreaterThan(
        needs(mild, 'daytime').torso,
      );
      expect(assessOutfit(needs(mild, 'daytime', -5), outfit).problems).toEqual(
        ['too-cold'],
      );
      expect(needs(mild, 'daytime', 5).torso).toBeLessThan(
        needs(mild, 'daytime').torso,
      );
      expect(assessOutfit(needs(mild, 'daytime', 5), outfit).fits).toBe(true);
    });

    it('shifts the feels-like range it reports', () => {
      const plain = needs(mild, 'daytime');
      const cold = needs(mild, 'daytime', -2);
      expect(cold.feelsLike.min).toBeCloseTo(plain.feelsLike.min - 2);
      expect(cold.feelsLike.max).toBeCloseTo(plain.feelsLike.max - 2);
    });
  });

  it('ranks a closer miss above a further one', () => {
    const work = needs(APRIL, 'work');
    const near = assessOutfit(work, [SWEATER, JEANS]);
    const far = assessOutfit(work, [TANK, SHORTS]);
    expect(near.score).toBeLessThan(far.score);
  });

  it('judges only the parts an outfit has', () => {
    const work = needs(APRIL, 'work');
    // A layer without a top leaves the torso unjudged: the generator
    // fills the top next.
    expect(assessOutfit(work, [JACKET]).problems).toEqual([]);
    expect(assessOutfit(work, [JEANS]).problems).toEqual(['needs-layer']);
    expect(assessOutfit(work, []).problems).toEqual(['needs-layer']);
  });

  describe('matchGarment', () => {
    const fields = {
      category: 'tops',
      type: 't-shirt',
      fabricWeight: null,
      warmth: null,
      waterResistant: false,
    };

    it("counts a garment's own warmth first", () => {
      expect(matchGarment({ ...fields, warmth: 4 })).toEqual({
        role: 'top',
        warmth: 4,
        waterResistant: false,
        rainGear: false,
      });
    });

    it("falls back to the type's preset, weight step included", () => {
      expect(matchGarment(fields).warmth).toBe(2);
      expect(matchGarment({ ...fields, fabricWeight: 220 }).warmth).toBe(3);
      expect(
        matchGarment({
          category: 'outerwear',
          type: 'parka',
          fabricWeight: null,
          warmth: null,
          waterResistant: true,
        }),
      ).toEqual({
        role: 'layer',
        warmth: 5,
        waterResistant: true,
        rainGear: false,
      });
    });

    it("falls back to the role's usual warmth without a type", () => {
      expect(matchGarment({ ...fields, type: null }).warmth).toBe(2);
      expect(
        matchGarment({ ...fields, category: 'outerwear', type: null }).warmth,
      ).toBe(3);
      expect(
        matchGarment({ ...fields, category: 'hats I knit', type: null }),
      ).toMatchObject({ role: 'none', warmth: 1 });
    });
  });

  // goes_with_closet's warmth check (#1475): a garment fits a day when some
  // outfit with it does, the rest of the outfit at its most forgiving.
  describe('warmthMiss and daysMiss', () => {
    const summer = needs(JULY, 'all-day');
    const winter = needs(JANUARY, 'all-day');

    it('judges a garment as the best outfit with it would be judged', () => {
      expect(warmthMiss(summer, TEE)).toBeNull();
      expect(warmthMiss(summer, SWEATER)).toBe('too-warm');
      expect(warmthMiss(summer, PARKA)).toBe('too-warm');
      // A tee goes under a parka in January; a tank is too light for any layer.
      expect(warmthMiss(winter, TEE)).toBeNull();
      expect(warmthMiss(winter, TANK)).toBe('too-cold');
      expect(warmthMiss(winter, PARKA)).toBeNull();
      expect(warmthMiss(winter, SHORTS)).toBe('too-cold');
      expect(warmthMiss(winter, JEANS)).toBeNull();
      expect(warmthMiss(summer, SANDALS)).toBeNull();
      expect(warmthMiss(winter, SANDALS)).toBe('too-cold');
      expect(warmthMiss(winter, g('accessory', 1))).toBeNull();
    });

    it('finds no layer fit when no single top meets both torso bounds', () => {
      // 6 to 22 °C: the cool hours want a top of 4 or more under a warmth-1
      // layer, the warm hours a top of 3 or less.
      const swing = needs(day(6, 22), 'all-day');
      expect(swing.torso).toBe(6);
      expect(swing.torsoWithoutLayer).toBe(2);
      expect(warmthMiss(swing, g('layer', 1))).not.toBeNull();
    });

    it('names a miss only when no day suits the garment', () => {
      expect(daysMiss([summer, summer], SWEATER)).toBe('too-warm');
      expect(daysMiss([winter, winter], TANK)).toBe('too-cold');
      expect(daysMiss([summer, winter], SWEATER)).toBeNull();
      // A light vest: any layer is too warm in July, and this one too light in January.
      expect(daysMiss([summer, winter], g('layer', 1))).toBe('mixed');
      expect(daysMiss([], SWEATER)).toBeNull();
    });
  });
});
