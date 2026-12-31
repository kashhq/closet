import * as z from 'zod';
import {
  readCapsule,
  setCapsuleMembers,
  setNamedCapsuleMembers,
} from '../../capsules/capsule-actions';
import {
  Capsule,
  CapsuleListItem,
  capsuleListRecord,
  type CapsuleListRecord,
  type CapsuleRecord,
  capsuleViewRecord,
} from '../../capsules/capsule-resource';
import {
  type CapsuleOverview,
  listCapsules,
  type ToBuyMember,
} from '../../capsules/queries';
import { spendOf } from '../../../wardrobe/money';
import type { WardrobeRole } from '../../sharing/access';
import { seesPrivate } from '../../wardrobe/private-fields';
import { CAPSULE_NAME_MAX } from '../../capsules/validation';
import { type Projection, project } from '../../api/resource';
import { GRID_PAGE_SIZE } from '../../wardrobe/grid-page-size';
import { CLOSET_FILTERS, garmentSummaries } from '../../wardrobe/queries';
import { agentNameOf } from '../../write-origin';
import { actorOf, defineTool, originOf, wardrobeFor } from '../tool';
import { gridCursorText } from '../../wardrobe/grid-cursor';
import { ownerIdInput, pageCursorInput, readPageCursor, rowId } from './common';
import { summaryForAgent } from './garments';

/**
 * The capsule resources as an agent reads them (#711): the API's records
 * (capsule-resource.ts), nulls kept; no preview strip (photo URLs an agent
 * cannot fetch: get_capsule lists the garments).
 */
export const CAPSULE_LIST_ITEM_FOR_MCP = {
  id: 'keep',
  name: 'keep',
  count: 'keep',
  preview: 'omit',
} as const satisfies Projection<CapsuleListRecord>;

export const CAPSULE_FOR_MCP = {
  id: 'keep',
  name: 'keep',
  notes: 'keep',
  agent: 'own',
  toBuy: 'own',
  toSpend: 'keep',
  sessions: 'own',
} as const satisfies Projection<CapsuleRecord>;

/** A member to buy as get_capsule and get_styling_context answer it: its listing only where the reader sees prices. */
function toBuyOut(member: Omit<ToBuyMember, 'photo'>) {
  return {
    id: member.id,
    name: member.name,
    category: member.category,
    ...(member.lookingFor && { lookingFor: true }),
    ...(member.listedPrice !== undefined && {
      listedPrice: member.listedPrice,
      currency: member.currency,
    }),
  };
}

/**
 * get_styling_context's capsules (capsuleOverviewSql): list_capsules' count
 * with get_capsule's notes, toBuy and toSpend (no toSpend where the reader
 * sees no prices), never the garments.
 */
export function capsulesOverviewOut(
  capsules: readonly CapsuleOverview[],
  role: WardrobeRole,
) {
  return capsules.map((capsule) => ({
    id: capsule.id,
    name: capsule.name,
    notes: capsule.notes,
    count: capsule.count,
    toBuy: capsule.toBuy.map(toBuyOut),
    ...(seesPrivate(role) && { toSpend: spendOf(capsule.toBuy) }),
  }));
}

export const capsuleTools = [
  defineTool({
    name: 'list_capsules',
    title: 'List capsules',
    description:
      "A wardrobe's capsules (named subsets of the wardrobe: office, weekend, a trip's pool) by name, with how many of their garments are in the closet (pieces to buy not counted: get_capsule lists them).",
    input: z.object({ ownerId: ownerIdInput }),
    writes: false,
    async run({ ownerId }, ctx) {
      const access = await wardrobeFor(ctx, ownerId, 'view');
      const capsules = await listCapsules(ctx.db, access.ownerId);
      return {
        capsules: capsules.map((card) =>
          project(
            capsuleListRecord(card),
            CapsuleListItem,
            CAPSULE_LIST_ITEM_FOR_MCP,
            {},
          ),
        ),
      };
    },
  }),

  defineTool({
    name: 'get_capsule',
    title: 'Get a capsule',
    description: `A capsule's name, notes, agent (when your agent made it) and its garments in the closet, newest first, ${GRID_PAGE_SIZE} a page: pass the answer's \`next\` (a string, null on the last page) back as \`before\` for the next. \`toBuy\` lists every member still on the wishlist (not owned yet; "Bought it" in the app makes it a closet garment), each with its listed price and currency, and \`toSpend\` sums those per currency (never across currencies; \`unpriced\` counts the ones without a price). No prices and no toSpend on a VIEW share. \`sessions\` lists the styling sessions building it (start_session's capsuleId), open first, with the needs still open.`,
    input: z.object({
      id: rowId().describe('The capsule id, from list_capsules.'),
      ownerId: ownerIdInput,
      before: pageCursorInput,
    }),
    writes: false,
    async run({ id, ownerId, before }, ctx) {
      const { access, capsule } = await readCapsule(ctx.db, actorOf(ctx), {
        id,
        ownerId,
        unseen: 'wardrobe',
      });
      const page = await garmentSummaries(
        ctx.db,
        access,
        { ...CLOSET_FILTERS, capsule: id },
        { before: readPageCursor(before), limit: GRID_PAGE_SIZE },
      );
      const record = capsuleViewRecord(capsule, access.role);
      return project(record, Capsule, CAPSULE_FOR_MCP, {
        agent: agentNameOf(capsule.agent) ?? null,
        toBuy: capsule.toBuy.map(toBuyOut),
        sessions: capsule.sessions.map((session) => ({
          ...session,
          decidedAt:
            session.decidedAt && new Date(session.decidedAt).toISOString(),
        })),
        garments: page.garments.map((garment) =>
          summaryForAgent(garment, ctx.cutouts.enabled),
        ),
        next: page.before === undefined ? null : gridCursorText(page.before),
      });
    },
  }),

  defineTool({
    name: 'set_capsule_membership',
    title: 'Add or remove garments in a capsule',
    description:
      'WRITES: adds garments to a capsule and removes others from it (the garments themselves stay where they are). Name the capsule by `id`, or by `capsuleName` (matched in any case; trimmed, inner spaces kept as given), which creates it, marked as made by you, when the wardrobe has none by that name. A capsule may hold closet garments and wishlist items, your suggestions included: those are its pieces to buy, which stay in it when the owner buys them; a piece the owner set aside or you withdrew is ignored, and leaves every capsule. Garments outside the capsule’s wardrobe are ignored. Needs your own wardrobe or a MANAGE share; only your own wardrobe can get a new capsule.',
    input: z
      .object({
        id: rowId().optional().describe('The capsule id.'),
        capsuleName: z
          .string()
          .trim()
          .min(1)
          .max(CAPSULE_NAME_MAX)
          .optional()
          .describe(
            'The capsule by name instead of id: reused in any case, else created.',
          ),
        ownerId: ownerIdInput,
        add: z
          .array(rowId())
          .max(500)
          .default([])
          .describe('Garment ids to add.'),
        remove: z
          .array(rowId())
          .max(500)
          .default([])
          .describe('Garment ids to take out.'),
      })
      .refine(
        (args) => (args.id === undefined) !== (args.capsuleName === undefined),
        {
          message: 'Give either id or capsuleName',
        },
      ),
    writes: true,
    idempotent: true,
    async run({ id, capsuleName, ownerId, add, remove }, ctx) {
      const deps = { db: ctx.db, logger: ctx.webLogger };
      if (capsuleName !== undefined) {
        const named = await setNamedCapsuleMembers(
          deps,
          actorOf(ctx),
          { name: capsuleName, ownerId, unseen: 'wardrobe' },
          { add, remove },
          originOf(ctx),
        );
        return {
          capsuleId: named.capsuleId,
          created: named.created,
          added: named.added,
          removed: named.removed,
        };
      }
      // The refine above: exactly one of id and capsuleName.
      const capsuleId = id!;
      const { added, removed } = await setCapsuleMembers(
        deps,
        actorOf(ctx),
        { id: capsuleId, ownerId, unseen: 'wardrobe' },
        { add, remove },
      );
      return { capsuleId, created: false, added, removed };
    },
  }),
];
