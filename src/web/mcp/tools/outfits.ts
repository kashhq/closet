import { buffer } from 'node:stream/consumers';
import * as z from 'zod';
import { LIST_LIMIT_MAX, type Projection, project } from '../../api/resource';
import { DEFAULT_OCCASION } from '../../../wardrobe/occasions';
import { planOutfit, removeEntry } from '../../calendar/entry-actions';
import { replaceEntryOutfit } from '../../calendar/replace';
import { newOutfitSlots } from '../../outfits/gone-garments';
import {
  composeOutfitPreview,
  PREVIEW_MAX_PIECES,
} from '../../files/outfit-preview';
import {
  editOutfit,
  requireOutfit,
  requireOutfitPreview,
  saveOutfit,
} from '../../outfits/outfit-actions';
import {
  listOutfitsPage,
  OUTFIT_GARMENTS_MAX,
  OUTFIT_NAME_MAX,
  OUTFIT_NOTES_MAX,
  outfitText,
  type OutfitGarment,
  type ToolOutfit,
} from '../../outfits/queries';
import { OUTFIT_PAGE_SIZE } from '../../outfits/page-size';
import { KEYWORD_MAX } from '../../wardrobe/keyword-search';
import {
  OutfitGarmentResource,
  OutfitListItem,
  outfitListRecord,
  type OutfitGarmentRecord,
  type OutfitListRecord,
} from '../../outfits/outfit-resource';
import { takeOffTrip } from '../../trips/trip-actions';
import { HttpError } from '../../errors';
import { t } from '../../i18n';
import { actorOf, defineTool, ImageAnswer, originOf } from '../tool';
import { awayOut, isoDate, occasionInput, rowId } from './common';

/**
 * The outfit resources as an agent reads them (#711): the API's records
 * (outfit-resource.ts), nulls kept; no photo URLs (an agent cannot fetch a
 * signed /file URL), and `agent` the agent's bare name, as every tool's.
 * Also a trip outfit's and a calendar entry's garments.
 */
export const OUTFIT_GARMENT_FOR_MCP = {
  id: 'keep',
  name: 'keep',
  category: 'keep',
  role: 'keep',
  status: 'keep',
  lookingFor: 'keep',
  thumbUrl: 'omit',
  // Answered only while away (awayOut). A trip's outfits do not load it:
  // its packing list warns instead.
  away: 'omit',
} as const satisfies Projection<OutfitGarmentRecord>;

export const OUTFIT_FOR_MCP = {
  id: 'keep',
  name: 'keep',
  notes: 'keep',
  // Who made it (#659): person, agent, or a one-off (idea, planner).
  origin: 'keep',
  garments: 'own',
  // Incomplete (#335): the pieces to buy first, by id and name.
  toBuy: 'own',
  // One of the agent's proposals (#335): its note and the owner's reaction.
  proposal: 'keep',
  agent: 'own',
} as const satisfies Projection<OutfitListRecord>;

export function outfitGarmentForAgent(garment: OutfitGarmentRecord) {
  return project(
    garment,
    OutfitGarmentResource,
    OUTFIT_GARMENT_FOR_MCP,
    awayOut(garment),
  );
}

export function outfitForAgent(outfit: ToolOutfit) {
  const record = outfitListRecord(outfit);
  return project(record, OutfitListItem, OUTFIT_FOR_MCP, {
    garments: record.garments.map(outfitGarmentForAgent),
    toBuy: record.garments
      .filter((garment) => record.toBuy.includes(garment.id))
      .map(({ id, name }) => ({ id, name })),
    agent: record.agent?.name ?? null,
  });
}

/**
 * Outfits and the calendar are private (src/web/outfits): these tools read
 * and write the caller's own, whatever wardrobes are shared with them, and
 * take no ownerId.
 */
export const outfitTools = [
  defineTool({
    name: 'list_outfits',
    title: 'List my outfits',
    description: `Your own saved outfits, newest first (not the outfits your agent proposed that you have not saved), each with its garments in the order it was built, ${OUTFIT_PAGE_SIZE} a page unless \`limit\` asks: pass the answer's \`next\` (null on the last page) back as \`before\` for the next. toBuy lists the garments it holds that are not bought yet (wishlist items): an outfit with any is incomplete, and cannot be planned, added to a trip or worn until they are bought.`,
    input: z.object({
      keyword: z
        .string()
        .trim()
        .max(KEYWORD_MAX)
        .optional()
        .describe(
          "Words, each matching the name, the notes or one of the garments (name, brand, colour, type, category, notes), so 'grey blazer jeans' finds the outfit holding both. `next` continues the same search only when the keyword is passed again.",
        ),
      before: rowId()
        .optional()
        .describe("The previous page's `next`, passed back as it came."),
      limit: z
        .number()
        .int()
        .min(1)
        .max(LIST_LIMIT_MAX)
        .optional()
        .describe(
          `How many a page holds: ${OUTFIT_PAGE_SIZE} unless asked, at most ${LIST_LIMIT_MAX}.`,
        ),
    }),
    writes: false,
    async run({ keyword, before, limit = OUTFIT_PAGE_SIZE }, ctx) {
      // GET /api/v1/outfits' reader and page size (#660), so the two page alike.
      const { outfits, next } = await listOutfitsPage(ctx.db, ctx.userId, {
        before,
        limit,
        proposed: false,
        search: keyword,
      });
      return { outfits: outfits.map(outfitForAgent), next };
    },
  }),

  defineTool({
    name: 'get_outfit',
    title: 'Get an outfit',
    description:
      'One of your outfits: its name, notes and garments, proposal (when your agent proposed it: its note, your reaction, your note and reason) and toBuy: its garments not bought yet (an incomplete outfit cannot be planned, added to a trip or worn).',
    input: z.object({ id: rowId().describe('The outfit id.') }),
    writes: false,
    async run({ id }, ctx) {
      return outfitForAgent(await requireOutfit(ctx.db, actorOf(ctx), id));
    },
  }),

  defineTool({
    name: 'get_outfit_preview',
    title: "Get an outfit's preview picture",
    description: `One of your outfits as a single picture: its garments' 400px thumbnails (the background removed when the app has done so) in a grid, top to toe (outer layer, top, bottom, shoes, accessories), at most ${PREVIEW_MAX_PIECES} pieces. Garments without a photo are named, not drawn. An outfit with no photos at all is refused. A collage of the garments, not a try-on.`,
    input: z.object({ id: rowId().describe('The outfit id.') }),
    writes: false,
    async run({ id }, ctx) {
      const { outfit, photographed, bare } = await requireOutfitPreview(
        ctx.db,
        ctx.webLogger,
        actorOf(ctx),
        id,
      );
      const shown = photographed.slice(0, PREVIEW_MAX_PIECES);
      const thumbs = await Promise.all(
        shown.map(async ({ photo }) =>
          buffer(await ctx.photos.getVariant(photo, 'thumb')),
        ),
      );
      const piece = ({ id, name, category }: OutfitGarment) => ({
        id,
        name,
        category,
      });
      return new ImageAnswer(
        {
          id: outfit.id,
          name: outfit.name,
          pieces: shown.map(piece),
          // Named so the agent knows what the picture leaves out.
          withoutPhoto: bare.map(piece),
          notShown: photographed.slice(PREVIEW_MAX_PIECES).map(piece),
        },
        await composeOutfitPreview(thumbs),
        'image/webp',
      );
    },
  }),

  defineTool({
    name: 'create_outfit',
    title: 'Create or rename an outfit',
    description:
      'WRITES: saves a new outfit of your own garments, in the order given (outer layer, top, bottom, shoes, accessories reads best), optionally planned on a day as schedule_outfit would. Garments must be in your own wardrobe (clone a shared one first in the app): nothing is saved if any is not. Wishlist items may be in it: the outfit is then incomplete, and cannot be planned (a scheduleDate is refused, nothing saved) until they are bought. If you already have an outfit of exactly these garments it is the answer (alreadySaved: true, its own name and notes kept, nothing created), planned when a date is given, so a retry creates nothing. With outfitId (one of your own) it instead renames the outfit and/or sets its notes (an empty string clears them), with no garmentIds, scheduleDate or occasion; the garments stay.',
    input: z.object({
      garmentIds: z
        .array(rowId())
        .min(1)
        .max(OUTFIT_GARMENTS_MAX)
        .optional()
        .describe(
          'Your garments, in the order the outfit lists them. Required to create; not with outfitId.',
        ),
      outfitId: rowId()
        .optional()
        .describe('Edit this outfit of yours (name and/or notes) instead.'),
      name: z.string().trim().max(OUTFIT_NAME_MAX).optional(),
      notes: z.string().max(OUTFIT_NOTES_MAX).optional(),
      scheduleDate: isoDate()
        .optional()
        .describe('Also plan it on this day (YYYY-MM-DD).'),
      occasion: occasionInput,
    }),
    writes: true,
    // createOutfit reuses an outfit of the same garments: a retry creates nothing.
    idempotent: true,
    async run(
      { garmentIds, outfitId, name, notes, scheduleDate, occasion },
      ctx,
    ) {
      if (outfitId !== undefined) {
        if (
          garmentIds !== undefined ||
          scheduleDate !== undefined ||
          occasion !== undefined
        ) {
          throw new HttpError(400, t('refusal.outfit.editIsTextOnly'));
        }
        if (name === undefined && notes === undefined) {
          throw new HttpError(400, t('refusal.outfit.nothingToEdit'));
        }
        await editOutfit(
          { db: ctx.db, logger: ctx.webLogger },
          actorOf(ctx),
          outfitId,
          {
            name: outfitText(name),
            notes: outfitText(notes),
            madeBy: originOf(ctx),
          },
        );
        return { id: outfitId, edited: true };
      }
      if (garmentIds === undefined) {
        throw new HttpError(400, t('refusal.outfit.garmentsOrOutfit'));
      }
      // A new outfit holds wishlist items too (#335: incomplete);
      // createOutfit checks again as it writes, and refuses planning one.
      const slots = await newOutfitSlots(
        ctx.db,
        ctx.userId,
        garmentIds,
        'wardrobe',
      );
      const plan = scheduleDate
        ? { day: scheduleDate, occasion: occasion ?? DEFAULT_OCCASION }
        : undefined;
      const saved = await saveOutfit(
        { db: ctx.db, logger: ctx.webLogger },
        actorOf(ctx),
        {
          name: name || null,
          notes: notes?.trim() ? notes : null,
          slots,
          plan,
          origin: 'agent',
          madeBy: originOf(ctx),
        },
      );
      return {
        id: saved.id,
        name: saved.name,
        alreadySaved: saved.alreadySaved,
        scheduled: plan ?? null,
      };
    },
  }),

  defineTool({
    name: 'schedule_outfit',
    title: 'Plan an outfit on a day',
    description:
      "WRITES: plans one of your outfits on a calendar day, for an occasion (the part of the day). A day can hold several outfits (office, then dinner); the same outfit is on a day once, so planning it again changes nothing (returned). With replaceEntryId (an entry from get_calendar or get_today, on that date): changes that entry's outfit instead, keeping its day and occasion; it becomes your agent's choice. Refused, with nothing changed, when the entry is marked worn (add another outfit instead), the outfit is already on that day, or it is incomplete (toBuy in list_outfits: buy those first). To put an idea from outfit_ideas there, save it first with pick_outfit (no date). Safe to retry.",
    input: z.object({
      outfitId: rowId(),
      date: isoDate().describe('The day, YYYY-MM-DD.'),
      occasion: occasionInput,
      replaceEntryId: rowId()
        .optional()
        .describe(
          'A calendar entry of yours on that date whose outfit this one replaces.',
        ),
    }),
    writes: true,
    idempotent: true,
    async run({ outfitId, date, occasion, replaceEntryId }, ctx) {
      if (replaceEntryId !== undefined) {
        const target = { entryId: replaceEntryId, day: date, occasion };
        const replaced = await replaceEntryOutfit(
          { db: ctx.db, logger: ctx.webLogger },
          actorOf(ctx),
          target,
          { outfitId },
          originOf(ctx),
        );
        return {
          outcome: replaced.outcome,
          date,
          occasion: replaced.occasion,
          entryId: replaced.entryId,
          previousOutfitId: replaced.previousOutfitId,
          selfieKeptAsLook: replaced.selfieDetached !== undefined,
          plannerOutfitRemoved: replaced.outfitsRemoved > 0,
        };
      }
      const scheduled = await planOutfit(
        { db: ctx.db, logger: ctx.webLogger },
        actorOf(ctx),
        { outfitId, day: date, occasion: occasion ?? DEFAULT_OCCASION },
        originOf(ctx),
      );
      // Already there: the occasion it kept.
      const { outcome, occasion: kept } = scheduled;
      return { outcome, date, occasion: kept };
    },
  }),

  defineTool({
    name: 'unplan_outfit',
    title: 'Take back an outfit you planned',
    description:
      "WRITES: takes back one outfit an agent planned: a calendar entry (entryId, from get_calendar, its plannedBy agent) or a trip's outfit (tripId with tripOutfitId, from get_trip, one that names an agent). The outfit itself stays saved, except one that was made for that entry alone and is planned nowhere else (outfitRemoved: true). To move an outfit to another day, schedule_outfit it on the new day first, then take back the old entry. Refused, with nothing changed: an entry the owner chose, a trip outfit the owner added, a worn entry or one with a selfie (the owner removes those in the app), and the week planner's (plan_week with undo). Already taken back is not found.",
    input: z.object({
      entryId: rowId().optional().describe('A calendar entry of yours.'),
      tripId: rowId()
        .optional()
        .describe('The trip, from list_trips. With tripOutfitId.'),
      tripOutfitId: rowId()
        .optional()
        .describe("The outfit's tripOutfitId on that trip, from get_trip."),
    }),
    writes: true,
    idempotent: true,
    async run({ entryId, tripId, tripOutfitId }, ctx) {
      const deps = {
        db: ctx.db,
        photos: ctx.photos,
        logger: ctx.webLogger,
      };
      const agentsOnly = { agentsOnly: true } as const;
      if (
        entryId !== undefined &&
        tripId === undefined &&
        tripOutfitId === undefined
      ) {
        const { entry, oneOffRemoved } = await removeEntry(
          deps,
          actorOf(ctx),
          entryId,
          agentsOnly,
        );
        return {
          entryId,
          date: entry.day,
          outfitId: entry.outfitId,
          outfitRemoved: oneOffRemoved !== null,
        };
      }
      if (
        entryId === undefined &&
        tripId !== undefined &&
        tripOutfitId !== undefined
      ) {
        const { outfitId, unpacked } = await takeOffTrip(
          deps,
          actorOf(ctx),
          { tripId, tripOutfitId },
          agentsOnly,
        );
        return { tripId, tripOutfitId, outfitId, unpacked };
      }
      throw new HttpError(400, t('refusal.unplan.oneForm'));
    },
  }),
];
