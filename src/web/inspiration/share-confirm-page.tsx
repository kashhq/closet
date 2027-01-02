import { t } from '../i18n';
import { THUMB_ROW } from '../layout/columns';
import { FormPage } from '../layout/form-page';
import { pageModule } from '../page-contract';
import type { ViewContext } from '../view-context';
import { PHOTO_ADD_PATH } from '../wardrobe/urls';
import { INSPIRATION_TITLE_MAX } from './queries';
import {
  SHARE_BATCH_MAX_BYTES,
  SHARE_NOT_OPENED,
  SHARE_PHOTO_FIELD,
  SHARE_PHOTO_MAX_BYTES,
  SHARE_PHOTOS_MAX,
  SHARE_STASH_CACHE,
  SHARE_STASH_KEY_PREFIX,
  SHARE_STASH_MAX_AGE_MS,
  SHARE_TOO_LARGE,
  SHARED_AT_HEADER,
  SHARED_COUNT_HEADER,
  SHARED_LEFT_OUT_HEADER,
  SHARED_NAME_HEADER,
  SHARED_TITLE_HEADER,
  SHARED_URL_HEADER,
} from './share-target';
import { INSPIRATION_PATH } from './urls';

/**
 * GET /inspiration/share/confirm (#22d): photos shared into the app,
 * saved only by one of this page's two buttons, each a native post of the
 * same form: Save look to POST /inspiration like the add page's upload, Add
 * to closet to PHOTO_ADD_PATH like the add sheet's, which reads the photo
 * and skips the link and title. Several photos are shown in a grid and offer
 * Add to closet alone (a look holds one photo): PHOTO_ADD_PATH makes drafts
 * of them. The photo never left the device: the service
 * worker kept it (share-target.ts) and the URL's fragment names it, so the
 * server renders the same page for every share. Its module reads the
 * stash (named here, so the worker's names are said once), puts the photo
 * in the form's file input (its link and title in the hidden fields),
 * shows it and enables both; Cancel discards it. Every state is rendered
 * hidden and shown by the module: the photo, a share that is gone (an hour
 * old, replaced, another session's, or never kept), one too large to keep,
 * and one the server's fallback saw because no worker took it.
 */
export function ShareConfirmPage(props: { ctx: ViewContext }) {
  return (
    <FormPage
      ctx={props.ctx}
      title={t('inspiration.SHARE_TITLE')}
      back={INSPIRATION_PATH}
      action={INSPIRATION_PATH}
      multipart
      submitLabel={t('inspiration.SAVE_SHARED')}
      secondarySubmit={{
        label: t('inspiration.SHARE_ADD_TO_CLOSET'),
        formAction: PHOTO_ADD_PATH,
      }}
      submitDisabled
    >
      {/* public/js/share-confirm.js, on every visit (page-mount.ts). */}
      <div
        id="share-confirm"
        {...pageModule('share-confirm')}
        class="flex flex-col gap-3"
        data-stash-cache={SHARE_STASH_CACHE}
        data-stash-key-prefix={SHARE_STASH_KEY_PREFIX}
        data-stash-max-age-ms={String(SHARE_STASH_MAX_AGE_MS)}
        data-shared-at-header={SHARED_AT_HEADER}
        data-shared-name-header={SHARED_NAME_HEADER}
        data-shared-url-header={SHARED_URL_HEADER}
        data-shared-title-header={SHARED_TITLE_HEADER}
        data-shared-count-header={SHARED_COUNT_HEADER}
        data-shared-left-out-header={SHARED_LEFT_OUT_HEADER}
        data-title-max={String(INSPIRATION_TITLE_MAX)}
        data-notices={`${SHARE_TOO_LARGE} ${SHARE_NOT_OPENED}`}
      >
        <p
          class="text-sm text-muted"
          data-share-hint=""
          data-several={t('inspiration.SHARE_HINT_SEVERAL')}
        >
          {t('inspiration.SHARE_HINT')}
        </p>
        <img
          alt={t('inspiration.SHARE_PHOTO_ALT')}
          class="hidden w-full rounded-box bg-base-200"
          data-share-preview=""
        />
        {/* Several photos: a tile each, cloned by the module. */}
        <div class="hidden" data-share-several="">
          <div class={THUMB_ROW} data-share-grid="" />
          <template data-share-tile="">
            <div class="aspect-square overflow-hidden rounded-box bg-base-200">
              <img
                alt={t('inspiration.SHARE_PHOTO_ALT')}
                class="size-full object-cover"
              />
              <p class="hidden p-2 text-xs text-muted">
                {t('inspiration.SHARE_NO_PREVIEW')}
              </p>
            </div>
          </template>
        </div>
        <p
          class="hidden text-sm"
          data-share-count=""
          data-text={t('inspiration.SHARE_COUNT', { count: '{count}' })}
        />
        <p
          class="hidden text-sm text-muted"
          data-share-left-out=""
          data-text={t('inspiration.SHARE_LEFT_OUT', {
            count: '{count}',
            files: SHARE_PHOTOS_MAX,
            max: SHARE_PHOTO_MAX_BYTES / (1024 * 1024),
          })}
        />
        <p class="hidden text-sm text-muted" data-share-one-per-look="">
          {t('inspiration.SHARE_ONE_PER_LOOK')}
        </p>
        <p class="hidden text-sm text-muted break-all" data-share-link="">
          {t('inspiration.SHARE_WITH_LINK')} <span data-share-link-text="" />
        </p>
        <p
          class="text-sm text-muted"
          data-share-state="loading"
          aria-live="polite"
        >
          {t('inspiration.SHARE_LOADING')}
        </p>
        <div
          role="status"
          class="hidden alert alert-warning alert-soft text-sm"
          data-share-state="missing"
        >
          {t('inspiration.SHARE_MISSING')}
        </div>
        <div
          role="status"
          class="hidden alert alert-warning alert-soft text-sm"
          data-share-state={SHARE_TOO_LARGE}
        >
          {t('inspiration.SHARE_TOO_LARGE', {
            max: SHARE_PHOTO_MAX_BYTES / (1024 * 1024),
            total: SHARE_BATCH_MAX_BYTES / (1024 * 1024),
          })}
        </div>
        <div
          role="status"
          class="hidden alert alert-warning alert-soft text-sm"
          data-share-state={SHARE_NOT_OPENED}
        >
          {t('inspiration.SHARE_NOT_OPENED')}
        </div>
        {/* Before the file: the browser posts fields in document order, so
            the link and title never depend on a reader going past the photo. */}
        <input type="hidden" name="url" value="" />
        <input type="hidden" name="title" value="" />
        {/* Filled by the module from the stash, never by a tap. */}
        <input
          type="file"
          name={SHARE_PHOTO_FIELD}
          accept="image/*"
          // eslint-disable-next-line closet/no-hidden-control -- the module fills it from the stash; no one picks a file here
          class="hidden"
          tabindex={-1}
          aria-hidden="true"
        />
      </div>
    </FormPage>
  );
}
