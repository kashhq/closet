import * as z from 'zod';
import {
  type Breakdown,
  type CostPerWear,
  DEFAULT_UNWORN_DAYS,
  type InsightGarment,
  RECENT_DAYS,
  UNWORN_CHOICES,
  UNWORN_SHOWN,
} from '../../../wardrobe/insights';
import { todayIn } from '../../../calendar-date';
import { readInsights } from '../../insights/queries';
import { defineTool } from '../tool';

/**
 * Insights as data (#17): the same figures as /wardrobe/insights, from the
 * same readInsights, for the caller's own closet (wears are the owner's
 * records: no ownerId). Money is in dollars as decimal strings, as the
 * other tools give prices.
 */

function garmentOut(g: InsightGarment) {
  return {
    id: g.id,
    name: g.name,
    category: g.category,
    brand: g.brand,
    quantity: g.quantity,
    wearDays: g.wearDays,
    lastWorn: g.lastWorn,
    daysSinceWorn: g.daysSinceWorn,
  };
}

function costOut(entry: CostPerWear) {
  return {
    ...garmentOut(entry.garment),
    pricePaid: entry.garment.pricePaid,
    repairCost: entry.garment.repairCost,
    cost: entry.cost,
    costPerWear: entry.perWear,
  };
}

function breakdownOut(row: Breakdown, keyName: 'category' | 'brand') {
  return {
    [keyName]: row.key,
    garments: row.garments,
    pieces: row.pieces,
    recentWearDays: row.recentWearDays,
    closetPercent: row.closet,
    wornPercent: row.worn,
  };
}

const UnwornDays = z.union(UNWORN_CHOICES.map((days) => z.literal(days)));

export const insightTools = [
  defineTool({
    name: 'wardrobe_stats',
    title: 'Wardrobe stats',
    description: `How your closet is actually used (garments in it: not archived, not the wishlist), from your wear log; the insights page's figures. Wears are distinct days; identical copies are one garment. worn: the share of the closet worn in the last 30, 90 and 365 days. unworn: garments not worn in unwornDays (${UNWORN_CHOICES.join(', ')}; default ${DEFAULT_UNWORN_DAYS}) among those owned that long, never worn first, at most ${UNWORN_SHOWN} listed with the whole count. mostWorn and leastWorn: by wear days ever. costPerWear: the price paid (× copies, plus repairs) over wear days, best and worst, the closet's total cost and how many lack a price. pairs: garments worn together most often in the last ${RECENT_DAYS} days. colours, categories and brands: each one's share of the closet and of the last ${RECENT_DAYS} days' wears. condition: garments marked needs_repair and replace_soon. Your own closet only.`,
    input: z.object({
      unwornDays: UnwornDays.optional().describe(
        `The unworn list's window in days: ${UNWORN_CHOICES.join(', ')}.`,
      ),
    }),
    writes: false,
    async run({ unwornDays }, ctx) {
      const today = todayIn(ctx.timeZone, new Date());
      const insights = await readInsights(
        ctx.db,
        ctx.userId,
        today,
        unwornDays ?? DEFAULT_UNWORN_DAYS,
      );
      const { cost } = insights;
      return {
        today,
        closet: insights.closet,
        worn: insights.worn,
        unworn: {
          days: insights.unworn.days,
          count: insights.unworn.garments.length,
          garments: insights.unworn.garments
            .slice(0, UNWORN_SHOWN)
            .map(garmentOut),
        },
        mostWorn: insights.mostWorn.map(garmentOut),
        leastWorn: insights.leastWorn.map(garmentOut),
        costPerWear: {
          best: cost.best.map(costOut),
          worst: cost.worst.map(costOut),
          notWornYet: cost.notWornYet.map(costOut),
          notWornYetCount: cost.notWornYetCount,
          closetValue: cost.closetValue,
          priced: cost.priced,
          unpriced: cost.unpriced,
        },
        pairs: insights.pairs.map(({ a, b, days }) => ({
          garments: [garmentOut(a), garmentOut(b)],
          days,
        })),
        colours: insights.colours.map((c) => ({
          colour: c.colour,
          closetPercent: c.closet,
          wornPercent: c.worn,
        })),
        uncoloured: insights.uncoloured.garments,
        categories: insights.categories.map((row) =>
          breakdownOut(row, 'category'),
        ),
        brands: insights.brands.map((row) => breakdownOut(row, 'brand')),
        unbranded: insights.unbranded,
        condition: insights.condition,
      };
    },
  }),
];
