import * as z from 'zod';
import { DEFAULT_OCCASION } from '../../../wardrobe/occasions';
import { ideaName } from '../../gallery/ideas';
import { todayFor } from '../../today/today';
import { rainGearForDays } from '../../weather/queries';
import { defineTool } from '../tool';
import { awayOut } from './common';
import { weatherOfDays } from './weather';

/**
 * Today (#15) as data: the same model the home screen renders (todayFor),
 * so an agent and the page never disagree about what is planned or
 * suggested. The caller's own day, like the calendar: no ownerId.
 */
export const todayTools = [
  defineTool({
    name: 'get_today',
    title: 'Get today',
    description:
      "Today as the app's home screen shows it: the date (the household's), whether anything is marked worn yet, and a row per occasion planned today with its outfits (entry and outfit ids, worn or not, garments). While nothing that dresses the day (all-day, work, daytime) is planned, an all-day row of three suggestions comes first (at home, outfit_ideas' page 1 for today): to wear one, plan it for today with pick_outfit (date: today) and mark that entry worn with mark_worn (get_today then lists it planned). With weather on and a location set, what today asks of an all-day outfit. On a trip, `tripOutfits` lists the outfits packed for today that are not on the calendar yet (a null occasion is all day): to mark one worn, schedule_outfit it (date: today, its occasion), then mark_worn that entry. On a trip the weather and suggestions follow the destination and the packing list (no row when it makes nothing new). `tripsToPack`: trips starting within 3 days, not fully packed (both totals 0: nothing planned).",
    input: z.object({}),
    writes: false,
    async run(_args, ctx) {
      // Worn today rides in Today's own statement, and the day's weather is
      // the model's (#172: both were statements of their own).
      const model = await todayFor(
        { db: ctx.db, weather: ctx.weather, timeZone: ctx.timeZone },
        ctx.userId,
        new Date(),
        { worn: true },
      );
      const rainGear = await rainGearForDays(
        ctx.db,
        ctx.userId,
        model.weather,
        [{ day: model.today, occasion: DEFAULT_OCCASION }],
        model.tripId === undefined ? undefined : { tripId: model.tripId },
      );
      const weather = weatherOfDays(model.weather, rainGear);
      return {
        day: model.today,
        wornToday: model.wornToday,
        weather: weather?.(model.today, DEFAULT_OCCASION) ?? null,
        ...(model.tripOutfits.length > 0 && {
          tripOutfits: model.tripOutfits.map((o) => ({
            tripId: o.tripId,
            tripOutfitId: o.tripOutfitId,
            outfitId: o.outfitId,
            name: o.name,
            occasion: o.occasion,
            garments: o.garments.map((g) => ({
              id: g.id,
              name: g.name,
              category: g.category,
              ...awayOut(g),
            })),
          })),
        }),
        ...(model.toPack.length > 0 && {
          tripsToPack: model.toPack.map(({ id, ...trip }) => ({
            tripId: id,
            ...trip,
          })),
        }),
        rows: model.rows.map((row) =>
          row.kind === 'planned'
            ? {
                occasion: row.occasion,
                planned: row.entries.map((entry) => ({
                  entryId: entry.id,
                  outfitId: entry.outfit.id,
                  name: entry.outfit.name,
                  worn: entry.worn,
                  // As get_calendar: whether a selfie was taken (#19), never the image.
                  selfie: entry.selfie !== null,
                  garments: entry.outfit.garments.map((g) => ({
                    id: g.id,
                    name: g.name,
                    category: g.category,
                    ...awayOut(g),
                  })),
                })),
              }
            : {
                occasion: row.occasion,
                suggestions: row.ideas.map((idea) => ({
                  name: ideaName(idea.garments),
                  garmentIds: idea.garments.map((g) => g.id),
                  fits: idea.score === 0,
                  problems: idea.problems,
                })),
              },
        ),
      };
    },
  }),
];
