import type { FastifyPluginCallbackTypebox } from '@fastify/type-provider-typebox';
import { type Static, Type } from '@sinclair/typebox';
import { todayIn } from '../../calendar-date';
import { REPROPOSE_BLOCK_DAYS } from '../../wardrobe/housekeeping';
import { readCurrency, readPrice } from '../wardrobe/garment-input';
import type { WardrobeDeps } from '../wardrobe/writes';
import { apiResponses } from '../api/contract';
import type { ApiOptions } from '../api/plugin';
import { refusedBody } from '../api/refused-body';
import { idCursor, ListCursor, ListLimit, readIdCursor } from '../api/resource';
import { RowId } from '../schemas';
import { actorOf } from '../sharing/access';
import {
  listProposals,
  mergeProposedPair,
  PROPOSALS_PAGE_SIZE,
  requireProposal,
  type PurchaseConfirm,
  transitionProposal,
} from './proposal-actions';
import {
  BuyProposed,
  ConfirmProposal,
  DismissProposal,
  HousekeepingProposalList,
  HousekeepingProposalOutcome,
  HousekeepingProposalResource,
  MergeProposedPair,
  PairParams,
  toProposalResource,
} from './proposal-resource';

const ProposalParams = Type.Object({ id: RowId });

const ProposalListQuery = Type.Object({
  cursor: Type.Optional(ListCursor),
  limit: ListLimit(PROPOSALS_PAGE_SIZE),
});

const PROPOSALS_PATH = '/housekeeping-proposals';
const PROPOSAL_PATH = `${PROPOSALS_PATH}/:id`;

const TAGS = ['housekeeping proposals'];

/**
 * The purchase as the owner confirms it, as "Bought it"'s API reads its
 * own (wishlist/api-routes.ts): the price normalized ("49.9" is 49.90), a
 * currency it does not know the 400. Absent fields stay absent (the
 * proposal's); a currency counts only beside a price given.
 */
function purchaseConfirm(
  body: Static<typeof BuyProposed> & object,
): PurchaseConfirm {
  if (body.pricePaid === undefined) {
    return {
      acquiredOn: body.acquiredOn,
      archiveReplaced: body.archiveReplaced,
    };
  }
  const price = readPrice(body.pricePaid ?? undefined);
  if ('error' in price) {
    throw refusedBody(
      { pricePaid: [price.error] },
      { pricePaid: '/pricePaid' },
    );
  }
  const currency = readCurrency(body.paidCurrency ?? '');
  if ('error' in currency) {
    throw refusedBody(
      { paidCurrency: [currency.error] },
      { paidCurrency: '/paidCurrency' },
    );
  }
  return {
    acquiredOn: body.acquiredOn,
    pricePaid: price.price,
    paidCurrency: currency.currency,
    archiveReplaced: body.archiveReplaced,
  };
}

/**
 * Housekeeping proposals on /api/v1 (#1384), each route one
 * proposal-actions.ts call: the owner's side, the pages' twins. Proposing
 * is the agent's alone (MCP's propose_housekeeping). A proposal is the
 * token's user's own: no `?ownerId=`, and anyone else's id is the 404 of
 * an unknown one.
 */
export const housekeepingApiRoutes: FastifyPluginCallbackTypebox<ApiOptions> = (
  app,
  { db, logger, photos, cutouts, config },
  done,
) => {
  const wardrobeDeps: WardrobeDeps = { db, logger, photos, cutouts };

  app.get(
    PROPOSALS_PATH,
    {
      schema: {
        operationId: 'listHousekeepingProposals',
        tags: TAGS,
        summary: "Your agent's housekeeping proposals, newest first",
        description:
          'Every proposal, whatever its status: pending, expired, confirmed or dismissed.',
        querystring: ProposalListQuery,
        response: apiResponses({ 200: HousekeepingProposalList }),
      },
    },
    async (request) => {
      const { cursor, limit = PROPOSALS_PAGE_SIZE } = request.query;
      const { rows, more } = await listProposals({ db }, actorOf(request), {
        before: cursor === undefined ? undefined : readIdCursor(cursor),
        limit,
      });
      const last = rows.at(-1);
      return {
        data: rows.map(toProposalResource),
        pagination: {
          ...(more && last && { nextCursor: idCursor(last.id) }),
          limit,
        },
      };
    },
  );

  app.get(
    PROPOSAL_PATH,
    {
      schema: {
        operationId: 'getHousekeepingProposal',
        tags: TAGS,
        summary: "One of your agent's housekeeping proposals",
        params: ProposalParams,
        response: apiResponses({ 200: HousekeepingProposalResource }),
      },
    },
    async (request) =>
      toProposalResource(
        await requireProposal({ db }, actorOf(request), request.params.id),
      ),
  );

  app.post(
    `${PROPOSAL_PATH}/confirm`,
    {
      schema: {
        operationId: 'confirmHousekeepingProposal',
        tags: TAGS,
        summary:
          'Archives the garments, or writes the profile changes, you kept ticked',
        description:
          'An archive takes `garmentIds`: the garments named are archived (those of the proposal left out are kept). A profile proposal takes `lines`: each line named is written to your style profile or brand sizes as the Style and Sizes pages write them (those left out are kept as they are; one so already is `already_set`), and none named is a 400. Either way the proposal is `confirmed`. Set-state: one confirmed already answers `changed: false`; a dismissed or expired one is a 409.',
        params: ProposalParams,
        body: ConfirmProposal,
        response: apiResponses({ 200: HousekeepingProposalOutcome }),
      },
    },
    async (request) =>
      transitionProposal({ db, logger }, actorOf(request), {
        kind: 'confirm',
        id: request.params.id,
        garmentIds: 'garmentIds' in request.body ? request.body.garmentIds : [],
        lines: 'lines' in request.body ? request.body.lines : [],
      }),
  );

  app.post(
    `${PROPOSAL_PATH}/dismiss`,
    {
      schema: {
        operationId: 'dismissHousekeepingProposal',
        tags: TAGS,
        summary: 'Sets the proposal aside, archiving nothing',
        description: `With an optional reason your agent reads. Its garments may not be proposed again for ${REPROPOSE_BLOCK_DAYS} days. Set-state: one dismissed already answers \`changed: false\`; a confirmed or expired one is a 409.`,
        params: ProposalParams,
        body: DismissProposal,
        response: apiResponses({ 200: HousekeepingProposalOutcome }),
      },
    },
    async (request) =>
      transitionProposal({ db, logger }, actorOf(request), {
        kind: 'dismiss',
        id: request.params.id,
        reason: request.body?.reason ?? null,
      }),
  );

  app.post(
    `${PROPOSAL_PATH}/bought`,
    {
      schema: {
        operationId: 'buyHousekeepingProposal',
        tags: TAGS,
        summary: 'Records the purchase a bought proposal names',
        description:
          'The wishlist item moves to the closet as POST /garments/{id}/purchases moves it, with the purchase your agent proposed, each field you give replacing its own; the proposal is `confirmed`. An item no longer on the wishlist (bought already) is a 409, and the proposal is confirmed with that item `not_on_wishlist`; one deleted since is a 404. Set-state: one confirmed already answers `changed: false`; a dismissed or expired one is a 409, as is one that is not a bought.',
        params: ProposalParams,
        body: BuyProposed,
        response: apiResponses({ 200: HousekeepingProposalOutcome }),
      },
    },
    async (request) =>
      transitionProposal({ db, logger }, actorOf(request), {
        kind: 'buy',
        id: request.params.id,
        purchase: purchaseConfirm(request.body ?? {}),
        today: todayIn(config.timeZone, new Date()),
      }),
  );

  app.post(
    `${PROPOSAL_PATH}/merges/:item`,
    {
      schema: {
        operationId: 'mergeHousekeepingPair',
        tags: TAGS,
        summary: 'Merges one pair of a merge proposal',
        description:
          "`item` is the pair's `position` in `items`. Its duplicate (`garmentId`) is merged into the garment kept (`intoGarmentId`) as POST /garments/{id}/merge merges it, and the proposal is `confirmed` once no pair waits. Two categories, notes too long to join or a wishlist item is the merge's 409, and that pair is recorded refused. A pair merged or refused already answers `changed: false`; one whose garment was deleted is a 404; a dismissed or expired proposal a 409, as is one that is not a merge.",
        params: PairParams,
        body: MergeProposedPair,
        response: apiResponses({ 200: HousekeepingProposalOutcome }),
      },
    },
    async (request) => {
      const { id, item } = request.params;
      return mergeProposedPair(wardrobeDeps, actorOf(request), {
        id,
        position: item,
        photo: request.body?.photo ?? 'keep',
      });
    },
  );

  done();
};
