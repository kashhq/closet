/**
 * A shared photo is deleted from the device only once the server has it
 * (#22d). The confirmation page (share-confirm.js) marks the stash it posts
 * in sessionStorage; the page a successful post lands on, the look's
 * (src/web/inspiration/show-page.tsx) or the new garment form holding the
 * pending photo (src/web/wardrobe/garment-form.tsx), calls
 * forgetSavedShare, which deletes that stash and the mark. A post that fails (the login page, an
 * error page, a dropped connection) lands elsewhere, so going back still
 * finds the photo; the stash's own hour (SHARE_STASH_MAX_AGE_MS) or the
 * next share removes it otherwise.
 *
 * Its own module so those pages load nothing else of the share.
 */

const MARK = 'closet.share-saving';

/** Where the shared photos are stashed (share-target.ts's stash). */
interface Stash {
  cache: string;
  /** The first photo's entry. */
  key: string;
  /** The others'; a mark left by an earlier version names none. */
  more?: string[];
}

export function markSaving(stash: Stash) {
  sessionStorage.setItem(MARK, JSON.stringify(stash));
}

/** The confirmation page, shown again: nothing of it is being saved. */
export function clearSaving() {
  sessionStorage.removeItem(MARK);
}

export async function forgetSavedShare() {
  const marked = sessionStorage.getItem(MARK);
  if (!marked) return;
  sessionStorage.removeItem(MARK);
  try {
    const { cache, key, more = [] } = JSON.parse(marked) as Stash;
    const stash = await caches.open(cache);
    await Promise.all([key, ...more].map((entry) => stash.delete(entry)));
    console.info('[share] the saved share was deleted from the device');
  } catch (err) {
    console.warn('[share] could not delete the saved share', err);
  }
}
