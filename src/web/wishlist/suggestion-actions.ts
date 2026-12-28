import type { Queryable } from '../../db/client';
import { selectScalars } from '../../db/select-scalars';
import {
  MAX_OPTIONS_PER_GROUP,
  NEED_NAME_MAX,
  type SuggestionDecision,
  type UndoClash,
} from '../../wardrobe/suggestions';
import { HttpError } from '../errors';
import { type ActionDeps, logOp } from '../op-log';
import { t, type Translated } from '../i18n';
import type { WebOptions } from '../plugin';
import { NotFound, type Resource } from '../refusals';
import { categoryLabel } from '../wardrobe/garment';
import { garmentRefSql } from './queries';
import {
  type Actor,
  type AuthorizedWardrobe,
  authorizeWardrobe,
} from '../sharing/access';
import {
  type CreateGroupOutcome,
  createOptionGroup,
  type NameRefusal,
  type PieceRefusal,
  type Decided,
  decide,
  markSuggestedProduct,
  type NeedChanges,
  type NeedInput,
  type PickProvenance,
  type Provenance,
  type SuggestedProduct,
  suggestionRoom,
  type UpdatedNeed,
  updateOptionGroup,
} from './decisions';
import {
  markSuggestionsSeen,
  type NeedDetail,
  type NewNeed,
  readNeed,
} from './inbox';
import { type FinishOutcome, finishRound, type RoundEnd } from './rounds';
import { namedSessionRefusal } from './session-actions';
import type { PickSessionRefusal } from './sessions';

type Db = WebOptions['db'];

/**
 * The suggestion access path (#188; docs/plans/2026-11-12-json-api.md
 * section 4): a need read, every decision the owner makes on the agent's
 * suggestions, and the agent's writes of them, each taking the Actor and
 * enforcing access itself, so a page, an MCP tool and the API refuse alike.
 * A need is read by whoever reads the wishlist (a VIEW grantee sees the agent's
 * notes, owner decision 2026-10-05); every decision is the owner's alone.
 * The agent's writes are the caller's own wardrobe (no ownerId: a token acts as
 * its user). The writers underneath (decisions.ts) trust their `ownerId`.
 * "Bought it" is purchase.ts's, "Bought a different one" destination.ts's.
 */

/** A need as a page's `/needs/:id` and `?ownerId=` address it. */
export interface NeedAddress {
  id: number;
  ownerId: number | '' | undefined;
}

/**
 * The need `address` names, for whoever may read the wishlist; the owner's
 * read judges each option against the closet (readNeed). One statement
 * after the share's, which a page's read ahead answers.
 */
export async function requireNeed(
  db: Db,
  actor: Actor,
  address: NeedAddress,
): Promise<AuthorizedWardrobe & { detail: NeedDetail & { searchMs: number } }> {
  const wardrobe = await authorizeWardrobe(
    db,
    actor,
    address.ownerId,
    'view',
    'need',
  );
  const detail = await readNeed(db, {
    ownerId: wardrobe.access.ownerId,
    groupId: address.id,
    viewerId: actor.userId,
    role: wardrobe.access.role,
  });
  if (!detail) throw new NotFound('need');
  return { ...wardrobe, detail };
}

/**
 * A decision the owner makes on a page; "Bought it" settles its need
 * itself (purchase.ts), a withdrawal is the agent's (withdrawSuggestion),
 * and a need's Set aside or withdrawal with its session and their Undo
 * are the session's (decideSession, withdrawSession).
 */
export type OwnerDecision = Exclude<
  SuggestionDecision,
  {
    kind:
      | 'bought'
      | 'withdraw-pick'
      | 'withdraw-group'
      | 'set-aside-group'
      | 'undo-set-aside-group'
      | 'undo-withdrawn-group';
  }
>;

/** What a decision names: a pick (a garment) or a need. */
function subjectOf(decision: OwnerDecision | AgentWithdrawal): {
  resource: Resource;
  label: string;
} {
  return 'garmentId' in decision
    ? { resource: 'garment', label: `garment ${decision.garmentId}` }
    : { resource: 'need', label: `need ${decision.groupId}` };
}

/** Why an Undo would repeat what stands now, as the owner reads it. */
function undoClashText(reason: UndoClash): Translated {
  switch (reason) {
    case 'name-taken':
      return t('agent.undo.NAME_TAKEN');
    case 'product-repeated':
      return t('agent.undo.PRODUCT_REPEATED');
    case 'need-full':
      return t('agent.undo.NEED_FULL', { max: MAX_OPTIONS_PER_GROUP });
  }
}

/**
 * decide() for the owner of the wardrobe `ownerId` names (a grantee is a
 * 403, an unseen wardrobe or another's pick or need the 404 of what the
 * decision names), else a 409: an Undo that would repeat what the agent
 * has since (undoClashText), or a page gone stale or a double tap.
 * Answers what it set aside and restored, and with `leadOn` (a page's
 * This one or Not for me, #1393) the session's next need waiting on the
 * owner, read in decide's own read.
 */
export async function makeDecision(
  { db, logger }: ActionDeps,
  actor: Actor,
  ownerId: number | '' | undefined,
  decision: OwnerDecision,
  options: { leadOn?: boolean } = {},
): Promise<
  AuthorizedWardrobe & {
    groupId: number | null;
    dismissed: number[];
    restored: number[];
    next: Decided['next'];
  }
> {
  const subject = subjectOf(decision);
  const wardrobe = await authorizeWardrobe(
    db,
    actor,
    ownerId,
    'own',
    subject.resource,
  );
  const outcome = await decide(db, wardrobe.access.ownerId, decision, options);
  if (!outcome.ok) {
    const logDetail = `${decision.kind} on ${subject.label}: ${outcome.reason}`;
    if (outcome.reason === 'not-found') {
      throw new NotFound(subject.resource, { logDetail });
    }
    throw new HttpError(
      409,
      outcome.reason === 'not-allowed'
        ? t('agent.STALE')
        : undoClashText(outcome.reason),
      { logDetail },
    );
  }
  logOp(logger, actor, 'suggestion.decided', {
    decision: decision.kind,
    garmentId: 'garmentId' in decision ? decision.garmentId : undefined,
    needId: outcome.groupId,
    ownerId: wardrobe.access.ownerId,
    dismissed: outcome.dismissed.length,
    restored: outcome.restored.length,
    outfitsRestored: outcome.outfits.restored.length,
  });
  return {
    ...wardrobe,
    groupId: outcome.groupId,
    dismissed: outcome.dismissed,
    restored: outcome.restored,
    next: outcome.next,
  };
}

/**
 * "New from the agent" (markSuggestionsSeen): the open needs with picks the
 * owner has not looked at, and their marker moved. One line only when
 * there was something new.
 */
export async function markNeedsSeen(
  { db, logger }: ActionDeps,
  actor: Actor,
): Promise<NewNeed[]> {
  const needs = await markSuggestionsSeen(db, actor.userId);
  if (needs.length > 0) {
    logOp(logger, actor, 'suggestions.seen', {
      needs: needs.map((need) => need.id),
    });
  }
  return needs;
}

/** The refusal of a link the owner set aside, or one suggested already. */
function sameProductRefusal(same: SuggestedProduct): HttpError {
  return new HttpError(
    409,
    same.dismissed
      ? t('refusal.need.productSetAside', {
          id: same.id,
          reason: same.dismissedReason ?? t('refusal.need.withANote'),
        })
      : t('refusal.need.productSuggested', { id: same.id }),
  );
}

/** A need full of open options: suggest_garment's refusal before and in the write. */
const full = () => t('refusal.need.full', { max: MAX_OPTIONS_PER_GROUP });
const decided = () => t('refusal.need.decided');

/** The session the agent named for a pick, refused: namedSessionRefusal's, or the need's own session named. */
function pickSessionRefusal(refused: PickSessionRefusal): HttpError {
  if (refused.reason === 'session') return namedSessionRefusal(refused);
  return new HttpError(
    409,
    t('refusal.session.otherNeed', {
      id: refused.needId,
      title: refused.session.title,
      sessionId: refused.session.id,
    }),
  );
}

/**
 * A new pick's refusals before its product is fetched (suggestionRoom:
 * one statement, no lock): the session the agent named refused first
 * (pickSessionRefusal), another's or an unknown need is a 404, a need
 * decided or full and a product proposed before a 409. The writer judges
 * again under the owner lock (markSuggestedPick).
 */
export async function checkSuggestionRoom(
  db: Db,
  actor: Actor,
  groupId: number,
  url: string,
  sessionId: number,
): Promise<void> {
  const { open } = await openPickOrRoom(db, actor, groupId, url, sessionId);
  if (open) throw sameProductRefusal(open);
}

/**
 * checkSuggestionRoom for a retry (suggest_garment's `options`, #1442):
 * the same refusals, but the product already an open option of this very
 * need is answered, not refused, so a round cut short by the rate limit
 * completes without duplicates. Checked before a full need's refusal,
 * which that option may be what fills. `coming` is how many options the
 * caller has on their way to the need, not saved yet: when they may fill
 * it, `depends` says to ask again once they are saved.
 */
export async function openPickOrRoom(
  db: Db,
  actor: Actor,
  groupId: number,
  url: string,
  sessionId: number,
  coming = 0,
): Promise<{ open?: SuggestedProduct; depends: boolean }> {
  const room = await suggestionRoom(db, actor.userId, groupId, url, sessionId);
  if (room.session?.reason === 'session')
    throw pickSessionRefusal(room.session);
  if (room.group === 'missing') throw new NotFound('need');
  if (room.session) throw pickSessionRefusal(room.session);
  if (room.group === 'closed') throw new HttpError(409, decided());
  const open = openPickOf(room.same, groupId);
  if (open) return { open, depends: false };
  if (room.group === 'full') throw new HttpError(409, full());
  // Before the product's refusal, which a full need's comes before.
  if (room.openOptions + coming >= MAX_OPTIONS_PER_GROUP) {
    return { depends: true };
  }
  if (room.same) throw sameProductRefusal(room.same);
  return { depends: false };
}

/**
 * The product, if it is one of need `groupId`'s open options: asked only
 * of an open need, where a pick not set aside is one.
 */
function openPickOf(
  same: SuggestedProduct | undefined,
  groupId: number,
): SuggestedProduct | undefined {
  return same && !same.dismissed && same.groupId === groupId ? same : undefined;
}

/**
 * The agent's new garment marked as its pick for a need, in the garment's
 * own transaction (`tx`): a refusal throws, which rolls the garment back
 * (a need decided or filled during the fetch, the same link marked by a
 * call alongside). It writes no line, since the transaction can still roll
 * back: the caller that owns it calls `logSuggestedPick` after the commit.
 */
export async function markSuggestedPick(
  tx: Queryable,
  actor: Actor,
  garmentId: number,
  provenance: PickProvenance,
  url: string,
  sessionId: number,
): Promise<void> {
  const marked = await markSuggestedProduct(
    tx,
    actor.userId,
    garmentId,
    provenance,
    url,
    sessionId,
  );
  if (typeof marked === 'object') {
    throw 'same' in marked
      ? sameProductRefusal(marked.same)
      : pickSessionRefusal(marked);
  }
  if (marked === 'full') throw new HttpError(409, full());
  if (marked === 'refused') throw new HttpError(409, decided());
}

/** The line `garment.suggested`, once the garment's transaction (markSuggestedPick) has committed. */
export function logSuggestedPick(
  { logger }: Pick<ActionDeps, 'logger'>,
  actor: Actor,
  garmentId: number,
  provenance: Provenance,
): void {
  logOp(logger, actor, 'garment.suggested', {
    garmentId,
    needId: provenance.groupId,
    tokenId: provenance.tokenId,
    rank: provenance.rank,
  });
}

/** The name guard's refusal (sameNameNeedSql) as its 409, naming the need it found. */
function nameRefusal(refused: NameRefusal): HttpError {
  if (refused.reason === 'chosen') {
    return new HttpError(409, t('refusal.need.chosen', { id: refused.id }));
  }
  if (refused.reason === 'open') {
    return new HttpError(409, t('refusal.need.open', { id: refused.id }));
  }
  return new HttpError(
    409,
    t('refusal.need.setAside', {
      id: refused.id,
      reason: refused.dismissedReason ?? t('refusal.need.withANote'),
    }),
  );
}

/**
 * A need the agent states for the actor's wardrobe (createOptionGroup):
 * its id, or the named session's refusal (namedSessionRefusal), or a 409
 * naming the need of that name already open, chosen, or set aside (never
 * proposed again). create_option_group's.
 */
export async function createNeed(
  deps: ActionDeps,
  actor: Actor,
  need: StatedNeed,
): Promise<number> {
  return (await stateNeed(deps, actor, need, { reuseOpen: false })).id;
}

/** needNamed's need: new, or an open one of that name reused with the budget and note it kept. */
export type NamedNeed =
  | { id: number; created: true }
  | { id: number; created: false; budget: string | null; note: string | null };

/**
 * suggest_garment's need by name (#1490): createNeed, except that an open
 * need of that name (any case) is answered, not refused (`created: false`,
 * logged as no change), so the agent adds to it; its budget and note stay
 * as they are (update_need corrects them) and are answered, so words the
 * call gave and the need did not take show. Chosen and set aside are
 * refused as createNeed refuses them. A need open in another session is
 * answered too: the pick's own check then refuses it naming that session.
 * With `lookingForId` (#1535) the need that stands for that piece is the
 * one answered, whatever its name.
 */
export async function needNamed(
  deps: ActionDeps,
  actor: Actor,
  need: StatedNeed,
): Promise<NamedNeed> {
  const stated = await stateNeed(deps, actor, need, { reuseOpen: true });
  return stated.ok
    ? { id: stated.id, created: true }
    : {
        id: stated.id,
        created: false,
        budget: stated.budget,
        note: stated.note,
      };
}

/**
 * A need as the agent states it: named, or for a piece the owner is looking
 * for (`lookingForId`, #1535), whose own name is then the default.
 */
export type StatedNeed = Omit<NeedInput, 'name'> & { name?: string };

/** The need's name: the one given, else the piece's (its category's label for an unnamed one). */
async function needNameOf(
  db: Queryable,
  ownerId: number,
  { name, lookingForId }: StatedNeed,
): Promise<string> {
  if (name !== undefined) return name;
  if (lookingForId === undefined) {
    throw new Error('A need stated with neither a name nor a piece');
  }
  const { piece } = await selectScalars(db, {
    piece: garmentRefSql(lookingForId, ownerId),
  });
  if (!piece) throw new NotFound('garment');
  const own = piece.name?.trim() || categoryLabel(piece.category);
  return own.slice(0, NEED_NAME_MAX).trim();
}

/** Why a need for the piece named cannot be stated: not the actor's, or not looked for (any more). */
function pieceRefusal(refused: PieceRefusal, pieceId: number | undefined) {
  return refused.reason === 'piece-not-found'
    ? new NotFound('garment')
    : new HttpError(409, t('refusal.need.notLookedFor', { id: pieceId ?? '' }));
}

/**
 * An open need met by one stated: the piece's own, or another of its name,
 * which is no place for this piece's options when it is for something else.
 */
function openRefusal(
  refused: Extract<NameRefusal, { reason: 'open' }>,
  pieceId: number | undefined,
): HttpError {
  if (pieceId === undefined || refused.lookingForId === null) {
    return nameRefusal(refused);
  }
  return new HttpError(
    409,
    refused.lookingForId === pieceId
      ? t('refusal.need.openForPiece', { id: refused.id })
      : t('refusal.need.openForOther', { id: refused.id }),
  );
}

/** createNeed and needNamed: the one writer, createOptionGroup, and the one line. */
async function stateNeed(
  { db, logger }: ActionDeps,
  actor: Actor,
  need: StatedNeed,
  { reuseOpen }: { reuseOpen: boolean },
): Promise<Extract<CreateGroupOutcome, { ok: true } | { reason: 'open' }>> {
  const { lookingForId } = need;
  const stated = await createOptionGroup(
    db,
    actor.userId,
    { ...need, name: await needNameOf(db, actor.userId, need) },
    { reuseOpen },
  );
  const reused =
    reuseOpen &&
    !stated.ok &&
    stated.reason === 'open' &&
    // One for something else is no place for the piece's options.
    (lookingForId === undefined || stated.lookingForId === lookingForId);
  if (stated.ok || reused) {
    logOp(logger, actor, 'need.created', {
      needId: stated.id,
      changed: stated.ok,
      tokenId: need.tokenId,
      sessionId: need.sessionId,
      lookingForId,
    });
    return stated;
  }
  switch (stated.reason) {
    case 'session':
      throw namedSessionRefusal(stated);
    case 'piece-not-found':
    case 'piece-not-wanted':
      throw pieceRefusal(stated, lookingForId);
    case 'open':
      throw openRefusal(stated, lookingForId);
    default:
      throw nameRefusal(stated);
  }
}

/**
 * The agent's correction of an open need of the actor's (update_need,
 * updateOptionGroup): another's or an unknown need is a 404, a decided one
 * a 409, a name another need holds the create's 409 naming it.
 */
export async function updateNeed(
  { db, logger }: ActionDeps,
  actor: Actor,
  needId: number,
  changes: NeedChanges,
  tokenId: number,
): Promise<UpdatedNeed> {
  const updated = await updateOptionGroup(db, actor.userId, needId, changes);
  if (!updated.ok) {
    if (updated.reason === 'not-found') throw new NotFound('need');
    if (updated.reason === 'decided') {
      throw new HttpError(409, decided());
    }
    if (updated.reason === 'piece-budget') {
      throw new HttpError(
        409,
        t('refusal.need.pieceBudget', { id: updated.lookingForId }),
      );
    }
    throw nameRefusal(updated);
  }
  logOp(logger, actor, 'need.updated', {
    needId,
    fields: Object.keys(changes),
    tokenId,
  });
  return updated.need;
}

/** What the agent withdraws: a need with its open picks, or one pick. */
export type AgentWithdrawal = Extract<
  SuggestionDecision,
  { kind: 'withdraw-pick' | 'withdraw-group' }
>;

/**
 * The agent takes back an open suggestion of the actor's own wardrobe
 * (withdraw_suggestion, #1358): decide's withdraw-pick or withdraw-group,
 * by any of the owner's tokens, with the `proposed` outfits holding a
 * piece it withdrew (#1383, decide's cascade). Not the owner's, or not a
 * suggestion of theirs, is the 404 of what it names; one the owner
 * decided (chosen, bought, set aside) or withdrawn already a 409. Answers
 * the picks and the outfits it withdrew.
 */
export async function withdrawSuggestion(
  { db, logger }: ActionDeps,
  actor: Actor,
  withdrawal: AgentWithdrawal,
): Promise<{ needId: number | null; withdrawn: number[]; outfits: number[] }> {
  const subject = subjectOf(withdrawal);
  const outcome = await decide(db, actor.userId, withdrawal);
  if (!outcome.ok) {
    const logDetail = `${withdrawal.kind} on ${subject.label}: ${outcome.reason}`;
    if (outcome.reason === 'not-found') {
      throw new NotFound(subject.resource, { logDetail });
    }
    throw new HttpError(
      409,
      withdrawal.kind === 'withdraw-group'
        ? decided()
        : t('refusal.need.pickDecided'),
      { logDetail },
    );
  }
  logOp(logger, actor, 'suggestion.withdrawn', {
    decision: withdrawal.kind,
    garmentId: 'garmentId' in withdrawal ? withdrawal.garmentId : undefined,
    needId: outcome.groupId,
    withdrawn: outcome.dismissed.length,
    outfits: outcome.outfits.withdrawn.length,
    tokenId: withdrawal.tokenId,
  });
  return {
    needId: outcome.groupId,
    withdrawn: outcome.dismissed,
    outfits: outcome.outfits.withdrawn,
  };
}

/**
 * The agent's finish_round of one of the actor's sessions (finishRound): a
 * round stored, or none when nothing in the session is new (`changed:
 * false`; the feedback cursor may still have moved). A session not the
 * actor's is the session's 404, nothing written; questions alone on a past
 * session, or making an empty one pass the open-session cap, its 409. A
 * retry with the same questions answers the stored round (`repeated`).
 * The caller notifies the owner after (notifyRounds), never for a repeat. The questions are the agent's text and are
 * never logged, only their count.
 */
export async function finishAgentRound(
  { db, logger }: ActionDeps,
  actor: Actor,
  sessionId: number,
  round: Extract<RoundEnd, { tokenId: number }>,
): Promise<Extract<FinishOutcome, { ok: true } | { reason: 'empty' }>> {
  const finished = await finishRound(db, actor.userId, sessionId, round);
  if (!finished.ok && finished.reason === 'no-session') {
    throw new NotFound('session');
  }
  if (!finished.ok && finished.reason === 'session') {
    throw namedSessionRefusal({
      ok: false,
      reason: 'session',
      bar: finished.bar,
    });
  }
  logOp(logger, actor, 'round.finished', {
    roundId: finished.ok ? finished.id : null,
    sessionId,
    changed: finished.ok && !finished.repeated,
    repeated: finished.ok && finished.repeated,
    outfits: finished.ok ? finished.outfits : 0,
    pieces: finished.ok ? finished.pieces : 0,
    questions: round.questions?.length ?? 0,
    tokenId: round.tokenId,
    feedbackRead: round.feedbackUntil !== null,
  });
  return finished;
}
