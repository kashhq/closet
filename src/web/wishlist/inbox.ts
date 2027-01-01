import { and, eq, isNotNull, isNull, type SQL, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { Db, Queryable } from '../../db/client';
import {
  file,
  garment,
  optionGroup,
  stylingSession,
  user,
} from '../../db/schema';
import { selectScalars } from '../../db/select-scalars';
import type { BestOutfits, OutfitCount } from '../../wardrobe/goes-with';
import {
  type DismissReason,
  type OptionGroupStatus,
  FOUND,
  SESSION_SET_ASIDE,
} from '../../wardrobe/suggestions';
import type { SignablePhotoRef } from '../files/image-url';
import { photoRefJson } from '../files/queries';
import { bestOutfitsOf, unlocksOf } from '../gallery/ideas';
import {
  type ClosetGarment,
  goesWithManyInputsSql,
  readManyGoesWithInputs,
} from '../gallery/queries';
import {
  type SharedWardrobe,
  sharedWardrobesSql,
  toSharedWardrobe,
  type WardrobeRole,
} from '../sharing/access';
import {
  type BrandSizeLookup,
  brandSizeLookup,
  brandSizesSql,
} from '../sizes/queries';
import { type AgentOutfit, agentOutfitsSql } from '../outfits/proposals';
import {
  listingJsonPairs,
  lookingForBudgetJsonPair,
  needBudgetSql,
} from '../wardrobe/private-fields';
import { type QuestionAnswer, sessionAnswersSql } from '../requests/queries';
import { isFound, isLookedFor, onWishlist, wanted } from '../wardrobe/status';
import { openNeedOfPieceSql, type GarmentRef } from './queries';
import {
  type InboxSession,
  inboxSessionsSql,
  pastSessionCountSql,
  type SessionDetail,
  sessionDetailSql,
} from './sessions';
import {
  type AgentLabel,
  agentLabelSql,
  type AgentViewer,
  OWNER_READS,
} from '../write-origin';

/**
 * The agent inbox's reads (#333 PR B; docs/plans/2026-10-05-muse-suggestions.md,
 * section 4 D and C): the Wishlist tab as the inbox and a need's decision
 * screen. Each page is one statement after the session (selectScalars):
 * the needs with their picks, the owner's own wishlist, the switcher, the
 * brand notes and, for the owner alone, "Unlocks N"'s inputs (the picks
 * locked against one closet read, goesWithManyInputsSql). A grantee reads
 * the needs and the agent's notes (owner decision, 2026-10-05) but never the
 * owner's closet, so no unlocks and no decisions; a VIEW grantee no listed
 * price either (`private`, #680: listingJsonPairs). "Still wanted" is
 * wanted() and nothing else; every decision is decide()'s (decisions.ts).
 */

/** One of the agent's picks as a card shows it. */
export interface AgentPick {
  id: number;
  name: string | null;
  brand: string | null;
  category: string;
  /** The listing (listingJsonPairs): '49.90', null when unknown, absent without `private`. */
  listedPrice?: string | null;
  regularPrice?: string | null;
  currency?: string | null;
  /** When the listing was read, an ISO timestamp (json_build_object); null when never. */
  priceCheckedAt?: string | null;
  /** Its rating at the shop, out of 5 ('4.70'), and how many reviews it rests on; not private. */
  rating: string | null;
  reviewCount: number | null;
  sourceUrl: string | null;
  photo: SignablePhotoRef | null;
  /** The agent's place for it among the need's options, 1 its pick; null: unranked. */
  rank: number | null;
  /** The agent's reasoning. */
  note: string | null;
  /** The size to buy, as the agent gave it (suggest_garment's `size`); null: none given. */
  size: string | null;
  dismissedAt: string | null;
  dismissedReason: DismissReason | null;
  dismissedNote: string | null;
  /** The agent that withdrew it, as the reader may see it (withdrawnBySql); null unless withdrawn. */
  withdrawnBy: AgentLabel | null;
  /**
   * Whole days since it was suggested, by the database's clock, which
   * stamped `suggested_at`: list_suggestions' `staleAfterDays` (#1478).
   */
  ageDays: number;
}

/** One need (an option group) with its picks still on the wishlist. */
export interface Need {
  id: number;
  /** Its styling session (#1359), and the session's title (never changed: a cached badge stays true). */
  sessionId: number;
  sessionTitle: string;
  name: string;
  /**
   * Per piece, '300.00'; null for none. The agent's, or its piece's, and
   * never shown without `private` on a need for a piece (needBudgetSql).
   */
  budget: string | null;
  /** The agent's reasoning for the need. */
  note: string | null;
  status: OptionGroupStatus;
  resolvedGarmentId: number | null;
  dismissedReason: DismissReason | null;
  /** Its session is open (needUndoIsOwners: a need its session's Undo kept is the owner's to undo). */
  sessionOpen: boolean;
  ownerNote: string | null;
  /** When it was decided, set aside or withdrawn, an ISO timestamp; null while open. */
  decidedAt: string | null;
  /** The agent, as the reader may see it (agentLabelSql: "Agent" to a grantee). */
  agent: AgentLabel | null;
  /** The agent that withdrew it (withdrawnBySql); null unless withdrawn. */
  withdrawnBy: AgentLabel | null;
  /** Its picks on the wishlist, wanted or set aside, the agent's rank order. */
  picks: AgentPick[];
  resolver: GarmentRef | null;
  /** The piece the owner is looking for that it is for (#1535), while that is on the wishlist. */
  lookingFor: GarmentRef | null;
}

/** An owner's own wishlist item (or a suggestion outside any need). */
interface OwnItem {
  id: number;
  name: string | null;
  brand: string | null;
  category: string;
  /** The listing; absent without `private`. */
  listedPrice?: string | null;
  regularPrice?: string | null;
  currency?: string | null;
  sourceUrl: string | null;
  photo: SignablePhotoRef | null;
  /** A suggestion outside any need: "From the agent" (until phase 3's singles). */
  suggested: boolean;
  /** Not found yet (#1535): in the page's "Looking for", not "Your wishlist". */
  lookingFor: boolean;
  /** The most the owner would pay for it, in the household currency; absent without `private`. */
  lookingForBudget?: string | null;
  /** The open need for it (openNeedOfPieceSql); null for none. */
  openNeedId: number | null;
  /** The agent that added it, as the reader may see it (#822); a plain item's badge. */
  agent: AgentLabel | null;
  dismissedAt: string | null;
  dismissedReason: DismissReason | null;
  /** A lone suggestion the agent withdrew: by whom (withdrawnBySql). */
  withdrawnBy: AgentLabel | null;
  replaces: GarmentRef | null;
}

/** Withdrawn by the agent (#1358): out of the set-aside rows, in their own section. */
export function isWithdrawn(row: {
  dismissedReason: DismissReason | null;
}): boolean {
  return row.dismissedReason === 'withdrawn';
}

/**
 * Who withdrew a row, as `viewer` may see it (agentLabelSql over the
 * withdrawing token): null unless it is withdrawn, "Agent" once its token
 * is gone. Every reader of a withdrawal names it through this.
 */
export function withdrawnBySql(
  table: typeof garment | typeof optionGroup,
  viewer: AgentViewer,
): SQL<AgentLabel | null> {
  return agentLabelSql(
    table.withdrawnByTokenId,
    viewer,
    sql`${table.dismissedReason} = 'withdrawn'`,
  );
}

/**
 * A pick still open. Every pick read here is on the wishlist already
 * (needPicksSql filters by onWishlist), so wanted()'s other half, not set
 * aside, is all that is left to ask of the row.
 */
export function isOpenPick(pick: AgentPick): boolean {
  return pick.dismissedAt === null;
}

/**
 * The garment table under a second name, for a raw subquery's FROM:
 * interpolated, a Drizzle alias renders as its name alone, so the FROM
 * says what it aliases (its columns, `resolverGarment.id`, render
 * qualified by the name).
 */
function aliased(name: string) {
  return {
    columns: alias(garment, name),
    from: sql`${garment} as ${sql.identifier(name)}`,
  };
}

const resolver = aliased('resolver');
const resolverGarment = resolver.columns;
const replaced = aliased('replaced');
const replacedGarment = replaced.columns;
const lookedFor = aliased('looked_for');
const lookedForGarment = lookedFor.columns;

/** A pick as `viewer` reads it with `role`: its listing only with `private`. */
const pickJson = (
  viewer: AgentViewer,
  role: WardrobeRole,
) => sql<AgentPick>`json_build_object(
  'id', ${garment.id},
  'name', ${garment.name},
  'brand', ${garment.brand},
  'category', ${garment.category},
  ${listingJsonPairs(role)}
  'rating', ${garment.rating}::text,
  'reviewCount', ${garment.reviewCount},
  'sourceUrl', ${garment.sourceUrl},
  'photo', ${photoRefJson},
  'rank', ${garment.suggestionRank},
  'note', ${garment.suggestionNote},
  'size', ${garment.size},
  'dismissedAt', ${garment.dismissedAt},
  'dismissedReason', ${garment.dismissedReason},
  'dismissedNote', ${garment.dismissedNote},
  'withdrawnBy', ${withdrawnBySql(garment, viewer)},
  'ageDays', floor(extract(epoch from now() - ${garment.suggestedAt}) / 86400)::int
)`;

/** A need's picks on the wishlist, the agent's rank first (unranked last), then oldest. */
const needPicksSql = (viewer: AgentViewer, role: WardrobeRole) => sql<
  AgentPick[]
>`(
  select coalesce(
    json_agg(${pickJson(viewer, role)} order by ${garment.suggestionRank} nulls last, ${garment.id}),
    '[]'
  )
  from ${garment}
  left join ${file} on ${eq(file.id, garment.photoId)}
  where ${and(eq(garment.suggestionGroupId, optionGroup.id), onWishlist())}
)`;

/** The garment that settled a need: the chosen pick, or what the owner bought. */
const resolverSql = sql<GarmentRef | null>`(
  select json_build_object(
    'id', ${resolverGarment.id},
    'name', ${resolverGarment.name},
    'category', ${resolverGarment.category},
    'status', ${resolverGarment.status}
  )
  from ${resolver.from}
  where ${eq(resolverGarment.id, optionGroup.resolvedGarmentId)}
)`;

/** The piece a need is for, while it is on the wishlist: bought itself, it is the need's resolver. */
const lookedForSql = sql<GarmentRef | null>`(
  select json_build_object(
    'id', ${lookedForGarment.id},
    'name', ${lookedForGarment.name},
    'category', ${lookedForGarment.category},
    'status', ${lookedForGarment.status}
  )
  from ${lookedFor.from}
  where ${eq(lookedForGarment.id, optionGroup.lookingForGarmentId)}
    and ${lookedForGarment.status} = 'wishlist'
)`;

/** The owner's needs `which` picks, as JSON, oldest first, as `viewer` reads them with `role`. */
function needsSql(
  ownerId: number,
  which: SQL | undefined,
  viewer: AgentViewer,
  role: WardrobeRole,
): SQL<Need[]> {
  return sql<Need[]>`(
    select coalesce(json_agg(json_build_object(
      'id', ${optionGroup.id},
      'sessionId', ${optionGroup.sessionId},
      'name', ${optionGroup.name},
      'budget', ${needBudgetSql(role)},
      'note', ${optionGroup.note},
      'status', ${optionGroup.status},
      'resolvedGarmentId', ${optionGroup.resolvedGarmentId},
      'dismissedReason', ${optionGroup.dismissedReason},
      'sessionTitle', (
        select ${stylingSession.title} from ${stylingSession}
        where ${stylingSession.id} = ${optionGroup.sessionId}
      ),
      'sessionOpen', exists (
        select 1 from ${stylingSession}
        where ${stylingSession.id} = ${optionGroup.sessionId} and ${stylingSession.state} = 'open'
      ),
      'ownerNote', ${optionGroup.ownerNote},
      'decidedAt', ${optionGroup.decidedAt},
      'agent', ${agentLabelSql(optionGroup.suggestedByTokenId, viewer)},
      'withdrawnBy', ${withdrawnBySql(optionGroup, viewer)},
      'picks', ${needPicksSql(viewer, role)},
      'resolver', ${resolverSql},
      'lookingFor', ${lookedForSql}
    ) order by ${optionGroup.id}), '[]')
    from ${optionGroup}
    where ${and(eq(optionGroup.ownerId, ownerId), which)}
  )`;
}

/**
 * Every need that is or was for the piece `pieceId` the owner is looking
 * for (#1535), oldest first: its garment page's (pieceNeedOf).
 */
export function pieceNeedsSql(
  ownerId: number,
  pieceId: number,
  viewer: AgentViewer,
  role: WardrobeRole,
): SQL<Need[]> {
  return needsSql(
    ownerId,
    eq(optionGroup.lookingForGarmentId, pieceId),
    viewer,
    role,
  );
}

/**
 * What the inbox shows of a need: open or set aside, or chosen and not
 * yet bought (its resolver still on the wishlist: Ready to buy). A need
 * settled by a purchase has left the inbox.
 */
const inInbox = sql`(${optionGroup.status} <> 'resolved' or exists (
  select 1 from ${resolver.from}
  where ${resolverGarment.id} = ${optionGroup.resolvedGarmentId}
    and ${resolverGarment.status} = 'wishlist'
))`;

/**
 * The needs whose decision screens the offline warm keeps
 * (src/web/shell/warm-list.ts): those the inbox shows, but the ones set
 * aside, newest first.
 */
export function inboxNeedIdsSql(ownerId: number): SQL<number[]> {
  return sql<number[]>`(
    select coalesce(json_agg(${optionGroup.id} order by ${optionGroup.id} desc), '[]')
    from ${optionGroup}
    where ${and(
      eq(optionGroup.ownerId, ownerId),
      sql`${optionGroup.status} <> 'dismissed'`,
      inInbox,
    )}
  )`;
}

/**
 * The wanted picks of open needs (over `garment`; the caller scopes the
 * owner): what "Unlocks N" counts, and a round's pieces to consider
 * (rounds.ts).
 */
export const OPEN_PICKS = sql`(${wanted()} and ${garment.suggestionGroupId} in (
  select ${optionGroup.id} from ${optionGroup} where ${optionGroup.status} = 'open'
))`;

/** The wishlist garments outside any need: the owner's own items, and a lone suggestion. */
function ownItemsSql(
  ownerId: number,
  viewer: AgentViewer,
  role: WardrobeRole,
): SQL<OwnItem[]> {
  return sql<OwnItem[]>`(
    select coalesce(json_agg(json_build_object(
      'id', ${garment.id},
      'name', ${garment.name},
      'brand', ${garment.brand},
      'category', ${garment.category},
      ${listingJsonPairs(role)}
      'lookingFor', ${isLookedFor()},
      ${lookingForBudgetJsonPair(role)}
      'openNeedId', ${openNeedOfPieceSql()},
      'sourceUrl', ${garment.sourceUrl},
      'photo', ${photoRefJson},
      'suggested', ${garment.suggestedAt} is not null,
      'agent', ${agentLabelSql(garment.addedByTokenId, viewer)},
      'dismissedAt', ${garment.dismissedAt},
      'dismissedReason', ${garment.dismissedReason},
      'withdrawnBy', ${withdrawnBySql(garment, viewer)},
      'replaces', case when ${replacedGarment.id} is null then null else json_build_object(
        'id', ${replacedGarment.id},
        'name', ${replacedGarment.name},
        'category', ${replacedGarment.category},
        'status', ${replacedGarment.status}
      ) end
    ) order by ${garment.id} desc), '[]')
    from ${garment}
    left join ${file} on ${eq(file.id, garment.photoId)}
    left join ${replaced.from} on ${eq(replacedGarment.id, garment.replacesGarmentId)}
    where ${and(
      eq(garment.ownerId, ownerId),
      onWishlist(),
      isNull(garment.suggestionGroupId),
      // A lone suggestion set aside or withdrawn is in its section, and so is a piece found; another own item never is.
      sql`(${garment.dismissedAt} is null or ${garment.suggestedAt} is not null or ${isFound()})`,
    )}
  )`;
}

/** What a suggestion's own page shows of it beyond the garment (suggestion-section.tsx). */
export interface SuggestionContext {
  /** The agent, as the reader may see it (agentLabelSql: "Agent" to a grantee). */
  agent: AgentLabel | null;
  note: string | null;
  dismissedReason: DismissReason | null;
  dismissedNote: string | null;
  /** The agent that withdrew it (withdrawnBySql); null unless withdrawn. */
  withdrawnBy: AgentLabel | null;
  /**
   * Withdrawn with its need, at the need's decided_at (the instant
   * decide's undo-group restores by): it comes back with the need's Undo,
   * not one withdrawn on its own before.
   */
  withdrawnWithNeed: boolean;
  /** Its need, with the need's picks on the wishlist; null outside one. */
  need: Need | null;
}

/**
 * A suggestion's provenance and its need as one JSON value: a column of
 * the garment page's statement (garmentContext,
 * src/web/wardrobe/garment-context.ts).
 */
export function suggestionContextSql(
  ownerId: number,
  garmentId: number,
  groupId: number | null,
  viewer: AgentViewer,
  role: WardrobeRole,
): SQL<SuggestionContext> {
  return sql<SuggestionContext>`(
    select json_build_object(
      'agent', ${agentLabelSql(garment.addedByTokenId, viewer)},
      'note', ${garment.suggestionNote},
      'dismissedReason', ${garment.dismissedReason},
      'dismissedNote', ${garment.dismissedNote},
      'withdrawnBy', ${withdrawnBySql(garment, viewer)},
      'withdrawnWithNeed', (${garment.dismissedReason} = 'withdrawn' and exists (
        select from ${optionGroup}
        where ${and(
          eq(optionGroup.id, garment.suggestionGroupId),
          eq(optionGroup.dismissedReason, 'withdrawn'),
          eq(optionGroup.decidedAt, garment.dismissedAt),
        )}
      )) is true,
      'need', ${groupId === null ? sql`null` : sql`(${needsSql(ownerId, eq(optionGroup.id, groupId), viewer, role)})->0`}
    )
    from ${garment}
    where ${and(eq(garment.id, garmentId), eq(garment.ownerId, ownerId))}
  )`;
}

/** An open need with something to choose, and how many outfits its options unlock. */
export interface InboxGroup {
  need: Need;
  /** Its open picks, the most unlocks first (then the agent's rank). */
  options: AgentPick[];
  /** By pick id; undefined for a grantee (the owner's closet is theirs alone). */
  unlocks: Map<number, OutfitCount> | undefined;
}

/** A row of "N set aside" or "N withdrawn", each with its Undo. */
export type SetAsideRow =
  | { kind: 'need'; need: Need }
  | { kind: 'pick'; pick: AgentPick | OwnItem; need: Need | undefined };

export interface Inbox {
  /** Chosen, not yet bought: the need and its chosen pick. */
  readyToBuy: { need: Need; pick: AgentPick }[];
  /** Open needs with options, sorted (sortGroups); the page shows one page of them. */
  groups: InboxGroup[];
  own: OwnItem[];
  /** Open needs with no open option: "the agent is still looking for". */
  stillLooking: Need[];
  /**
   * Needs settled by a purchase: only a session's read has them (the inbox
   * leaves them out, inInbox), its page's history.
   */
  bought: Need[];
  /** What the owner set aside (or the app, for them): the agent's feedback. */
  setAside: SetAsideRow[];
  /** Pieces the owner was looking for and found (#1535): no word of theirs, so not in `setAside`. */
  found: OwnItem[];
  /**
   * What the agent withdrew (#1358): needs, and picks of open needs or
   * none; a withdrawn need's picks show under it, never as rows.
   */
  withdrawn: SetAsideRow[];
  /**
   * Needs set aside with their session (#1359): the owner's "not this
   * batch", not their word on each, so not in `setAside`; shown with their
   * session, and back with its Undo, or on their own once it is open
   * again and its Undo kept them (a clash: needUndoIsOwners).
   */
  sessionSetAside: Need[];
  /**
   * The sessions with something open, a card each (readInbox's
   * `bySession`: the page's alone; empty otherwise), newest activity first.
   */
  sessions: InboxSession[];
  /** How many past sessions there are (`bySession`; 0 otherwise). */
  pastSessions: number;
  sharedWardrobes: SharedWardrobe[];
  /** The owner's size in each brand: their own inbox only. */
  brandSizes: BrandSizeLookup | undefined;
}

/**
 * The one count every option shares, when they all unlock the same (a
 * closet past OUTFIT_COUNT_CAP makes most "50+"): said once for the need
 * rather than on every option, where it decides nothing. Undefined when
 * they differ, or with no unlocks (a grantee).
 */
export function sharedUnlocks(
  options: readonly AgentPick[],
  unlocks: ReadonlyMap<number, OutfitCount> | undefined,
): OutfitCount | undefined {
  const counts = options.map((pick) => unlocks?.get(pick.id));
  const [first] = counts;
  if (!first) return undefined;
  return counts.every(
    (count) =>
      count?.outfits === first.outfits && count.capped === first.capped,
  )
    ? first
    : undefined;
}

/** A count to sort by: "50+" above 50. */
function countValue(count: OutfitCount | undefined): number {
  if (!count) return -1;
  return count.capped ? count.outfits + 1 : count.outfits;
}

/**
 * The options most unlocks first, then the agent's rank, then oldest; the
 * needs by their best option the same way (doc section 3, "the closet
 * decides between options"). Without unlocks (a grantee) rank alone.
 */
function sortGroups(
  needs: readonly Need[],
  unlocks: Map<number, OutfitCount> | undefined,
): InboxGroup[] {
  const byPick = (a: AgentPick, b: AgentPick) =>
    countValue(unlocks?.get(b.id)) - countValue(unlocks?.get(a.id)) ||
    (a.rank ?? Infinity) - (b.rank ?? Infinity) ||
    a.id - b.id;
  return needs
    .map((need) => ({
      need,
      options: need.picks.filter(isOpenPick).sort(byPick),
      unlocks,
    }))
    .filter((group) => group.options.length > 0)
    .sort(
      (a, b) => byPick(a.options[0], b.options[0]) || a.need.id - b.need.id,
    );
}

/**
 * The inbox of `ownerId`'s wardrobe as `viewerId` reads it with `role`, in one
 * statement: the needs, the own items, the switcher, and for the owner
 * the brand notes and "Unlocks N" (counted after the statement, one search
 * per open pick; logged with its time by the route; `unlocks: false` skips
 * them, the session page's list, which sorts by the agent's order and
 * shows none). The switcher only with `switcher`: the page's, never the
 * API's or MCP's. `sessionId`: one session's needs
 * (#1359, inboxScope: list_suggestions' scope, a session's read); with
 * `sessionDetail`, the session itself in the same statement
 * (sessionDetailSql: null when it is not the owner's or holds nothing),
 * and with `sessionOutfits` its agent outfits for the owner (its page's,
 * #1395: agentOutfitsSql, folded into the same statement), with
 * `sessionAnswers` the owner's answers to its questions (#1396,
 * sessionAnswersSql, the same statement).
 * `bySession`: a card per session with something open, and how many past
 * sessions there are (the inbox page's; plan section 4.4), still in the
 * one statement.
 */
export async function readInbox(
  db: Db,
  {
    ownerId,
    viewerId,
    role,
    unlocks: countUnlocks = true,
    switcher,
    sessionId,
    sessionDetail = false,
    sessionOutfits = false,
    sessionAnswers = false,
    bySession = false,
  }: {
    ownerId: number;
    viewerId: number;
    role: WardrobeRole;
    unlocks?: boolean;
    switcher?: boolean;
    sessionId?: number;
    sessionDetail?: boolean;
    sessionOutfits?: boolean;
    sessionAnswers?: boolean;
    bySession?: boolean;
  },
): Promise<
  Inbox & {
    /** Every need read, oldest first: the agent's order (a session's review list). */
    needs: Need[];
    searchMs: number;
    counted: number;
    session: SessionDetail | null | undefined;
    /** With `sessionOutfits`, for the owner: the session's agent outfits (its page's). */
    outfits: AgentOutfit[] | undefined;
    /** With `sessionAnswers`, for the owner: the answers to its questions. */
    answers: QuestionAnswer[] | undefined;
  }
> {
  const isOwner = role === 'OWN';
  const viewer = { viewerId, ownsWardrobe: isOwner };
  const scope = inboxScope(sessionId);
  const reader = isOwner ? OWNER_READS : viewer;
  const row = await selectScalars(db, {
    needs: needsSql(ownerId, scope.needs, viewer, role),
    own: scope.own ? ownItemsSql(ownerId, viewer, role) : undefined,
    sharedWardrobes: switcher ? sharedWardrobesSql(viewerId) : undefined,
    brandSizes: isOwner ? brandSizesSql(ownerId) : undefined,
    unlocks:
      isOwner && countUnlocks
        ? goesWithManyInputsSql(ownerId, scope.unlocks)
        : undefined,
    session:
      sessionDetail && sessionId !== undefined
        ? sessionDetailSql(ownerId, sessionId, reader)
        : undefined,
    sessions: bySession
      ? inboxSessionsSql(ownerId, reader, isOwner)
      : undefined,
    pastSessions: bySession ? pastSessionCountSql(ownerId) : undefined,
    // Outfits are their owner's alone: a grantee reads the session's counts only.
    outfits:
      isOwner && sessionOutfits && sessionId !== undefined
        ? agentOutfitsSql(ownerId, sessionId)
        : undefined,
    // A request is its asker's alone (src/web/requests/AGENTS.md).
    answers:
      isOwner && sessionAnswers && sessionId !== undefined
        ? sessionAnswersSql(ownerId, sessionId)
        : undefined,
  });
  const started = performance.now();
  const inputs = row.unlocks && readManyGoesWithInputs(row.unlocks);
  const unlocks = inputs && unlocksOf(inputs);
  const searchMs = performance.now() - started;
  const sections = sectionsOf(row.needs, row.own ?? [], unlocks);
  return {
    ...sections,
    needs: row.needs,
    sessions: row.sessions ?? [],
    pastSessions: row.pastSessions ?? 0,
    sharedWardrobes: (row.sharedWardrobes ?? []).map(toSharedWardrobe),
    brandSizes: row.brandSizes && brandSizeLookup(row.brandSizes),
    searchMs,
    counted: inputs?.items.length ?? 0,
    session: row.session,
    outfits: row.outfits,
    answers: row.answers,
  };
}

/**
 * What readInbox reads of the wardrobe: every need the inbox shows, the
 * own items and the unlocks of every open pick; or every need of one
 * session (its page is its history, so a need settled by a purchase too:
 * `bought`) and the unlocks of their picks, with no own items (a lone
 * suggestion is in no session).
 */
function inboxScope(sessionId: number | undefined): {
  needs: SQL;
  own: boolean;
  unlocks: SQL;
} {
  if (sessionId === undefined) {
    return { needs: inInbox, own: true, unlocks: OPEN_PICKS };
  }
  return {
    needs: sql`${optionGroup.sessionId} = ${sessionId}`,
    own: false,
    unlocks: sql`(${OPEN_PICKS} and ${garment.suggestionGroupId} in (
      select ${optionGroup.id} from ${optionGroup} where ${optionGroup.sessionId} = ${sessionId}
    ))`,
  };
}

/** A piece looked for, set aside because something was bought for it (#1535). */
function wasFound(item: OwnItem): boolean {
  return item.dismissedReason === FOUND;
}

/** The inbox's sections from what was read: each need and item in exactly one. */
function sectionsOf(
  needs: readonly Need[],
  own: readonly OwnItem[],
  unlocks: Map<number, OutfitCount> | undefined,
): Pick<
  Inbox,
  | 'readyToBuy'
  | 'groups'
  | 'own'
  | 'stillLooking'
  | 'bought'
  | 'setAside'
  | 'found'
  | 'withdrawn'
  | 'sessionSetAside'
> {
  const open = needs.filter((need) => need.status === 'open');
  const groups = sortGroups(open, unlocks);
  const withOptions = new Set(groups.map((group) => group.need.id));
  const withSession = (need: Need) =>
    need.dismissedReason === SESSION_SET_ASIDE;
  // Every row set aside or withdrawn, then split by who did it.
  const decided: SetAsideRow[] = [
    ...needs
      .filter((need) => need.status === 'dismissed' && !withSession(need))
      .map((need): SetAsideRow => ({ kind: 'need', need })),
    ...open.flatMap((need) =>
      need.picks
        .filter((pick) => !isOpenPick(pick))
        .map((pick): SetAsideRow => ({ kind: 'pick', pick, need })),
    ),
    ...own
      .filter((item) => item.dismissedAt !== null && !wasFound(item))
      .map((pick): SetAsideRow => ({ kind: 'pick', pick, need: undefined })),
  ];
  const withdrawn = (row: SetAsideRow) =>
    isWithdrawn(row.kind === 'need' ? row.need : row.pick);
  return {
    readyToBuy: needs.flatMap((need) => {
      const pick = need.picks.find((p) => p.id === need.resolvedGarmentId);
      return need.status === 'resolved' && pick ? [{ need, pick }] : [];
    }),
    groups,
    own: own.filter((item) => item.dismissedAt === null),
    stillLooking: open.filter((need) => !withOptions.has(need.id)),
    bought: needs.filter(
      (need) =>
        need.status === 'resolved' &&
        !need.picks.some((pick) => pick.id === need.resolvedGarmentId),
    ),
    setAside: decided.filter((row) => !withdrawn(row)),
    found: own.filter(wasFound),
    withdrawn: decided.filter(withdrawn),
    sessionSetAside: needs.filter(withSession),
  };
}

/** A need's decision screen (C): the need, and for the owner each option judged. */
export interface NeedDetail {
  need: Need;
  /**
   * Every need of its session, oldest first (itself among them): the
   * review list beside it and its place in it (#1393, plan section 4.3).
   */
  sessionNeeds: Need[];
  /** Its open picks in the agent's rank order (its pick first). */
  options: AgentPick[];
  /** Picks set aside (by the owner, or because another was chosen) or withdrawn by the agent. */
  setAside: AgentPick[];
  /** By pick id: the count and the best outfits; undefined for a grantee. */
  judged: Map<number, BestOutfits<ClosetGarment>> | undefined;
  brandSizes: BrandSizeLookup | undefined;
  /**
   * Its session's agent outfits (#1395), joined to each option in memory on
   * `pieces[].id` ("in N of this session's outfits"); undefined for a grantee.
   */
  sessionOutfits: AgentOutfit[] | undefined;
}

/** The need a page names, to scope the read to its session's needs. */
const namedNeed = alias(optionGroup, 'named_need');

/**
 * The need `groupId` of `ownerId`'s wardrobe (undefined when it is not
 * theirs), in one statement: every need of its session with their picks
 * and what settled them (the review list; the need among them), and for
 * the owner the brand notes and each of the need's wanted picks' best
 * outfits with their closet (bestOutfitsOf).
 */
export async function readNeed(
  db: Db,
  {
    ownerId,
    groupId,
    viewerId,
    role,
  }: {
    ownerId: number;
    groupId: number;
    viewerId: number;
    role: WardrobeRole;
  },
): Promise<(NeedDetail & { searchMs: number }) | undefined> {
  const isOwner = role === 'OWN';
  const sessionOfNeed = sql`(
    select ${namedNeed.sessionId} from ${optionGroup} as ${sql.identifier('named_need')}
    where ${and(eq(namedNeed.id, groupId), eq(namedNeed.ownerId, ownerId))}
  )`;
  const row = await selectScalars(db, {
    needs: needsSql(
      ownerId,
      sql`${optionGroup.sessionId} = ${sessionOfNeed}`,
      { viewerId, ownsWardrobe: isOwner },
      role,
    ),
    // "In N of this session's outfits" (#1395): the owner's alone.
    outfits: isOwner ? agentOutfitsSql(ownerId, sessionOfNeed) : undefined,
    brandSizes: isOwner ? brandSizesSql(ownerId) : undefined,
    judged: isOwner
      ? goesWithManyInputsSql(
          ownerId,
          sql`(${eq(garment.suggestionGroupId, groupId)} and ${wanted()})`,
        )
      : undefined,
  });
  const need = row.needs.find((one) => one.id === groupId);
  if (!need) return undefined;
  const started = performance.now();
  const judged =
    row.judged && bestOutfitsOf(readManyGoesWithInputs(row.judged));
  const searchMs = performance.now() - started;
  return {
    need,
    sessionNeeds: row.needs,
    // needPicksSql's order: the agent's rank, its pick first.
    options: need.picks.filter(isOpenPick),
    setAside: need.picks.filter((pick) => !isOpenPick(pick)),
    judged,
    brandSizes: row.brandSizes && brandSizeLookup(row.brandSizes),
    sessionOutfits: row.outfits,
    searchMs,
  };
}

/** Today's card (#333): how many needs wait on the owner's choice, and whose. */
export interface NeedsToDecide {
  count: number;
  /** The newest such need's agent: Today is the owner's alone. */
  agent: AgentLabel | null;
}

/**
 * The owner's open needs with an option to choose, as a scalar subquery
 * (null for none): Today reads it beside the day in one statement
 * (todayFor's `needs`, src/web/today/today.ts) and links the inbox.
 */
export function needsToDecideSql(ownerId: number): SQL<NeedsToDecide | null> {
  return sql<NeedsToDecide | null>`(
    select case when count(*) = 0 then null else json_build_object(
      'count', count(*)::int,
      'agent', (array_agg(${agentLabelSql(optionGroup.suggestedByTokenId, OWNER_READS)} order by ${optionGroup.id} desc))[1]
    ) end
    from ${optionGroup}
    where ${and(
      eq(optionGroup.ownerId, ownerId),
      eq(optionGroup.status, 'open'),
      sql`exists (select 1 from ${garment} where ${and(
        eq(garment.suggestionGroupId, optionGroup.id),
        wanted(),
      )})`,
    )}
  )`;
}

/** A need a different garment was bought for, and the pick to prefill the form from. */
export interface NeedBoughtFor {
  id: number;
  name: string;
  /** The chosen pick, else its best open one (the agent's rank first); null when none is left. */
  pickId: number | null;
}

/**
 * The owner's need `groupId` while it is still to buy for (undefined when
 * it is not theirs, or settled or set aside): open, or chosen and the pick
 * not bought yet, the rule of the machine's stillToBuy
 * (src/wardrobe/suggestions.ts), which decide applies again under the
 * owner lock. "Bought a different one" (src/web/wardrobe/destination.ts).
 * One statement.
 */
export async function findNeedToBuyFor(
  db: Queryable,
  ownerId: number,
  groupId: number,
): Promise<NeedBoughtFor | undefined> {
  const { need } = await selectScalars(db, {
    need: sql<NeedBoughtFor | null>`(
      select json_build_object(
        'id', ${optionGroup.id},
        'name', ${optionGroup.name},
        'pickId', (
          select ${garment.id} from ${garment}
          where ${and(eq(garment.suggestionGroupId, optionGroup.id), wanted())}
          order by ${garment.id} = ${optionGroup.resolvedGarmentId} desc nulls last,
            ${garment.suggestionRank} nulls last, ${garment.id}
          limit 1
        )
      )
      from ${optionGroup}
      where ${and(
        eq(optionGroup.id, groupId),
        eq(optionGroup.ownerId, ownerId),
        sql`${optionGroup.status} <> 'dismissed'`,
        inInbox,
      )}
    )`,
  });
  return need ?? undefined;
}

/** A need that has picks newer than the owner last looked: "New from the agent". */
export interface NewNeed {
  id: number;
  name: string;
  /** Its session, named beside it (#1359). */
  sessionId: number;
  sessionTitle: string;
}

/**
 * "New from the agent" (doc section 9: never part of the cached bare page): the
 * open needs holding a wanted pick suggested since the owner last looked
 * (every one when they never have), newest first, and the owner's
 * suggestions_seen_at moved to the newest of those picks, in one
 * statement. POST /wardrobe/wishlist/seen, sent by the inbox as it loads;
 * a POST never passes through the worker's cache, so no copy holds it.
 */
export async function markSuggestionsSeen(
  db: Db,
  ownerId: number,
): Promise<NewNeed[]> {
  const seenAt = sql`(select ${user.suggestionsSeenAt} from ${user} where ${eq(user.id, ownerId)})`;
  const { rows } = await db.execute<{ needs: NewNeed[] }>(sql`
    with fresh as (
      select ${optionGroup.id} as id, ${optionGroup.name} as name,
        ${stylingSession.id} as session_id, ${stylingSession.title} as session_title,
        max(${garment.suggestedAt}) as newest
      from ${optionGroup}
      join ${garment} on ${eq(garment.suggestionGroupId, optionGroup.id)}
      join ${stylingSession} on ${eq(stylingSession.id, optionGroup.sessionId)}
      where ${and(
        eq(optionGroup.ownerId, ownerId),
        eq(optionGroup.status, 'open'),
        eq(garment.ownerId, ownerId),
        wanted(),
        isNotNull(garment.suggestedAt),
        sql`${garment.suggestedAt} > coalesce(${seenAt}, '-infinity'::timestamptz)`,
      )}
      group by ${optionGroup.id}, ${stylingSession.id}
    ),
    moved as (
      update ${user} set suggestions_seen_at = (select max(newest) from fresh)
      where ${eq(user.id, ownerId)} and exists (select 1 from fresh)
      returning 1
    )
    select coalesce(
      json_agg(json_build_object(
        'id', id, 'name', name, 'sessionId', session_id, 'sessionTitle', session_title
      ) order by newest desc, id),
      '[]'
    ) as needs
    from fresh, (select count(*) from moved) as written
  `);
  return rows[0].needs;
}
