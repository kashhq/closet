import type { Queryable } from '../../db/client';
import type { Logger } from '../../logger';
import { ownerTransaction } from '../auth/queries';
import type { CapsuleRef } from '../capsules/ref';
import { HttpError } from '../errors';
import { t } from '../i18n';
import { logOp } from '../op-log';
import {
  type Actor,
  type AuthorizedWardrobe,
  type WardrobeNeed,
} from '../sharing/access';
import {
  type GarmentAddress,
  garmentNotFound,
  garmentWardrobe,
} from '../wardrobe/garment-access';
import { buyGarment, type BuyOutcome, type Purchase } from '../wardrobe/status';
import type { WardrobeDeps, WithGarment } from '../wardrobe/writes';
import { decide, type DecideOutcome } from './decisions';

/**
 * What "Bought it" needs of the wardrobe: a MANAGE share buys, and asking
 * for the replaced garment's archive too is the owner's alone (a grantee
 * asking is a 403 before anything is read or written). The route asks it
 * first, for its refused form; buyWishlistItem again.
 */
export function purchaseNeed(archiveReplaced: boolean): WardrobeNeed {
  return archiveReplaced ? 'own' : 'manage';
}

/** A purchase as "Bought it" records it: the day, the price paid, and whether the garment it replaces is archived too. */
export type PurchaseChoice = Purchase & { archiveReplaced: boolean };

/** What a purchase did, or why it did nothing (buyGarment's refusal: no such garment, or not on the wishlist). */
export type PurchaseOutcome =
  | (BuyOutcome & { ok: false })
  | { ok: true; archivedReplaced: number | null; settled: DecideOutcome };

/**
 * The purchase's writes, inside the caller's ownerTransaction of `ownerId`
 * (the owner lock taken before buyGarment's garment locks: decide needs
 * it, and a pick takes it before its garments, so the other order could
 * deadlock): the buy, then an agent pick's need settled, and with it a
 * piece the owner was looking for found: the garment takes its places in
 * outfits and capsules (decide's swap, #1535). A refusal is
 * answered, never thrown, so a caller may record it in the same
 * transaction (a housekeeping proposal's confirm, #1384).
 */
export async function purchaseIn(
  tx: Queryable,
  ownerId: number,
  garmentId: number,
  purchase: PurchaseChoice,
): Promise<PurchaseOutcome> {
  const bought = await buyGarment(tx, garmentId, ownerId, purchase);
  if (!bought.ok) return bought;
  // Neither an option nor a piece with a need: the writer finds no group
  // and writes nothing.
  const settled = await decide(tx, ownerId, { kind: 'bought', garmentId });
  return { ...bought, settled };
}

/** A refused purchase as every surface answers it: no such garment the 404, one no longer on the wishlist the 409. */
export function purchaseRefusal(
  garmentId: number,
  refused: PurchaseOutcome & { ok: false },
): HttpError {
  if (refused.reason === 'not-found') return garmentNotFound();
  return new HttpError(409, t('wishlist.NOT_ON_WISHLIST'), {
    logDetail: `garment ${garmentId} is ${refused.status}`,
  });
}

/**
 * A purchase's one op line, after its commit: "Bought it"'s, or a
 * housekeeping proposal's confirm naming the proposal and its agent
 * (#1384).
 */
export function logGarmentBought(
  logger: Logger,
  actor: Actor,
  bought: {
    garmentId: number;
    ownerId: number;
    outcome: PurchaseOutcome & { ok: true };
  },
  proposal?: { proposalId: number; proposedByToken: number | null },
): void {
  const { settled, archivedReplaced } = bought.outcome;
  const need = settled.ok ? settled : undefined;
  logOp(logger, actor, 'garment.bought', {
    garmentId: bought.garmentId,
    ownerId: bought.ownerId,
    archivedReplaced,
    needId: need?.groupId ?? null,
    capsuleJoined: need?.capsuleJoined?.id ?? null,
    setAside: need?.dismissed ?? [],
    ...(need?.found && {
      foundPiece: need.found.pieceId,
      outfitsMoved: need.found.outfits.length,
      outfitsHoldingBoth: need.found.outfitsHoldingBoth.length,
      capsulesMoved: need.found.capsules.length,
    }),
    ...proposal,
  });
}

/**
 * "Bought it" (POST /wardrobe/:id/bought), in one owner transaction
 * (purchaseIn): the buy (buyGarment: the wishlist item into the closet
 * with its purchase, and the garment it replaces archived when asked),
 * then, for an agent pick, its need settled (decide's `bought`: resolved
 * by it, its other open picks set aside as chose_another, #333). The lock
 * is the wardrobe owner's, not necessarily the actor's: a MANAGE grantee
 * buys too. An id outside the wardrobe is a 404, an item no longer on the
 * wishlist a 409. `withGarment` writes what the purchase also settles (an
 * order's item, #25) in the same transaction; what it throws rolls the
 * purchase back.
 */
export async function buyWishlistItem(
  { db, logger }: Pick<WardrobeDeps, 'db' | 'logger'>,
  actor: Actor,
  address: GarmentAddress,
  purchase: PurchaseChoice,
  withGarment?: WithGarment,
): Promise<
  AuthorizedWardrobe & {
    archivedReplaced: number | null;
    capsuleJoined?: CapsuleRef;
  }
> {
  const wardrobe = await garmentWardrobe(
    db,
    actor,
    address,
    purchaseNeed(purchase.archiveReplaced),
  );
  const { ownerId } = wardrobe.access;
  const garmentId = address.id;
  const outcome = await ownerTransaction(
    db,
    ownerId,
    'buyWishlistItem',
    async (tx) => {
      const bought = await purchaseIn(tx, ownerId, garmentId, purchase);
      if (bought.ok) await withGarment?.(tx, garmentId);
      return bought;
    },
  );
  if (!outcome.ok) throw purchaseRefusal(garmentId, outcome);
  logGarmentBought(logger, actor, { garmentId, ownerId, outcome });
  const { archivedReplaced, settled } = outcome;
  return {
    ...wardrobe,
    archivedReplaced,
    capsuleJoined: settled.ok ? settled.capsuleJoined : undefined,
  };
}
