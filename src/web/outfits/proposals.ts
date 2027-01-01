import { and, eq, type SQL, sql } from 'drizzle-orm';
import {
  file,
  garment,
  outfit,
  outfitSlot,
  stylingSession,
} from '../../db/schema';
import type { GarmentStatus } from '../../wardrobe/status';
import { photoRefJson } from '../files/queries';
import type { SignablePhotoRef } from '../files/image-url';
import type { LookReaction } from '../../wardrobe/look-reaction';
import type { OutfitSetAsideReason } from '../../wardrobe/suggestions';
import { privateColumns } from '../wardrobe/private-fields';
import { isLookedFor, offeredToStyle, onWishlist } from '../wardrobe/status';
import { needWithOptionsForPieceSql } from '../wishlist/queries';
import {
  agentOutfit,
  agentOutfitNeedsReplacement,
  agentOutfitPending,
  agentOutfitSentBack,
  agentOutfitWaiting,
} from './references';
import { type AgentLabel, agentLabelSql, OWNER_READS } from '../write-origin';

/**
 * The agent's outfits (#335, docs/plans/2026-10-05-muse-suggestions.md section
 * 4 B): ordinary outfits the owner's agent proposed (outfit.proposed_at),
 * with its note and the owner's reaction (src/wardrobe/look-reaction.ts,
 * reused from plan looks: proposed, loved, revise, declined). Which list an
 * outfit is on is derived, never stored:
 * - **the owner's** (`ownersOutfit`): never proposed, or a proposal loved
 *   while complete ("Save" is Love on a complete outfit). The Saved grid,
 *   the pickers, the garment page's strip.
 * - **from the agent**, on its styling session's page (#1395): waiting on
 *   the owner (`agentOutfitWaiting`: proposed, or loved but still holding a
 *   piece to buy), sent back (`agentOutfitSentBack`) or needing a
 *   replacement (a piece gone: `agentOutfitNeedsReplacement`), the last two
 *   the agent's to fix. The Outfits tab
 *   shows a line per session (agentSessionLinesSql).
 * - **set aside**: declined, with a reason. Collapsed on the session page, to undo.
 * Bought it moves a loved outfit from the agent's to the owner's by itself.
 */

/** A piece of an agent outfit as its card shows it: what it is, and if to buy, its listed price and whether it was set aside. */
export interface AgentPiece {
  id: number;
  name: string | null;
  category: string;
  status: GarmentStatus;
  /** Not found yet (#1535): the owner is looking for the right one. */
  lookingFor: boolean;
  /** The listing, in `currency` (#1441): what a piece to buy costs. */
  listedPrice: string | null;
  currency: string | null;
  /**
   * A piece to buy gone (holdsPieceGone, references.ts: set aside, withdrawn,
   * or under a need set aside): the outfit "needs a replacement".
   */
  setAside: boolean;
  /** The need it is an option of, if any: two of one need are alternatives (needsHeldTwice). */
  needId: number | null;
  /** A looked-for piece's need with options to choose from (needWithOptionsForPieceSql). */
  optionsNeedId: number | null;
  photo: SignablePhotoRef | null;
}

/** An agent outfit as its card shows it. */
export interface AgentOutfit {
  id: number;
  /** Its styling session (#1359); null only for a row an image rolled back past 0079 wrote. */
  sessionId: number | null;
  /** That session's title, never changed after its insert, so a cached card's badge stays true. */
  sessionTitle: string | null;
  name: string | null;
  note: string | null;
  reaction: LookReaction;
  ownerNote: string | null;
  dismissedReason: OutfitSetAsideReason | null;
  /** The agent: outfits are their owner's alone, so its token's name, or "Agent". */
  agent: AgentLabel | null;
  pieces: AgentPiece[];
}

/** An outfit's pieces in slot order (empty slots show nothing), for a scalar subquery over `outfit`. */
function agentPiecesSql(): SQL<AgentPiece[]> {
  return sql<AgentPiece[]>`(
    select coalesce(json_agg(json_build_object(
      'id', ${garment.id},
      'name', ${garment.name},
      'category', ${garment.category},
      'status', ${garment.status},
      'lookingFor', ${isLookedFor()},
      'listedPrice', ${privateColumns('OWN').listedPrice}::text,
      'currency', ${privateColumns('OWN').currency},
      'setAside', ${onWishlist()} and not ${offeredToStyle()},
      'needId', ${garment.suggestionGroupId},
      'optionsNeedId', ${needWithOptionsForPieceSql()},
      'photo', ${photoRefJson}
    ) order by ${outfitSlot.position}), '[]')
    from ${outfitSlot}
    inner join ${garment} on ${eq(garment.id, outfitSlot.garmentId)}
    left join ${file} on ${eq(file.id, garment.photoId)}
    where ${eq(outfitSlot.outfitId, outfit.id)}
  )`;
}

/** The owner's declined proposals, whatever the reason, over `outfit`. */
function declinedOutfits(ownerId: number): SQL {
  return and(eq(outfit.ownerId, ownerId), eq(outfit.reaction, 'declined'))!;
}

/**
 * The newest `shown` declined proposals' ids, by when they were decided: a
 * withdrawal and a session's Set aside stamp no `reacted_at`, so by their
 * proposal.
 */
function newestDeclinedIds(ownerId: number, shown: number): SQL {
  return sql`(
    select ${outfit.id} from ${outfit}
    where ${declinedOutfits(ownerId)}
    order by coalesce(${outfit.reactedAt}, ${outfit.proposedAt}) desc, ${outfit.id} desc
    limit ${shown}
  )`;
}

/** How many declined proposals a read holding the newest `shown` leaves out. */
function olderDeclinedSql(ownerId: number, shown: number): SQL<number> {
  return sql<number>`(
    select greatest(count(*) - ${shown}::int, 0)::int from ${outfit}
    where ${declinedOutfits(ownerId)}
  )`;
}

/**
 * The agent's outfits as its suggestions read takes them (list_suggestions),
 * two columns of the caller's statement: a session's, all of them; unscoped,
 * every one still standing and only the newest `shown` declined, with
 * `olderOutfits` the number left out.
 */
export function suggestedOutfitsColumns(
  ownerId: number,
  sessionId: number | undefined,
  shown: number,
) {
  const bounded = sessionId === undefined;
  return {
    outfits: agentOutfitsSql(ownerId, sessionId, bounded ? shown : undefined),
    olderOutfits: bounded ? olderDeclinedSql(ownerId, shown) : undefined,
  };
}

/**
 * The owner's agent outfits not theirs yet (awaiting them, needing a
 * replacement, or set aside), newest proposal first, as one scalar
 * subquery; with `sessionId` (an id, or a subquery naming one), only that
 * session's: its page and a need's (readInbox, readNeed) and
 * list_suggestions' scope; with `declinedShown`, only that many of the
 * declined, the newest (suggestedOutfitsColumns). Raw SQL, so `outfit`
 * renders qualified (references.ts).
 */
export function agentOutfitsSql(
  ownerId: number,
  sessionId?: number | SQL,
  declinedShown?: number,
): SQL<AgentOutfit[]> {
  return sql<AgentOutfit[]>`(
    select coalesce(json_agg(json_build_object(
      'id', ${outfit.id},
      'sessionId', ${outfit.sessionId},
      'sessionTitle', (
        select ${stylingSession.title} from ${stylingSession}
        where ${stylingSession.id} = ${outfit.sessionId}
      ),
      'name', ${outfit.name},
      'note', ${outfit.proposalNote},
      'reaction', ${outfit.reaction},
      'ownerNote', ${outfit.ownerNote},
      'dismissedReason', ${outfit.dismissedReason},
      'agent', ${agentLabelSql(outfit.addedByTokenId, OWNER_READS)},
      'pieces', ${agentPiecesSql()}
    ) order by ${outfit.proposedAt} desc, ${outfit.id} desc), '[]')
    from ${outfit}
    where ${and(
      eq(outfit.ownerId, ownerId),
      agentOutfit(),
      sessionId === undefined ? undefined : eq(outfit.sessionId, sessionId),
      declinedShown === undefined
        ? undefined
        : sql`(${outfit.reaction} <> 'declined' or ${outfit.id} in ${newestDeclinedIds(ownerId, declinedShown)})`,
    )}
  )`;
}

/** Where one of the agent's outfits stands on its session's page. */
export type AgentOutfitStanding =
  | 'waiting'
  | 'sent-back'
  | 'replace'
  | 'set-aside';

/**
 * agentOutfitWaiting's, agentOutfitSentBack's and
 * agentOutfitNeedsReplacement's rule over an outfit as agentOutfitsSql
 * read it (its pieces' `setAside` is holdsPieceGone's): set aside
 * (declined), sent back, needing a replacement (a piece gone), else
 * waiting on the owner. Pure.
 */
export function standingOf(
  item: Pick<AgentOutfit, 'reaction' | 'pieces'>,
): AgentOutfitStanding {
  if (item.reaction === 'declined') return 'set-aside';
  if (item.reaction === 'revise') return 'sent-back';
  return item.pieces.some((piece) => piece.setAside) ? 'replace' : 'waiting';
}

/**
 * A styling session's line on the Outfits tab (#1395): its outfits waiting
 * on the owner, those sent back and those needing a replacement.
 */
export interface AgentSessionLine {
  id: number;
  title: string;
  /** The agent that started the session: the tab's heading names it. */
  agent: AgentLabel | null;
  waiting: number;
  sentBack: number;
  toReplace: number;
}

/**
 * The owner's open sessions with an agent outfit pending (agentOutfitPending),
 * newest proposal first, each with its counts, as a scalar subquery for
 * savedContext's statement: the Outfits tab's "From your agent" lines, so
 * the owner's own outfits lead their tab (docs/plans/2026-12-15-session-
 * review.md section 5). Open only: a past session (Done leaves its outfits
 * needing a replacement proposed, and no agent tool writes into it) keeps
 * them on its own page, never as a line the owner cannot clear. A title is
 * never changed after its insert, so bare /outfits stays byte-stable
 * between writes.
 */
export function agentSessionLinesSql(ownerId: number): SQL<AgentSessionLine[]> {
  return sql<AgentSessionLine[]>`(
    select coalesce(json_agg(json_build_object(
      'id', ${stylingSession.id},
      'title', ${stylingSession.title},
      'agent', ${agentLabelSql(stylingSession.tokenId, OWNER_READS)},
      'waiting', pending.waiting,
      'sentBack', pending.sent_back,
      'toReplace', pending.to_replace
    ) order by pending.newest desc, ${stylingSession.id} desc), '[]')
    from (
      select ${outfit.sessionId} as session_id,
        count(*) filter (where ${agentOutfitWaiting()})::int as waiting,
        count(*) filter (where ${agentOutfitSentBack()})::int as sent_back,
        count(*) filter (where ${agentOutfitNeedsReplacement()})::int as to_replace,
        max(${outfit.proposedAt}) as newest
      from ${outfit}
      where ${and(eq(outfit.ownerId, ownerId), agentOutfitPending())}
        and ${outfit.sessionId} is not null
      group by ${outfit.sessionId}
    ) as pending
    inner join ${stylingSession} on ${stylingSession.id} = pending.session_id
      and ${stylingSession.state} = 'open'
  )`;
}
