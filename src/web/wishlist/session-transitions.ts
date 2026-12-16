import { and, eq, sql, type SQL } from 'drizzle-orm';
import type { Queryable } from '../../db/client';
import {
  garment,
  optionGroup,
  outfit,
  outfitSlot,
  stylingSession,
} from '../../db/schema';
import { selectScalars } from '../../db/select-scalars';
import { writeAll } from '../../db/write-all';
import {
  type OwnerSessionEvent,
  type ReopenBar,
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
  type CascadeRow,
  cascadeRowsSql,
  judgeCascade,
  type JudgedReaction,
  judgeReaction,
  judgeSetAsideRestore,
  reactionWrites,
  type ReactRefusal,
} from '../outfits/reactions';
import { agentOutfitPending } from '../outfits/references';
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
 * owner's Set aside, Done and Undo, and the agent's withdrawal of its own
 * open session (withdraw_session, #1383), judged by the pure machine
 * (sessionTransition, src/wardrobe/styling-sessions.ts) and, for each item
 * it moves, by that item's own machine: a need through decideSuggestion
 * (`set-aside-group`, `withdraw-group` and their undos), an outfit through
 * lookReactionTransition (`set-aside`, `withdraw`, `restore`; a
 * withdrawal's outfits through judgeCascade, the rule withdraw_suggestion
 * shares). No item rule is restated here. Its own module: it joins
 * decisions.ts' and reactions.ts' pieces, and decisions.ts imports
 * sessions.ts.
 */

/** A move of the session: the owner's, or the agent's withdrawal by its token. */
export type SessionMove =
  | { event: OwnerSessionEvent }
  | { event: 'withdraw'; tokenId: number };

export type TransitionOutcome =
  | {
      ok: true;
      from: SessionState;
      to: SessionState;
      /** Needs set aside, withdrawn or restored. */
      needs: number;
      /** Outfits set aside, withdrawn or restored. */
      outfits: number;
      /**
       * Needs an Undo left as they were: another need holds the name now,
       * or one of its open options' links (UndoClash). The newer stands
       * for it.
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

/** The session's outfits `which` takes, as cascadeRowsSql's `ids`. */
function outfitsOf(sessionId: number, which: SQL): SQL {
  return sql`select ${outfit.id} from ${outfit}
    where ${eq(outfit.sessionId, sessionId)} and ${which}`;
}

/**
 * The outfits holding a pick of the session's needs `which` takes, of any
 * session (a withdrawal's cascade, judgeCascade), as cascadeRowsSql's
 * `ids`.
 */
function holdingPicksOf(sessionId: number, which: SQL): SQL {
  return sql`select ${outfitSlot.outfitId} from ${outfitSlot}
    where ${outfitSlot.garmentId} in (
      select ${garment.id} from ${garment}
      where ${garment.suggestionGroupId} in (
        select ${optionGroup.id} from ${optionGroup}
        where ${eq(optionGroup.sessionId, sessionId)} and ${which}
      )
    )`;
}

/**
 * What each move takes: Set aside the session's waiting items (an open
 * need; an outfit agentOutfitPending holds, one needing a replacement
 * too: "not this batch" takes the batch); withdraw its open needs and
 * the outfits that may go with them (its own, and those holding a pick of
 * them: judgeCascade takes the `proposed` ones); Undo exactly what its
 * Set aside or withdrawal wrote (a need of its reason at the session's
 * decided_at: one the owner set aside on its own earlier, or the agent
 * withdrew on its own, keeps its own reason and instant; an outfit of the
 * session declined for that reason, and after a withdrawal those holding
 * a pick of the needs it brings back); Done nothing.
 */
function itemsOf(
  ownerId: number,
  sessionId: number,
  event: SessionMove['event'],
): { needs: SQL; outfits: SQL } {
  const session = (column: SQL) =>
    sql`(select ${column} from ${stylingSession} where ${eq(stylingSession.id, sessionId)})`;
  const openNeeds = eq(optionGroup.status, 'open');
  switch (event) {
    case 'set-aside':
      return {
        needs: needsOf(ownerId, sessionId, openNeeds),
        outfits: outfitsOf(sessionId, agentOutfitPending()),
      };
    case 'withdraw':
      return {
        needs: needsOf(ownerId, sessionId, openNeeds),
        outfits: sql`${outfitsOf(sessionId, sql`${outfit.reaction} = 'proposed'`)}
          union ${holdingPicksOf(sessionId, openNeeds)}`,
      };
    case 'undo': {
      const state = session(sql`${stylingSession.state}`);
      // The reason the session's move wrote: none for a done one.
      const reason = sql`case ${state}
        when 'set_aside' then ${SESSION_SET_ASIDE}::text
        when 'withdrawn' then 'withdrawn' end`;
      const undone = sql`${optionGroup.dismissedReason} = ${reason}
        and ${optionGroup.decidedAt} = ${session(sql`${stylingSession.decidedAt}`)}`;
      return {
        needs: needsOf(ownerId, sessionId, undone),
        outfits: sql`${outfitsOf(sessionId, sql`${outfit.dismissedReason} = ${reason}`)}
          union ${holdingPicksOf(sessionId, sql`${state} = 'withdrawn' and ${undone}`)}`,
      };
    }
    case 'done':
      return {
        needs: needsOf(ownerId, sessionId, sql`false`),
        outfits: sql`select null::int where false`,
      };
  }
}

/** A move that takes the session's items. */
type ItemMove = Exclude<SessionItems, 'none'>;

/** Each item move's decision of the need's machine. */
function needDecision(
  items: ItemMove,
  groupId: number,
  move: SessionMove,
): SuggestionDecision {
  switch (items) {
    case 'set-aside':
      return { kind: 'set-aside-group', groupId };
    case 'restore-set-aside':
      return { kind: 'undo-set-aside-group', groupId };
    case 'withdraw':
      // The machine answers `withdraw` only to the agent's move, which carries its token.
      if (move.event !== 'withdraw') {
        throw new Error(`A withdrawal on ${move.event}`);
      }
      return { kind: 'withdraw-group', groupId, tokenId: move.tokenId };
    case 'restore-withdrawn':
      return { kind: 'undo-withdrawn-group', groupId };
  }
}

/** What a restore may meet: the need's name or a link came round since. */
const UNDO_CLASHES: ReadonlySet<string> = new Set<UndoClash>([
  'name-taken',
  'product-repeated',
]);

/** What the read held for the items. */
interface ItemsRead {
  needs: SubjectRead[];
  products: SuggestedProduct[] | undefined;
  outfits: CascadeRow[];
}

/**
 * The session's outfits as `items` moves them: a Set aside and its Undo
 * each one read (the read named exactly them; the Undo through
 * judgeSetAsideRestore, which keeps a piece withdrawn since withdrawn), a
 * withdrawal and its Undo
 * through judgeCascade, given the picks the needs' moves withdrew or
 * brought back.
 */
function judgeOutfits(
  sessionId: number,
  items: ItemMove,
  outfits: readonly CascadeRow[],
  judged: readonly Judged[],
): JudgedReaction[] {
  const each = (
    judge: (row: CascadeRow) => JudgedReaction | ReactRefusal,
  ): JudgedReaction[] =>
    outfits.map((row) => {
      const reacted = judge(row);
      if ('ok' in reacted) {
        throw new Error(
          `Session ${sessionId} ${items}: outfit ${row.id} refused (${reacted.reason})`,
        );
      }
      return reacted;
    });
  switch (items) {
    case 'set-aside':
      return each((row) => judgeReaction(row, { event: 'set-aside' }));
    case 'restore-set-aside':
      return each(judgeSetAsideRestore);
    case 'withdraw':
      return judgeCascade(outfits, {
        withdrawn: new Set(
          judged.flatMap(({ outcome }) =>
            outcome.dismiss.map((d) => d.garmentId),
          ),
        ),
        restored: new Set(),
        session: { id: sessionId, move: 'withdraw' },
      });
    case 'restore-withdrawn':
      return judgeCascade(outfits, {
        withdrawn: new Set(),
        restored: new Set(judged.flatMap(({ outcome }) => outcome.restore)),
        session: { id: sessionId, move: 'restore' },
      });
  }
}

/**
 * Every item of the session judged by its own machine. Only an Undo's
 * clash is the owner's state, and keeps that need as it is (the newer
 * stands for it), never refusing the session's Undo; any other refusal
 * means the read and the machines disagree, a bug to surface, never to
 * skip.
 */
function judgeItems(
  sessionId: number,
  items: ItemMove,
  read: ItemsRead,
  move: SessionMove,
): { judged: Judged[]; reacted: JudgedReaction[]; kept: number } {
  const judged: Judged[] = [];
  let kept = 0;
  for (const need of read.needs) {
    // The relation named the session's own needs: each read has its group.
    const groupId = need.group!.id;
    const one = judgeDecision(
      needDecision(items, groupId, move),
      need,
      read.products,
    );
    if (!('ok' in one)) judged.push(one);
    else if (move.event === 'undo' && UNDO_CLASHES.has(one.reason)) kept += 1;
    else {
      throw new Error(
        `Session ${sessionId} ${items}: need ${groupId} refused (${one.reason})`,
      );
    }
  }
  const reacted = judgeOutfits(sessionId, items, read.outfits, judged);
  return { judged, reacted, kept };
}

/**
 * Moves the owner's session `sessionId` on `move`, in their owner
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
 * exactly what the move took and neither reads as the owner's word in
 * the feedback. A Set aside never writes picks (a need set aside hides its
 * open picks); a withdrawal withdraws a need's open picks with it, as
 * withdraw_suggestion does, and its Undo restores them.
 */
export function transitionSession(
  db: Queryable,
  ownerId: number,
  sessionId: number,
  move: SessionMove,
): Promise<TransitionOutcome> {
  const items = itemsOf(ownerId, sessionId, move.event);
  const undo = move.event === 'undo';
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
      outfits: cascadeRowsSql(ownerId, items.outfits),
    });
    if (!read.session) return { ok: false, reason: 'not-found' };
    const moved = sessionTransition(
      read.session.state,
      move.event,
      read.waiting,
      read.session.reopenBar,
    );
    if (!moved.ok) return moved;

    const { judged, reacted, kept } =
      moved.items === 'none'
        ? { judged: [], reacted: [], kept: 0 }
        : judgeItems(sessionId, moved.items, read, move);

    const sessionWrite = tx
      .update(stylingSession)
      .set({
        state: moved.to,
        decidedAt: moved.to === 'open' ? null : sql`now()`,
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
      from: moved.from,
      to: moved.to,
      needs: judged.length,
      outfits: reacted.length,
      kept,
    };
  });
}
