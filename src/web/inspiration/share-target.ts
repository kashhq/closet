import {
  clipText,
  isStorableLink,
  LINK_INPUT_MAX,
  linkIn,
} from '../wardrobe/link-import/link-text';
import { LINK_IMPORT_PATH, wardrobeUrl } from '../wardrobe/urls';

/**
 * Android's share sheet into the installed app (#22d; the manifest's
 * target, src/web/shell/manifest.ts). The service worker answers the
 * share's POST navigation itself (receiveShare, from views/assets/src-sw.ts)
 * and **never sends it to the server**: the worker cannot tell Android's
 * share from a cross-site page auto-submitting the same form (neither has
 * a client id or an Origin it can read), and relaying either would post
 * with our Origin and the session's cookie, a CSRF bypass (docs/decisions.md
 * 2026-11-13). A shared photo is kept on the device and saved only by the
 * confirmation page's own native post to POST /inspiration; a share
 * without one goes on to the link page's GET, which saves nothing. Only
 * when no worker controls the page (storage cleared, not yet installed)
 * does the share reach the server's POST /inspiration/share, which writes
 * nothing either (routes.tsx, shareFallback).
 *
 * This module imports only modules that import nothing: the worker's
 * bundle imports it, and the server (the manifest, the confirmation page).
 */
export const INSPIRATION_SHARE_PATH = '/inspiration/share';
/** The confirmation page (share-confirm-page.tsx); the stash id is its fragment. */
export const SHARE_CONFIRM_PATH = `${INSPIRATION_SHARE_PATH}/confirm`;
export const SHARE_PHOTO_FIELD = 'photo';
export const SHARED_TEXT_FIELDS = ['title', 'text', 'url'] as const;

/**
 * The largest shared photo kept, and the largest POST /inspiration takes:
 * a phone's camera photo is well under it.
 */
export const SHARE_PHOTO_MAX_BYTES = 20 * 1024 * 1024;
/**
 * The largest share body the server's fallback reads: one photo's cap and
 * room for the text fields and the multipart framing. It keeps no photo.
 */
export const SHARE_BODY_MAX_BYTES = SHARE_PHOTO_MAX_BYTES + 1024 * 1024;
/** The photos of one share the worker keeps; the rest are left out. */
export const SHARE_PHOTOS_MAX = 10;
/**
 * The largest share body the worker reads at all (a declared
 * Content-Length): several photos together.
 */
export const SHARE_BATCH_MAX_BYTES = 100 * 1024 * 1024;

/**
 * Where shared photos wait for their confirmation: one Cache Storage
 * cache (a session cache, dropped with the worker's others) holding at most
 * one share, a new share replacing the last, an entry per photo under an
 * off-origin key no request can match: the first under the prefix and the
 * share's id (with what is said of the whole share in its headers), each
 * next one under that key, a slash and its index from 1. The confirmation page reads it (public/js/
 * share-confirm.js, which takes these from the page's data attributes).
 */
export const SHARE_STASH_CACHE = 'shares-v1';
export const SHARE_STASH_KEY_PREFIX = 'https://share-stash.invalid/';
/** A share older than this is gone: the page says so and deletes it. */
export const SHARE_STASH_MAX_AGE_MS = 60 * 60 * 1000;
/** Epoch ms the share was kept at, on the stashed response. */
export const SHARED_AT_HEADER = 'X-Shared-At';
/** The shared file's name, URI-encoded (a header holds no other text). */
export const SHARED_NAME_HEADER = 'X-Shared-Name';
/**
 * The shared link (linkIn's, http(s) only) and title kept beside a photo,
 * URI-encoded; absent when the share had none. The confirmation page posts
 * them with the photo, so the look keeps its source.
 */
export const SHARED_URL_HEADER = 'X-Shared-Url';
export const SHARED_TITLE_HEADER = 'X-Shared-Title';
/** How many photos the share holds, on its first entry; absent means one. */
export const SHARED_COUNT_HEADER = 'X-Shared-Count';
/** How many photos were too large or too many to keep, on the first entry. */
export const SHARED_LEFT_OUT_HEADER = 'X-Shared-Left-Out';
/** The fragment the confirmation page reads as "too large to keep". */
export const SHARE_TOO_LARGE = 'too-large';
/**
 * The fragment it reads as "the app was not open to take it": the server's
 * fallback for a photo shared while no worker controlled the page.
 */
export const SHARE_NOT_OPENED = 'not-opened';

/** The part of CacheStorage the stash needs (the worker's `self.caches`). */
export interface ShareStashStorage {
  open(name: string): Promise<Pick<Cache, 'put'>>;
  delete(name: string): Promise<boolean>;
}

type ShareOutcome =
  /** One photo or several, kept for the confirmation page. */
  | 'stashed'
  /** No photo within SHARE_PHOTO_MAX_BYTES (or a body past SHARE_BATCH_MAX_BYTES): none kept. */
  | 'too-large'
  /** Photos the device could not keep (storage full, private mode). */
  | 'unstored'
  /** No photo: a link, to the link page. */
  | 'link'
  /** No photo and no link: the text, to the link page, which says so. */
  | 'text'
  /** A body that is not a form (the browser always sends one). */
  | 'unreadable';

export interface ReceivedShare {
  outcome: ShareOutcome;
  /** The navigation's answer: a 303, never anything the server sent. */
  response: Response;
}

/**
 * The share target's POST navigation, answered on the device. Every file
 * that declares an image type is a photo (anything else is not), kept in
 * order up to SHARE_PHOTOS_MAX, one past SHARE_PHOTO_MAX_BYTES left out;
 * they are stashed under a random id and
 * the answer is a 303 to the confirmation page with the id as its
 * fragment, so it never reaches the server or its logs; the share's link
 * and title are kept beside it, for the look. Without a photo, a 303 to
 * the link page (linkPageFor).
 */
export async function receiveShare(
  request: Request,
  storage: ShareStashStorage,
  now: number,
): Promise<ReceivedShare> {
  const answer = (outcome: ShareOutcome, path: string): ReceivedShare => ({
    outcome,
    response: Response.redirect(new URL(path, request.url).href, 303),
  });
  // Refused before the body is read, when the browser says its size.
  if (Number(request.headers.get('Content-Length')) > SHARE_BATCH_MAX_BYTES) {
    return answer('too-large', `${SHARE_CONFIRM_PATH}#${SHARE_TOO_LARGE}`);
  }
  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return answer('unreadable', SHARE_CONFIRM_PATH);
  }
  const field = (name: (typeof SHARED_TEXT_FIELDS)[number]) => {
    const value = form.get(name);
    return typeof value === 'string' ? value : '';
  };
  const shared = form
    .getAll(SHARE_PHOTO_FIELD)
    .filter(
      (part): part is File =>
        typeof part !== 'string' && part.type.startsWith('image/'),
    );
  if (shared.length > 0) {
    const photos = shared
      .filter((photo) => photo.size <= SHARE_PHOTO_MAX_BYTES)
      .slice(0, SHARE_PHOTOS_MAX);
    if (photos.length === 0) {
      return answer('too-large', `${SHARE_CONFIRM_PATH}#${SHARE_TOO_LARGE}`);
    }
    const id = crypto.randomUUID();
    const source = {
      link: storableLinkIn(sharedText(field('url'), field('text'))),
      // Bounded for the header; the confirmation page cuts it to the look's.
      title: clipText(field('title').trim(), LINK_INPUT_MAX),
    };
    const leftOut = shared.length - photos.length;
    try {
      await stashPhotos(storage, id, photos, { ...source, leftOut }, now);
    } catch {
      // Never a part of a share. A storage that cannot even delete is
      // answered the same.
      await storage.delete(SHARE_STASH_CACHE).catch(() => false);
      return answer('unstored', SHARE_CONFIRM_PATH);
    }
    return answer('stashed', `${SHARE_CONFIRM_PATH}#${id}`);
  }
  const { outcome, path } = linkPageFor(field('url'), field('text'));
  return answer(outcome, path);
}

/** The shared link if POST /inspiration would take it, else none (the photo is kept). */
function storableLinkIn(text: string): string | undefined {
  const link = linkIn(text);
  return link !== undefined && isStorableLink(link) ? link : undefined;
}

/** What a share says, its url first: Android often puts the link in text. */
function sharedText(url: string, text: string): string {
  return `${url} ${text}`.trim();
}

/**
 * Where a share without a photo goes, the worker's answer and the server
 * fallback's alike: the link page with the link alone, or with the text cut
 * to the link field (the page then says it holds no link), never the whole
 * text, which a URL could not carry.
 */
export function linkPageFor(
  url: string,
  text: string,
): { outcome: 'link' | 'text'; path: string } {
  const shared = sharedText(url, text);
  const link = linkIn(shared);
  return {
    outcome: link ? 'link' : 'text',
    path: wardrobeUrl(
      undefined,
      link ? { url: link } : { text: clipText(shared, LINK_INPUT_MAX) },
      LINK_IMPORT_PATH,
    ),
  };
}

/** One share at a time: the cache is emptied before this one goes in. */
async function stashPhotos(
  storage: ShareStashStorage,
  id: string,
  photos: readonly File[],
  share: { link: string | undefined; title: string; leftOut: number },
  now: number,
): Promise<void> {
  await storage.delete(SHARE_STASH_CACHE);
  const cache = await storage.open(SHARE_STASH_CACHE);
  const key = `${SHARE_STASH_KEY_PREFIX}${id}`;
  const ofTheShare = {
    [SHARED_AT_HEADER]: String(now),
    [SHARED_COUNT_HEADER]: String(photos.length),
    ...(share.leftOut > 0 && {
      [SHARED_LEFT_OUT_HEADER]: String(share.leftOut),
    }),
    ...(share.link && {
      [SHARED_URL_HEADER]: encodeURIComponent(share.link),
    }),
    ...(share.title && {
      [SHARED_TITLE_HEADER]: encodeURIComponent(share.title),
    }),
  };
  // One after another, so a failure leaves no put running behind the delete.
  for (const [index, photo] of photos.entries()) {
    await cache.put(
      index === 0 ? key : `${key}/${index}`,
      new Response(photo, {
        headers: {
          'Content-Type': photo.type,
          [SHARED_NAME_HEADER]: encodeURIComponent(photo.name),
          ...(index === 0 && ofTheShare),
        },
      }),
    );
  }
}
