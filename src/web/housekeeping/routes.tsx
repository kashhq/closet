import type { FastifyPluginCallbackTypebox } from '@fastify/type-provider-typebox';
import { Type } from '@sinclair/typebox';
import {
  ARCHIVE_PROPOSAL_MAX,
  PROPOSAL_TEXT_SENT_MAX,
} from '../../wardrobe/housekeeping';
import { todayIn } from '../../calendar-date';
import { PHOTO_CHOICES } from '../../wardrobe/merge';
import { HttpError } from '../errors';
import { literals } from '../api/resource';
import type { WebOptions } from '../plugin';
import { renderPage } from '../render';
import { lenientRowId, RowId } from '../schemas';
import { actorOf } from '../sharing/access';
import { todayAfterProposal } from '../today/urls';
import { viewContext } from '../view-context';
import { garmentUrl } from '../wardrobe/urls';
import { BoughtBody, readPurchase } from '../wishlist/purchase-input';
import {
  listProposals,
  mergeProposedPair,
  PROPOSALS_PAGE_SIZE,
  requireProposal,
  transitionProposal,
} from './proposal-actions';
import { PairParams } from './proposal-resource';
import { ProposalPage, ProposalsPage } from './proposal-page';
import { HOUSEKEEPING_PATH, proposalUrl } from './urls';

/**
 * The agent's housekeeping proposals' pages (#1384), each one
 * proposal-actions.ts call, the API's twins (api-routes.ts). The owner's
 * alone: no `?ownerId=`, anyone else's id the unknown id's 404.
 *
 * - Confirm and Dismiss are native posts, never queued (they act on a
 *   proposal the page may hold stale); each lands on Today with its toast,
 *   or a repeat (a double tap's second post) back on the proposal.
 *   Stored data, so a malformed one is a 400; no box ticked is the
 *   action's 400 (dismiss says no to all of them).
 * - A merge's pair is reviewed on the merge's own confirm step
 *   (GET /wardrobe/:id/merge with `proposal` and `item`), which posts here
 *   (`/merges/:item`) and comes back to the proposal, as a repeat does.
 * - A bought proposal is confirmed on "Bought it"'s own form
 *   (GET /wardrobe/:id/bought with `proposal`), prefilled with what the
 *   agent proposed, which posts here (`/bought`) and lands on the garment
 *   with "Bought it"'s toast. A bad day or price is the 400 page: the form
 *   is the wishlist's, which this feature does not draw.
 * - The list's `?before=` is URL state: malformed is the first page.
 */

const ProposalParams = Type.Object({ id: RowId });

// Absent when the garments had no two photos to choose between (the kept
// one's photo stays), so the body may be empty.
const PairBody = Type.Union([
  Type.Object({ photo: Type.Optional(literals(PHOTO_CHOICES)) }),
  Type.Null(),
]);

// A form posts one ticked box as a string and several as an array; the
// page coerces both to integers.
const ConfirmBody = Type.Union([
  Type.Object({
    garmentIds: Type.Optional(
      Type.Array(RowId, { maxItems: ARCHIVE_PROPOSAL_MAX }),
    ),
  }),
  Type.Null(),
]);

const DismissBody = Type.Union([
  Type.Object({
    reason: Type.Optional(Type.String({ maxLength: PROPOSAL_TEXT_SENT_MAX })),
  }),
  Type.Null(),
]);

const ListQuery = Type.Object({ before: Type.Optional(Type.String()) });

export const housekeepingRoutes: FastifyPluginCallbackTypebox<WebOptions> = (
  app,
  { db, config, logger, photos, cutouts },
  done,
) => {
  const deps = { db, logger };

  app.get(
    HOUSEKEEPING_PATH,
    { schema: { querystring: ListQuery } },
    async (request, reply) => {
      const { rows, more } = await listProposals(deps, actorOf(request), {
        before: lenientRowId(request.query.before),
        limit: PROPOSALS_PAGE_SIZE,
      });
      return renderPage(
        reply,
        <ProposalsPage
          ctx={viewContext(reply)}
          rows={rows}
          before={more ? rows.at(-1)?.id : undefined}
          timeZone={config.timeZone}
          now={new Date()}
        />,
      );
    },
  );

  app.get(
    `${HOUSEKEEPING_PATH}/:id`,
    { schema: { params: ProposalParams } },
    async (request, reply) => {
      const row = await requireProposal(
        deps,
        actorOf(request),
        request.params.id,
      );
      return renderPage(
        reply,
        <ProposalPage
          ctx={viewContext(reply)}
          row={row}
          timeZone={config.timeZone}
          now={new Date()}
        />,
      );
    },
  );

  app.post(
    `${HOUSEKEEPING_PATH}/:id/confirm`,
    { schema: { params: ProposalParams, body: ConfirmBody } },
    async (request, reply) => {
      const confirmed = await transitionProposal(deps, actorOf(request), {
        kind: 'confirm',
        id: request.params.id,
        garmentIds: request.body?.garmentIds ?? [],
      });
      return reply.redirect(
        confirmed.changed
          ? todayAfterProposal({ archived: confirmed.archived ?? 0 })
          : proposalUrl(confirmed.id),
        303,
      );
    },
  );

  app.post(
    `${HOUSEKEEPING_PATH}/:id/dismiss`,
    { schema: { params: ProposalParams, body: DismissBody } },
    async (request, reply) => {
      const dismissed = await transitionProposal(deps, actorOf(request), {
        kind: 'dismiss',
        id: request.params.id,
        reason: request.body?.reason ?? null,
      });
      return reply.redirect(
        dismissed.changed
          ? todayAfterProposal('dismissed')
          : proposalUrl(dismissed.id),
        303,
      );
    },
  );

  app.post(
    `${HOUSEKEEPING_PATH}/:id/bought`,
    { schema: { params: ProposalParams, body: BoughtBody } },
    async (request, reply) => {
      const read = readPurchase(request.body);
      if (!read.ok) {
        const { acquiredOn = [], pricePaid = [] } = read.errors;
        const [message] = [...acquiredOn, ...pricePaid];
        throw new HttpError(400, message, {
          logDetail: `bought proposal ${request.params.id}: ${Object.keys(read.errors).join(', ')}`,
        });
      }
      const confirmed = await transitionProposal(deps, actorOf(request), {
        kind: 'buy',
        id: request.params.id,
        purchase: {
          ...read.purchase,
          archiveReplaced: request.body.archiveReplaced === '1',
        },
        today: todayIn(config.timeZone, new Date()),
      });
      return reply.redirect(
        confirmed.bought === undefined
          ? proposalUrl(confirmed.id)
          : garmentUrl(confirmed.bought, undefined, '', { bought: 1 }),
        303,
      );
    },
  );

  app.post(
    `${HOUSEKEEPING_PATH}/:id/merges/:item`,
    { schema: { params: PairParams, body: PairBody } },
    async (request, reply) => {
      const { id, item } = request.params;
      await mergeProposedPair(
        { db, logger, photos, cutouts },
        actorOf(request),
        {
          id,
          position: item,
          photo: request.body?.photo ?? 'keep',
        },
      );
      return reply.redirect(proposalUrl(id), 303);
    },
  );

  done();
};
