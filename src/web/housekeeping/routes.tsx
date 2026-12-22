import type { FastifyPluginCallbackTypebox } from '@fastify/type-provider-typebox';
import type { FastifyReply } from 'fastify';
import { Type } from '@sinclair/typebox';
import {
  ARCHIVE_PROPOSAL_MAX,
  type HousekeepingAction,
  PROPOSAL_TEXT_SENT_MAX,
} from '../../wardrobe/housekeeping';
import { PROFILE_PROPOSAL_MAX } from '../../wardrobe/profile-lines';
import { t } from '../i18n';
import { PHOTO_CHOICES } from '../../wardrobe/merge';
import { literals } from '../api/resource';
import type { WebOptions } from '../plugin';
import { renderPage } from '../render';
import { lenientRowId, RowId } from '../schemas';
import { type Actor, actorOf } from '../sharing/access';
import { todayAfterProposal } from '../today/urls';
import { viewContext } from '../view-context';
import {
  listProposals,
  mergeProposedPair,
  PROPOSALS_PAGE_SIZE,
  requireProposalPage,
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
 *   Stored data, so a malformed one is a 400; no box ticked draws the
 *   proposal again (400) with its message (dismiss says no to all of
 *   them), as the action refuses it.
 * - A profile proposal's lines (#1492) post `lines`, their positions; an
 *   archive's garments `garmentIds`.
 * - A merge's pair is reviewed on the merge's own confirm step
 *   (GET /wardrobe/:id/merge with `proposal` and `item`), which posts here
 *   (`/merges/:item`) and comes back to the proposal, as a repeat does.
 * - A bought proposal is confirmed on "Bought it"'s own form and route
 *   (GET|POST /wardrobe/:id/bought with `proposal`, wishlist/routes.tsx),
 *   which owns the form's re-render and runs this feature's transition.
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
    lines: Type.Optional(
      Type.Array(Type.Integer({ minimum: 0, maximum: 32_767 }), {
        maxItems: PROFILE_PROPOSAL_MAX,
      }),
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

  /**
   * A proposal's page; with `refused`, a confirm's own 400 drawn on it
   * (nothing ticked: the boxes are drawn as posted, none).
   */
  async function proposalPage(
    actor: Actor,
    id: number,
    reply: FastifyReply,
    refused?: (action: HousekeepingAction) => string,
  ) {
    const { row, live } = await requireProposalPage(deps, actor, id);
    return renderPage(
      reply,
      <ProposalPage
        ctx={viewContext(reply)}
        row={row}
        live={live}
        timeZone={config.timeZone}
        now={new Date()}
        refused={refused && { message: refused(row.action) }}
      />,
      refused && { status: 400 },
    );
  }

  app.get(
    `${HOUSEKEEPING_PATH}/:id`,
    { schema: { params: ProposalParams } },
    (request, reply) =>
      proposalPage(actorOf(request), request.params.id, reply),
  );

  app.post(
    `${HOUSEKEEPING_PATH}/:id/confirm`,
    { schema: { params: ProposalParams, body: ConfirmBody } },
    async (request, reply) => {
      const garmentIds = request.body?.garmentIds ?? [];
      const lines = request.body?.lines ?? [];
      if (garmentIds.length === 0 && lines.length === 0) {
        return proposalPage(
          actorOf(request),
          request.params.id,
          reply,
          (action) =>
            t(
              action === 'profile'
                ? 'refusal.housekeeping.noneTickedLines'
                : 'refusal.housekeeping.noneTicked',
            ),
        );
      }
      const confirmed = await transitionProposal(deps, actorOf(request), {
        kind: 'confirm',
        id: request.params.id,
        garmentIds,
        lines,
      });
      if (!confirmed.changed) {
        return reply.redirect(proposalUrl(confirmed.id), 303);
      }
      return reply.redirect(
        todayAfterProposal(
          confirmed.applied === undefined
            ? { archived: confirmed.archived ?? 0 }
            : { profile: confirmed.applied },
        ),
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
