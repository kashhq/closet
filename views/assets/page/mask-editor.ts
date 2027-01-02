/**
 * The mask editor: touching up a garment's stored cutout by hand. Erase
 * paints transparency; Restore paints the original photo back. The pencil
 * on the garment photo (EditMaskButton, garment-photo.tsx) opens it and
 * the edited cutout replaces the stored one (POST /wardrobe/:id/nobg); no
 * model runs here. The dialog stays open until the save has answered, so a
 * failed save loses no strokes; leaving it with unsaved ones asks first.
 * One finger paints; two zoom and pan (mask-zoom.ts), as do the buttons.
 *
 * page-mount.ts binds it from the garment page's `pageModule('mask-editor')`
 * (garment-page.tsx), so a boosted navigation back to the page binds it
 * again: on #garment-photo-slot, never the document, since the cutout's
 * polling swaps the pencil and the photo under it.
 */

import { confirmAction, openSheet } from 'confirm-sheet';
import { showToast } from 'toast';
import {
  EDIT_MASK_ID,
  MASK_CUTOUT_URL,
  MASK_EDITOR_IDS,
  MASK_ORIGINAL_URL,
  MASK_REFRESH_URL,
  MASK_SAVE_URL,
  MASK_TEXT,
} from '../../../src/web/page-contract';
import { createZoom, type Point } from '../mask-zoom';

type Brush = 'erase' | 'restore';

/** What the save answers: the photo's new signed URLs (imageUrl). */
interface SavedPhoto {
  originalUrl: string;
  nobgUrl: string;
}

class SaveRefused extends Error {
  constructor(
    url: string,
    readonly status: number,
  ) {
    super(`POST ${url}: ${status}`);
  }
}

/** The save's answers that a retry cannot change: the photo moved on. */
const GONE_STATUSES = [404, 409];

// A stroke's or Show whole photo's worth of pixels each (4.6 MB at 1080 px).
const UNDO_STEPS = 8;
const TOAST_MS = 6_000;
// A second finger turns a stroke into a pinch, and the stroke is taken back,
// while the stroke is this young or has moved no further than this (screen
// px). A stroke older and longer is painting: it goes on, the finger ignored.
const PINCH_WITHIN_MS = 250;
const PINCH_WITHIN_PX = 10;

async function fetchBitmap(url: string): Promise<ImageBitmap> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`GET ${url}: ${response.status}`);
  return createImageBitmap(await response.blob());
}

/**
 * Draws `image` centred on the square of its longer side (the odd pixel goes
 * right and below, as the server pads: Photos squarePadding), that square
 * scaled to `size` canvas pixels.
 */
function drawSquared(
  context: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
  image: ImageBitmap,
  size: number,
) {
  const side = Math.max(image.width, image.height);
  const scale = size / side;
  context.drawImage(
    image,
    Math.floor((side - image.width) / 2) * scale,
    Math.floor((side - image.height) / 2) * scale,
    image.width * scale,
    image.height * scale,
  );
}

/**
 * The original laid out as the canvas is: a stored cutout is the original
 * centred on a transparent square (Photos composeCutout), so the original is
 * placed the same way, scaled to the canvas, for the restore brush to paint
 * back exactly what was there.
 */
function alignOriginal(original: ImageBitmap, size: number): OffscreenCanvas {
  const aligned = new OffscreenCanvas(size, size);
  drawSquared(aligned.getContext('2d')!, original, size);
  return aligned;
}

function byId<T extends HTMLElement>(id: string, type: new () => T): T {
  const element = document.getElementById(id);
  if (!(element instanceof type)) throw new Error(`#${id} is missing`);
  return element;
}

/** The editor's words (the server's, on its error line). */
function textOf(key: keyof typeof MASK_TEXT): string {
  const line = byId(MASK_EDITOR_IDS.error, HTMLElement);
  return line.getAttribute(MASK_TEXT[key]) ?? '';
}

function warn(text: string) {
  showToast({ text, kind: 'warning', ttlMs: TOAST_MS });
}

async function saveCutout(saveUrl: string, edited: Blob): Promise<SavedPhoto> {
  const body = new FormData();
  // WebP, or PNG where the browser cannot encode WebP: the server decodes
  // the bytes, whatever they are named.
  body.append('nobgPhoto', edited, 'cutout');
  const response = await fetch(saveUrl, { method: 'POST', body });
  if (!response.ok) throw new SaveRefused(saveUrl, response.status);
  return (await response.json()) as SavedPhoto;
}

function encode(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (edited) =>
        edited ? resolve(edited) : reject(new Error('the canvas has no image')),
      'image/webp',
      0.92,
    );
  });
}

/**
 * One opening of the editor over `cutout`, until it is left or saved.
 * Resolves with what the save answered, or null when nothing was saved: the
 * editor left (Keep as is, the backdrop, Escape, which ask first once
 * something changed), or left during a save that then failed.
 */
function editCutout(
  cutout: ImageBitmap,
  original: ImageBitmap,
  saveUrl: string,
): Promise<SavedPhoto | null> {
  const dialog = byId(MASK_EDITOR_IDS.dialog, HTMLDialogElement);
  const canvas = byId(MASK_EDITOR_IDS.canvas, HTMLCanvasElement);
  const eraseButton = byId(MASK_EDITOR_IDS.erase, HTMLButtonElement);
  const restoreButton = byId(MASK_EDITOR_IDS.restore, HTMLButtonElement);
  const sizeInput = byId(MASK_EDITOR_IDS.size, HTMLInputElement);
  const undoButton = byId(MASK_EDITOR_IDS.undo, HTMLButtonElement);
  const showWholeButton = byId(MASK_EDITOR_IDS.showWhole, HTMLButtonElement);
  const zoomInButton = byId(MASK_EDITOR_IDS.zoomIn, HTMLButtonElement);
  const zoomOutButton = byId(MASK_EDITOR_IDS.zoomOut, HTMLButtonElement);
  const acceptButton = byId(MASK_EDITOR_IDS.accept, HTMLButtonElement);
  const skipButton = byId(MASK_EDITOR_IDS.skip, HTMLButtonElement);
  const busy = byId(MASK_EDITOR_IDS.busy, HTMLElement);
  const errorLine = byId(MASK_EDITOR_IDS.error, HTMLElement);

  // Always a square: a photo with no cutout yet is served as the original,
  // in its own shape (Photos getVariant).
  const size = Math.max(cutout.width, cutout.height);
  canvas.width = size;
  canvas.height = size;
  const context = canvas.getContext('2d')!;
  context.clearRect(0, 0, size, size);
  drawSquared(context, cutout, size);
  const source = alignOriginal(original, size);

  let brush: Brush = 'erase';
  // The stroke under way: the one pointer that owns it (another finger never
  // paints while it does, or its moves would paint a streak between the two),
  // where it last painted, in canvas pixels, where and when it began, how far
  // it has been since, and the undo step it pushed out of a full history.
  let stroke: {
    pointerId: number;
    touch: boolean;
    last: Point | null;
    start: Point;
    startedAt: number;
    travelled: number;
    dropped: ImageData | undefined;
  } | null = null;
  // Where each finger on the canvas is, in screen pixels.
  const fingers = new Map<number, Point>();
  // The two fingers zooming, and what their start set: their distance, the
  // zoom, and the point of the canvas between them.
  let pinch: {
    ids: [number, number];
    distance: number;
    level: number;
    anchor: Point;
  } | null = null;
  // Set by a pinch until every finger has lifted: the last one paints no dot.
  let pinched = false;
  const zoom = createZoom(canvas, zoomInButton, zoomOutButton);
  // The pixels before each of the last UNDO_STEPS changes, and how many
  // changes are unsaved (more than the history holds, maybe).
  const history: ImageData[] = [];
  let changes = 0;
  let saving = false;

  const render = () => {
    const controls = [
      eraseButton,
      restoreButton,
      sizeInput,
      showWholeButton,
      acceptButton,
    ];
    for (const control of controls) control.disabled = saving;
    undoButton.disabled = saving || history.length === 0;
    acceptButton.setAttribute('aria-busy', String(saving));
    busy.hidden = !saving;
  };

  /** Returns the step a full history dropped to make room. */
  const remember = () => {
    history.push(context.getImageData(0, 0, canvas.width, canvas.height));
    const dropped = history.length > UNDO_STEPS ? history.shift() : undefined;
    changes += 1;
    render();
    return dropped;
  };
  const revert = () => {
    const before = history.pop();
    if (!before) return;
    context.putImageData(before, 0, 0);
    changes -= 1;
    render();
  };
  const undo = () => {
    if (!stroke) revert();
  };
  /** As if the stroke never was: its pixels, its step and the step it cost. */
  const takeBack = ({ dropped }: NonNullable<typeof stroke>) => {
    stroke = null;
    revert();
    if (dropped) history.unshift(dropped);
    render();
  };
  const showWhole = () => {
    if (stroke) return;
    remember();
    context.drawImage(source, 0, 0);
  };

  const selectBrush = (next: Brush) => {
    brush = next;
    eraseButton.classList.toggle('btn-active', next === 'erase');
    restoreButton.classList.toggle('btn-active', next === 'restore');
    eraseButton.setAttribute('aria-pressed', String(next === 'erase'));
    restoreButton.setAttribute('aria-pressed', String(next === 'restore'));
  };
  selectBrush('erase');
  zoom.reset();
  errorLine.textContent = '';
  render();

  /**
   * Paints from the stroke's last point to the pointer: discs a third of a
   * radius apart, so a fast stroke leaves no gaps. The size is in screen
   * pixels, the canvas drawn smaller or larger than its own.
   */
  const paintTo = (active: NonNullable<typeof stroke>, event: PointerEvent) => {
    const box = canvas.getBoundingClientRect();
    const scaleX = canvas.width / box.width;
    const scaleY = canvas.height / box.height;
    const point = {
      x: (event.clientX - box.left) * scaleX,
      y: (event.clientY - box.top) * scaleY,
    };
    const radius = Number(sizeInput.value) * scaleX;
    const from = active.last ?? point;
    const steps = Math.max(
      1,
      Math.ceil(Math.hypot(point.x - from.x, point.y - from.y) / (radius / 3)),
    );
    const path = new Path2D();
    for (let step = active.last ? 1 : 0; step <= steps; step += 1) {
      const x = from.x + ((point.x - from.x) * step) / steps;
      const y = from.y + ((point.y - from.y) * step) / steps;
      path.moveTo(x + radius, y);
      path.arc(x, y, radius, 0, Math.PI * 2);
    }
    context.save();
    if (brush === 'erase') {
      context.globalCompositeOperation = 'destination-out';
      context.fill(path);
    } else {
      context.clip(path);
      context.drawImage(source, 0, 0);
    }
    context.restore();
    active.last = point;
  };

  const startStroke = (event: PointerEvent) => {
    if (event.button !== 0 || stroke || pinched || saving) return;
    canvas.setPointerCapture(event.pointerId);
    const dropped = remember();
    stroke = {
      pointerId: event.pointerId,
      touch: event.pointerType === 'touch',
      last: null,
      start: { x: event.clientX, y: event.clientY },
      startedAt: event.timeStamp,
      travelled: 0,
      dropped,
    };
    paintTo(stroke, event);
  };
  const continueStroke = (event: PointerEvent) => {
    if (stroke?.pointerId !== event.pointerId) return;
    const { x, y } = stroke.start;
    stroke.travelled = Math.max(
      stroke.travelled,
      Math.hypot(event.clientX - x, event.clientY - y),
    );
    paintTo(stroke, event);
  };
  const endStroke = (event: PointerEvent) => {
    if (stroke?.pointerId === event.pointerId) stroke = null;
  };

  const between = ([a, b]: [number, number]) => {
    const from = fingers.get(a)!;
    const to = fingers.get(b)!;
    return {
      distance: Math.max(1, Math.hypot(to.x - from.x, to.y - from.y)),
      middle: { x: (from.x + to.x) / 2, y: (from.y + to.y) / 2 },
    };
  };
  const startPinch = () => {
    const ids = [...fingers.keys()] as [number, number];
    const { distance, middle } = between(ids);
    const anchor = zoom.fractionAt(middle);
    pinch = { ids, distance, level: zoom.level(), anchor };
    pinched = true;
  };

  const pointerDown = (event: PointerEvent) => {
    if (event.pointerType !== 'touch') return startStroke(event);
    fingers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (fingers.size === 2 && !saving) {
      const early =
        stroke?.touch === true &&
        (event.timeStamp - stroke.startedAt < PINCH_WITHIN_MS ||
          stroke.travelled < PINCH_WITHIN_PX);
      // A finger back on the canvas after a pinch pinches again.
      if (early || pinched) {
        if (stroke) takeBack(stroke);
        canvas.setPointerCapture(event.pointerId);
        startPinch();
        return;
      }
    }
    startStroke(event);
  };
  const pointerMove = (event: PointerEvent) => {
    if (fingers.has(event.pointerId)) {
      fingers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    }
    if (pinch?.ids.includes(event.pointerId)) {
      const { distance, middle } = between(pinch.ids);
      zoom.zoomTo(
        (pinch.level * distance) / pinch.distance,
        pinch.anchor,
        middle,
      );
      return;
    }
    continueStroke(event);
  };
  const pointerEnd = (event: PointerEvent) => {
    fingers.delete(event.pointerId);
    if (pinch?.ids.includes(event.pointerId)) pinch = null;
    if (fingers.size === 0) pinched = false;
    endStroke(event);
  };

  const listeners = new AbortController();
  const { signal } = listeners;
  canvas.addEventListener('pointerdown', pointerDown, { signal });
  canvas.addEventListener('pointermove', pointerMove, { signal });
  canvas.addEventListener('pointerup', pointerEnd, { signal });
  canvas.addEventListener('pointercancel', pointerEnd, { signal });
  canvas.addEventListener('lostpointercapture', pointerEnd, { signal });
  zoomInButton.addEventListener('click', () => zoom.step('in'), { signal });
  zoomOutButton.addEventListener('click', () => zoom.step('out'), { signal });
  window.addEventListener('resize', zoom.refit, { signal });
  eraseButton.addEventListener('click', () => selectBrush('erase'), { signal });
  restoreButton.addEventListener('click', () => selectBrush('restore'), {
    signal,
  });
  undoButton.addEventListener('click', undo, { signal });
  showWholeButton.addEventListener('click', showWhole, { signal });

  return new Promise((resolve) => {
    let closed = false;
    const finish = (saved: SavedPhoto | null) => {
      history.length = 0;
      resolve(saved);
    };

    const leave = async (trigger: Element | null) => {
      if (changes > 0) {
        const discard = await confirmAction({
          question: textOf('discardQuestion'),
          label: textOf('discard'),
          trigger,
        });
        if (!discard) return;
      }
      dialog.close();
    };

    const save = async () => {
      saving = true;
      stroke = null;
      errorLine.textContent = '';
      render();
      try {
        const saved = await saveCutout(saveUrl, await encode(canvas));
        saving = false;
        changes = 0;
        if (closed) finish(saved);
        else {
          // The close listener resolves.
          result = saved;
          dialog.close();
        }
      } catch (error) {
        console.warn('[mask-editor] the save failed', error);
        saving = false;
        if (closed) {
          warn(textOf('notSaved'));
          finish(null);
          return;
        }
        const gone =
          error instanceof SaveRefused && GONE_STATUSES.includes(error.status);
        errorLine.textContent = textOf(gone ? 'gone' : 'failed');
        render();
      }
    };

    let result: SavedPhoto | null = null;
    acceptButton.addEventListener('click', () => void save(), { signal });
    skipButton.addEventListener('click', () => void leave(skipButton), {
      signal,
    });
    // The backdrop is a dialog form, Escape and Android's back a close of the
    // dialog's own: each is held to ask. Escape is taken at the key, since a
    // browser lets a second one through a held `cancel`.
    dialog.addEventListener(
      'submit',
      (event) => {
        event.preventDefault();
        void leave(null);
      },
      { signal },
    );
    dialog.addEventListener(
      'keydown',
      (event) => {
        if (event.key !== 'Escape') return;
        event.preventDefault();
        void leave(null);
      },
      { signal },
    );
    dialog.addEventListener(
      'cancel',
      (event) => {
        event.preventDefault();
        void leave(null);
      },
      { signal },
    );
    // Every way out closes the dialog, so this is the one place it ends; a
    // save still under way resolves when it answers.
    dialog.addEventListener(
      'close',
      () => {
        closed = true;
        listeners.abort();
        if (!saving) finish(result);
      },
      { signal },
    );
    openSheet(dialog, null);
  });
}

/**
 * The photo as the server now shows it: its view swapped over the old one
 * (the pencil, the cutout and the full-screen viewer's set). Every /file URL
 * is immutable and signed over all its parameters, so the pencil and the
 * photo take the URLs the save answered, never one built or rewritten here,
 * when the view cannot be had. Nothing once the page was left.
 */
async function showSaved(pencil: HTMLButtonElement, saved: SavedPhoto) {
  const view = pencil.closest('#garment-photo');
  const url = pencil.getAttribute(MASK_REFRESH_URL);
  if (!pencil.isConnected) return;
  if (view && url) {
    // A URL of its own: the worker answers a slow request from its cached
    // copy, which for a URL asked before is the view of an earlier save.
    const fresh = `${url}${url.includes('?') ? '&' : '?'}saved=${Date.now()}`;
    try {
      await window.htmx.ajax('get', fresh, { target: view, swap: 'outerHTML' });
    } catch (error) {
      console.warn('[mask-editor] the photo was not read again', error);
    }
    // htmx swaps no failed answer: a pencil still here was not replaced.
    if (!pencil.isConnected) return;
  }
  pencil.setAttribute(MASK_ORIGINAL_URL, saved.originalUrl);
  pencil.setAttribute(MASK_CUTOUT_URL, saved.nobgUrl);
  const photo = pencil.closest('figure')?.querySelector('img');
  if (photo) photo.src = saved.nobgUrl;
}

async function editFrom(pencil: HTMLButtonElement) {
  const originalUrl = pencil.getAttribute(MASK_ORIGINAL_URL);
  const cutoutUrl = pencil.getAttribute(MASK_CUTOUT_URL);
  const saveUrl = pencil.getAttribute(MASK_SAVE_URL);
  if (!originalUrl || !cutoutUrl || !saveUrl) {
    throw new Error('the pencil names no photo');
  }
  const [originalResult, cutoutResult] = await Promise.allSettled([
    fetchBitmap(originalUrl),
    fetchBitmap(cutoutUrl),
  ]);
  if (originalResult.status === 'rejected') {
    if (cutoutResult.status === 'fulfilled') cutoutResult.value.close();
    throw originalResult.reason;
  }
  if (cutoutResult.status === 'rejected') {
    originalResult.value.close();
    throw cutoutResult.reason;
  }
  const original = originalResult.value;
  const cutout = cutoutResult.value;
  let saved: SavedPhoto | null;
  try {
    saved = await editCutout(cutout, original, saveUrl);
  } finally {
    original.close();
    cutout.close();
  }
  if (!saved) {
    console.info('[mask-editor] closed without saving');
    return;
  }
  console.info('[mask-editor] edited cutout saved');
  await showSaved(pencil, saved);
}

/** Binds the pencil inside `slot` (#garment-photo-slot), whatever replaces it. */
export function bindMaskEditor(slot: HTMLElement | null) {
  slot?.addEventListener('click', (event) => {
    if (!(event.target instanceof Element)) return;
    const pencil = event.target.closest(`#${EDIT_MASK_ID}`);
    if (!(pencil instanceof HTMLButtonElement) || pencil.disabled) return;
    pencil.disabled = true;
    editFrom(pencil)
      .catch((error: unknown) => {
        console.warn('[mask-editor] the editor did not open', error);
        warn(textOf('notOpened'));
      })
      .finally(() => {
        pencil.disabled = false;
      });
  });
}
