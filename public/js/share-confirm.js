/**
 * The share confirmation (#22d; GET /inspiration/share/confirm,
 * src/web/inspiration/share-confirm-page.tsx, which loads this through
 * the importmap). Why a module: the shared photo is on the device, in the
 * Cache Storage entries the service worker kept them under (one per photo)
 * (src/web/inspiration/share-target.ts). The worker never posts a share to
 * the server, since a cross-site page can submit the same share, so the
 * server cannot render the photo; the page's data attributes name the
 * stash, so its names live in that one TS module.
 *
 * The URL's fragment is the stash's id, or a notice (too large, not
 * opened). A share found, and younger than its age, goes into the form's
 * file input (prepared like a chosen photo: photo-input's preparePhoto),
 * its link and title into the hidden fields; it is shown, and both submits
 * (Save look, Add to closet) open SAVE_DELAY_MS after the photo is decoded
 * and on a visible page, refusing a tap that began earlier (click-gate.js),
 * so a page cannot time a tap to the moment they appear. The form's own
 * native post, to the tapped button's route, is the only write. Cancel
 * deletes the share; a submit marks it and the page the post lands on (the
 * look's, the new garment form) deletes it (share-saved.js), so a failed
 * upload keeps it. One past its age is deleted when read and
 * shown as gone, like one that is not there, as is one that cannot be
 * decoded.
 *
 * Several photos go into the file input together and are shown in a grid,
 * with only Add to closet (a look holds one photo). One the browser cannot
 * decode (HEIC on Android) gets a placeholder and is uploaded as it is: the
 * server decodes it.
 */
import { gateClicks, visibleFor } from 'click-gate';
import { preparePhoto } from 'photo-input';
import { clearSaving, markSaving } from 'share-saved';

/** How long the submits stay shut once the photo is on screen. */
const SAVE_DELAY_MS = 800;

/** Shows the element for `state` (none for a ready share), hides the rest. */
function show(root, state) {
  for (const el of root.querySelectorAll('[data-share-state]')) {
    el.classList.toggle('hidden', el.dataset.shareState !== state);
  }
}

/**
 * A submit, enabled, unless the page is offline right now: then it is left
 * to the offline guard (views/assets/page/connectivity.ts), marked as one it
 * disabled, so it is enabled with the guard's others on reconnecting. The
 * guard skips a control already disabled, which this one was until now.
 */
function enable(button) {
  const connectivity = document.documentElement.dataset.connectivity;
  if (connectivity && connectivity !== 'online') {
    button.dataset.offlineDisabled = '';
    button.setAttribute('aria-disabled', 'true');
    return;
  }
  button.disabled = false;
}

/** A header the worker URI-encoded, or '' (share-target.ts). */
const decoded = (response, header) =>
  decodeURIComponent(response.headers.get(header) ?? '');

/**
 * The share stashed under `id`: its photos as Files, its link and title,
 * how many were left out, and where it is kept; undefined when there is
 * none (or not every photo of it), or it is past its age (deleted then).
 */
async function readShare(root, id) {
  const {
    stashCache,
    stashKeyPrefix,
    stashMaxAgeMs,
    sharedAtHeader,
    sharedNameHeader,
    sharedUrlHeader,
    sharedTitleHeader,
    sharedCountHeader,
    sharedLeftOutHeader,
  } = root.dataset;
  const cache = await caches.open(stashCache);
  const key = `${stashKeyPrefix}${encodeURIComponent(id)}`;
  const first = await cache.match(key);
  if (!first) return undefined;
  // No count: a single photo, as an earlier worker kept it.
  const count = Number(first.headers.get(sharedCountHeader)) || 1;
  const more = Array.from(
    { length: count - 1 },
    (_, index) => `${key}/${index + 1}`,
  );
  const discard = () =>
    Promise.all([key, ...more].map((entry) => cache.delete(entry)));
  const sharedAt = Number(first.headers.get(sharedAtHeader));
  if (!(Date.now() - sharedAt < Number(stashMaxAgeMs))) {
    await discard();
    console.info('[share] the shared photos were past their age: deleted');
    return undefined;
  }
  const responses = [
    first,
    ...(await Promise.all(more.map((entry) => cache.match(entry)))),
  ];
  if (responses.includes(undefined)) return undefined;
  // The bytes copied out of the entries, so deleting them (Cancel, or the
  // landing page) cannot take the files' data with it.
  const files = await Promise.all(
    responses.map(
      async (response) =>
        new File(
          [await response.arrayBuffer()],
          decoded(response, sharedNameHeader) || 'shared-photo',
          { type: response.headers.get('Content-Type') ?? '' },
        ),
    ),
  );
  return {
    files,
    link: decoded(first, sharedUrlHeader),
    title: decoded(first, sharedTitleHeader),
    leftOut: Number(first.headers.get(sharedLeftOutHeader)) || 0,
    stash: { cache: stashCache, key, more },
    discard,
  };
}

/** Shows `selector`'s element, its {count} filled in when it has a text. */
function reveal(root, selector, count) {
  const el = root.querySelector(selector);
  if (count !== undefined) {
    el.textContent = el.dataset.text.replace('{count}', String(count));
  }
  el.classList.remove('hidden');
}

/** One photo: shown whole. Throws when it cannot be decoded. */
async function showOne(root, photo) {
  const preview = root.querySelector('[data-share-preview]');
  preview.src = URL.createObjectURL(photo);
  await preview.decode();
  preview.classList.remove('hidden');
}

/**
 * Several: a tile each, settled once every one is decoded or has its
 * placeholder.
 */
async function showSeveral(root, photos) {
  const grid = root.querySelector('[data-share-grid]');
  const template = root.querySelector('[data-share-tile]');
  const tiles = photos.map((photo) => {
    const tile = template.content.firstElementChild.cloneNode(true);
    grid.append(tile);
    return { tile, photo };
  });
  reveal(root, '[data-share-several]');
  await Promise.all(
    tiles.map(async ({ tile, photo }) => {
      const img = tile.querySelector('img');
      img.src = URL.createObjectURL(photo);
      try {
        await img.decode();
      } catch (err) {
        console.info('[share] no preview of a shared photo', err);
        img.remove();
        tile.querySelector('p').classList.remove('hidden');
      }
    }),
  );
}

/**
 * The share in the form: the photos prepared like chosen ones and shown
 * once settled, the link and title in the hidden fields. Answers the buttons
 * it offers. Throws when a photo cannot be read, or the only one cannot be
 * decoded.
 */
async function fill(root, form, share) {
  const input = root.querySelector('input[type=file]');
  const several = share.files.length > 1;
  input.multiple = several;
  const transfer = new DataTransfer();
  for (const file of share.files) transfer.items.add(file);
  input.files = transfer.files;
  await preparePhoto(input);
  const photos = [...input.files];
  await (several ? showSeveral(root, photos) : showOne(root, photos[0]));
  form.elements.namedItem('url').value = share.link;
  form.elements.namedItem('title').value = share.title.slice(
    0,
    Number(root.dataset.titleMax),
  );
  if (share.leftOut > 0) {
    reveal(root, '[data-share-left-out]', share.leftOut);
  }
  const buttons = [...form.querySelectorAll('button[type=submit]')];
  if (several) {
    const hint = root.querySelector('[data-share-hint]');
    hint.textContent = hint.dataset.several;
    reveal(root, '[data-share-count]', photos.length);
    reveal(root, '[data-share-one-per-look]');
    // Save look, the button with no route of its own, stays disabled.
    const [saveLook] = buttons.splice(
      buttons.findIndex((button) => !button.hasAttribute('formaction')),
      1,
    );
    saveLook.classList.add('hidden');
  } else if (share.link) {
    root.querySelector('[data-share-link-text]').textContent = share.link;
    reveal(root, '[data-share-link]');
  }
  return buttons;
}

/** @param {HTMLElement | null} root the page's #share-confirm */
export async function confirmShare(root) {
  if (!root) return;
  clearSaving();
  const id = location.hash.slice(1);
  if (id && root.dataset.notices.split(' ').includes(id)) {
    show(root, id);
    console.info(`[share] notice: ${id}`);
    return;
  }
  const form = root.closest('form');
  const buttons = form.querySelectorAll('button[type=submit]');
  const open = gateClicks(form, buttons);
  let share;
  let offered;
  try {
    if (id && 'caches' in window) share = await readShare(root, id);
    if (share) offered = await fill(root, form, share);
  } catch (err) {
    console.warn('[share] could not open the shared photo', err);
    share = undefined;
  }
  if (!share) {
    root.querySelector('[data-share-preview]').classList.add('hidden');
    show(root, 'missing');
    console.info('[share] no shared photo to confirm');
    return;
  }
  show(root, 'ready');
  form.addEventListener('submit', (event) => {
    if (!event.defaultPrevented) markSaving(share.stash);
  });
  form
    .querySelector('[data-history-back]')
    ?.addEventListener('click', () => void share.discard());
  await visibleFor(document, SAVE_DELAY_MS);
  open();
  offered.forEach(enable);
  console.info(`[share] ready to save, ${share.files.length} photo(s)`);
}
