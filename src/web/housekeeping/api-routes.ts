import type { FastifyPluginCallbackTypebox } from '@fastify/type-provider-typebox';
import { Type } from '@sinclair/typebox';
import { REPROPOSE_BLOCK_DAYS } from '../../wardrobe/housekeeping';
import type { WardrobeDeps } from '../wardrobe/writes';
import { apiResponses } from '../api/contract';
import type { ApiOptions } from '../api/plugin';
import { idCursor, ListCursor, ListLimit, readIdCursor } from '../api/resource';
import { RowId } from '../schemas';
import { actorOf } from '../sharing/access';
import {
  listProposals,
  mergeProposedPair,
  PROPOSALS_PAGE_SIZE,
  requireProposal,
  transitionProposal,
} from './proposal-actions';
import {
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
 * Housekeeping proposals on /api/v1 (#1384), each route one
 * proposal-actions.ts call: the owner's side, the pages' twins. Proposing
 * is the agent's alone (MCP's propose_housekeeping). A proposal is the
 * token's user's own: no `?ownerId=`, and anyone else's id is the 404 of
 * an unknown one.
 */
export const housekeepingApiRoutes: FastifyPluginCallbackTypebox<ApiOptions> = (
  app,
  { db, logger, photos, cutouts },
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
        summary: 'Archives the garments you kept ticked',
        description:
          'The garments named are archived (those of the proposal left out are kept), and the proposal is `confirmed`. Set-state: one confirmed already answers `changed: false`; a dismissed or expired one is a 409.',
        params: ProposalParams,
        body: ConfirmProposal,
        response: apiResponses({ 200: HousekeepingProposalOutcome }),
      },
    },
    async (request) =>
      transitionProposal({ db, logger }, actorOf(request), {
        kind: 'confirm',
        id: request.params.id,
        garmentIds: request.body.garmentIds,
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
