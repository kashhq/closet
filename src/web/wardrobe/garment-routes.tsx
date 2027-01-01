import type { FastifyPluginCallbackTypebox } from '@fastify/type-provider-typebox';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { sessionUserId } from '../auth/require-session';
import { AutosaveSaved } from '../autosave';
import { todayIn } from '../../calendar-date';
import type { FieldErrors } from '../auth/validation';
import { t } from '../i18n';
import type { WebOptions } from '../plugin';
import { actorOf } from '../sharing/access';
import { navigateTo, renderFragment, renderPage } from '../render';
import { NotFound } from '../refusals';
import { viewContext } from '../view-context';
import { type GoesWithCloset, judgeGoesWithCloset } from '../gallery/ideas';
import { pieceNeedOf } from '../wishlist/piece-options';
import { decisionToastOf } from '../wishlist/suggestion-parts';
import type { GoesWithInputs } from '../gallery/queries';
import { normalizeCategory } from './garment';
import { garmentContext } from './garment-context';
import {
  garmentAddress,
  garmentGuard,
  garmentIn,
  type GarmentRequest,
} from './garment-access';
import {
  addGarment,
  addGarmentWithPendingPhoto,
  changeGarmentStatus,
  cloneGarmentFor,
  setGarmentPublicShare,
  deleteOwnGarment,
  findRepeatedSave,
  saveGarmentForm,
  setGarmentCondition,
  updateGarment,
} from './garment-actions';
import { withShownPhoto } from './cutout-shown';
import { GarmentPage } from './garment-page';
import { afterDraft } from './draft-redirects';
import { pendingPhotoView } from './link-import/photo-choice';
import { PropertiesFragment } from './property-fields';
import { repairPanel } from './repairs';
import {
  destinationValues,
  postedDestination,
  resolveDestination,
} from './destination';
import {
  type GarmentFormRequest,
  refuseOtherWardrobesDraft,
  renderGarmentForm,
} from './render-form';
import { garmentUrl, wardrobeUrl, WISHLIST_PATH, readIdList } from './urls';
import type { WardrobeDeps } from './writes';
import { openedText, readFormEdit } from './form-edit';
import {
  ConditionBody,
  GarmentPageQuery,
  NewGarmentQuery,
  PropertiesFragmentQuery,
} from './garment-schemas';
import {
  formAudience,
  formValues,
  GarmentBody,
  type GarmentField,
  propertyFormValues,
  readCondition,
  readGarmentForm,
  storedFormValues,
  withPresets,
  withStoredUnposted,
} from './garment-input';
import { GarmentParams, OwnerQuery } from '../schemas';
import { BY_PERSON } from '../write-origin';
import { withoutUnread, withPrivateFields } from './private-fields';

/** A garment's page; its actions are paths under it. */
const GARMENT_PATH = '/wardrobe/:id';

/**
 * One garment: the new form and its post, the properties fragment, the
 * garment page, the edit and clone forms and their posts, the condition
 * control, Share and Stop sharing, archive, restore and delete. Every route takes `?ownerId=` for a
 * shared wardrobe (garmentGuard). Adding from a link has its
 * own plugin (link-import/routes.tsx) that ends on the new form.
 */
export const garmentRoutes: FastifyPluginCallbackTypebox<WebOptions> = (
  app,
  options,
  done,
) => {
  const { db, logger, config } = options;
  const authorize = garmentGuard(db);
  const deps: WardrobeDeps = {
    db,
    photos: options.photos,
    logger,
    cutouts: options.cutouts,
  };

  /** The form again, with the posted values and what is wrong with them. */
  async function refuseForm(
    reply: FastifyReply,
    form: GarmentFormRequest & { errors: FieldErrors<GarmentField> },
  ): Promise<FastifyReply> {
    logger.warn(
      `Garment form refused (${form.mode.kind}): ${Object.keys(form.errors).join(', ')}`,
    );
    return renderGarmentForm(reply, db, form, 400);
  }

  // The new garment form: the closet's, or the wishlist's (`?to=wishlist`,
  // prefilled from the garment it replaces with `&replaces=`), or a closet
  // garment bought for an agent need instead of its picks (`?forNeed=`,
  // prefilled from its best pick). `?photo=` is an add-sheet upload's
  // pending photo, shown only while it is still the
  // requester's (the save's claim is the real check). One a garment already
  // has opens that garment (a back navigation after saving reloads this
  // form, and saving it without its photo would make a second garment);
  // otherwise the form says it is gone. A draft
  // of a batch (#200) also gets its queue (draft-queue.tsx).
  app.get(
    '/wardrobe/new',
    { schema: { querystring: NewGarmentQuery } },
    async (request, reply) => {
      const { access, viewOwner } = await authorize(request, 'manage');
      const { destination, prefill, boughtFor } = await resolveDestination(
        db,
        request.query,
        access,
      );
      const { photo } = request.query;
      return renderGarmentForm(reply, db, {
        mode: { kind: 'new', destination },
        suggestionsFrom: access.ownerId,
        viewOwner,
        values: destinationValues(destination, prefill),
        boughtFor,
        pendingPhoto: photo
          ? {
              fileName: photo,
              scope: {
                userId: sessionUserId(request),
                ownerId: access.ownerId,
              },
              sayGone: true,
              savedUrl: () =>
                repeatedSaveUrl(
                  request,
                  { ownerId: access.ownerId, viewOwner },
                  photo,
                ),
              carried: {
                saved: readIdList(request.query.saved),
                leftOut: request.query.leftOut ?? [],
              },
            }
          : undefined,
      });
    },
  );

  // The form's properties after its category, a type chip or the weight
  // changed (src/web/wardrobe/property-fields.tsx): both blocks, the second
  // out of band, with presets filled where the user has not chosen. Reads
  // nothing and writes nothing (a POST only because it carries the form).
  app.post(
    '/wardrobe/properties-fragment',
    { schema: { body: PropertiesFragmentQuery } },
    (request, reply) => {
      const category = normalizeCategory(request.body.category ?? '');
      return renderFragment(
        reply,
        <PropertiesFragment
          category={category}
          values={withPresets(propertyFormValues(request.body), category)}
        />,
      );
    },
  );

  // A new garment. A form holding a pending photo (prefilled from a link, or
  // started from an add-sheet upload) also posts it as `linkPhoto` (stored,
  // no row yet), which is claimed here with the garment
  // (createGarmentWithPendingPhoto); a refused form keeps it. A draft of a
  // batch (#200) moves the queue on to the batch's next draft (afterDraft).
  // A post sent again finds its photo on the garment it made (repeatedSaveUrl).
  // Statements after the session: the insert alone; with a pending photo,
  // the claim's transaction; a refused form, its one statement.
  app.post(
    '/wardrobe',
    { schema: { querystring: OwnerQuery, body: GarmentBody } },
    async (request, reply) => {
      const { access, viewOwner } = await authorize(request, 'manage');
      const { linkPhoto } = request.body;
      const userId = sessionUserId(request);
      const scope = { userId, ownerId: access.ownerId };
      const saved = readIdList(request.body.draftsSaved);
      // An order item or an agent need is checked before anything is read or
      // stored, and written in the garment's transaction.
      // A repeated save of either finds it settled and is refused here.
      const wardrobe = { ownerId: access.ownerId, viewOwner };
      const posted = await postedDestination(db, request.body, access).catch(
        async (error: unknown) => {
          const repeatUrl =
            error instanceof NotFound && linkPhoto
              ? await repeatedSaveUrl(request, wardrobe, linkPhoto)
              : undefined;
          if (!repeatUrl) throw error;
          return { repeatUrl };
        },
      );
      if ('repeatUrl' in posted) return reply.redirect(posted.repeatUrl, 302);
      const { destination, boughtFor, withGarment } = posted;
      const status = destination.to;
      const again = {
        mode: { kind: 'new', destination },
        suggestionsFrom: access.ownerId,
        viewOwner,
        link: linkPhoto ? pendingPhotoView(linkPhoto) : undefined,
        boughtFor,
        lookalikesDismissed: readIdList(request.body.lookalikesDismissed),
      } as const;
      const form = readGarmentForm(
        request.body,
        formAudience(again.mode, viewOwner),
      );
      if (!form.ok) {
        return refuseForm(reply, {
          ...again,
          values: form.values,
          errors: form.errors,
          // Its draft's queue, and a draft of another wardrobe's 404.
          pendingPhoto: linkPhoto
            ? {
                fileName: linkPhoto,
                scope,
                sayGone: false,
                carried: { saved, leftOut: [] },
              }
            : undefined,
        });
      }
      // Its page's toast: saved, or for "Bought a different one" the need met.
      const savedFlag = boughtFor ? { decided: 'boughtFor' } : { created: 1 };
      const actor = actorOf(request);
      const note = {
        destination: status,
        replacesGarmentId: form.fields.replacesGarmentId ?? undefined,
        boughtForNeedId: boughtFor?.id,
        orderItem: destination.orderItem,
      };
      if (!linkPhoto) {
        const id = await addGarment(
          deps,
          actor,
          access.ownerId,
          form.fields,
          note,
          BY_PERSON,
          withGarment,
        );
        return reply.redirect(garmentUrl(id, viewOwner, '', savedFlag), 302);
      }
      const claimed = await addGarmentWithPendingPhoto(
        deps,
        actor,
        access.ownerId,
        form.fields,
        linkPhoto,
        note,
        BY_PERSON,
        withGarment,
      );
      if (!claimed) {
        // Why the claim found nothing: a draft of another wardrobe is a
        // 404 (#200), anything else no longer available.
        await refuseOtherWardrobesDraft(db, linkPhoto, scope);
        const repeatUrl = await repeatedSaveUrl(request, wardrobe, linkPhoto);
        if (repeatUrl) return reply.redirect(repeatUrl, 302);
        return refuseForm(reply, {
          ...again,
          link: pendingPhotoView(undefined),
          values: formValues(request.body),
          errors: { linkPhoto: [t('add.PHOTO_GONE')] },
        });
      }
      const { id, draft } = claimed;
      return draft
        ? reply.redirect(
            afterDraft(logger, viewOwner, linkPhoto, draft, saved, id),
            303,
          )
        : reply.redirect(garmentUrl(id, viewOwner, '', savedFlag), 302);
    },
  );

  /**
   * Where a new garment's post sent again after its answer was lost (a weak
   * signal, Back, Save) goes: the garment the first one saved, with nothing
   * written. Undefined when no garment of the addressed wardrobe has the
   * posted photo. A draft lands there too: its batch went with its pending
   * row, and the grid's prompt resumes the queue. A URL, not the reply: an
   * awaited reply is undefined.
   */
  async function repeatedSaveUrl(
    request: FastifyRequest,
    { ownerId, viewOwner }: { ownerId: number; viewOwner: number | undefined },
    linkPhoto: string,
  ): Promise<string | undefined> {
    const id = await findRepeatedSave(
      deps,
      actorOf(request),
      ownerId,
      linkPhoto,
    );
    return id === undefined
      ? undefined
      : garmentUrl(id, viewOwner, '', { alreadySaved: 1 });
  }

  /**
   * A wishlist item's "Goes with my closet" (#18b) for its page, judged
   * over the inputs garmentContext read (the owner's alone; undefined
   * otherwise). Logs the search, which is the page's time, not the reads.
   */
  function judgeWishlistItem(
    garmentId: number,
    ownerId: number,
    inputs: GoesWithInputs | undefined,
  ): GoesWithCloset | undefined {
    if (!inputs) return undefined;
    const started = performance.now();
    const judged = judgeGoesWithCloset(inputs);
    if (judged) {
      logger.debug(
        `Goes with my closet for user ${ownerId}: wishlist item ${garmentId} makes ${judged.outfits}${judged.capped ? '+' : ''} outfit(s), ${judged.nearDuplicates.length} near-duplicate(s), in ${Math.round(performance.now() - started)} ms`,
      );
    }
    return judged;
  }

  // Three statements whatever the garment: the session, the garment (what
  // is read next depends on its status), and garmentContext for the rest
  // (garment-context.ts; garment-page.spec.ts counts them).
  app.get(
    GARMENT_PATH,
    { schema: { params: GarmentParams, querystring: GarmentPageQuery } },
    async (request, reply) => {
      const { access, viewOwner, garment } = await authorize.garment(
        request,
        'view',
      );
      const { id } = request.params;
      const today = todayIn(config.timeZone, new Date());
      const context = await garmentContext(
        db,
        garment,
        { ...access, viewerId: sessionUserId(request) },
        today,
      );
      const { own } = context;
      return renderPage(
        reply,
        <GarmentPage
          ctx={viewContext(reply)}
          model={{
            garment: withShownPhoto(garment, options.cutouts.enabled),
            capsules: context.capsules,
            viewOwner,
            wear: context.laundry && {
              laundry: context.laundry,
              record: own?.wear,
              viewOwner,
            },
            replaces: context.replaces,
            replacedBy: context.replacedBy,
            // "Style this" is anyone's who sees a closet garment: Styling
            // browses a shared wardrobe (#42) and saves only one's own.
            styling: {
              canStyle: garment.status === 'closet',
              avoided: own?.avoided ?? [],
            },
            goesWith: judgeWishlistItem(id, access.ownerId, context.goesWith),
            brandSize: context.brandSize,
            outfits: own?.outfits,
            repairs: own?.repairs,
            canEdit: access.canManage,
            canDelete: access.isOwner,
            cutoutsEnabled: options.cutouts.enabled,
            justCreated: request.query.created === '1',
            justRepeatedSave: request.query.alreadySaved === '1',
            justSavedPhoto: request.query.photoSaved === '1',
            justRotatedPhoto: request.query.photoRotated === '1',
            justBought: request.query.bought === '1',
            justLoggedRepair: request.query.repairSaved === '1',
            justAddedCopy: request.query.copyAdded === '1',
            justMerged: request.query.merged === '1',
            suggestion: context.suggestion,
            pieceNeed: pieceNeedOf(context.pieceNeeds, garment.found),
            agent: context.agent,
            decided: decisionToastOf(
              request.query.decided,
              request.query.subject,
            ),
          }}
        />,
      );
    },
  );

  // The garment page's condition control (garment-condition.tsx, an
  // AutosaveForm): posted on every change, answered with the form's status
  // line, never the chips (a plain post gets the page again). A garment
  // property: the owner and a MANAGE grantee.
  app.post(
    `${GARMENT_PATH}/condition`,
    {
      schema: {
        params: GarmentParams,
        querystring: OwnerQuery,
        body: ConditionBody,
      },
    },
    async (request, reply) => {
      const { id } = request.params;
      const fields = readCondition(request.body);
      const { viewOwner } = await setGarmentCondition(
        deps,
        actorOf(request),
        garmentAddress(request),
        fields,
      );
      if (!request.headers['hx-request']) {
        return reply.redirect(garmentUrl(id, viewOwner), 303);
      }
      return renderFragment(reply, <AutosaveSaved />);
    },
  );

  app.get(
    `${GARMENT_PATH}/edit`,
    { schema: { params: GarmentParams, querystring: OwnerQuery } },
    async (request, reply) => {
      const { access, viewOwner, garment } = await authorize.garment(
        request,
        'manage',
      );
      const values = storedFormValues(withPrivateFields(garment), {
        owner: access.isOwner,
      });
      return renderGarmentForm(reply, db, {
        mode: {
          kind: 'edit',
          garmentId: garment.id,
          wishlist: garment.status === 'wishlist',
          suggestion: garment.suggestedAt !== null,
          opened: openedText(values),
        },
        subject: withShownPhoto(garment, options.cutouts.enabled),
        suggestionsFrom: access.ownerId,
        viewOwner,
        values,
        repairs: repairPanel(
          garment,
          access.isOwner,
          todayIn(config.timeZone, new Date()),
        ),
      });
    },
  );

  // Every field is posted, and what differs from the values the form was
  // opened with is written (a cleared field is null; form-edit.ts). A
  // malformed or refused form writes nothing. A save is the update alone (a
  // garment gone is its 404); only a refused form reads the garment, for the
  // form again (#161).
  app.post(
    GARMENT_PATH,
    {
      schema: {
        params: GarmentParams,
        querystring: OwnerQuery,
        body: GarmentBody,
      },
    },
    async (request, reply) => {
      // Asked before the write: the form's audience is the wardrobe's (a
      // MANAGE grantee's post leaves the owner-only fields as stored), and
      // a refused form is drawn in it. updateGarment's own check is free.
      const { access, viewOwner } = await authorize(request, 'manage');
      const { id } = request.params;
      const { form, opened } = readFormEdit(
        request.body,
        formAudience({ kind: 'edit' }, viewOwner),
      );
      if (!form.ok) {
        const stored = await garmentIn(db, access, id);
        return refuseForm(reply, {
          mode: {
            kind: 'edit',
            garmentId: id,
            wishlist: stored.status === 'wishlist',
            suggestion: stored.suggestedAt !== null,
            opened: opened && request.body.opened,
          },
          subject: withShownPhoto(stored, options.cutouts.enabled),
          suggestionsFrom: access.ownerId,
          viewOwner,
          values: withStoredUnposted(
            form.values,
            request.body,
            opened?.values ??
              storedFormValues(withPrivateFields(stored), {
                owner: access.isOwner,
              }),
          ),
          errors: form.errors,
          repairs: repairPanel(
            stored,
            access.isOwner,
            todayIn(config.timeZone, new Date()),
          ),
        });
      }
      const actor = actorOf(request);
      const address = garmentAddress(request);
      if (opened) {
        await saveGarmentForm(deps, actor, address, {
          opened: opened.fields,
          posted: form.fields,
        });
      } else {
        await updateGarment(deps, actor, address, form.fields);
      }
      return reply.redirect(garmentUrl(id, viewOwner), 302);
    },
  );

  // The clone form, prefilled from the source; it posts to the route below.
  // Suggestions come from the requester's own wardrobe, where it will land.
  // A shared source's owner-only fields are not copied (FormAudience): the
  // clone starts at its role's wash limit.
  app.get(
    `${GARMENT_PATH}/clone`,
    { schema: { params: GarmentParams, querystring: OwnerQuery } },
    async (request, reply) => {
      const {
        access,
        viewOwner,
        garment: source,
      } = await authorize.garment(request, 'view');
      const values = storedFormValues(withoutUnread(source), {
        owner: access.isOwner,
      });
      return renderGarmentForm(reply, db, {
        mode: {
          kind: 'clone',
          garmentId: source.id,
          wishlist: source.status === 'wishlist',
        },
        subject: withShownPhoto(source, options.cutouts.enabled),
        suggestionsFrom: sessionUserId(request),
        viewOwner,
        values: {
          ...values,
          name: source.name ? t('CLONE_NAME', { name: source.name }) : '',
        },
      });
    },
  );

  app.post(
    `${GARMENT_PATH}/clone`,
    {
      schema: {
        params: GarmentParams,
        querystring: OwnerQuery,
        body: GarmentBody,
      },
    },
    async (request, reply) => {
      const userId = sessionUserId(request);
      const { viewOwner, garment: source } = await authorize.garment(
        request,
        'view',
      );
      const mode = {
        kind: 'clone',
        garmentId: source.id,
        wishlist: source.status === 'wishlist',
      } as const;
      // The clone is the requester's own garment, whoever owns the source.
      const form = readGarmentForm(request.body, formAudience(mode, viewOwner));
      if (!form.ok) {
        return refuseForm(reply, {
          mode,
          subject: withShownPhoto(source, options.cutouts.enabled),
          suggestionsFrom: userId,
          viewOwner,
          values: form.values,
          errors: form.errors,
          lookalikesDismissed: readIdList(request.body.lookalikesDismissed),
        });
      }
      const id = await cloneGarmentFor(
        deps,
        actorOf(request),
        source,
        form.fields,
      );
      return reply.redirect(garmentUrl(id, undefined), 302);
    },
  );

  /** Archive and Restore (htmx hx-post): changeGarmentStatus, owner only. */
  async function changeStatus(
    request: GarmentRequest,
    reply: FastifyReply,
    event: 'archive' | 'restore',
  ): Promise<FastifyReply> {
    const { viewOwner } = await changeGarmentStatus(
      deps,
      actorOf(request),
      garmentAddress(request),
      event,
    );
    return navigateTo(reply, wardrobeUrl(viewOwner));
  }

  app.post(
    `${GARMENT_PATH}/archive`,
    { schema: { params: GarmentParams, querystring: OwnerQuery } },
    (request, reply) => changeStatus(request, reply, 'archive'),
  );

  app.post(
    `${GARMENT_PATH}/restore`,
    { schema: { params: GarmentParams, querystring: OwnerQuery } },
    (request, reply) => changeStatus(request, reply, 'restore'),
  );

  /**
   * Share and Stop sharing the public link (#669; htmx hx-post from the ⋯
   * menu and the page's "Shared publicly" panel): owner and MANAGE. Back to
   * the garment page, which shows the link, or no longer does.
   */
  async function changePublicShare(
    request: GarmentRequest,
    reply: FastifyReply,
    shared: boolean,
  ): Promise<FastifyReply> {
    const actor = actorOf(request);
    const { viewOwner } = await setGarmentPublicShare(
      deps,
      actor,
      garmentAddress(request),
      shared,
    );
    return navigateTo(reply, garmentUrl(request.params.id, viewOwner));
  }

  app.post(
    `${GARMENT_PATH}/share`,
    { schema: { params: GarmentParams, querystring: OwnerQuery } },
    (request, reply) => changePublicShare(request, reply, true),
  );

  app.post(
    `${GARMENT_PATH}/share/stop`,
    { schema: { params: GarmentParams, querystring: OwnerQuery } },
    (request, reply) => changePublicShare(request, reply, false),
  );

  // htmx (hx-delete): owner only (deleteOwnGarment). The delete answers the
  // status it had: no read before it (#161).
  app.delete(
    GARMENT_PATH,
    { schema: { params: GarmentParams, querystring: OwnerQuery } },
    async (request, reply) => {
      const { status } = await deleteOwnGarment(
        deps,
        actorOf(request),
        garmentAddress(request),
      );
      // A wishlist item's delete is "not buying it": back to the wishlist.
      return navigateTo(
        reply,
        status === 'wishlist' ? WISHLIST_PATH : '/wardrobe',
      );
    },
  );

  done();
};
