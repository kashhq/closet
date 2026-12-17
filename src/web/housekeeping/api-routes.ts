import type { FastifyPluginCallbackTypebox } from '@fastify/type-provider-typebox';
import { Type } from '@sinclair/typebox';
import { REPROPOSE_BLOCK_DAYS } from '../../wardrobe/housekeeping';
import { apiResponses } from '../api/contract';
import type { ApiOptions } from '../api/plugin';
import { idCursor, ListCursor, ListLimit, readIdCursor } from '../api/resource';
import { RowId } from '../schemas';
import { actorOf } from '../sharing/access';
import {
  listProposals,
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
  { db, logger },
  done,
) => {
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

  done();
};
