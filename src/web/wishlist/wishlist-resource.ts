import { type Static, Type } from '@sinclair/typebox';
import { agentNameOf } from '../write-origin';
import type { BestOutfits, OutfitCount } from '../../wardrobe/goes-with';
import type { Idea } from '../../wardrobe/generator';
import { GARMENT_ROLES } from '../../wardrobe/properties';
import { GARMENT_STATUSES } from '../../wardrobe/status';
import {
  DISMISS_REASONS,
  OPTION_GROUP_STATUSES,
  OWNER_DISMISS_REASONS,
} from '../../wardrobe/suggestions';
import { literals, Nullable, withoutNulls } from '../api/resource';
import { imageUrl } from '../files/image-url';
import type { GoesWithCloset } from '../gallery/ideas';
import type { ClosetGarment } from '../gallery/queries';
import { IsoDateSchema } from '../schemas';
import { CurrencyInput, MoneyInput } from '../wardrobe/garment-api-input';
import { listingFields, privatePrice } from '../wardrobe/garment-resource';
import type {
  Inbox,
  AgentPick,
  Need,
  NeedDetail,
  NewNeed,
  SetAsideRow,
} from './inbox';
import type { GarmentRef } from './queries';

/**
 * The API's wishlist resources and inputs (#194b; docs/plans/2026-11-12-
 * json-api.md section 2), mapped from what the pages read: the Wishlist
 * tab as the agent's inbox (readInbox), a need's decision screen (readNeed) and
 * "Goes with my closet" (goesWithCloset). camelCase, null fields left out.
 * A wishlist garment in full is GET /garments/{id}; these are its cards.
 * Unlocks and best outfits judge an option against the owner's closet, so
 * a grantee's answer never holds them.
 */

const GarmentRefResource = Type.Object(
  {
    id: Type.Integer(),
    name: Type.Optional(Type.String()),
    category: Type.String(),
    status: literals(GARMENT_STATUSES),
  },
  { title: 'WishlistGarmentRef' },
);

function toGarmentRef(ref: GarmentRef): Static<typeof GarmentRefResource> {
  return withoutNulls(ref);
}

const UnlocksResource = Type.Object(
  {
    outfits: Type.Integer({
      minimum: 0,
      description: 'Distinct outfits it makes with the closet, at most 50',
    }),
    capped: Type.Boolean({
      description: 'More than `outfits` were found: "50+"',
    }),
  },
  { title: 'Unlocks' },
);

function toUnlocks(count: OutfitCount): Static<typeof UnlocksResource> {
  return { outfits: count.outfits, capped: count.capped };
}

const WishlistGarment = Type.Object(
  {
    id: Type.Integer(),
    name: Type.Optional(Type.String()),
    brand: Type.Optional(Type.String()),
    category: Type.String(),
    ...listingFields,
    sourceUrl: Type.Optional(Type.String()),
    /** Signed, relative, immutable: from the cutout when it shows. */
    thumbUrl: Type.Optional(Type.String()),
    fromAgent: Type.Boolean({ description: 'Your agent suggested it' }),
    /** The agent's place for it among its need's options, 1 its pick. */
    rank: Type.Optional(Type.Integer({ minimum: 1 })),
    /** The agent's reasoning. */
    agentNote: Type.Optional(Type.String()),
    /** The size to buy, as the agent gave it. */
    size: Type.Optional(Type.String()),
    setAside: Type.Boolean({
      description:
        'Set aside ("Not for me", or another option chosen): Undo brings it back',
    }),
    setAsideReason: Type.Optional(literals(DISMISS_REASONS)),
    setAsideNote: Type.Optional(Type.String()),
    withdrawnBy: Type.Optional(
      Type.String({
        description:
          'Withdrawn (setAsideReason `withdrawn`): the agent that took it back, by its label ("Agent" once its token is gone)',
      }),
    ),
    needId: Type.Optional(
      Type.Integer({
        description:
          'The need of an option set aside, or the open need for a piece looked for',
      }),
    ),
    /** The closet garment it would replace (your own items). */
    replaces: Type.Optional(GarmentRefResource),
    lookingFor: Type.Optional(
      Type.Literal(true, {
        description:
          'An own item still looked for: a kind of piece, not yet a product',
      }),
    ),
    lookingForBudget: Type.Optional(
      privatePrice(
        'The most the owner would pay for it, in the household currency',
      ),
    ),
    /** The owner's own read only. */
    unlocks: Type.Optional(UnlocksResource),
  },
  {
    title: 'WishlistGarment',
    description:
      'A wishlist garment as the inbox shows it: GET /garments/{id} has the rest',
  },
);
type WishlistGarment = Static<typeof WishlistGarment>;

/** An own item as the inbox reads it (not exported by inbox.ts: its own section's shape). */
type OwnItem = Inbox['own'][number];

function toPick(
  pick: AgentPick,
  extra: Partial<WishlistGarment> = {},
): WishlistGarment {
  return {
    ...withoutNulls({
      id: pick.id,
      name: pick.name,
      brand: pick.brand,
      category: pick.category,
      listedPrice: pick.listedPrice,
      regularPrice: pick.regularPrice,
      currency: pick.currency,
      sourceUrl: pick.sourceUrl,
      thumbUrl: pick.photo && imageUrl(pick.photo, 'thumb'),
      rank: pick.rank,
      agentNote: pick.note,
      size: pick.size,
      setAsideReason: pick.dismissedReason,
      setAsideNote: pick.dismissedNote,
      withdrawnBy: agentNameOf(pick.withdrawnBy),
    }),
    fromAgent: true,
    setAside: pick.dismissedAt !== null,
    ...extra,
  };
}

function toOwnItem(item: OwnItem): WishlistGarment {
  return {
    ...withoutNulls({
      id: item.id,
      name: item.name,
      brand: item.brand,
      category: item.category,
      listedPrice: item.listedPrice,
      regularPrice: item.regularPrice,
      currency: item.currency,
      lookingFor: item.lookingFor ? (true as const) : null,
      lookingForBudget: item.lookingForBudget,
      needId: item.openNeedId,
      sourceUrl: item.sourceUrl,
      thumbUrl: item.photo && imageUrl(item.photo, 'thumb'),
      setAsideReason: item.dismissedReason,
      withdrawnBy: agentNameOf(item.withdrawnBy),
      replaces: item.replaces && toGarmentRef(item.replaces),
    }),
    fromAgent: item.suggested,
    setAside: item.dismissedAt !== null,
  };
}

const NeedResource = Type.Object(
  {
    id: Type.Integer(),
    sessionId: Type.Integer({
      description:
        'The styling session it belongs to (GET /styling-sessions/{id}): the named piece of work the agent brought it in',
    }),
    name: Type.String(),
    budget: Type.Optional(
      privatePrice(
        'Per piece, in the household currency: the agent’s, else that of the piece the need is for. Absent for a need for a piece without the prices',
      ),
    ),
    /** The agent's reasoning. */
    note: Type.Optional(Type.String()),
    status: literals(OPTION_GROUP_STATUSES),
    /** What settled it: the option chosen, or what was bought. */
    resolvedGarmentId: Type.Optional(Type.Integer()),
    dismissedReason: Type.Optional(literals(DISMISS_REASONS)),
    ownerNote: Type.Optional(Type.String()),
    /** The piece the owner is looking for that it is for, while on the wishlist. */
    lookingFor: Type.Optional(GarmentRefResource),
    /** The agent's name, while its token exists. */
    agent: Type.Optional(Type.String()),
    withdrawnBy: Type.Optional(
      Type.String({
        description:
          'Withdrawn (dismissedReason `withdrawn`): the agent that took it back, by its label ("Agent" once its token is gone)',
      }),
    ),
  },
  {
    title: 'WishlistNeed',
    description:
      'One need the agent is shopping for (an option group): open, resolved (an option chosen or bought) or set aside',
  },
);
type NeedResource = Static<typeof NeedResource>;

function toNeed(need: Need): NeedResource {
  return withoutNulls({
    id: need.id,
    sessionId: need.sessionId,
    name: need.name,
    budget: need.budget,
    note: need.note,
    status: need.status,
    resolvedGarmentId: need.resolvedGarmentId,
    dismissedReason: need.dismissedReason,
    ownerNote: need.ownerNote,
    lookingFor: need.lookingFor && toGarmentRef(need.lookingFor),
    agent: agentNameOf(need.agent),
    withdrawnBy: agentNameOf(need.withdrawnBy),
  });
}

export const Wishlist = Type.Object(
  {
    readyToBuy: Type.Array(
      Type.Object(
        { need: NeedResource, pick: WishlistGarment },
        { title: 'WishlistReadyToBuy' },
      ),
      { description: 'Needs an option was chosen for, not bought yet' },
    ),
    needs: Type.Array(
      Type.Object(
        { need: NeedResource, options: Type.Array(WishlistGarment) },
        { title: 'WishlistOpenNeed' },
      ),
      {
        description:
          "Open needs with options to choose from: the most unlocks first (for the owner; else the agent’s rank), each need's options likewise",
      },
    ),
    items: Type.Array(WishlistGarment, {
      description:
        'Your own wishlist items (and a lone suggestion), newest first',
    }),
    stillLooking: Type.Array(NeedResource, {
      description: 'Open needs with no option left: the agent is still looking',
    }),
    setAside: Type.Object(
      {
        needs: Type.Array(NeedResource),
        garments: Type.Array(WishlistGarment),
      },
      {
        title: 'WishlistSetAside',
        description: 'What was set aside, each with its Undo',
      },
    ),
    found: Type.Array(WishlistGarment, {
      description:
        'Pieces you were looking for and found (setAsideReason `found`): something was bought for each. `look-again` takes one up again',
    }),
    withdrawn: Type.Object(
      {
        needs: Type.Array(NeedResource),
        garments: Type.Array(WishlistGarment),
      },
      {
        title: 'WishlistWithdrawn',
        description:
          'What the agent withdrew, each with its Undo; a withdrawn need’s options come back with it',
      },
    ),
    sessionSetAside: Type.Array(NeedResource, {
      description:
        'Needs set aside with their whole styling session (dismissedReason `session_set_aside`): back with the session’s Undo, their options with them; one that Undo kept set aside (its name or a link stood elsewhere by then) comes back with its own Undo once the session is open',
    }),
  },
  {
    title: 'Wishlist',
    description:
      'The Wishlist tab, the agent’s inbox: every need and item in exactly one section. Not paged: the needs are sorted by what their options unlock, which only the whole list knows',
  },
);

function toSetAside(
  rows: readonly SetAsideRow[],
): Static<typeof Wishlist>['setAside'] {
  return {
    needs: rows.flatMap((row) =>
      row.kind === 'need' ? [toNeed(row.need)] : [],
    ),
    garments: rows.flatMap((row) => {
      if (row.kind !== 'pick') return [];
      return 'rank' in row.pick
        ? [toPick(row.pick, row.need && { needId: row.need.id })]
        : [toOwnItem(row.pick)];
    }),
  };
}

export function toWishlistResource(inbox: Inbox): Static<typeof Wishlist> {
  return {
    readyToBuy: inbox.readyToBuy.map(({ need, pick }) => ({
      need: toNeed(need),
      pick: toPick(pick),
    })),
    needs: inbox.groups.map(({ need, options, unlocks }) => ({
      need: toNeed(need),
      options: options.map((pick) => {
        const count = unlocks?.get(pick.id);
        return toPick(pick, count && { unlocks: toUnlocks(count) });
      }),
    })),
    items: inbox.own.map(toOwnItem),
    stillLooking: inbox.stillLooking.map(toNeed),
    setAside: toSetAside(inbox.setAside),
    found: inbox.found.map(toOwnItem),
    withdrawn: toSetAside(inbox.withdrawn),
    sessionSetAside: inbox.sessionSetAside.map(toNeed),
  };
}

const IdeaGarmentResource = Type.Object(
  {
    id: Type.Integer(),
    name: Type.Optional(Type.String()),
    category: Type.String(),
    role: literals(GARMENT_ROLES),
    /** Signed, relative, immutable: from the cutout when it shows. */
    thumbUrl: Type.Optional(Type.String()),
  },
  { title: 'GoesWithGarment' },
);

function toIdeaGarment(
  garment: ClosetGarment,
): Static<typeof IdeaGarmentResource> {
  return withoutNulls({
    id: garment.id,
    name: garment.name,
    category: garment.category,
    role: garment.role,
    thumbUrl: garment.photo && imageUrl(garment.photo, 'thumb'),
  });
}

const BestOutfitResource = Type.Object(
  {
    garments: Type.Array(IdeaGarmentResource, {
      description: 'Top to toe, the wishlist item among them',
    }),
    atItemsFormality: Type.Boolean({
      description: "Dressed at the item's own formality",
    }),
  },
  {
    title: 'GoesWithOutfit',
    description:
      'An outfit it would make: display only, until it is bought (POST /outfits takes closet garments)',
  },
);

function toBestOutfit(
  idea: Idea<ClosetGarment>,
): Static<typeof BestOutfitResource> {
  return {
    garments: idea.garments.map(toIdeaGarment),
    atItemsFormality: idea.score === 0,
  };
}

const JudgedResource = Type.Object(
  {
    ...UnlocksResource.properties,
    best: Type.Array(BestOutfitResource),
  },
  {
    title: 'WishlistOptionJudged',
    description:
      "How it goes with the owner's closet: the owner's own read only",
  },
);

function toJudged(
  judged: BestOutfits<ClosetGarment>,
): Static<typeof JudgedResource> {
  return { ...toUnlocks(judged), best: judged.best.map(toBestOutfit) };
}

export const WishlistNeedDetail = Type.Object(
  {
    need: NeedResource,
    options: Type.Array(
      Type.Object(
        {
          ...WishlistGarment.properties,
          judged: Type.Optional(JudgedResource),
        },
        { title: 'WishlistOption' },
      ),
      {
        description:
          'Its options still open, the most unlocks first (the chosen one alone once resolved)',
      },
    ),
    setAside: Type.Array(WishlistGarment),
    resolver: Type.Optional(GarmentRefResource),
  },
  {
    title: 'WishlistNeedDetail',
    description:
      "A need's decision screen: its options judged against the closet",
  },
);

export function toNeedDetailResource(
  detail: NeedDetail,
): Static<typeof WishlistNeedDetail> {
  const { need, options, setAside, judged } = detail;
  return withoutNulls({
    need: toNeed(need),
    options: options.map((pick) => {
      const judgedPick = judged?.get(pick.id);
      return {
        ...toPick(pick),
        ...(judgedPick && { judged: toJudged(judgedPick) }),
      };
    }),
    setAside: setAside.map((pick) => toPick(pick)),
    resolver: need.resolver && toGarmentRef(need.resolver),
  });
}

export const GoesWith = Type.Object(
  {
    ...UnlocksResource.properties,
    best: Type.Array(BestOutfitResource),
    pairsWith: Type.Array(
      Type.Object(
        {
          role: literals(GARMENT_ROLES),
          goWithIt: Type.Integer({
            minimum: 0,
            description:
              'Closet garments of the role that make an outfit with it',
          }),
          inCloset: Type.Integer({ minimum: 0 }),
          best: Type.Array(
            Type.Object(
              {
                garment: IdeaGarmentResource,
                /** Outfits found holding it; absent for a layer, checked on its own. */
                outfits: Type.Optional(Type.Integer({ minimum: 0 })),
              },
              { title: 'GoesWithPartner' },
            ),
          ),
        },
        { title: 'GoesWithRole' },
      ),
      { description: 'Each role it is worn with, top to toe' },
    ),
    nearDuplicates: Type.Array(
      Type.Object(
        {
          ...IdeaGarmentResource.properties,
          replacesIt: Type.Boolean({
            description:
              'The garment it is on the wishlist to replace: like for like',
          }),
        },
        { title: 'GoesWithNearDuplicate' },
      ),
      {
        description:
          'Closet garments near-identical to it (same category, type and colours): "do I need this?"',
      },
    ),
  },
  {
    title: 'GoesWith',
    description:
      '"Goes with my closet": a wishlist item judged against the whole closet (no weather, the item\'s own formality)',
  },
);

export function toGoesWithResource(
  judged: GoesWithCloset,
): Static<typeof GoesWith> {
  return {
    ...toUnlocks({ outfits: judged.outfits, capped: judged.capped }),
    best: judged.best.map(toBestOutfit),
    pairsWith: judged.roles.map((role) => ({
      role: role.role,
      goWithIt: role.goes,
      inCloset: role.of,
      best: role.best.map((partner) =>
        withoutNulls({
          garment: toIdeaGarment(partner.garment),
          outfits: partner.outfits,
        }),
      ),
    })),
    nearDuplicates: judged.nearDuplicates.map((garment) => ({
      ...toIdeaGarment(garment),
      replacesIt: garment.replaced,
    })),
  };
}

export const NewNeedsSeen = Type.Object(
  {
    needs: Type.Array(
      Type.Object(
        { id: Type.Integer(), name: Type.String() },
        { title: 'WishlistNewNeed' },
      ),
      {
        description:
          'Open needs with options new since you last looked, newest first',
      },
    ),
  },
  { title: 'WishlistSeen' },
);

export function toNewNeedsSeen(
  needs: readonly NewNeed[],
): Static<typeof NewNeedsSeen> {
  return { needs: needs.map(({ id, name }) => ({ id, name })) };
}

const DismissInput = {
  reason: literals(OWNER_DISMISS_REASONS),
  note: Type.Optional(Type.String({ maxLength: 500 })),
};

export const PickDecisionInput = Type.Union(
  [
    Type.Object(
      { event: Type.Literal('choose') },
      {
        title: 'PickChoose',
        description:
          'This one: its need resolved by it, its other options set aside',
      },
    ),
    Type.Object(
      { event: Type.Literal('dismiss'), ...DismissInput },
      {
        title: 'PickDismiss',
        description: 'Not for me, with your reason and a note',
      },
    ),
    Type.Object(
      { event: Type.Literal('undo') },
      {
        title: 'PickUndo',
        description:
          "A pick set aside back among its need's options, while the need is open (a choice is undone on the need)",
      },
    ),
    Type.Object(
      { event: Type.Literal('look-again') },
      {
        title: 'PickLookAgain',
        description:
          'A piece you were looking for, set aside as `found` when something was bought for it: looked for again. Its need stays settled and no outfit or capsule is moved back',
      },
    ),
  ],
  { title: 'PickDecision' },
);

export const NeedDecisionInput = Type.Union(
  [
    Type.Object(
      { event: Type.Literal('dismiss'), ...DismissInput },
      {
        title: 'NeedDismiss',
        description: 'Not this need right now: its options with it',
      },
    ),
    Type.Object(
      { event: Type.Literal('undo') },
      {
        title: 'NeedUndo',
        description: 'One set aside, or a choice: its options back',
      },
    ),
  ],
  { title: 'NeedDecision' },
);

export const DecisionMade = Type.Object(
  {
    needId: Type.Optional(Type.Integer({ description: 'The need it decided' })),
    setAside: Type.Array(Type.Integer(), {
      description: 'Options it set aside',
    }),
    restored: Type.Array(Type.Integer(), {
      description: 'Options it brought back',
    }),
  },
  { title: 'WishlistDecision' },
);

export const PurchaseInput = Type.Object(
  {
    acquiredOn: Nullable(IsoDateSchema, {
      description: 'The day bought; null or absent: not recorded',
    }),
    pricePaid: Nullable(MoneyInput, {
      description:
        'What one copy cost; null or absent: not known (cost per wear leaves it out; the listed price stays as it was)',
    }),
    paidCurrency: Nullable(CurrencyInput, {
      description:
        "The price paid's currency, ISO 4217; null or absent with a price: the household's",
    }),
    archiveReplaced: Type.Optional(
      Type.Boolean({
        description:
          "Also archive the closet garment it replaces: the owner's alone (a share asking is a 403)",
      }),
    ),
  },
  { title: 'Purchase' },
);

export const PurchaseRecorded = Type.Object(
  {
    archivedReplaced: Type.Optional(
      Type.Integer({
        description: 'The garment it replaces, archived with it',
      }),
    ),
    capsuleJoined: Type.Optional(
      Type.Object(
        { id: Type.Integer(), name: Type.String() },
        {
          description:
            'The capsule its styling session builds, which the garment was added to',
        },
      ),
    ),
  },
  {
    title: 'PurchaseRecorded',
    description: 'In the closet now: GET /garments/{id}',
  },
);

export const ReturnRecorded = Type.Object(
  {
    needId: Type.Optional(
      Type.Integer({ description: 'Its need, open again' }),
    ),
  },
  {
    title: 'ReturnRecorded',
    description: 'Archived, and set aside as returned',
  },
);
