import type { FastifyPluginCallbackTypebox } from '@fastify/type-provider-typebox';
import { Type } from '@sinclair/typebox';
import type { FastifyReply } from 'fastify';
import type { SessionEvent } from '../../wardrobe/styling-sessions';
import { OWNER_DISMISS_REASONS } from '../../wardrobe/suggestions';
import { sessionUserId } from '../auth/require-session';
import type { WebOptions } from '../plugin';
import { announce } from '../announce';
import { t } from '../i18n';
import { navigateTo, renderFragment, renderPage } from '../render';
import {
  GarmentParams,
  lenientRowId,
  OwnerQuery,
  RowId,
  ToastFlag,
} from '../schemas';
import { safeReturnTo } from '../security/return-to';
import {
  actorOf,
  type WardrobeRequest,
  wardrobeGuard,
} from '../sharing/access';
import { viewContext } from '../view-context';
import {
  garmentUrl,
  needUrl,
  SESSIONS_PATH,
  sessionUrl,
  WISHLIST_PATH,
  withParams,
} from '../wardrobe/urls';
import { NeedPage } from './group-page';
import { readInbox } from './inbox';
import { INBOX_SEEN_PATH, InboxPage, NewFromAgent } from './inbox-page';
import { PastSessionsPage } from './past-sessions-page';
import { SessionPage } from './session-page';
import {
  DECISION_FLAG,
  type DecisionToast,
  decisionToastOf,
  SUBJECT_FLAG,
  undoKindOf,
} from './suggestion-parts';
import {
  makeDecision,
  markNeedsSeen,
  type OwnerDecision,
  requireNeed,
} from './suggestion-actions';
import {
  decideSession,
  readWardrobePastSessions,
  requireSession,
} from './session-actions';

/** A page a decision lands on: its toast's flags. */
const LandingQuery = Type.Object({
  ...OwnerQuery.properties,
  [DECISION_FLAG]: ToastFlag,
  [SUBJECT_FLAG]: ToastFlag,
});

/** The past sessions' `?before=`: a cursor, lenient (lenientRowId), as the requests list's. */
const PastQuery = Type.Object({
  ...OwnerQuery.properties,
  before: Type.Optional(Type.String({ maxLength: 12 })),
});

const NeedParams = Type.Object({ id: RowId });
const SessionParams = Type.Object({ id: RowId });

/**
 * A session move's `?decided=` (B2's toast, whose Undo posts the session's
 * /undo; plan section 6.3) and its route's last segment.
 */
const SESSION_MOVES = [
  { event: 'set-aside', toast: 'session-set-aside' },
  { event: 'done', toast: 'session-done' },
  { event: 'undo', toast: 'session-undo' },
] as const satisfies readonly { event: SessionEvent; toast: string }[];

const NeedQuery = Type.Object({
  ...OwnerQuery.properties,
  // The option centred first (a thumb tapped in the inbox): URL state, so
  // an id that is none of the options centres the first.
  option: Type.Optional(Type.Union([Type.Literal(''), RowId])),
  [DECISION_FLAG]: ToastFlag,
  [SUBJECT_FLAG]: ToastFlag,
});

/** Where a decision comes back to: the page it was made on (checked by safeReturnTo). */
const RETURN_TO = Type.Optional(Type.String({ maxLength: 2048 }));
const NOTE_MAX = 500;

const DecisionBody = Type.Union([
  Type.Object({ returnTo: RETURN_TO }),
  Type.Null(),
]);

/** "Not for me": one of the owner's reasons (a 400 without one), and an optional note. */
const DismissBody = Type.Object({
  returnTo: RETURN_TO,
  reason: Type.Union(
    OWNER_DISMISS_REASONS.map((reason) => Type.Literal(reason)),
  ),
  note: Type.Optional(Type.String({ maxLength: NOTE_MAX })),
});

/**
 * The id a decision's toast Undoes (`?subject=`, undoKindOf): the pick it
 * named, or the need it settled (`groupId`, decide's: a choice's too); null
 * for a toast without an Undo, or a lone suggestion's choice (no need).
 */
function undoSubject(
  toast: DecisionToast,
  decision: OwnerDecision,
  groupId: number | null,
): number | null {
  switch (undoKindOf(toast)) {
    case 'need':
      return groupId;
    case 'pick':
      return 'garmentId' in decision ? decision.garmentId : null;
    default:
      return null;
  }
}

/** A typed note, trimmed; null when blank. */
function noteOf(note: string | undefined): string | null {
  return note?.trim() || null;
}

/**
 * The agent inbox (#333; docs/plans/2026-10-05-muse-suggestions.md, section
 * 4 C and D): the Wishlist tab as the inbox, its next page of needs, the
 * "New from the agent" marker, a need's decision screen, and every decision
 * made on them. The pages are read by whoever reads the wishlist (a VIEW
 * grantee sees the agent's notes: owner decision, 2026-10-05); unlocks, best
 * outfits, the marker and every decision are the owner's alone. Each
 * decision is one call of makeDecision() (suggestion-actions.ts, which
 * refuses itself: a 404 not theirs, a 409 a stale page or a double tap,
 * #188) and answers 303 to the page it was made on with a toast. "Bought it" stays
 * GET|POST /wardrobe/:id/bought (wishlist/routes.tsx), whose buyWishlistItem settles
 * the need; "Bought a different one" is the closet form with
 * `?forNeed=` (src/web/wardrobe/destination.ts).
 */
export const inboxRoutes: FastifyPluginCallbackTypebox<WebOptions> = (
  app,
  options,
  done,
) => {
  const { db, logger, config } = options;

  const authorize = wardrobeGuard(db, 'wardrobe');

  /** A landing page's toast, from its `?decided=` and `?subject=`. */
  const toastOf = (query: { decided?: string; subject?: string }) =>
    decisionToastOf(query[DECISION_FLAG], query[SUBJECT_FLAG]);

  app.get(
    WISHLIST_PATH,
    { schema: { querystring: LandingQuery } },
    async (request, reply) => {
      const { access, viewOwner } = await authorize(request, 'view');
      const inbox = await readInbox(db, {
        ownerId: access.ownerId,
        viewerId: sessionUserId(request),
        role: access.role,
        switcher: true,
        bySession: true,
        // A card per session, no option on it: Unlocks is the need page's (#1397).
        unlocks: false,
      });
      logger.debug(
        `Inbox of wardrobe ${access.ownerId}: ${inbox.sessions.length} sessions, ${inbox.groups.length} needs with options, ${inbox.own.length} own items`,
      );
      return renderPage(
        reply,
        <InboxPage
          ctx={viewContext(reply)}
          model={{
            inbox,
            viewOwner,
            isOwner: access.isOwner,
            canEdit: access.canManage,
            toast: toastOf(request.query),
          }}
        />,
      );
    },
  );

  // The past sessions (#1359, plan section 6.4), a page at a time: read by
  // whoever reads the wishlist.
  app.get(
    SESSIONS_PATH,
    { schema: { querystring: PastQuery } },
    async (request, reply) => {
      const { viewOwner, sessions, next } = await readWardrobePastSessions(
        db,
        actorOf(request),
        request.query.ownerId,
        lenientRowId(request.query.before) ?? null,
      );
      return renderPage(
        reply,
        <PastSessionsPage
          ctx={viewContext(reply)}
          model={{
            sessions,
            next,
            viewOwner,
            timeZone: config.timeZone,
            now: new Date(),
          }}
        />,
      );
    },
  );

  // A styling session's page (#1359, plan section 6.2): read by whoever
  // reads the wishlist; its move, decisions and unlocks the owner's.
  app.get(
    `${SESSIONS_PATH}/:id`,
    { schema: { params: SessionParams, querystring: LandingQuery } },
    async (request, reply) => {
      const view = await requireSession(
        db,
        actorOf(request),
        { id: request.params.id, ownerId: request.query.ownerId },
        { unlocks: false, outfits: true, answers: true },
      );
      const { access, viewOwner } = view;
      logger.debug(
        `Session ${view.session.id} of wardrobe ${access.ownerId}: ${view.inbox.needs.length} needs, ${view.inbox.groups.length} to decide, ${view.outfits.length} agent outfits`,
      );
      return renderPage(
        reply,
        <SessionPage
          ctx={viewContext(reply)}
          model={{
            view,
            viewOwner,
            isOwner: access.isOwner,
            toast: toastOf(request.query),
            timeZone: config.timeZone,
            now: new Date(),
          }}
        />,
      );
    },
  );

  // "New from the agent", sent by the owner's inbox as it loads (hx-swap none):
  // the answer is the marker's slot, out of band. A write, so never cached
  // (doc section 9: the bare page stays the same before and after).
  app.post(INBOX_SEEN_PATH, async (request, reply) => {
    const needs = await markNeedsSeen({ db, logger }, actorOf(request));
    return renderFragment(reply, <NewFromAgent needs={needs} />);
  });

  app.get(
    `${WISHLIST_PATH}/needs/:id`,
    { schema: { params: NeedParams, querystring: NeedQuery } },
    async (request, reply) => {
      const { access, viewOwner, detail } = await requireNeed(
        db,
        actorOf(request),
        { id: request.params.id, ownerId: request.query.ownerId },
      );
      logger.debug(
        `Need ${detail.need.id} of wardrobe ${access.ownerId}: ${detail.options.length} options judged in ${detail.searchMs.toFixed(0)}ms`,
      );
      return renderPage(
        reply,
        <NeedPage
          ctx={viewContext(reply)}
          model={{
            detail,
            viewOwner,
            isOwner: access.isOwner,
            canEdit: access.canManage,
            option: request.query.option || undefined,
            toast: toastOf(request.query),
          }}
        />,
      );
    },
  );

  /**
   * makeDecision() for the owner, then 303 with its toast: to the page it
   * was made on when it sent `returnTo`, else, for a decision that `leadOn`s
   * (This one, Not for me, Not this need; #1393, plan section 4.2), to its
   * session's next need still waiting (the session's page once none is),
   * else to `fallback`. The need page sends no `returnTo` for these, so a
   * review walks the session one need after another. The 303 names what
   * the decision took (`?subject=`, undoKindOf: the pick, or its need) for
   * the toast's Undo. That Undo is an htmx post (public/js/toast.js),
   * answered with the page's own navigation and the toast said through the
   * status region, as a session's moves are.
   */
  async function decided(
    request: WardrobeRequest,
    reply: FastifyReply,
    decision: OwnerDecision,
    {
      returnTo,
      fallback,
      toast,
      leadOn = false,
    }: {
      returnTo: string | undefined;
      fallback: string;
      toast: DecisionToast;
      leadOn?: boolean;
    },
  ): Promise<FastifyReply> {
    const { next, groupId } = await makeDecision(
      { db, logger },
      actorOf(request),
      request.query.ownerId,
      decision,
      { leadOn: leadOn && returnTo === undefined },
    );
    const lead =
      next &&
      (next.needId === null
        ? sessionUrl(next.sessionId, undefined)
        : needUrl(next.needId, undefined));
    const back = safeReturnTo(returnTo, lead ?? fallback);
    if (request.headers['hx-request']) {
      announce(reply, t(`agent.toast.${toast}`));
      return navigateTo(reply, back);
    }
    const subject = undoSubject(toast, decision, groupId);
    return reply.redirect(
      withParams(back, {
        [DECISION_FLAG]: toast,
        ...(subject === null ? {} : { [SUBJECT_FLAG]: subject }),
      }),
      303,
    );
  }

  const pickRoute = {
    schema: {
      params: GarmentParams,
      querystring: OwnerQuery,
      body: DecisionBody,
    },
  };

  // This one: the need resolved by the pick, its other options set aside.
  app.post('/wardrobe/:id/choose', pickRoute, (request, reply) =>
    decided(
      request,
      reply,
      { kind: 'choose', garmentId: request.params.id },
      {
        returnTo: request.body?.returnTo,
        fallback: garmentUrl(request.params.id, undefined),
        toast: 'choose',
        leadOn: true,
      },
    ),
  );

  // Not for me on a pick, with the owner's reason and note.
  app.post(
    '/wardrobe/:id/dismiss',
    {
      schema: {
        params: GarmentParams,
        querystring: OwnerQuery,
        body: DismissBody,
      },
    },
    (request, reply) =>
      decided(
        request,
        reply,
        {
          kind: 'dismiss-pick',
          garmentId: request.params.id,
          reason: request.body.reason,
          note: noteOf(request.body.note),
        },
        {
          returnTo: request.body.returnTo,
          fallback: garmentUrl(request.params.id, undefined),
          toast: 'dismiss',
          leadOn: true,
        },
      ),
  );

  // Undo on a pick set aside: back among its need's options.
  app.post('/wardrobe/:id/undo', pickRoute, (request, reply) =>
    decided(
      request,
      reply,
      { kind: 'undo-pick', garmentId: request.params.id },
      {
        returnTo: request.body?.returnTo,
        fallback: garmentUrl(request.params.id, undefined),
        toast: 'undo',
      },
    ),
  );

  // A found piece looked for again (#1535): the wrong garment was picked, or deleted.
  app.post('/wardrobe/:id/look-again', pickRoute, (request, reply) =>
    decided(
      request,
      reply,
      { kind: 'look-again', garmentId: request.params.id },
      {
        returnTo: request.body?.returnTo,
        fallback: garmentUrl(request.params.id, undefined),
        toast: 'look-again',
      },
    ),
  );

  // Not this need right now: the need set aside, its picks with it.
  app.post(
    `${WISHLIST_PATH}/needs/:id/dismiss`,
    {
      schema: {
        params: NeedParams,
        querystring: OwnerQuery,
        body: DismissBody,
      },
    },
    (request, reply) =>
      decided(
        request,
        reply,
        {
          kind: 'dismiss-group',
          groupId: request.params.id,
          reason: request.body.reason,
          note: noteOf(request.body.note),
        },
        {
          returnTo: request.body.returnTo,
          fallback: needUrl(request.params.id, undefined),
          toast: 'dismiss-need',
          leadOn: true,
        },
      ),
  );

  // Undo on a need: one set aside, or a choice (its options back).
  app.post(
    `${WISHLIST_PATH}/needs/:id/undo`,
    {
      schema: {
        params: NeedParams,
        querystring: OwnerQuery,
        body: DecisionBody,
      },
    },
    (request, reply) =>
      decided(
        request,
        reply,
        { kind: 'undo-group', groupId: request.params.id },
        {
          returnTo: request.body?.returnTo,
          fallback: needUrl(request.params.id, undefined),
          toast: 'undo',
        },
      ),
  );

  // A styling session's Set aside, Done and Undo (#1359, plan section 6.3):
  // the owner's alone, one transitionSession each, answering 303 to the
  // page it was made on with `?decided=` and `subject=` for the toast. One
  // tap, no confirm: the toast's Undo is the safety. That Undo is an htmx
  // post (public/js/toast.js), answered with the page's own navigation
  // and the toast said through the status region.
  for (const { event, toast } of SESSION_MOVES) {
    app.post(
      `${WISHLIST_PATH}/sessions/:id/${event}`,
      {
        schema: {
          params: SessionParams,
          querystring: OwnerQuery,
          body: DecisionBody,
        },
      },
      async (request, reply) => {
        const { id } = request.params;
        await decideSession(
          { db, logger },
          actorOf(request),
          request.query.ownerId,
          id,
          event,
        );
        const back = safeReturnTo(request.body?.returnTo, WISHLIST_PATH);
        if (request.headers['hx-request']) {
          announce(reply, t(`agent.toast.${toast}`));
          return navigateTo(reply, back);
        }
        return reply.redirect(
          withParams(back, { [DECISION_FLAG]: toast, [SUBJECT_FLAG]: id }),
          303,
        );
      },
    );
  }

  // Returned it (the garment page's ⋯ menu, an htmx post like Archive): a
  // bought suggestion archived, set aside `returned`, its need open again.
  app.post(
    '/wardrobe/:id/returned',
    { schema: { params: GarmentParams, querystring: OwnerQuery } },
    async (request, reply) => {
      const { id } = request.params;
      await makeDecision(
        { db, logger },
        actorOf(request),
        request.query.ownerId,
        { kind: 'returned', garmentId: id },
      );
      return navigateTo(
        reply,
        garmentUrl(id, undefined, '', { [DECISION_FLAG]: 'returned' }),
      );
    },
  );

  // The wardrobe plans' addresses (#337): the inbox replaced plans, so an
  // old bookmark or notification lands there. 302, not 301: nothing should
  // cache these for good. Only GETs: an old form's post falls to the
  // not-found handler, or to a garment route's 400.
  for (const path of [
    '/wardrobe/plans',
    '/wardrobe/plans/*',
    '/wardrobe/shopping',
  ]) {
    app.get(path, async (_request, reply) =>
      reply.redirect(WISHLIST_PATH, 302),
    );
  }
  // A wishlist item's "For plan item…" page: back to the garment.
  app.get(
    '/wardrobe/:id/plan-items',
    { schema: { params: GarmentParams } },
    async (request, reply) =>
      reply.redirect(garmentUrl(request.params.id, undefined), 302),
  );

  done();
};
