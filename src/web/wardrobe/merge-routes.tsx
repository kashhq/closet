import type { FastifyPluginCallbackTypebox } from '@fastify/type-provider-typebox';
import { Type } from '@sinclair/typebox';
import { PHOTO_CHOICES } from '../../wardrobe/merge';
import { literals } from '../api/resource';
import { reviewablePair } from '../housekeeping/proposal-actions';
import { proposalUrl } from '../housekeeping/urls';
import type { WebOptions } from '../plugin';
import { renderPage } from '../render';
import { GarmentParams, OwnerQuery, RowId } from '../schemas';
import { actorOf } from '../sharing/access';
import { viewContext } from '../view-context';
import { garmentAddress } from './garment-access';
import { mergeGarments, mergePair, mergeSource } from './garment-actions';
import { mergeCandidates, mergeReach } from './merge';
import { MergeConfirmPage, MergePickPage } from './merge-page';
import { garmentUrl } from './urls';
import type { WardrobeDeps } from './writes';

/**
 * `?into=`: the confirm step for the garment picked (absent: the picker);
 * with `proposal` and `item`, the step of an agent's merge proposal's pair
 * (#1384), which must be that pair.
 */
const MergeQuery = Type.Object({
  ...OwnerQuery.properties,
  into: Type.Optional(RowId),
  proposal: Type.Optional(RowId),
  item: Type.Optional(Type.Integer({ minimum: 0, maximum: 32_767 })),
});

/**
 * The merge's body: the garment kept, and whose photo it shows when both
 * have one (absent: the kept garment's, as the confirm step checks it).
 */
export const MergeBody = Type.Object({
  into: RowId,
  photo: Type.Optional(literals(PHOTO_CHOICES)),
});

/**
 * Merging a duplicate garment into another (#1439; merge.ts, the rule in
 * src/wardrobe/merge.ts): the picker and the confirm step, then the post.
 * All three are the owner's (`'own'`: a grantee is refused before any
 * garment is read, a 403 through `?ownerId=`, else a 404).
 */
export const mergeRoutes: FastifyPluginCallbackTypebox<WebOptions> = (
  app,
  options,
  done,
) => {
  const { db, logger } = options;
  const deps: WardrobeDeps = {
    db,
    photos: options.photos,
    logger,
    cutouts: options.cutouts,
  };

  app.get(
    '/wardrobe/:id/merge',
    { schema: { params: GarmentParams, querystring: MergeQuery } },
    async (request, reply) => {
      const actor = actorOf(request);
      const address = garmentAddress(request);
      const { into } = request.query;
      if (into === undefined) {
        const { access, garment } = await mergeSource(db, actor, address);
        const candidates = await mergeCandidates(db, access.ownerId, garment);
        return renderPage(
          reply,
          <MergePickPage
            ctx={viewContext(reply)}
            drop={garment}
            candidates={candidates}
          />,
        );
      }
      const { proposal, item } = request.query;
      const review =
        proposal === undefined || item === undefined
          ? undefined
          : { proposal, item };
      if (review) {
        // The pair as the proposal names it; one decided already (merged
        // on another tap) goes back to the proposal.
        const found = await reviewablePair(db, actor, {
          id: review.proposal,
          position: review.item,
          garmentId: address.id,
          intoId: into,
        });
        if (!found) return reply.redirect(proposalUrl(review.proposal), 303);
      }
      const { garment, keep } = await mergePair(db, actor, address, into);
      return renderPage(
        reply,
        <MergeConfirmPage
          ctx={viewContext(reply)}
          drop={garment}
          keep={keep}
          reach={await mergeReach(db, garment.id)}
          review={review}
        />,
      );
    },
  );

  // A native post (the confirm step's PostForm): 303 to the kept garment,
  // whose page says so once (`?merged=1`). Refusals are the error page.
  app.post(
    '/wardrobe/:id/merge',
    {
      schema: {
        params: GarmentParams,
        querystring: OwnerQuery,
        body: MergeBody,
      },
    },
    async (request, reply) => {
      const { into, photo = 'keep' } = request.body;
      const { viewOwner } = await mergeGarments(
        deps,
        actorOf(request),
        garmentAddress(request),
        { into, photo },
      );
      return reply.redirect(
        garmentUrl(into, viewOwner, '', { merged: 1 }),
        303,
      );
    },
  );

  done();
};
