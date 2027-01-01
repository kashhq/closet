import type { FastifyPluginCallbackTypebox } from '@fastify/type-provider-typebox';
import { Type } from '@sinclair/typebox';
import { type FastifyReply, type FastifyRequest } from 'fastify';
import { parseIsoDate, todayIn } from '../../calendar-date';
import { AWAY_REASONS } from '../../wardrobe/availability';
import { sessionUserId } from '../auth/require-session';
import { announce, type StatusUndo } from '../announce';
import { AutosaveSaved } from '../autosave';
import { t } from '../i18n';
import type { WebOptions } from '../plugin';
import { navigateTo, renderFragment, renderPage } from '../render';
import {
  answerReplay,
  dayAheadRefusal,
  isReplay,
  postedInstant,
  replayNote,
  requestedDay,
} from '../offline-writes';
import {
  GarmentParams,
  IsoDateSchema,
  OwnerQuery,
  RowId,
  TapInstantSchema,
  ToastFlag,
} from '../schemas';
import { safeReturnTo } from '../security/return-to';
import { actorOf, sharedWardrobesOf, wardrobeGuard } from '../sharing/access';
import { viewContext } from '../view-context';
import {
  garmentAddress,
  garmentNotFound,
  garmentWardrobe,
} from '../wardrobe/garment-access';
import { garmentNotOwnedYet } from '../wardrobe/garment-actions';
import {
  garmentUrl,
  LAUNDRY_PATH,
  LAUNDRY_RESTORE_PATH,
  laundryUrl,
} from '../wardrobe/urls';
import { CARE_NOTE_MAX } from '../wardrobe/garment-input';
import { LaundryPage } from './laundry-page';
import { laundryList, wearStatusOf, wornDaysOf } from './queries';
import {
  DAYS_DONE,
  DAYS_PER_PAGE,
  type DaysDone,
  DaysWornPage,
} from './days-worn-page';
import { daysWornUrl } from './urls';
import {
  putGarmentAway,
  undoWashes,
  washGarment,
  washGarments,
  WearClientIdRefusal,
  wearGarment,
  type WearWrite,
} from './wear-actions';
import { holdWashUndo, washUndoAction, type WashUndoStore } from './wash-undo';
import { WearStatus, type WearTap } from './wear-section';

// `day` is a queued tap's own day (#178), else today: requestedDay
// refuses one outside the replay window (409).
const WoreTodayBody = Type.Object({
  worn: Type.Union([Type.Literal('1'), Type.Literal('0')]),
  day: Type.Optional(IsoDateSchema),
  // The tap's instant (#676), for a same-day wash's order: postedInstant.
  at: Type.Optional(TapInstantSchema),
  // A queued wear's id (the outbox record's), stored on the wear it
  // creates (setWoreToday): a replay of a wear deleted since is a 410,
  // the id on another wear a 409. Ignored with worn=0.
  clientId: Type.Optional(Type.String({ format: 'uuid' })),
});

const WashedBody = Type.Union([
  Type.Object({
    day: Type.Optional(IsoDateSchema),
    at: Type.Optional(TapInstantSchema),
  }),
  Type.Null(),
]);

const AwayBody = Type.Object({
  // '' is back in the closet.
  away: Type.Union([
    Type.Literal(''),
    ...AWAY_REASONS.map((reason) => Type.Literal(reason)),
  ]),
  awayNote: Type.Optional(Type.String({ maxLength: CARE_NOTE_MAX })),
});

const DaysQuery = Type.Object({
  ...OwnerQuery.properties,
  // URL state, so a malformed value falls back: the first page, no toast.
  before: Type.Optional(Type.String()),
  done: Type.Optional(Type.String()),
});

const DayBody = Type.Object({
  // Any past day, so not year 0, which `format` passes and Postgres refuses.
  day: Type.String({ format: 'date', pattern: '^(?!0000)' }),
  worn: Type.Union([Type.Literal('1'), Type.Literal('0')]),
});

const LaundryBody = Type.Union([
  Type.Object({ ids: Type.Optional(Type.Array(RowId, { maxItems: 2000 })) }),
  Type.Null(),
]);

const LaundryQuery = Type.Object({
  ...OwnerQuery.properties,
  // One-shot flag from POST /laundry's redirect (the toast).
  washed: Type.Optional(Type.Integer({ minimum: 0 })),
  // The token for that wash's Undo, one-shot like `washed`.
  undo: ToastFlag,
});

const UndoWashBody = Type.Object({
  token: Type.String({ maxLength: 64 }),
  returnTo: Type.Optional(Type.String()),
});

/**
 * Wears, washes and away (docs/plans/2026-09-26-wardrobe-features.md,
 * section 1): the garment page's Wore today, Washed and "where is it",
 * Days worn (/wardrobe/:id/wears, the owner's alone) and /laundry. Wore today, Washed and the laundry are `launder` (#680): the
 * owner's and a MANAGE partner's, through `?ownerId=`; away is the owner's
 * alone. A grantee without what a route needs is refused (403 with
 * `?ownerId=`, where they can see the wardrobe; 404 without, where the
 * garment is not in their wardrobe), each by its domain function
 * (wear-actions.ts). The calendar's worn pill is POST /calendar/:id/worn
 * (setEntryWorn, the same query layer), the owner's like the calendar.
 */
export const wearRoutes: FastifyPluginCallbackTypebox<
  WebOptions & { washUndo: WashUndoStore }
> = (app, { db, config, logger, washUndo }, done) => {
  const deps = { db, logger };
  const today = () => todayIn(config.timeZone, new Date());
  const authorize = wardrobeGuard(db, 'wardrobe');

  /**
   * A replay's 204 (src/web/offline-writes.ts); the wear status again to
   * htmx, with what the tap did said in the status region (#679); the
   * garment page to a plain post. `after` is the tap's control, which the
   * answer keeps focused (WearStatus).
   */
  async function answer(
    request: FastifyRequest,
    reply: FastifyReply,
    id: number,
    write: WearWrite,
    result: {
      message: string;
      after: WearTap;
      /** Asked only of an htmx tap: nothing else shows a toast. */
      undo?: () => StatusUndo | undefined;
    },
  ): Promise<FastifyReply> {
    const { access, viewOwner } = write.wardrobe;
    if (isReplay(request)) return answerReplay(reply, write.changed);
    if (!request.headers['hx-request']) {
      return reply.redirect(garmentUrl(id, viewOwner), 303);
    }
    const day = today();
    const status = await wearStatusOf(db, id, access, day);
    if (!status) throw garmentNotFound();
    announce(reply, result.message, result.undo?.());
    return renderFragment(
      reply,
      <WearStatus
        garment={status.garment}
        panel={{
          laundry: status.laundry,
          record: status.record,
          viewOwner,
          answeredOn: day,
        }}
        after={result.after}
      />,
    );
  }

  // Wore today (worn=1) and its undo the same day (worn=0). Queueable
  // (#178): last write wins, so a replayed undo after a wear unwears.
  app.post(
    '/wardrobe/:id/wear',
    {
      config: { queueable: 'wear' },
      schema: {
        params: GarmentParams,
        querystring: OwnerQuery,
        body: WoreTodayBody,
      },
    },
    async (request, reply) => {
      const { id } = request.params;
      const worn = request.body.worn === '1';
      const day = requestedDay(reply, request.body.day, today());
      const { clientId } = request.body;
      const write = await wearGarment(
        deps,
        actorOf(request),
        garmentAddress(request),
        {
          day,
          worn,
          wornAt: postedInstant(request, request.body.at, day, config.timeZone),
          clientId: worn ? clientId : undefined,
        },
      ).catch((error: unknown) => {
        if (error instanceof WearClientIdRefusal) {
          logger.info(
            `Garment ${id} wear on ${day} by user ${sessionUserId(request)} refused: client id ${clientId!.slice(0, 8)} ${error.outcome === 'gone' ? 'was deleted' : 'names another wear'}${replayNote(request)}`,
          );
        }
        throw error;
      });
      return answer(request, reply, id, write, {
        message: worn
          ? t('wear.status.WORE_TODAY')
          : t('wear.status.WORE_TODAY_UNDONE'),
        after: 'wear',
      });
    },
  );

  // Queueable (#178); a wash only moves forward (markWashed), so a late
  // replay of an older one is `unchanged`.
  app.post(
    '/wardrobe/:id/washed',
    {
      config: { queueable: 'wash' },
      schema: {
        params: GarmentParams,
        querystring: OwnerQuery,
        body: WashedBody,
      },
    },
    async (request, reply) => {
      const { id } = request.params;
      const day = requestedDay(reply, request.body?.day, today());
      const at = postedInstant(request, request.body?.at, day, config.timeZone);
      const write = await washGarment(
        deps,
        actorOf(request),
        garmentAddress(request),
        { day, at },
      );
      return answer(request, reply, id, write, {
        message: t('wear.status.WASHED'),
        after: 'wash',
        undo: () => {
          const { access, viewOwner } = write.wardrobe;
          const token = holdWashUndo(
            washUndo,
            sessionUserId(request),
            access.ownerId,
            write.moved,
          );
          return token
            ? washUndoAction(token, garmentUrl(id, viewOwner))
            : undefined;
        },
      });
    },
  );

  app.post(
    '/wardrobe/:id/away',
    {
      schema: {
        params: GarmentParams,
        querystring: OwnerQuery,
        body: AwayBody,
      },
    },
    async (request, reply) => {
      const { id } = request.params;
      const { away, awayNote } = request.body;
      await putGarmentAway(
        deps,
        actorOf(request),
        garmentAddress(request),
        away === '' ? null : { reason: away, note: awayNote?.trim() || null },
      );
      // "Where it is" is an AutosaveForm: its status line, never the form.
      if (!request.headers['hx-request']) {
        return reply.redirect(garmentUrl(id, undefined), 303);
      }
      return renderFragment(reply, <AutosaveSaved />);
    },
  );

  // Days worn: the owner's wear record, so `own` (a MANAGE partner, who
  // may wash and tap Wore today, is refused here).
  app.get(
    '/wardrobe/:id/wears',
    { schema: { params: GarmentParams, querystring: DaysQuery } },
    async (request, reply) => {
      const { id } = request.params;
      const { access } = await garmentWardrobe(
        db,
        actorOf(request),
        garmentAddress(request),
        'own',
      );
      const before = parseIsoDate(request.query.before);
      const read = await wornDaysOf(db, id, access.ownerId, {
        before,
        // One more than shown says whether there are earlier days.
        limit: DAYS_PER_PAGE + 1,
      });
      if (!read.garment) throw garmentNotFound();
      if (read.garment.status === 'wishlist') throw garmentNotOwnedYet();
      return renderPage(
        reply,
        <DaysWornPage
          ctx={viewContext(reply)}
          garmentId={id}
          garment={read.garment}
          days={read.days}
          before={before}
          today={today()}
          done={DAYS_DONE.find((done) => done === request.query.done)}
        />,
      );
    },
  );

  // Adds a forgotten day or removes a day-level wear, any day up to today:
  // the replay window is the queued taps' and the API's alone. The writer is
  // Wore today's (wearGarment), after `own`, which it does not ask for.
  app.post(
    '/wardrobe/:id/wears',
    {
      schema: {
        params: GarmentParams,
        querystring: DaysQuery,
        body: DayBody,
      },
    },
    async (request, reply) => {
      const { id } = request.params;
      const { day } = request.body;
      const worn = request.body.worn === '1';
      const address = garmentAddress(request);
      await garmentWardrobe(db, actorOf(request), address, 'own');
      if (day > today()) throw dayAheadRefusal(`day ${day}`);
      const { changed } = await wearGarment(deps, actorOf(request), address, {
        day,
        worn,
        wornAt: postedInstant(request, undefined, day, config.timeZone),
      });
      let done: DaysDone = 'removed';
      if (worn) done = changed ? 'added' : 'already';
      return reply.redirect(
        daysWornUrl(id, {
          before: parseIsoDate(request.query.before),
          done,
        }),
        303,
      );
    },
  );

  // The laundry page, the Wardrobe's Laundry tab: what needs a wash
  // (checked) and what was worn but is not due yet, as one native form
  // (PostForm). `?ownerId=` is a MANAGE partner's view of the owner's
  // hamper (`launder`; a VIEW grantee is a 403).
  app.get(
    LAUNDRY_PATH,
    { schema: { querystring: LaundryQuery } },
    async (request, reply) => {
      const { access, viewOwner } = await authorize(request, 'launder');
      const [items, sharedWardrobes] = await Promise.all([
        laundryList(db, access.ownerId),
        sharedWardrobesOf(db, actorOf(request)),
      ]);
      return renderPage(
        reply,
        <LaundryPage
          ctx={viewContext(reply)}
          items={items}
          viewOwner={viewOwner}
          canEdit={access.canManage}
          sharedWardrobes={sharedWardrobes}
          washed={request.query.washed}
          undo={request.query.undo}
        />,
      );
    },
  );

  // "Mark washed": every checked garment of the wardrobe's, today; other
  // ids are ignored like unknown ones. Back to the page with the count.
  app.post(
    LAUNDRY_PATH,
    { schema: { querystring: OwnerQuery, body: LaundryBody } },
    async (request, reply) => {
      const ids = request.body?.ids ?? [];
      const day = today();
      // The redirect's wardrobe; washGarments' own check is then free.
      const { access, viewOwner } = await authorize(request, 'launder');
      const { washed, moved } = await washGarments(
        deps,
        actorOf(request),
        access.ownerId,
        ids,
        { day, at: postedInstant(request, undefined, day, config.timeZone) },
      );
      return reply.redirect(
        laundryUrl(viewOwner, {
          washed: washed.length,
          undo: holdWashUndo(
            washUndo,
            sessionUserId(request),
            access.ownerId,
            moved,
          ),
        }),
        303,
      );
    },
  );

  // Undo of a wash, from the toast of any of the three (undoWashes): only
  // the token it carried, and back to the page that showed it.
  app.post(
    LAUNDRY_RESTORE_PATH,
    { schema: { body: UndoWashBody } },
    async (request, reply) => {
      const { viewOwner, restored } = await undoWashes(
        { ...deps, washUndo },
        actorOf(request),
        request.body.token,
      );
      const target = safeReturnTo(request.body.returnTo, laundryUrl(viewOwner));
      if (request.headers['hx-request']) {
        announce(
          reply,
          restored > 0
            ? t('wear.status.WASH_UNDONE')
            : t('wear.status.WASHED_SINCE'),
        );
        return navigateTo(reply, target);
      }
      return reply.redirect(target, 303);
    },
  );

  done();
};
