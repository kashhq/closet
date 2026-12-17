import type { FastifyPluginCallbackTypebox } from '@fastify/type-provider-typebox';
import { Type } from '@sinclair/typebox';
import type { FastifyReply } from 'fastify';
import { type IsoDate, todayIn } from '../../calendar-date';
import { reviewablePurchase } from '../housekeeping/proposal-actions';
import type { ProposedPurchase } from '../housekeeping/queries';
import { proposalUrl } from '../housekeeping/urls';
import type { WebOptions } from '../plugin';
import { renderPage } from '../render';
import { actorOf, type AuthorizedWardrobe } from '../sharing/access';
import { viewContext } from '../view-context';
import {
  garmentAddress,
  garmentGuard,
  garmentIn,
} from '../wardrobe/garment-access';
import type { GarmentDetail } from '../wardrobe/queries';
import { garmentUrl } from '../wardrobe/urls';
import { GarmentParams, OwnerQuery, RowId } from '../schemas';
import { type BoughtModel, BoughtPage } from './bought-page';
import { buyWishlistItem, purchaseNeed } from './purchase';
import { BoughtBody, readPurchase } from './purchase-input';
import { garmentRef, type GarmentRef } from './queries';

/**
 * The form's address: with `proposal`, the confirm step of an agent's
 * bought proposal for this item (#1384), prefilled with what it proposed
 * and posting to it.
 */
const BoughtQuery = Type.Object({
  ...OwnerQuery.properties,
  proposal: Type.Optional(RowId),
});

/**
 * The form's first values: today and the listing as the price paid in its
 * currency ("Bought it" needs `manage`, which has `private`), or what an
 * agent's bought proposal said (#1384), its archive of the replaced
 * garment ticked only where the box is offered.
 */
function prefilled(
  { listedPrice, currency }: Pick<GarmentDetail, 'listedPrice' | 'currency'>,
  proposed: ProposedPurchase | undefined,
  archivable: boolean,
  today: IsoDate,
): BoughtModel['values'] {
  const price =
    proposed?.pricePaid != null
      ? { amount: proposed.pricePaid, currency: proposed.paidCurrency }
      : { amount: listedPrice, currency };
  return {
    acquiredOn: proposed?.boughtOn ?? today,
    pricePaid: price.amount ?? '',
    paidCurrency: price.currency ?? '',
    archiveReplaced: archivable && proposed?.archiveReplaced === true,
  };
}

/**
 * "Bought it" (#18, plan section 11; the Wishlist tab itself is the agent's
 * inbox, inbox-routes.tsx). Wishlist items
 * are the wardrobe's garments with status 'wishlist', so they are shared
 * like the rest of it (owner decision, #18): a VIEW grantee reads the
 * grantor's wishlist (a gift list; the owner reading a sibling's), a MANAGE
 * grantee also adds, edits and buys, and only the owner archives the
 * garment a purchase replaces or deletes an item. Adding and editing are
 * the garment form's (src/web/wardrobe, `?to=wishlist`).
 */
export const wishlistRoutes: FastifyPluginCallbackTypebox<WebOptions> = (
  app,
  options,
  done,
) => {
  const { db, logger, config } = options;
  const authorize = garmentGuard(db);
  /** The replaced garment to offer for the archive: still in the closet, and the requester its owner. */
  async function archivable(
    garment: GarmentDetail,
    { access }: AuthorizedWardrobe,
  ): Promise<GarmentRef | undefined> {
    if (!access.isOwner || garment.replacesGarmentId === null) return undefined;
    const replaced = await garmentRef(
      db,
      garment.replacesGarmentId,
      access.ownerId,
    );
    return replaced?.status === 'closet' ? replaced : undefined;
  }

  function renderBought(
    reply: FastifyReply,
    model: BoughtModel,
    status = 200,
  ): Promise<FastifyReply> {
    return renderPage(
      reply,
      <BoughtPage ctx={viewContext(reply)} model={model} />,
      { status },
    );
  }

  // The form. A garment that is no longer on the wishlist (bought on
  // another phone, a stale link) sends the person to its page. From an
  // agent's bought proposal (`?proposal=`, #1384) it is that proposal's
  // confirm step: the proposal must name this item and still wait (one
  // decided goes back to it, as does an item no longer on the wishlist,
  // which the proposal's page says), and what it proposed is prefilled.
  app.get(
    '/wardrobe/:id/bought',
    { schema: { params: GarmentParams, querystring: BoughtQuery } },
    async (request, reply) => {
      const { proposal } = request.query;
      let proposed: ProposedPurchase | undefined;
      if (proposal !== undefined) {
        proposed = await reviewablePurchase(db, actorOf(request), {
          id: proposal,
          garmentId: request.params.id,
        });
        if (!proposed) return reply.redirect(proposalUrl(proposal), 303);
      }
      const { garment, ...authorized } = await authorize.garment(
        request,
        'manage',
      );
      const { viewOwner } = authorized;
      if (garment.status !== 'wishlist') {
        return reply.redirect(
          proposal === undefined
            ? garmentUrl(garment.id, viewOwner)
            : proposalUrl(proposal),
          302,
        );
      }
      const replaced = await archivable(garment, authorized);
      return renderBought(reply, {
        garment,
        viewOwner,
        values: prefilled(
          garment,
          proposed,
          replaced !== undefined,
          todayIn(config.timeZone, new Date()),
        ),
        archivable: replaced,
        proposal,
      });
    },
  );

  // Into the closet (buyWishlistItem: buyGarment's buy and, when asked, the
  // replaced garment's archive, then an agent pick's need settled, in one
  // transaction), then its page with a toast. A grantee asking for the
  // archive is a 403 before anything is written; an item already bought is
  // a 409.
  app.post(
    '/wardrobe/:id/bought',
    {
      schema: {
        params: GarmentParams,
        querystring: OwnerQuery,
        body: BoughtBody,
      },
    },
    async (request, reply) => {
      const archiveReplaced = request.body.archiveReplaced === '1';
      // Asked before the purchase is read: its refused form is drawn in the
      // wardrobe. buyWishlistItem's own check is free.
      const authorized = await authorize(
        request,
        purchaseNeed(archiveReplaced),
      );
      const { access, viewOwner } = authorized;
      const { id } = request.params;
      const read = readPurchase(request.body);
      if (!read.ok) {
        // Only a refusal reads the garment: its form is drawn again. A
        // purchase goes straight to buyWishlistItem, whose status change is
        // the lookup (an id outside the wardrobe is its 'not-found').
        const garment = await garmentIn(db, access, id);
        logger.warn(
          `Bought it refused for garment ${garment.id}: ${Object.keys(read.errors).join(', ')}`,
        );
        return renderBought(
          reply,
          {
            garment,
            viewOwner,
            values: {
              acquiredOn: request.body.acquiredOn ?? '',
              pricePaid: request.body.pricePaid ?? '',
              paidCurrency: request.body.paidCurrency ?? '',
              archiveReplaced,
            },
            archivable: await archivable(garment, authorized),
            errors: read.errors,
          },
          400,
        );
      }
      await buyWishlistItem(
        options,
        actorOf(request),
        garmentAddress(request),
        { ...read.purchase, archiveReplaced },
      );
      return reply.redirect(garmentUrl(id, viewOwner, '', { bought: 1 }), 303);
    },
  );

  done();
};
