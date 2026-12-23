import * as z from 'zod';
import { planWeekFor, undoWeekPlanFor } from '../../week-plan/plan-actions';
import { actorOf, defineTool } from '../tool';
import { rowId } from './common';

/**
 * The weekly auto-plan (#16) as a tool: the calendar's "Plan my week",
 * through the same planMyWeek (the template, the forecast per slot, wash
 * limits across the week, no outfit twice, one transaction under the
 * owner's lock), and its Undo (#1501) through the calendar's own
 * undoWeekPlanFor. The caller's own week, like the calendar: no ownerId.
 */
export const weekPlanTools = [
  defineTool({
    name: 'plan_week',
    title: 'Plan my week, or undo a plan',
    description:
      "WRITES: fills the empty slots of your week template (get_style_profile's week) for today and the next six days with outfits from your closet, dressed for each slot's forecast (weather on and a location set) and occasion, as the calendar's Plan my week does: wash limits count across the week, no outfit twice. Each entry is marked auto, which the daily re-plan may swap until you edit or wear it. Safe to retry: filled slots are left alone. Returns what it planned (entry and outfit ids, garments, a near miss's problems), the slots nothing clean could fill, the days a trip covers (away: plan those on the trip) and weekPlanId. With no week template it plans nothing and says so. With undo (a weekPlanId) it plans nothing and takes that plan back as the calendar's Undo: its entries still auto go, with the outfits it made that nothing else holds; one edited, worn or planned by hand since stays. Answers how many went. Refused: a plan not yours, or one undone whole already (Plan not found).",
    input: z.object({
      undo: rowId()
        .optional()
        .describe('A weekPlanId to take back instead of planning.'),
    }),
    writes: true,
    // Filled slots are skipped: a retry plans nothing more. An undo's retry
    // removes nothing more (or is Plan not found once the plan is gone).
    idempotent: true,
    async run({ undo }, ctx) {
      if (undo !== undefined) {
        const undone = await undoWeekPlanFor(
          { db: ctx.db, logger: ctx.webLogger },
          actorOf(ctx),
          undo,
        );
        return {
          weekPlanId: undo,
          entriesRemoved: undone.entries,
          outfitsRemoved: undone.outfits,
        };
      }
      const { today, forecast, result } = await planWeekFor(
        {
          db: ctx.db,
          logger: ctx.webLogger,
          weather: ctx.weather,
          timeZone: ctx.timeZone,
        },
        actorOf(ctx),
        new Date(),
      );
      return {
        from: today,
        templateSet: result.templateSet,
        weekPlanId: result.weekPlanId,
        weatherDays: forecast.days.size,
        planned: result.planned.map((entry) => ({
          entryId: entry.entryId,
          day: entry.day,
          occasion: entry.occasion,
          outfit: { id: entry.outfitId, name: entry.outfitName },
          alreadySaved: entry.alreadySaved,
          garments: entry.garments,
          problems: entry.problems,
        })),
        unfilled: result.unfilled,
        away: result.away,
        ...(result.templateSet
          ? {}
          : {
              note: 'No week template yet: set one in the app (Profile, Your week).',
            }),
      };
    },
  }),
];
