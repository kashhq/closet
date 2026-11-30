import { and, eq, sql, type SQL } from 'drizzle-orm';
import type { Queryable } from '../../db/client';
import { optionGroup, outfit, stylingSession } from '../../db/schema';
import { selectScalars } from '../../db/select-scalars';
import { writeAll } from '../../db/write-all';
import {
  type ReopenBar,
  type SessionEvent,
  type SessionItems,
  type SessionRefusalReason,
  type SessionState,
  sessionTransition,
} from '../../wardrobe/styling-sessions';
import {
  SESSION_SET_ASIDE,
  type SuggestionDecision,
  type UndoClash,
} from '../../wardrobe/suggestions';
import { ownerTransaction } from '../auth/queries';
import {
  type JudgedReaction,
  judgeReaction,
  type OutfitReaction,
  type ReactionRow,
  reactionRowsSql,
  reactionWrites,
} from '../outfits/reactions';
import { agentOutfitWaiting } from '../outfits/references';
import {
  decisionWrites,
  type Judged,
  judgeDecision,
  type SubjectRead,
  type SuggestedProduct,
  suggestedProductsSql,
  subjectsReadSql,
} from './decisions';
import { reopenBarSql, sessionWaitingSql } from './sessions';

/**
 * The one writer of a styling session's state after start_session
 * (#1359; docs/plans/2026-11-30-styling-sessions.md section 2.5): the
 * owner's Set aside, Done and Undo, judged by the pure machine
 * (sessionTransition, src/wardrobe/styling-sessions.ts) and, for each item
 * it moves, by that item's own machine: a need through decideSuggestion
 * (`set-aside-group`, `undo-set-aside-group`), an outfit through
 * lookReactionTransition (`set-aside`, `restore`). No item rule is restated
 * here. Its own module: it joins decisions.ts' and
 * reactions.ts' pieces, and decisions.ts imports sessions.ts.
 */

export type TransitionOutcome =
  | {
      ok: true;
      from: SessionState;
      to: SessionState;
      /** Needs set aside or restored. */
      needs: number;
      /** Outfits set aside or restored. */
      outfits: number;
      /**
       * Needs an Undo left set aside: another need holds the name now, or
       * one of its open options' links (UndoClash). The newer stands for it.
       */
      kept: number;
    }
  | { ok: false; reason: 'not-found' | SessionRefusalReason };

/** The session as transitionSession reads it. */
interface SessionRow {
  state: SessionState;
  reopenBar: ReopenBar | null;
}

/** The session's needs a move takes, as subjectsReadSql's relation. */
function needsOf(ownerId: number, sessionId: number, which: SQL): SQL {
  return sql`(
    select row_number() over (order by ${optionGroup.id})::int, ${optionGroup.id}, null::int, false
    from ${optionGroup}
    where ${and(eq(optionGroup.ownerId, ownerId), eq(optionGroup.sessionId, sessionId))}
      and ${which}
  )`;
}

/** The session's outfits a move takes, as reactionRowsSql's `ids`. */
function outfitsOf(sessionId: number, which: SQL): SQL {
  return sql`select ${outfit.id} from ${outfit}
    where ${eq(outfit.sessionId, sessionId)} and ${which}`;
}

/**
 * What each move takes: Set aside the session's waiting items (an open
 * need; an outfit agentOutfitWaiting holds), Undo exactly those its Set
 * aside wrote (a need `session_set_aside` at the session's decided_at: one
 * the owner set aside on its own earlier, or the agent withdrew, keeps its
 * own reason and instant; an outfit of the session declined
 * `session_set_aside`, which only its Set aside writes and only its Undo,
 * a repropose or the owner's own save clears), Done nothing.
 */
function itemsOf(
  ownerId: number,
  sessionId: number,
  event: SessionEvent,
): { needs: SQL; outfits: SQL } {
  const decidedAt = sql`(select ${stylingSession.decidedAt} from ${stylingSession} where ${eq(stylingSession.id, sessionId)})`;
  switch (event) {
    case 'set-aside':
      return {
        needs: needsOf(ownerId, sessionId, eq(optionGroup.status, 'open')),
        outfits: outfitsOf(sessionId, agentOutfitWaiting()),
      };
    case 'undo':
      return {
        needs: needsOf(
          ownerId,
          sessionId,
          sql`${optionGroup.dismissedReason} = ${SESSION_SET_ASIDE} and ${optionGroup.decidedAt} = ${decidedAt}`,
        ),
        outfits: outfitsOf(
          sessionId,
          sql`${outfit.dismissedReason} = ${SESSION_SET_ASIDE}`,
        ),
      };
    case 'done':
      return {
        needs: needsOf(ownerId, sessionId, sql`false`),
        outfits: sql`select null::int where false`,
      };
  }
}

/** A move that takes the session's items. */
type ItemMove = Exclude<SessionItems, 'none'>;

/** Each item move's decision of the need's machine and the outfit's. */
const NEED_DECISION = {
  'set-aside': 'set-aside-group',
  restore: 'undo-set-aside-group',
} as const satisfies Record<ItemMove, SuggestionDecision['kind']>;

const OUTFIT_REACTION = {
  'set-aside': { event: 'set-aside' },
  restore: { event: 'restore' },
} as const satisfies Record<ItemMove, OutfitReaction>;

/** What a restore may meet: the need's name or a link came round since. */
const UNDO_CLASHES: ReadonlySet<string> = new Set<UndoClash>([
  'name-taken',
  'product-repeated',
]);

/** What the read held for the items. */
interface ItemsRead {
  needs: SubjectRead[];
  products: SuggestedProduct[] | undefined;
  outfits: ReactionRow[];
}

/**
 * Every item of the session judged by its own machine. Only a restore's
 * clash is the owner's state, and keeps that need set aside (the newer
 * stands for it); any other refusal means the read and the machines
 * disagree, a bug to surface, never to skip.
 */
function judgeItems(
  sessionId: number,
  items: ItemMove,
  read: ItemsRead,
): { judged: Judged[]; reacted: JudgedReaction[]; kept: number } {
  const judged: Judged[] = [];
  let kept = 0;
  for (const need of read.needs) {
    // The relation named the session's own needs: each read has its group.
    const groupId = need.group!.id;
    const one = judgeDecision(
      { kind: NEED_DECISION[items], groupId },
      need,
      read.products,
    );
    if (!('ok' in one)) judged.push(one);
    else if (items === 'restore' && UNDO_CLASHES.has(one.reason)) kept += 1;
    else {
      throw new Error(
        `Session ${sessionId} ${items}: need ${groupId} refused (${one.reason})`,
      );
    }
  }
  const reacted = read.outfits.map((row) => {
    const one = judgeReaction(row, OUTFIT_REACTION[items]);
    if ('ok' in one) {
      throw new Error(
        `Session ${sessionId} ${items}: outfit ${row.id} refused (${one.reason})`,
      );
    }
    return one;
  });
  return { judged, reacted, kept };
}

/**
 * Moves the owner's session `sessionId` on `event`, in their owner
 * transaction: after the lock, one statement reads the session, whether
 * anything of it waits (sessionWaitingSql), the needs and outfits the move
 * takes (the outfits locked, as reactToOutfit) and, for an Undo, what the
 * needs could clash with; one statement writes the session, the needs and
 * the outfits. So three statements for any count. An Undo the session's
 * title or the open-session cap bars (reopenBarSql, read with the session
 * behind the owner lock, which start_session holds too) is a refusal,
 * never the open-title index's violation. The session's decided_at and its
 * needs' are the transaction's now(): one instant, which is how its Undo
 * finds exactly them. Its outfits keep their owner's note and reacted_at
 * and remember their reaction (set_aside_from), so the Undo puts back
 * exactly what the Set aside took and neither reads as the owner's word in
 * the feedback. Picks are never written: a need set aside hides its open
 * picks.
 */
export function transitionSession(
  db: Queryable,
  ownerId: number,
  sessionId: number,
  event: SessionEvent,
): Promise<TransitionOutcome> {
  const items = itemsOf(ownerId, sessionId, event);
  const undo = event === 'undo';
  return ownerTransaction(db, ownerId, 'transitionSession', async (tx) => {
    const read = await selectScalars(tx, {
      session: sql<SessionRow | null>`(
        select json_build_object(
          'state', ${stylingSession.state},
          'reopenBar', ${reopenBarSql(ownerId, sql`${stylingSession.id}`)}
        )
        from ${stylingSession}
        where ${and(eq(stylingSession.id, sessionId), eq(stylingSession.ownerId, ownerId))}
      )`,
      waiting: sessionWaitingSql(sql`${sessionId}::int`),
      needs: subjectsReadSql(ownerId, items.needs, undo),
      products: undo ? suggestedProductsSql(ownerId) : undefined,
      outfits: reactionRowsSql(ownerId, items.outfits),
    });
    if (!read.session) return { ok: false, reason: 'not-found' };
    const move = sessionTransition(
      read.session.state,
      event,
      read.waiting,
      read.session.reopenBar,
    );
    if (!move.ok) return move;

    const { judged, reacted, kept } =
      move.items === 'none'
        ? { judged: [], reacted: [], kept: 0 }
        : judgeItems(sessionId, move.items, read);

    const sessionWrite = tx
      .update(stylingSession)
      .set({
        state: move.to,
        decidedAt: move.to === 'open' ? null : sql`now()`,
      })
      .where(
        and(
          eq(stylingSession.id, sessionId),
          eq(stylingSession.ownerId, ownerId),
        ),
      )
      .getSQL();
    await writeAll(tx, [
      sessionWrite,
      ...decisionWrites(tx, ownerId, judged),
      ...reactionWrites(tx, ownerId, reacted),
    ]);
    return {
      ok: true,
      from: move.from,
      to: move.to,
      needs: judged.length,
      outfits: reacted.length,
      kept,
    };
  });
}
