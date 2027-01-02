import type { FastifyPluginCallbackTypebox } from '@fastify/type-provider-typebox';
import { Type } from '@sinclair/typebox';
import type { FastifyReply } from 'fastify';
import { type IsoDate, todayIn } from '../../calendar-date';
import {
  reviewablePurchase,
  transitionProposal,
} from '../housekeeping/proposal-actions';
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
import {
  boughtFromOrder,
  orderPricePaid,
  type ReviewItem,
  usableOrderItem,
} from '../wardrobe/order-mail/queries';
import { ORDERS_PATH } from '../wardrobe/order-mail/urls';
import type { GarmentDetail } from '../wardrobe/queries';
import { garmentUrl } from '../wardrobe/urls';
import { GarmentParams, OwnerQuery, RowId } from '../schemas';
import { type BoughtModel, BoughtPage } from './bought-page';
import { buyWishlistItem, purchaseNeed } from './purchase';
import { BoughtBody, readPurchase } from './purchase-input';
import { garmentRef, type GarmentRef } from './queries';

/**
 * The form's address and its post's: with `proposal`, the confirm step of
 * an agent's bought proposal for this item (#1384), prefilled with what it
 * proposed, whose post confirms the proposal (Housekeeping's transition).
 * With `order`, the purchase an order email listed (#25): prefilled from
 * that order item, which the post marks added. Never both.
 */
const BoughtQuery = Type.Object(
  {
    ...OwnerQuery.properties,
    proposal: Type.Optional(RowId),
    order: Type.Optional(RowId),
  },
  { not: { required: ['proposal', 'order'] } },
);

/**
 * The form's first values: today and the listing as the price paid in its
 * currency ("Bought it" needs `manage`, which has `private`), or what an
 * agent's bought proposal said (#1384), its archive of the replaced
 * garment ticked only where the box is offered; or an order's day and price
 * (#25).
 */
function prefilled(
  { listedPrice, currency }: Pick<GarmentDetail, 'listedPrice' | 'currency'>,
  proposed: ProposedPurchase | undefined,
  archivable: boolean,
  today: IsoDate,
  ordered: ReviewItem | undefined,
): BoughtModel['values'] {
  if (ordered) {
    return {
      acquiredOn: ordered.orderedOn,
      ...orderPricePaid(ordered),
      archiveReplaced: false,
    };
  }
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
  // another phone, a stale link), or a piece found already, sends the person to its page. From an
  // agent's bought proposal (`?proposal=`, #1384) it is that proposal's
  // confirm step: the proposal must name this item and still wait (one
  // decided goes back to it, as does an item no longer on the wishlist,
  // which the proposal's page says), and what it proposed is prefilled.
  app.get(
    '/wardrobe/:id/bought',
    { schema: { params: GarmentParams, querystring: BoughtQuery } },
    async (request, reply) => {
      const { proposal, order } = request.query;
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
      if (garment.status !== 'wishlist' || garment.found) {
        return reply.redirect(
          proposal === undefined
            ? garmentUrl(garment.id, viewOwner)
            : proposalUrl(proposal),
          302,
        );
      }
      let ordered: ReviewItem | undefined;
      if (order !== undefined) {
        ordered = await usableOrderItem(db, order, authorized.access);
        if (!ordered) return reply.redirect(ORDERS_PATH, 302);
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
          ordered,
        ),
        archivable: replaced,
        proposal,
        order,
      });
    },
  );

  // Into the closet (buyWishlistItem: buyGarment's buy and, when asked, the
  // replaced garment's archive, then an agent pick's need settled, in one
  // transaction), then its page with a toast. A grantee asking for the
  // archive is a 403 before anything is written; an item already bought is
  // a 409. With `proposal` (#1384) the purchase confirms the agent's bought
  // proposal instead (Housekeeping's buy, which judges the proposal and
  // runs the same writes under its lock: the owner's alone, anyone else's
  // the proposal's 404), landing on the garment, or a repeat back on the
  // proposal. Either way a bad day or price draws this form again with
  // its messages and the values posted.
  app.post(
    '/wardrobe/:id/bought',
    {
      schema: {
        params: GarmentParams,
        querystring: BoughtQuery,
        body: BoughtBody,
      },
    },
    async (request, reply) => {
      const { proposal, order } = request.query;
      const { id } = request.params;
      const archiveReplaced = request.body.archiveReplaced === '1';
      const read = readPurchase(request.body);
      if (proposal !== undefined && read.ok) {
        const confirmed = await transitionProposal(options, actorOf(request), {
          kind: 'buy',
          id: proposal,
          garmentId: id,
          purchase: { ...read.purchase, archiveReplaced },
          today: todayIn(config.timeZone, new Date()),
        });
        return reply.redirect(
          confirmed.bought === undefined
            ? proposalUrl(confirmed.id)
            : garmentUrl(confirmed.bought, undefined, '', { bought: 1 }),
          303,
        );
      }
      // Asked before the purchase is used: its refused form is drawn in the
      // wardrobe. buyWishlistItem's own check is free.
      const authorized = await authorize(
        request,
        purchaseNeed(archiveReplaced),
      );
      const { access, viewOwner } = authorized;
      const fromOrder = boughtFromOrder(order, access);
      if (!read.ok) {
        // Only a refusal reads the garment: its form is drawn again. A
        // purchase goes straight to buyWishlistItem, whose status change is
        // the lookup (an id outside the wardrobe is its 'not-found').
        const garment = await garmentIn(db, access, id);
        logger.warn(
          {
            garmentId: garment.id,
            proposalId: proposal,
            fields: Object.keys(read.errors),
          },
          'Bought it refused',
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
            proposal,
            order,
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
        fromOrder,
      );
      return reply.redirect(garmentUrl(id, viewOwner, '', { bought: 1 }), 303);
    },
  );

  done();
};
