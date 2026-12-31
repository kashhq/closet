import { type Static, Type } from '@sinclair/typebox';
import { asResource, ListOf, literals, withoutNulls } from '../api/resource';
import { imageUrl } from '../files/image-url';
import { spendOf } from '../../wardrobe/money';
import { SESSION_STATES } from '../../wardrobe/styling-sessions';
import { RowId } from '../schemas';
import type { WardrobeRole } from '../sharing/access';
import { seesPrivate } from '../wardrobe/private-fields';
import { AgentResource, toAgentResource } from '../write-origin';
import type {
  CapsuleCard,
  CapsuleDetail,
  CapsuleView,
  SyncedCapsuleRow,
} from './queries';
import { CAPSULE_NAME_MAX, CAPSULE_NOTES_MAX } from './validation';

/**
 * The API's capsule resources and inputs (#194b; docs/plans/2026-11-12-
 * json-api.md section 2), mapped from what the pages and MCP read: a
 * list's capsule (listCapsules, the list page's cards) and one capsule
 * (requireCapsule). Its garments are a garment list: GET
 * /garments?capsuleId={id}, paged and counted like the grid. camelCase,
 * null fields left out: the records keep them (`capsuleListRecord`,
 * `capsuleRecord`) for MCP's capsule tools to project.
 */

const CapsulePreviewGarment = Type.Object(
  {
    id: Type.Integer(),
    name: Type.Optional(Type.String()),
    /** Signed, relative, immutable: from the cutout when it shows. */
    thumbUrl: Type.Optional(Type.String()),
  },
  { title: 'CapsulePreviewGarment' },
);

export const CapsuleListItem = Type.Object(
  {
    id: Type.Integer(),
    name: Type.String(),
    count: Type.Integer({
      minimum: 0,
      description:
        'Its garments in the closet (archived members kept, not counted)',
    }),
    preview: Type.Array(CapsulePreviewGarment, {
      description:
        'Its newest few garments in the closet, as its card shows them',
    }),
  },
  {
    title: 'CapsuleListItem',
    description:
      'A capsule as the list shows it: GET /capsules/{id} has its notes',
  },
);
type CapsuleListItem = Static<typeof CapsuleListItem>;

export const CapsuleList = ListOf(CapsuleListItem, {
  title: 'CapsuleList',
  description: "A page of the wardrobe's capsules, by name",
});

/** A list's capsule, nulls kept: the API's CapsuleListItem, what list_capsules projects. */
export function capsuleListRecord(card: CapsuleCard) {
  return {
    id: card.id,
    name: card.name,
    count: card.count,
    preview: card.strip.map((garment) => ({
      id: garment.id,
      name: garment.name,
      thumbUrl: garment.photo && imageUrl(garment.photo, 'thumb'),
    })),
  };
}
export type CapsuleListRecord = ReturnType<typeof capsuleListRecord>;

export function toCapsuleListItem(card: CapsuleCard): CapsuleListItem {
  return asResource(CapsuleListItem, capsuleListRecord(card));
}

const CapsuleToBuy = Type.Object(
  {
    id: Type.Integer(),
    name: Type.Optional(Type.String()),
    category: Type.String(),
    /** Signed, relative, immutable: from the cutout when it shows. */
    thumbUrl: Type.Optional(Type.String()),
    listedPrice: Type.Optional(
      Type.String({
        description:
          'Its listed price in `currency`; absent without one, and always on a VIEW share',
      }),
    ),
    currency: Type.Optional(Type.String({ description: 'ISO 4217' })),
  },
  {
    title: 'CapsuleToBuy',
    description:
      'A member still on the wishlist: to buy. "Bought it" makes it a closet member',
  },
);

const CapsuleSpend = Type.Object(
  {
    totals: Type.Array(
      Type.Object({ currency: Type.String(), amount: Type.String() }),
      {
        description:
          'The listed prices summed per currency, never summed across currencies',
      },
    ),
    unpriced: Type.Integer({
      minimum: 0,
      description: 'Members to buy without a listed price, in no total',
    }),
  },
  {
    title: 'CapsuleSpend',
    description:
      'What is still to spend on its members to buy (GET only; absent on a VIEW share, which sees no prices)',
  },
);

const CapsuleSessionResource = Type.Object(
  {
    id: Type.Integer(),
    title: Type.String(),
    state: literals(SESSION_STATES),
    decidedAt: Type.Optional(Type.String({ format: 'date-time' })),
    needsOpen: Type.Integer({
      minimum: 0,
      description: 'Its needs still open, with options or without',
    }),
  },
  { title: 'CapsuleSession' },
);

export const Capsule = Type.Object(
  {
    id: Type.Integer(),
    name: Type.String(),
    notes: Type.Optional(Type.String()),
    agent: Type.Optional(AgentResource),
    toBuy: Type.Optional(
      Type.Array(CapsuleToBuy, {
        description:
          'Its members to buy, newest first (every one; GET only: absent from a write’s answer)',
      }),
    ),
    toSpend: Type.Optional(CapsuleSpend),
    sessions: Type.Optional(
      Type.Array(CapsuleSessionResource, {
        description:
          'The styling sessions building it, open first (GET only: absent from a write’s answer)',
      }),
    ),
  },
  {
    title: 'Capsule',
    description:
      'A named subset of the wardrobe. Its closet garments: GET /garments?capsuleId={id} (with the same `ownerId`); its pieces to buy: `toBuy`',
  },
);

/** One capsule, nulls kept: the API's Capsule after a write (no members read). */
export function capsuleRecord(capsule: CapsuleDetail) {
  return { id: capsule.id, name: capsule.name, notes: capsule.notes };
}

/**
 * One capsule as read (readCapsuleView), nulls kept: the API's Capsule,
 * what get_capsule projects. `toSpend` only for a reader who sees prices.
 */
export function capsuleViewRecord(capsule: CapsuleView, role: WardrobeRole) {
  return {
    ...capsuleRecord(capsule),
    agent: toAgentResource(capsule.agent),
    toBuy: capsule.toBuy.map((member) => ({
      id: member.id,
      name: member.name,
      category: member.category,
      thumbUrl: member.photo && imageUrl(member.photo, 'thumb'),
      listedPrice: member.listedPrice,
      currency: member.currency,
    })),
    toSpend: seesPrivate(role) ? spendOf(capsule.toBuy) : undefined,
    sessions: capsule.sessions,
  };
}
export type CapsuleRecord = ReturnType<typeof capsuleViewRecord>;

export function toCapsuleResource(
  capsule: CapsuleDetail,
): Static<typeof Capsule> {
  return asResource(Capsule, capsuleRecord(capsule));
}

export function toCapsuleViewResource(
  capsule: CapsuleView,
  role: WardrobeRole,
): Static<typeof Capsule> {
  return asResource(Capsule, capsuleViewRecord(capsule, role));
}

/**
 * The changes feed's capsule (#196b-1, GET /changes): the capsule with its
 * membership, which the feed carries nowhere else (a grantee's too: capsules
 * are share-aware). A garment's `capsules` are the client's to derive from
 * these (decisions 2026-11-13, the feed's garment).
 */
export const SyncedCapsule = Type.Object(
  {
    id: Type.Integer(),
    name: Type.String(),
    notes: Type.Optional(Type.String()),
    garmentIds: Type.Array(Type.Integer(), {
      description:
        'Every member by id, archived ones included (the capsule views leave those out), and wishlist items: to buy',
    }),
    agent: Type.Optional(AgentResource),
  },
  {
    title: 'SyncedCapsule',
    description: 'A named subset of the wardrobe, with its members',
  },
);

export function toSyncedCapsule(
  capsule: SyncedCapsuleRow,
): Static<typeof SyncedCapsule> {
  return withoutNulls({ ...capsule, agent: toAgentResource(capsule.agent) });
}

const capsuleInputFields = {
  name: Type.String({
    maxLength: CAPSULE_NAME_MAX,
    description:
      'Trimmed; blank, or one another of your capsules has in any case, is a 400',
  }),
  notes: Type.Optional(
    Type.String({
      maxLength: CAPSULE_NOTES_MAX,
      description: 'Blank or absent: none',
    }),
  ),
};

export const NewCapsule = Type.Object(
  {
    ...capsuleInputFields,
    clientId: Type.Optional(
      Type.String({
        format: 'uuid',
        description:
          'Your id for this create, for retrying it offline: a retry answers the first capsule of that id (200), the id of one deleted since is a 410',
      }),
    ),
  },
  { title: 'NewCapsule' },
);

export const CapsuleInput = Type.Object(capsuleInputFields, {
  title: 'CapsuleInput',
  description: 'Both fields replaced: notes left out are cleared',
});

/** Where a capsule form field sits in the JSON body (refusedBody). */
export const POINTER_OF_CAPSULE_FIELD = { name: '/name' } as const;

export const CapsuleCreated = Type.Object(
  { id: Type.Integer() },
  { title: 'CapsuleCreated' },
);

/** Garment or capsule ids one membership change may carry: MCP's cap. */
const MEMBERS_MAX = 500;

const MemberIds = (description: string) =>
  Type.Optional(Type.Array(RowId, { maxItems: MEMBERS_MAX, description }));

export const CapsuleMembersChange = Type.Object(
  {
    add: MemberIds('Garments to add (one already in it is kept)'),
    remove: MemberIds('Garments to take out (the garments stay in the closet)'),
  },
  {
    title: 'CapsuleMembersChange',
    description:
      "Ids outside the capsule's wardrobe, and wishlist items, are dropped, not refused: set-state, so a retry changes nothing",
  },
);

export const GarmentCapsulesChange = Type.Object(
  {
    add: MemberIds('Capsules to put it in'),
    remove: MemberIds('Capsules to take it out of'),
  },
  {
    title: 'GarmentCapsulesChange',
    description:
      "Capsules outside the garment's wardrobe are dropped, not refused; a wishlist item joins none. Set-state, so a retry changes nothing",
  },
);

export const MembershipChanged = Type.Object(
  {
    added: Type.Integer({ minimum: 0, description: 'Pairings made' }),
    removed: Type.Integer({ minimum: 0, description: 'Pairings undone' }),
  },
  { title: 'MembershipChanged' },
);
