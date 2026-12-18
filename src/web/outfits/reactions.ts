import { and, eq, inArray, type SQL, sql } from 'drizzle-orm';
import type { Queryable } from '../../db/client';
import { garment, outfit, outfitSlot, stylingSession } from '../../db/schema';
import { selectScalars } from '../../db/select-scalars';
import { writeAll } from '../../db/write-all';
import {
  type CascadeLook,
  type LookReaction,
  type LookNoteEffect,
  lookReactionTransition,
  piecesStillWithdrawn,
  type SetAsideFrom,
  type Withdrawal,
  withdrawalCascade,
} from '../../wardrobe/look-reaction';
import {
  type OutfitDismissReason,
  type OutfitSetAsideReason,
  SESSION_SET_ASIDE,
} from '../../wardrobe/suggestions';
import { ownerTransaction } from '../auth/queries';
import { outfitIsComplete, ownersOutfit } from './references';

/**
 * The one writer of an agent outfit's reaction (#335; proposals.ts says
 * which list each reaction puts it on): reactToOutfits, reactToOutfit its
 * one-item case. Its own module, as the outfit writers (queries.ts:
 * reuseOutfit, a save that meets a proposal) call it; a styling session's
 * moves (transitionSession, #1359) and the decisions' writer (decideMany,
 * a withdrawal's cascade, #1383) fold its read and write into their own
 * statements.
 */

/**
 * A reaction to one of the agent's outfits: the owner's on the session page
 * (Love, Change this with a note, Not for me with one of
 * OUTFIT_DISMISS_REASONS, its Undo), a session's Set aside
 * (declined `session_set_aside`), a withdrawal (declined `withdrawn`, its
 * session's or a piece's, #1383) and their Undo (`restore`). The agent's
 * own edits are its tools'.
 */
export type OutfitReaction =
  | { event: 'love' }
  /** "Change this" (#1395): the owner's note, required, says what to change. */
  | { event: 'change'; note: string }
  | { event: 'decline'; reason: OutfitDismissReason; note: string | null }
  | { event: 'reconsider' }
  | { event: 'set-aside' }
  | { event: 'withdraw' }
  | { event: 'restore' };

/**
 * The moves that are no signal, never the owner's word on the look (#1359,
 * decision 6; #1383): they leave reacted_at, the agent's "feedback since",
 * where it was, so none reaches get_suggestion_feedback.
 */
const NO_SIGNAL_MOVES: ReadonlySet<OutfitReaction['event']> = new Set([
  'set-aside',
  'withdraw',
  'restore',
]);

/** Why a reaction is refused. */
export type ReactRefusal =
  /** Not the owner's outfit, or no proposal: a 404 like an unknown id. */
  | { ok: false; reason: 'not-found' }
  /**
   * The owner's already (loved and complete: Saved, maybe planned since):
   * no reaction moves it back (a stale card), a 409.
   */
  | { ok: false; reason: 'owners' }
  /** The reaction does not take the move (a stale page, a double tap): a 409. */
  | { ok: false; reason: 'not-allowed'; reaction: LookReaction };

export type ReactOutcome =
  | {
      ok: true;
      from: LookReaction;
      to: LookReaction;
      /** Every piece owned: Love is "Save", the outfit the owner's now. */
      complete: boolean;
    }
  | ReactRefusal;

/** An outfit as the reaction machine judges it (reactionRowsSql). */
export interface ReactionRow {
  id: number;
  /** Null on an outfit of the owner's own. */
  reaction: LookReaction | null;
  ownerNote: string | null;
  /** Where its session's Set aside or a withdrawal found it; null unless so. */
  setAsideFrom: SetAsideFrom | null;
  complete: boolean;
  owners: boolean;
}

/** An agent outfit as a withdrawal's cascade judges it (cascadeRowsSql). */
export type CascadeRow = ReactionRow & CascadeLook;

/**
 * The owner's outfits whose id is in `ids` (a list or a subquery, inside
 * `in (...)`), locked FOR UPDATE, as one JSON list in id order: a column
 * of the caller's statement (selectScalars). The row lock keeps a
 * reaction and an edit of the same outfit apart. `extra`: more fields of
 * the locked row (cascadeRowsSql's). `lock` false reads the rows without
 * the lock: a preview that writes nothing (proposalPreviewColumns).
 */
function lockedRowsSql<T>(
  ownerId: number,
  ids: SQL,
  extra?: SQL,
  lock = true,
): SQL<T[]> {
  return sql<T[]>`(
    select coalesce(json_agg(json_build_object(
      'id', locked.id,
      'reaction', locked.reaction,
      'ownerNote', locked.owner_note,
      'setAsideFrom', locked.set_aside_from,
      'complete', locked.complete,
      'owners', locked.owners
      ${extra ?? sql``}
    ) order by locked.id), '[]')
    from (
      select ${outfit.id} as id, ${outfit.reaction} as reaction,
        ${outfit.ownerNote} as owner_note,
        ${outfit.setAsideFrom} as set_aside_from,
        ${outfit.dismissedReason} as dismissed_reason,
        ${outfit.sessionId} as session_id,
        ${outfitIsComplete(outfit.id)} as complete,
        ${ownersOutfit(outfit.id)} as owners
      from ${outfit}
      where ${eq(outfit.ownerId, ownerId)} and ${outfit.id} in (${ids})
      ${lock ? sql`for update of ${outfit}` : sql``}
    ) as locked
  )`;
}

export function reactionRowsSql(ownerId: number, ids: SQL): SQL<ReactionRow[]> {
  return lockedRowsSql<ReactionRow>(ownerId, ids);
}

/**
 * reactionRowsSql's rows of the agent's outfits in `ids`, with what a
 * withdrawal's cascade judges (CascadeLook): the reason, the session and
 * whether it is open, the wishlist pieces and those of them
 * withdrawn. Used by decideMany, transitionSession and proposeOutfit;
 * suggest_outfit's dry run reads them unlocked (`lock` false).
 */
export function cascadeRowsSql(
  ownerId: number,
  ids: SQL,
  { lock = true }: { lock?: boolean } = {},
): SQL<CascadeRow[]> {
  const pieces = (which: SQL) => sql`(
    select coalesce(json_agg(distinct ${garment.id}), '[]')
    from ${outfitSlot}
    join ${garment} on ${garment.id} = ${outfitSlot.garmentId}
    where ${outfitSlot.outfitId} = locked.id and ${garment.status} = 'wishlist' and ${which}
  )`;
  return lockedRowsSql<CascadeRow>(
    ownerId,
    sql`select ${outfit.id} from ${outfit}
      where ${outfit.id} in (${ids}) and ${outfit.proposedAt} is not null`,
    sql`,
      'dismissedReason', locked.dismissed_reason,
      'sessionId', locked.session_id,
      'sessionOpen', locked.session_id is null or exists (
        select 1 from ${stylingSession}
        where ${stylingSession.id} = locked.session_id and ${stylingSession.state} = 'open'
      ),
      'pieces', ${pieces(sql`true`)},
      'withdrawnPieces', ${pieces(sql`${garment.dismissedReason} = 'withdrawn'`)}`,
    lock,
  );
}

/**
 * The outfits a withdrawal, or its Undo, takes (withdrawalCascade) as the
 * reactions it writes, each judged by the machine: a refusal means the
 * read and the rule disagree, a bug to surface, never to skip. The one
 * path of withdraw_suggestion and a need's or pick's Undo (decideMany) and
 * of withdraw_session and its Undo (transitionSession).
 */
export function judgeCascade(
  rows: readonly CascadeRow[],
  change: Withdrawal,
): JudgedReaction[] {
  const byId = new Map(rows.map((row) => [row.id, row]));
  return withdrawalCascade(rows, change).map(({ id, event }) => {
    const judged = judgeReaction(byId.get(id), { event });
    if ('ok' in judged) {
      throw new Error(
        `Withdrawal: outfit ${id} ${event} refused (${judged.reason})`,
      );
    }
    return judged;
  });
}

/**
 * A session's Undo of its Set aside on one outfit (transitionSession):
 * restore, unless it would come back `proposed` holding a piece another
 * withdrawal took meanwhile (piecesStillWithdrawn), the orphan
 * withdrawalCascade keeps out. Then it lands where that cascade would have
 * put it, withdrawn (restore, then withdraw, each judged by the machine),
 * so the piece's own Undo brings it back through the cascade. A look the
 * owner reacted to comes back as it was: no withdrawal takes one.
 */
export function judgeSetAsideRestore(
  row: CascadeRow,
): JudgedReaction | ReactRefusal {
  const restored = judgeReaction(row, { event: 'restore' });
  if (
    'ok' in restored ||
    restored.to !== 'proposed' ||
    piecesStillWithdrawn(row).length === 0
  ) {
    return restored;
  }
  const withdrawn = judgeReaction(
    { ...row, reaction: restored.to, setAsideFrom: null },
    { event: 'withdraw' },
  );
  return 'ok' in withdrawn ? withdrawn : { ...withdrawn, from: restored.from };
}

/** A reaction the machine took. */
export interface JudgedReaction {
  outfitId: number;
  from: LookReaction;
  to: LookReaction;
  note: LookNoteEffect;
  /** The note written with Change this or Not for me. */
  written: string | null;
  reason: OutfitSetAsideReason | null;
  /** Written with a session's Set aside or a withdrawal: where it found the outfit. */
  setAsideFrom: SetAsideFrom | null;
  /** The owner's word: stamps reacted_at (a session's move does not). */
  ownersWord: boolean;
  complete: boolean;
}

/** The reason a move writes: the owner's with Not for me, the app's with a Set aside or a withdrawal. */
function reasonOf(change: OutfitReaction): OutfitSetAsideReason | null {
  switch (change.event) {
    case 'decline':
      return change.reason;
    case 'set-aside':
      return SESSION_SET_ASIDE;
    case 'withdraw':
      return 'withdrawn';
    default:
      return null;
  }
}

/**
 * One reaction judged on its outfit as read (undefined: not the owner's):
 * an outfit that is the owner's already takes no move (a stale card's ×
 * must never set aside an outfit they saved and planned), then the machine
 * (lookReactionTransition).
 */
export function judgeReaction(
  row: ReactionRow | undefined,
  change: OutfitReaction,
): JudgedReaction | ReactRefusal {
  if (!row?.reaction) return { ok: false, reason: 'not-found' };
  if (row.owners) return { ok: false, reason: 'owners' };
  const move = lookReactionTransition(
    row.reaction,
    change.event,
    row.setAsideFrom,
  );
  if (!move.ok) {
    return { ok: false, reason: 'not-allowed', reaction: move.reaction };
  }
  const remembers = change.event === 'set-aside' || change.event === 'withdraw';
  return {
    outfitId: row.id,
    from: move.from,
    to: move.to,
    note: move.note,
    written:
      change.event === 'decline' || change.event === 'change'
        ? change.note
        : null,
    reason: reasonOf(change),
    // Their sources are never declined (SET_ASIDE_FROM).
    setAsideFrom: remembers && move.from !== 'declined' ? move.from : null,
    ownersWord: !NO_SIGNAL_MOVES.has(change.event),
    complete: row.complete,
  };
}

/**
 * The judged reactions as updates, one per distinct move (the reaction,
 * the owner's note as the move says, the reason only while declined, where
 * a session's Set aside found it, and on the owner's word `reacted_at`:
 * the agent's "feedback since"), so many outfits declined alike are one
 * update. For one statement (writeAll).
 */
export function reactionWrites(
  tx: Queryable,
  ownerId: number,
  judged: readonly JudgedReaction[],
): SQL[] {
  const moves = new Map<string, { move: JudgedReaction; ids: number[] }>();
  for (const move of judged) {
    const key = JSON.stringify([
      move.to,
      move.note,
      move.written,
      move.reason,
      move.setAsideFrom,
      move.ownersWord,
    ]);
    const same = moves.get(key);
    if (same) same.ids.push(move.outfitId);
    else moves.set(key, { move, ids: [move.outfitId] });
  }
  return [...moves.values()].map(({ move, ids }) =>
    tx
      .update(outfit)
      .set({
        reaction: move.to,
        // Kept: the column left out, so each row keeps its own.
        ...(move.note !== 'keep' && {
          ownerNote: move.note === 'write' ? move.written : null,
        }),
        dismissedReason: move.reason,
        setAsideFrom: move.setAsideFrom,
        ...(move.ownersWord && { reactedAt: sql`now()` }),
      })
      .where(and(inArray(outfit.id, ids), eq(outfit.ownerId, ownerId)))
      .getSQL(),
  );
}

/**
 * Under the owner lock, the outfits locked, every reaction judged, then
 * one write: every one of `changes`, about distinct outfits, or none (the
 * first refused is the answer, `index` its place). Two statements after
 * the lock for any count.
 */
export function reactToOutfits(
  db: Queryable,
  ownerId: number,
  changes: readonly { outfitId: number; change: OutfitReaction }[],
): Promise<
  | { ok: true; reacted: JudgedReaction[] }
  | { ok: false; index: number; refusal: ReactRefusal }
> {
  return ownerTransaction(db, ownerId, 'reactToOutfit', async (tx) => {
    const ids = sql.join(
      changes.map(({ outfitId }) => sql`${outfitId}::int`),
      sql`, `,
    );
    const { rows } = await selectScalars(tx, {
      rows: reactionRowsSql(ownerId, ids),
    });
    const byId = new Map(rows.map((row) => [row.id, row]));
    const reacted: JudgedReaction[] = [];
    for (const [index, { outfitId, change }] of changes.entries()) {
      const judged = judgeReaction(byId.get(outfitId), change);
      if ('ok' in judged) return { ok: false, index, refusal: judged };
      reacted.push(judged);
    }
    await writeAll(tx, reactionWrites(tx, ownerId, reacted));
    return { ok: true, reacted };
  });
}

/** One reaction (reactToOutfits' one-item case). */
export async function reactToOutfit(
  db: Queryable,
  ownerId: number,
  outfitId: number,
  change: OutfitReaction,
): Promise<ReactOutcome> {
  const outcome = await reactToOutfits(db, ownerId, [{ outfitId, change }]);
  if (!outcome.ok) return outcome.refusal;
  const [{ from, to, complete }] = outcome.reacted;
  return { ok: true, from, to, complete };
}

/**
 * A person's save (Styling, the outfit form, a pick of the gallery or
 * Today, create_outfit) of exactly the garments of one of the agent's proposals
 * not theirs yet: they made it theirs, so it is loved (Undone first when
 * it was set aside), through reactToOutfit. Complete, it is the owner's
 * and may be planned (outfitMayBeHeld). Called by reuseOutfit, under its
 * owner lock, only for a pending proposal (sameGarmentsOutfit's `pending`).
 * Answers whether it adopted it.
 */
export async function adoptProposal(
  tx: Queryable,
  ownerId: number,
  outfitId: number,
): Promise<boolean> {
  const loved = await reactToOutfit(tx, ownerId, outfitId, { event: 'love' });
  if (loved.ok || loved.reason !== 'not-allowed') return loved.ok;
  // Set aside: back first, then Love. The owner's Not for me comes back by
  // Undo (reconsider), a session's Set aside only by restore (the machine
  // refuses it reconsider): a save of its garments is the owner taking it
  // after all. Love only refused a set-aside one, so one of the two takes
  // it; restored to loved, it needs no Love.
  const undone = await reactToOutfit(tx, ownerId, outfitId, {
    event: 'reconsider',
  });
  const back = undone.ok
    ? undone
    : await reactToOutfit(tx, ownerId, outfitId, { event: 'restore' });
  if (back.ok && back.to === 'loved') return true;
  return (await reactToOutfit(tx, ownerId, outfitId, { event: 'love' })).ok;
}
