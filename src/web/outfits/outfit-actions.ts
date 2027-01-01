import type { Db } from '../../db/client';
import type { Logger } from '../../logger';
import { publicPhotos } from '../files/references';
import { inOutfitOrderByCategory } from '../../wardrobe/generator';
import type { SignablePhotoRef } from '../files/image-url';
import type { IsoDate } from '../../calendar-date';
import type { LookReaction } from '../../wardrobe/look-reaction';
import { HttpError } from '../errors';
import { t } from '../i18n';
import { type ActionDeps, logOp } from '../op-log';
import { NotFound } from '../refusals';
import { type ShareableIdAfter, setPublicShare } from '../share/queries';
import type { Actor } from '../sharing/access';
import { categoryLabel } from '../wardrobe/garment';
import { namedSessionRefusal } from '../wishlist/session-actions';
import { selectScalars } from '../../db/select-scalars';
import {
  type JudgedOutfit,
  judgedOutfitColumns,
  judgedOutfitFrom,
  type OutfitAsk,
} from '../gallery/ideas';
import type { WeatherService } from '../weather/service';
import {
  type PieceConflicts,
  piecesConflicts,
  wishlistPiecesSql,
} from '../style/constraints';
import { styleProfileSql } from '../style/queries';
import { newOutfitSlots, OutfitGarmentsGone } from './gone-garments';
import { type OutfitContext, outfitContext } from './page-context';
import {
  type CreateResult,
  createOutfit,
  deleteOutfit,
  findOutfit,
  type OutfitEdit,
  type OutfitGarment,
  type OutfitInput,
  type OutfitProposalInput,
  previewProposal,
  type ProposalPlace,
  type ProposalPreview,
  proposalPreviewColumns,
  proposeOutfit,
  reviseProposal,
  type RevisionTarget,
  type SaveResult,
  type ToolOutfit,
  updateOutfit,
} from './queries';
import type { PiecesRefusal } from '../../wardrobe/suggestions';
import { type LoveAndChooseOutcome, loveAndChoose } from './love-and-choose';
import {
  type OutfitReaction,
  type ReactOutcome,
  type ReactRefusal,
  reactToOutfit,
} from './reactions';

/**
 * The outfit path (#188; docs/plans/2026-11-12-json-api.md section 4):
 * every surface's read of one outfit and change to one, each taking the
 * Actor and refusing itself, so a page, an MCP tool and the API refuse
 * alike. Outfits are private (AGENTS.md): only the actor's own are
 * reached, whatever wardrobe shares they hold, so another's outfit is the
 * 404 of an unknown id, never a 403. The owner-scoped queries underneath
 * (queries.ts, reactions.ts, page-context.ts) trust their `ownerId`: only
 * this path reaches them from a surface. Refusals carry a `logDetail`, so
 * callers log only what was done.
 */

/**
 * Another's outfit or no outfit: one refusal for both (here, the calendar's
 * planOutfit, Styling's `?outfit=`).
 */
export function outfitNotFound(): NotFound {
  return new NotFound('outfit');
}

/** The outfit page's read (outfitContext: the outfit and its entries, one statement). */
export async function requireOutfitPage(
  db: Db,
  actor: Actor,
  id: number,
  today: IsoDate,
): Promise<OutfitContext> {
  const found = await outfitContext(db, id, actor.userId, today);
  if (!found) throw outfitNotFound();
  return found;
}

/** The actor's outfit as the MCP tools answer it (get_outfit). */
export async function requireOutfit(
  db: Db,
  actor: Actor,
  id: number,
): Promise<ToolOutfit> {
  const found = await findOutfit(db, id, actor.userId);
  if (!found) throw outfitNotFound();
  return found;
}

/** A garment of an outfit with a photo to draw. */
export type PhotographedGarment = OutfitGarment & { photo: SignablePhotoRef };

/**
 * The actor's outfit for get_outfit_preview: its garments top to toe (the
 * collage's order), split into those with a photo and those without. An
 * outfit none of whose garments has a photo has nothing to draw. The photo
 * refs are the outfit queries' own, never a selfie's (photo-ref-guard.spec.ts),
 * but a picture leaving the app is still checked as get_garment_photo's is
 * (publicPhoto, one statement for all pieces): a garment pointing at a
 * selfie's file is bare, with a warn line.
 */
export async function requireOutfitPreview(
  db: Db,
  logger: Logger,
  actor: Actor,
  id: number,
): Promise<{
  outfit: ToolOutfit;
  photographed: PhotographedGarment[];
  bare: OutfitGarment[];
}> {
  const outfit = await requireOutfit(db, actor, id);
  const ordered = inOutfitOrderByCategory(outfit.garments);
  const candidates = ordered.filter(
    (garment): garment is PhotographedGarment => garment.photo !== null,
  );
  const open = await publicPhotos(
    db,
    candidates.map(({ photo }) => photo.fileName),
  );
  const photographed = candidates.filter(({ id: garmentId, photo }) => {
    if (open.has(photo.fileName)) return true;
    logger.warn(
      `Refused a selfie as garment ${garmentId}'s photo in wardrobe ${actor.userId}`,
    );
    return false;
  });
  if (photographed.length === 0) throw new NotFound('outfitPhotos');
  return {
    outfit,
    photographed,
    bare: ordered.filter(
      (garment) => !photographed.some(({ id: kept }) => kept === garment.id),
    ),
  };
}

/**
 * A new outfit of the actor's garments (the outfit form, Styling's Save
 * with picks, POST /outfits, create_outfit), once per garment set: the
 * outfit its garments already were is the answer, `changed: false` on the
 * line (createOutfit; the API's `clientId` rides along). A pick's save (pickIdea) is its own line.
 */
export async function saveOutfit(
  { db, logger }: ActionDeps,
  actor: Actor,
  input: OutfitInput,
  clientId?: string,
): Promise<CreateResult> {
  const saved = await createOutfit(db, actor.userId, input);
  logOp(logger, actor, 'outfit.created', {
    outfitId: saved.id,
    changed: !saved.alreadySaved,
    slots: saved.slots,
    day: input.plan?.day,
    schedule: saved.schedule,
    adopted: saved.adopted,
    clientId,
  });
  return saved;
}

/** An edit of the actor's outfit (the outfit form, Styling's Save in place, the API's PATCH): updateOutfit. */
export async function editOutfit(
  { db, logger }: ActionDeps,
  actor: Actor,
  id: number,
  input: OutfitEdit,
): Promise<SaveResult> {
  const saved = await updateOutfit(db, id, actor.userId, input);
  if (saved === 'not-found') throw outfitNotFound();
  logOp(logger, actor, 'outfit.updated', {
    outfitId: id,
    slots: input.slots ? saved.slots : undefined,
    name: input.name !== undefined,
    notes: input.notes !== undefined,
    schedule: saved.schedule,
    adoptedProposal: saved.adoptedProposal,
    entriesClaimed: saved.entriesClaimed ?? 0,
  });
  return saved;
}

/**
 * Share (`shared`) or Stop sharing the actor's outfit's public link (#669,
 * setPublicShare): the owner's alone, as every outfit write. Answers the
 * link's id after the write. Pages and the API (PUT and DELETE
 * /outfits/{id}/share) alike, idempotent as setGarmentPublicShare.
 */
export async function setOutfitPublicShare<Shared extends boolean>(
  { db, logger }: ActionDeps,
  actor: Actor,
  id: number,
  shared: Shared,
): Promise<{ shareableId: ShareableIdAfter<Shared> }> {
  const written = await setPublicShare(db, 'outfit', id, actor.userId, shared);
  if (!written) throw outfitNotFound();
  logOp(logger, actor, 'outfit.share.set', { outfitId: id, shared });
  return written;
}

/**
 * Deletes the actor's outfit (deleteOutfit: its wears kept as day-level
 * wears). One of the agent's proposals not loved is refused (409): Not for me
 * sets it aside, and its reaction is feedback a delete would lose (#335).
 */
export async function removeOutfit(
  { db, logger }: ActionDeps,
  actor: Actor,
  id: number,
): Promise<{ wearsKept: number }> {
  const deleted = await deleteOutfit(db, id, actor.userId);
  if (!deleted) throw outfitNotFound();
  if (deleted === 'a-proposal') {
    throw new HttpError(409, t('outfits.agent.DELETE_REFUSED'), {
      logDetail: `outfit ${id} is a proposal not loved`,
    });
  }
  logOp(logger, actor, 'outfit.deleted', {
    outfitId: id,
    wearsKept: deleted.wearsKept,
  });
  return deleted;
}

export type Reacted = Extract<ReactOutcome, { ok: true }>;

/**
 * The actor's reaction to one of the agent's outfits (reactToOutfit): another's
 * outfit, or one agent did not propose, is NotFound; one that is the
 * owner's already, or a move its reaction does not take (a stale page, a
 * double tap), a 409.
 */
export async function reactToProposal(
  { db, logger }: ActionDeps,
  actor: Actor,
  id: number,
  change: OutfitReaction,
): Promise<Reacted> {
  const outcome = await reactToOutfit(db, actor.userId, id, change);
  if (outcome.ok) {
    logOp(logger, actor, 'outfit.reacted', {
      outfitId: id,
      event: change.event,
      from: outcome.from,
      to: outcome.to,
      reason: change.event === 'decline' ? change.reason : undefined,
    });
    return outcome;
  }
  throw reactionRefused(change.event, id, outcome);
}

/** A refused reaction as every surface answers it: another's or none, NotFound; else a 409 saying why. */
function reactionRefused(
  event: string,
  id: number,
  refusal: ReactRefusal,
): NotFound | HttpError {
  const logDetail = `reaction ${event} on outfit ${id}: ${refusal.reason}`;
  if (refusal.reason === 'not-found') {
    return new NotFound('outfit', { logDetail });
  }
  return new HttpError(
    409,
    t(
      refusal.reason === 'owners'
        ? 'outfits.agent.ALREADY_YOURS'
        : 'agent.STALE',
    ),
    { logDetail },
  );
}

/**
 * Love and choose on an outfit it cannot take (#1411): a piece gone (it
 * needs a replacement) or two options of one need (alternatives), a 409
 * naming the pieces or the needs (a piece by the card's own words).
 */
function piecesRefused(id: number, refusal: PiecesRefusal): HttpError {
  const logDetail = (ids: number[]) =>
    `reaction love-and-choose on outfit ${id}: ${refusal.reason} (${ids.join(',')})`;
  if (refusal.reason === 'needs-replacement') {
    return new HttpError(
      409,
      t('refusal.outfit.needsReplacement', {
        names: refusal.pieces
          .map((piece) => piece.name ?? categoryLabel(piece.category))
          .join(', '),
      }),
      { logDetail: logDetail(refusal.pieces.map((piece) => piece.garmentId)) },
    );
  }
  return new HttpError(
    409,
    t('refusal.outfit.alternatives', {
      needs: refusal.needs.map((need) => need.name).join(', '),
    }),
    { logDetail: logDetail(refusal.needs.map((need) => need.needId)) },
  );
}

export type LovedAndChosen = Extract<LoveAndChooseOutcome, { ok: true }>;

/**
 * Love and choose its pieces (loveAndChoose, #1395): the actor's own
 * proposal loved, and the option of each piece to buy whose need is still
 * open chosen, in one owner transaction. Refused as reactToProposal
 * refuses Love, and with a 409 when the outfit needs a replacement or
 * holds two options of one need (piecesRefused, #1411). One
 * `outfit.reacted` line, its event `love-and-choose`.
 */
export async function loveAndChooseProposal(
  { db, logger }: ActionDeps,
  actor: Actor,
  id: number,
): Promise<LovedAndChosen> {
  const outcome = await loveAndChoose(db, actor.userId, id);
  if (!outcome.ok) {
    throw outcome.reason === 'needs-replacement' ||
      outcome.reason === 'alternatives'
      ? piecesRefused(id, outcome)
      : reactionRefused('love-and-choose', id, outcome);
  }
  logOp(logger, actor, 'outfit.reacted', {
    outfitId: id,
    event: 'love-and-choose',
    from: outcome.reaction.from,
    to: outcome.reaction.to,
    chosen: outcome.chosen.map((piece) => piece.garmentId),
  });
  return outcome;
}

export type Proposed =
  | { id: number; slots: number }
  /** These garments were proposed already and not set aside: nothing written. */
  | { id: number; alreadyProposed: LookReaction };

/**
 * The agent's outfit for the actor (suggest_outfit, #337): the garments'
 * slots (a garment the actor's wardrobe cannot hold refuses it, named:
 * newOutfitSlots), then proposeOutfit, which judges them again as it
 * writes. The session the agent named refused is namedSessionRefusal's;
 * garments that are an outfit of the owner's own, or one they declined,
 * are a 409 saying which; a proposal already made is the answer in its
 * own session and a 409 naming that session in another (#1364), so the
 * op line's sessionId is always the outfit's.
 */
export async function proposeOutfitTo(
  { db, logger }: ActionDeps,
  actor: Actor,
  input: { garmentIds: readonly number[]; name: string | null },
  proposal: OutfitProposalInput,
): Promise<Proposed> {
  const slots = await newOutfitSlots(
    db,
    actor.userId,
    input.garmentIds,
    'wardrobe',
  );
  const proposed = await proposeOutfit(
    db,
    actor.userId,
    { name: input.name, slots },
    proposal,
  );
  if (proposed.ok) {
    logOp(logger, actor, 'outfit.proposed', {
      outfitId: proposed.id,
      changed: !('alreadyProposed' in proposed),
      slots: 'slots' in proposed ? proposed.slots : undefined,
      tokenId: proposal.tokenId,
      sessionId: proposal.sessionId,
    });
    return proposed;
  }
  throw proposalRefusal(proposed);
}

/**
 * The agent's revision of one of the actor's pending proposals
 * (suggest_outfit with outfitId): the garments' slots as a new proposal's,
 * then reviseProposal. Not the actor's, or never proposed, is the 404; one
 * that is theirs now, set aside, in a past session, unchanged, or whose new
 * garments are another outfit is a 409 saying which.
 */
export async function reviseProposedOutfit(
  { db, logger }: ActionDeps,
  actor: Actor,
  place: RevisionTarget,
  input: { garmentIds: readonly number[]; name: string | null },
  mark: Omit<OutfitProposalInput, 'sessionId'>,
): Promise<{ id: number }> {
  const slots = await newOutfitSlots(
    db,
    actor.userId,
    input.garmentIds,
    'wardrobe',
  );
  const revised = await reviseProposal(
    db,
    actor.userId,
    place,
    { name: input.name, slots },
    mark,
  );
  if (!revised.ok) throw proposalRefusal(revised);
  logOp(logger, actor, 'outfit.proposed', {
    outfitId: revised.id,
    changed: true,
    revised: true,
    slots: revised.slots,
    tokenId: mark.tokenId,
    sessionId: revised.sessionId ?? undefined,
  });
  return { id: revised.id };
}

/** A proposal refused, in the words proposeOutfitTo throws and its dry run answers. */
function proposalRefusal(
  refused: Extract<ProposalPreview, { ok: false }>,
): HttpError {
  switch (refused.reason) {
    case 'gone':
      return new OutfitGarmentsGone(refused.gone, 'outfit proposed');
    case 'session':
      return namedSessionRefusal(refused);
    case 'not-found':
      return outfitNotFound();
    case 'saved':
      return new HttpError(
        409,
        t('refusal.outfit.revise.saved', { id: refused.id }),
      );
    case 'set-aside':
      return new HttpError(
        409,
        t('refusal.outfit.revise.setAside', { id: refused.id }),
      );
    case 'unchanged':
      return new HttpError(
        409,
        t('refusal.outfit.revise.unchanged', { id: refused.id }),
      );
    case 'duplicate':
      return new HttpError(
        409,
        t('refusal.outfit.revise.duplicate', { id: refused.id }),
      );
    case 'wrong-session':
      return new HttpError(
        409,
        t('refusal.outfit.revise.wrongSession', { id: refused.id }),
      );
    case 'other-session':
      return new HttpError(
        409,
        t('refusal.outfit.otherSession', {
          id: refused.id,
          title: refused.session.title,
          sessionId: refused.session.id,
        }),
      );
    case 'owners':
      return new HttpError(
        409,
        t('refusal.outfit.ownersAlready', { id: refused.id }),
      );
    case 'declined':
      return new HttpError(
        409,
        t('refusal.outfit.declined', {
          id: refused.id,
          reason: refused.dismissedReason ?? t('refusal.outfit.noReason'),
        }),
      );
  }
}

/** suggest_outfit's dry run: what the proposal would do, and the Ideas tab's score of the outfit. */
export interface ProposalDryRun {
  /** What would refuse it, as the real call's tool error would say; null when it would go ahead. */
  refusal: HttpError | null;
  /** The outfit it already is in this session: the real call answers it, writing nothing. */
  alreadyProposed: { id: number; reaction: LookReaction } | null;
  judged: JudgedOutfit;
  /** The pieces still to buy that the profile's constraints warn of (#1385); closet garments are never judged. */
  conflicts: PieceConflicts[];
}

/**
 * suggest_outfit with dryRun (#1476), and ifFits before its write (#1491:
 * the write is proposeOutfitTo, which judges everything again, so a check
 * that passed never lets a stale state through): every check proposeOutfitTo makes
 * (the garments, the session, the outfit they already are, the slots),
 * judged by the same functions from one read (proposalPreviewColumns,
 * previewProposal), and the outfit scored as the Ideas tab scores an
 * idea for the day and occasion (judgedOutfitColumns, judgedOutfitFrom:
 * judgeOutfit), in the same statement. Writes nothing and takes no lock;
 * the session needs no room (a preview fills nothing), only to be the
 * owner's and open. A garment that is not the actor's is left out of the
 * score, as the refusal says. The pieces on the wishlist are checked
 * against the profile's constraints (piecesConflicts, #1385), read in the
 * same statement. One debug line; no op line, as nothing changed.
 */
export async function dryRunProposal(
  deps: { db: Db; logger: Logger; weather: WeatherService | undefined },
  actor: Actor,
  input: OutfitAsk & { garmentIds: readonly number[] } & ProposalPlace,
  now: Date,
): Promise<ProposalDryRun> {
  const { db } = deps;
  const ownerId = actor.userId;
  const row = await selectScalars(db, {
    ...proposalPreviewColumns(db, ownerId, input.garmentIds, input),
    ...judgedOutfitColumns(deps, ownerId, input, now),
    profile: styleProfileSql(ownerId),
    toBuy: wishlistPiecesSql(ownerId, input.garmentIds),
  });
  const preview = previewProposal(input.garmentIds, row, input);
  const judged = await judgedOutfitFrom(deps, ownerId, input, row, now);
  const alreadyProposed =
    'alreadyProposed' in preview
      ? { id: preview.id, reaction: preview.alreadyProposed }
      : null;
  let outcome = 'would propose';
  if (!preview.ok) outcome = `refused (${preview.reason})`;
  else if (alreadyProposed)
    outcome = `already proposed as ${alreadyProposed.id}`;
  deps.logger.debug(
    `Outfit proposal dry run by user ${ownerId} (${input.outfitId === undefined ? `session ${input.sessionId}` : `revising outfit ${input.outfitId}`}): ${outcome}, score ${judged.idea.score}`,
  );
  return {
    refusal: preview.ok ? null : proposalRefusal(preview),
    alreadyProposed,
    judged,
    conflicts: piecesConflicts(row.profile, row.toBuy),
  };
}
