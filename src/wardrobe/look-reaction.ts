import type { OutfitSetAsideReason } from './suggestions';

/**
 * Where an agent outfit is in the owner's reaction to their agent's design
 * (#335; first the plans' looks, #290): an outfit the agent proposed,
 * owned garments and its suggestions together. Stored as outfit.reaction
 * (a check constraint lists LOOK_REACTIONS), null on an outfit of the
 * owner's own, written `proposed` by the outfit writer's proposal (a new
 * one, or one its styling session's Set aside declined, proposed again:
 * reproposeWithoutSignal, #1359; or withdrawn, #1383) and changed
 * afterwards only by reactToOutfits (src/web/outfits/reactions.ts; a
 * session's moves and a withdrawal's cascade fold it), which holds
 * the owner lock, asks lookReactionTransition and writes what it answers.
 * Pure.
 *
 *   event        from                       to         owner's note
 *   love         proposed, revise           loved      cleared
 *   change       proposed, loved            revise     written (required)
 *   decline      proposed, revise, loved    declined   written (optional)
 *   repropose    revise, loved              proposed   kept
 *   reconsider   declined (not by Set aside) proposed  cleared
 *   set-aside    proposed, revise, loved    declined   kept
 *   withdraw     proposed                   declined   kept
 *   restore      declined, set aside        its from   kept
 *                or withdrawn
 *
 * - proposed: the agent wrote it (proposed, or changed it) and the owner
 *   has not reacted.
 * - loved: "Love it". Not final: the owner may still ask for a change or
 *   turn it down.
 * - revise: "Change this" (the owner's note required): waiting on the agent.
 * - declined: "Not for me" (a note optional). Kept, not deleted, so the
 *   agent never proposes its exact pieces again.
 *
 * Who moves what:
 * - love, change, decline, reconsider: the owner.
 * - love from revise: the owner takes the look as it was after all.
 * - decline from revise or loved: the owner changes their mind.
 * - repropose: the agent's update of a look sent back or loved. An agent
 *   editing its own still-proposed look is a content edit, not a move;
 *   anything the agent would do to a declined look is refused.
 * - set-aside, restore: a styling session's Set aside and its Undo (#1359),
 *   "not this batch", never the owner's word on the look. Set aside keeps
 *   where the look was (outfit.set_aside_from) and its note, so restore
 *   puts back exactly that: a look sent back keeps its "Change this" note,
 *   one loved with pieces to buy stays loved. Restore takes only a look a
 *   Set aside declined (its `setAsideFrom`), never one the owner did, and
 *   reconsider (the Outfits tab's Undo) never one a Set aside did: it comes
 *   back with its session, as a need does (decideSuggestion's undo-group).
 * - withdraw: the agent takes back a look the owner has not reacted to
 *   (#1383): its session withdrawn, or a piece of it withdrawn
 *   (withdraw_suggestion). Declined `withdrawn`, remembering `proposed` in
 *   set_aside_from as a Set aside does, so restore (that Undo) puts it
 *   back and reconsider refuses it. No signal, as a Set aside.
 *
 * Refused on purpose: every self-move (events name the move, so a stale
 * page or a double tap cannot apply one twice).
 */

export const LOOK_REACTIONS = [
  'proposed',
  'loved',
  'revise',
  'declined',
] as const;
export type LookReaction = (typeof LOOK_REACTIONS)[number];

export const LOOK_REACTION_EVENTS = [
  'love',
  'change',
  'decline',
  'repropose',
  'reconsider',
  'set-aside',
  'withdraw',
  'restore',
] as const;
export type LookReactionEvent = (typeof LOOK_REACTION_EVENTS)[number];

/** What a move does to the owner's note. */
export type LookNoteEffect = 'write' | 'keep' | 'clear';

/**
 * Where a session's Set aside or a withdrawal finds a look, and its Undo
 * returns it (outfit_set_aside_from_check): set-aside's sources, of which
 * withdraw takes only `proposed`.
 */
export const SET_ASIDE_FROM = ['proposed', 'revise', 'loved'] as const;
export type SetAsideFrom = (typeof SET_ASIDE_FROM)[number];

const EDGES: Record<
  Exclude<LookReactionEvent, 'restore'>,
  { from: readonly LookReaction[]; to: LookReaction; note: LookNoteEffect }
> = {
  love: { from: ['proposed', 'revise'], to: 'loved', note: 'clear' },
  change: { from: ['proposed', 'loved'], to: 'revise', note: 'write' },
  decline: {
    from: ['proposed', 'revise', 'loved'],
    to: 'declined',
    note: 'write',
  },
  // The note stays, so the owner reacting to the revision sees what they asked.
  repropose: { from: ['revise', 'loved'], to: 'proposed', note: 'keep' },
  reconsider: { from: ['declined'], to: 'proposed', note: 'clear' },
  'set-aside': { from: SET_ASIDE_FROM, to: 'declined', note: 'keep' },
  // Only what the owner has not reacted to: a love or a "Change this" is theirs.
  withdraw: { from: ['proposed'], to: 'declined', note: 'keep' },
};

export type LookReactionTransition =
  | { ok: true; from: LookReaction; to: LookReaction; note: LookNoteEffect }
  /** The reaction does not take the event; `reaction` is where it stays. */
  | { ok: false; reaction: LookReaction };

/**
 * The reaction after `event`, or a refusal. `setAsideFrom` is the look's
 * outfit.set_aside_from: where restore returns it, null when no session's
 * Set aside or withdrawal declined it (restore refused).
 */
export function lookReactionTransition(
  reaction: LookReaction,
  event: LookReactionEvent,
  setAsideFrom: SetAsideFrom | null = null,
): LookReactionTransition {
  if (event === 'restore') {
    return reaction === 'declined' && setAsideFrom !== null
      ? { ok: true, from: reaction, to: setAsideFrom, note: 'keep' }
      : { ok: false, reaction };
  }
  if (event === 'reconsider' && setAsideFrom !== null) {
    return { ok: false, reaction };
  }
  const edge = EDGES[event];
  return edge.from.includes(reaction)
    ? { ok: true, from: reaction, to: edge.to, note: edge.note }
    : { ok: false, reaction };
}

/**
 * The move an agent's rewrite of a look makes: none for its own
 * still-proposed look (a content edit), else `repropose`, which a declined
 * look refuses.
 */
export function agentRewriteEvent(
  reaction: LookReaction,
): LookReactionEvent | null {
  return reaction === 'proposed' ? null : 'repropose';
}

/**
 * An agent outfit as a withdrawal's cascade judges it (#1383; read by
 * cascadeRowsSql, src/web/outfits/reactions.ts).
 */
export interface CascadeLook {
  id: number;
  reaction: LookReaction;
  /** Why it was declined; null unless declined. */
  dismissedReason: OutfitSetAsideReason | null;
  sessionId: number | null;
  /**
   * Its session is open (or it has none): a piece's Undo brings it back
   * only then, as needUndoIsOwners (src/wardrobe/suggestions.ts) rules for
   * a need, so no proposal waits in a session that is past.
   */
  sessionOpen: boolean;
  /** Its wishlist pieces. */
  pieces: readonly number[];
  /** Of its pieces, those withdrawn now (dismissed `withdrawn`). */
  withdrawnPieces: readonly number[];
}

/** An outfit a withdrawal takes, or its Undo brings back. */
export interface CascadeMove {
  id: number;
  event: 'withdraw' | 'restore';
}

/** What a withdrawal, or its Undo, does to the pieces and the session. */
export interface Withdrawal {
  /** Pieces this write withdraws. */
  withdrawn: ReadonlySet<number>;
  /** Pieces this write brings back from a withdrawal. */
  restored: ReadonlySet<number>;
  /** withdraw_session, or its Undo: the session's own outfits too. */
  session?: { id: number; move: 'withdraw' | 'restore' };
}

/**
 * The look's pieces that stay withdrawn once `change` is written (none
 * given: as stored). A withdrawn outfit comes back (withdrawalCascade), or
 * is proposed afresh (proposeOutfit, src/web/outfits/queries.ts), only
 * when there are none, so no proposal holds what the agent took back.
 */
export function piecesStillWithdrawn(
  look: Pick<CascadeLook, 'pieces' | 'withdrawnPieces'>,
  change: Pick<Withdrawal, 'withdrawn' | 'restored'> = {
    withdrawn: new Set(),
    restored: new Set(),
  },
): number[] {
  return look.pieces.filter(
    (id) =>
      change.withdrawn.has(id) ||
      (look.withdrawnPieces.includes(id) && !change.restored.has(id)),
  );
}

/**
 * The agent outfits a withdrawal takes with it, or its Undo brings back
 * (#1383): one waiting on the owner (`proposed`) is withdrawn with its
 * session or with any piece of it, so no proposal points at what the
 * agent took back; one withdrawn comes back once none of its pieces stays
 * withdrawn, with its session's Undo, or with a piece's Undo while its
 * session is open (a past session's Undo, if any, is the way back). What the
 * owner reacted to (loved, sent back, declined) is never taken. One rule
 * for withdraw_session and withdraw_suggestion, so they cannot drift.
 * Pure: the caller judges each move by lookReactionTransition.
 */
export function withdrawalCascade(
  looks: readonly CascadeLook[],
  change: Withdrawal,
): CascadeMove[] {
  const { withdrawn, restored, session } = change;
  const sessionMoves = (look: CascadeLook, move: 'withdraw' | 'restore') =>
    session?.move === move && look.sessionId === session.id;
  return looks.flatMap((look): CascadeMove[] => {
    if (look.reaction === 'proposed') {
      return sessionMoves(look, 'withdraw') ||
        look.pieces.some((id) => withdrawn.has(id))
        ? [{ id: look.id, event: 'withdraw' }]
        : [];
    }
    if (look.reaction !== 'declined' || look.dismissedReason !== 'withdrawn') {
      return [];
    }
    if (piecesStillWithdrawn(look, change).length > 0) return [];
    const back =
      sessionMoves(look, 'restore') ||
      (look.sessionOpen && look.pieces.some((id) => restored.has(id)));
    return back ? [{ id: look.id, event: 'restore' }] : [];
  });
}
