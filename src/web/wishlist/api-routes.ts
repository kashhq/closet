import type { FastifyPluginCallbackTypebox } from '@fastify/type-provider-typebox';
import { Type } from '@sinclair/typebox';
import type { FastifyRequest } from 'fastify';
import { SESSION_STATES } from '../../wardrobe/styling-sessions';
import { apiResponses } from '../api/contract';
import type { ApiOptions } from '../api/plugin';
import { refusedBody } from '../api/refused-body';
import { literals } from '../api/resource';
import { goesWithCloset } from '../gallery/ideas';
import { GarmentParams, RowId } from '../schemas';
import { actorOf, authorizeWardrobe } from '../sharing/access';
import { garmentAddress } from '../wardrobe/garment-access';
import { OwnerId } from '../wardrobe/garment-api-input';
import { readCurrency, readPrice } from '../wardrobe/garment-input';
import { HOUSEHOLD_CURRENCY } from '../../wardrobe/money';
import { readInbox } from './inbox';
import { buyWishlistItem } from './purchase';
import {
  decideSession,
  readWardrobeSessions,
  requireSession,
} from './session-actions';
import {
  SESSION_DECISIONS,
  SessionDecisionInput,
  SessionDecisionMade,
  StylingSessionDetail,
  StylingSessionsPage,
  toSessionDetailResource,
  toSessionsPage,
} from './session-resource';
import {
  makeDecision,
  markNeedsSeen,
  type OwnerDecision,
  requireNeed,
} from './suggestion-actions';
import {
  DecisionMade,
  GoesWith,
  NeedDecisionInput,
  NewNeedsSeen,
  PickDecisionInput,
  PurchaseInput,
  PurchaseRecorded,
  ReturnRecorded,
  toGoesWithResource,
  toNeedDetailResource,
  toNewNeedsSeen,
  toWishlistResource,
  Wishlist,
  WishlistNeedDetail,
} from './wishlist-resource';

const WishlistQuery = Type.Object({ ownerId: OwnerId });
const NeedParams = Type.Object({ id: RowId });
const NEED_PATH = '/wishlist/needs/:id';
const SessionParams = Type.Object({ id: RowId });
const SESSION_PATH = '/styling-sessions/:id';

/** The sessions' list: lenient as list_sessions (an unknown `before` ends it). */
const SessionsQuery = Type.Object({
  ownerId: OwnerId,
  state: Type.Optional(literals(SESSION_STATES)),
  before: Type.Optional(RowId),
});

/** A pick's decisions without a reason, as decide() names them. */
const PICK_DECISIONS = {
  choose: 'choose',
  undo: 'undo-pick',
  'look-again': 'look-again',
} as const;

/** A typed note, trimmed; null when blank (as the page's). */
function noteOf(note: string | undefined): string | null {
  return note?.trim() || null;
}

/**
 * The wishlist and the agent's inbox on /api/v1 (#194b; plan section 6),
 * registered by apiPlugin, each calling what its page twin calls
 * (operations.ts names the twin): readInbox and requireNeed for the tab and
 * a need's screen, makeDecision for every decision the owner makes,
 * buyWishlistItem for "Bought it", markNeedsSeen for "New from the agent",
 * goesWithCloset for a wishlist item's "Goes with my closet", and the
 * styling sessions' reads and decideSession (#1359). Each refuses itself. The wishlist is shared like the rest of the wardrobe
 * (src/web/wishlist/AGENTS.md): a VIEW share reads it and the agent's notes, a
 * MANAGE share buys, and every decision, the unlocks and goes-with are the
 * owner's alone. A new item is POST /garments with `destination`
 * `wishlist`; "Bought a different one" is POST /garments with
 * `boughtForNeedId`. The agent's own writes stay MCP's (agentOnly).
 */
export const wishlistApiRoutes: FastifyPluginCallbackTypebox<ApiOptions> = (
  app,
  options,
  done,
) => {
  const { db, logger } = options;

  app.get(
    '/wishlist',
    {
      schema: {
        operationId: 'getWishlist',
        tags: ['wishlist'],
        summary: 'The wishlist, as the agent’s inbox',
        description:
          "Ready to buy, the agent’s needs with their options, your own items, the needs the agent is still looking for, and what was set aside. A share reads it without the unlocks (they judge the owner's closet).",
        querystring: WishlistQuery,
        response: apiResponses({ 200: Wishlist }),
      },
    },
    async (request) => {
      const { access } = await authorizeWardrobe(
        db,
        actorOf(request),
        request.query.ownerId,
        'view',
        'wardrobe',
      );
      const inbox = await readInbox(db, {
        ownerId: access.ownerId,
        viewerId: actorOf(request).userId,
        role: access.role,
      });
      logger.debug(
        `Inbox of wardrobe ${access.ownerId} (API): ${inbox.groups.length} needs with options, ${inbox.counted} options counted in ${inbox.searchMs.toFixed(0)}ms`,
      );
      return toWishlistResource(inbox);
    },
  );

  app.post(
    '/wishlist/seen',
    {
      schema: {
        operationId: 'markWishlistSeen',
        tags: ['wishlist'],
        summary: '"New from the agent": what came in since you last looked',
        description:
          'Your own inbox: answers the open needs with options suggested since the last call (every one the first time), and marks them seen, so the next call answers only newer ones.',
        response: apiResponses({ 200: NewNeedsSeen }),
      },
    },
    async (request) => {
      const needs = await markNeedsSeen({ db, logger }, actorOf(request));
      return toNewNeedsSeen(needs);
    },
  );

  app.get(
    NEED_PATH,
    {
      schema: {
        operationId: 'getWishlistNeed',
        tags: ['wishlist'],
        summary: "A need's decision screen",
        description:
          'The need, its options (for the owner each judged against the closet: the outfits it unlocks and the best of them) and those set aside. A need outside the wardrobe is a 404.',
        params: NeedParams,
        querystring: WishlistQuery,
        response: apiResponses({ 200: WishlistNeedDetail }),
      },
    },
    async (request) => {
      const { access, detail } = await requireNeed(db, actorOf(request), {
        id: request.params.id,
        ownerId: request.query.ownerId,
      });
      logger.debug(
        `Need ${detail.need.id} of wardrobe ${access.ownerId} (API): ${detail.options.length} options judged in ${detail.searchMs.toFixed(0)}ms`,
      );
      return toNeedDetailResource(detail);
    },
  );

  /** makeDecision() for the owner, which logs its own outcome. */
  function decided(
    request: FastifyRequest,
    ownerId: number | undefined,
    decision: OwnerDecision,
  ) {
    return makeDecision({ db, logger }, actorOf(request), ownerId, decision);
  }

  app.post(
    '/garments/:id/decisions',
    {
      schema: {
        operationId: 'decideWishlistPick',
        tags: ['wishlist'],
        summary: 'Decides one of the agent’s options, or a piece you found',
        description:
          "This one (`choose`), Not for me (`dismiss`, with your reason) or its Undo; and `look-again` on a piece you were looking for and found, which takes it up again and moves no outfit. The owner's alone (a share is a 403). An option outside the wardrobe is a 404; a move its state does not take (a double tap, a stale screen) a 409.",
        params: GarmentParams,
        querystring: WishlistQuery,
        body: PickDecisionInput,
        response: apiResponses({ 200: DecisionMade }),
      },
    },
    async (request) => {
      const garmentId = request.params.id;
      const { body } = request;
      const decision: OwnerDecision =
        body.event === 'dismiss'
          ? {
              kind: 'dismiss-pick',
              garmentId,
              reason: body.reason,
              note: noteOf(body.note),
            }
          : { kind: PICK_DECISIONS[body.event], garmentId };
      const outcome = await decided(request, request.query.ownerId, decision);
      return {
        ...(outcome.groupId !== null && { needId: outcome.groupId }),
        setAside: outcome.dismissed,
        restored: outcome.restored,
      };
    },
  );

  app.post(
    `${NEED_PATH}/decisions`,
    {
      schema: {
        operationId: 'decideWishlistNeed',
        tags: ['wishlist'],
        summary: 'Sets a need aside, or undoes a decision on it',
        description:
          "Not this need right now (`dismiss`, with your reason), or `undo` (a need set aside, or a choice: its options back), the owner's alone. A need outside the wardrobe is a 404; a move its state does not take a 409.",
        params: NeedParams,
        querystring: WishlistQuery,
        body: NeedDecisionInput,
        response: apiResponses({ 200: DecisionMade }),
      },
    },
    async (request) => {
      const groupId = request.params.id;
      const { body } = request;
      const decision: OwnerDecision =
        body.event === 'dismiss'
          ? {
              kind: 'dismiss-group',
              groupId,
              reason: body.reason,
              note: noteOf(body.note),
            }
          : { kind: 'undo-group', groupId };
      const outcome = await decided(request, request.query.ownerId, decision);
      return {
        needId: groupId,
        setAside: outcome.dismissed,
        restored: outcome.restored,
      };
    },
  );

  app.post(
    '/garments/:id/purchases',
    {
      schema: {
        operationId: 'buyWishlistItem',
        tags: ['wishlist'],
        summary: '"Bought it": a wishlist item into the closet',
        description:
          "With the day and the price paid, and for one of the agent’s options its need settled. Your own wardrobe or a MANAGE share; `archiveReplaced` the owner's alone. A garment no longer on the wishlist (bought already: a retry) is a 409.",
        params: GarmentParams,
        querystring: WishlistQuery,
        body: PurchaseInput,
        response: apiResponses({ 200: PurchaseRecorded }),
      },
    },
    async (request) => {
      const { acquiredOn = null, archiveReplaced = false } = request.body;
      // The price as the page's form stores it ("49.9" is 49.90), in its
      // currency (none given: the household's).
      const read = readPrice(request.body.pricePaid ?? undefined);
      if ('error' in read) {
        throw refusedBody(
          { pricePaid: [read.error] },
          { pricePaid: '/pricePaid' },
        );
      }
      const currency = readCurrency(request.body.paidCurrency ?? '');
      if ('error' in currency) {
        throw refusedBody(
          { paidCurrency: [currency.error] },
          { paidCurrency: '/paidCurrency' },
        );
      }
      const pricePaid = read.price;
      const actor = actorOf(request);
      const outcome = await buyWishlistItem(
        options,
        actor,
        garmentAddress(request),
        {
          acquiredOn,
          pricePaid,
          paidCurrency:
            pricePaid === null
              ? null
              : (currency.currency ?? HOUSEHOLD_CURRENCY),
          archiveReplaced,
        },
      );
      const { archivedReplaced, capsuleJoined } = outcome;
      return {
        ...(archivedReplaced !== null && { archivedReplaced }),
        ...(capsuleJoined && { capsuleJoined }),
      };
    },
  );

  app.post(
    '/garments/:id/returns',
    {
      schema: {
        operationId: 'returnGarment',
        tags: ['wishlist'],
        summary:
          'Returned it: one of the agent’s options taken back after buying',
        description:
          "Archived and set aside as returned, its need open again: the owner's alone. A garment that is no bought option is a 409.",
        params: GarmentParams,
        querystring: WishlistQuery,
        response: apiResponses({ 200: ReturnRecorded }),
      },
    },
    async (request) => {
      const { id } = request.params;
      const outcome = await makeDecision(
        { db, logger },
        actorOf(request),
        request.query.ownerId,
        { kind: 'returned', garmentId: id },
      );
      return outcome.groupId === null ? {} : { needId: outcome.groupId };
    },
  );

  // Styling sessions (#1359, plan section 10): read by whoever reads the
  // wishlist, moved by the owner alone.
  app.get(
    '/styling-sessions',
    {
      schema: {
        operationId: 'listStylingSessions',
        tags: ['wishlist'],
        summary: 'Your agent’s styling sessions',
        description:
          'The sessions that hold something: open first, newest first, then past ones by when you decided them, newest first; `next` back as `before` for more (an id not of this wardrobe ends the list), `state` to filter. A share reads the owner’s.',
        querystring: SessionsQuery,
        response: apiResponses({ 200: StylingSessionsPage }),
      },
    },
    async (request) => {
      const { ownerId, state = null, before = null } = request.query;
      const { page } = await readWardrobeSessions(
        db,
        actorOf(request),
        ownerId,
        { state, before },
      );
      return toSessionsPage(page);
    },
  );

  app.get(
    SESSION_PATH,
    {
      schema: {
        operationId: 'getStylingSession',
        tags: ['wishlist'],
        summary: 'A styling session',
        description:
          'The session, every round it reported (newest first) and its needs in the Wishlist’s sections, for the owner each option with its unlocks. A session outside the wardrobe, or one holding nothing, is a 404.',
        params: SessionParams,
        querystring: WishlistQuery,
        response: apiResponses({ 200: StylingSessionDetail }),
      },
    },
    async (request) => {
      const view = await requireSession(db, actorOf(request), {
        id: request.params.id,
        ownerId: request.query.ownerId,
      });
      logger.debug(
        `Session ${request.params.id} of wardrobe ${view.access.ownerId} (API): ${view.inbox.counted} options counted in ${view.inbox.searchMs.toFixed(0)}ms`,
      );
      return toSessionDetailResource(view);
    },
  );

  app.post(
    `${SESSION_PATH}/decisions`,
    {
      schema: {
        operationId: 'decideStylingSession',
        tags: ['wishlist'],
        summary: 'Sets a styling session aside, finishes it, or undoes that',
        description:
          '`set_aside` while something of it waits on you: its open needs and waiting outfits set aside with it, at one instant ("not this batch": the agent may suggest them again elsewhere); `done` once nothing waits; `undo` a past session (a Set aside\'s items back, but a need whose name or option the agent has suggested again since: `kept`). The owner\'s alone (a share is a 403). A session outside the wardrobe is a 404; a move its state does not take, or Done while something waits and Set aside while nothing does, a 409.',
        params: SessionParams,
        querystring: WishlistQuery,
        body: SessionDecisionInput,
        response: apiResponses({ 200: SessionDecisionMade }),
      },
    },
    async (request) => {
      const outcome = await decideSession(
        { db, logger },
        actorOf(request),
        request.query.ownerId,
        request.params.id,
        SESSION_DECISIONS[request.body.event],
      );
      return {
        state: outcome.state,
        needs: outcome.needs,
        outfits: outcome.outfits,
        kept: outcome.kept,
      };
    },
  );

  app.get(
    '/garments/:id/goes-with',
    {
      schema: {
        operationId: 'getGoesWith',
        tags: ['wishlist'],
        summary: '"Goes with my closet": one of your wishlist items judged',
        description:
          "How many outfits it makes with your closet (dirty and away included), the best few, each role it is worn with and the garments near-identical to it. The owner's alone, as on the item's page: a share naming the owner is a 403; another's item, or a garment off the wishlist, a 404.",
        params: GarmentParams,
        querystring: WishlistQuery,
        response: apiResponses({ 200: GoesWith }),
      },
    },
    async (request) => {
      const actor = actorOf(request);
      // It judges the owner's closet: a share sees the item, never this.
      await authorizeWardrobe(
        db,
        actor,
        request.query.ownerId,
        'own',
        'wishlistItem',
      );
      const started = performance.now();
      const judged = await goesWithCloset(db, actor, request.params.id);
      logger.debug(
        `Goes with my closet for garment ${request.params.id} (API): ${judged.outfits}${judged.capped ? '+' : ''} outfits in ${(performance.now() - started).toFixed(0)}ms`,
      );
      return toGoesWithResource(judged);
    },
  );

  done();
};
