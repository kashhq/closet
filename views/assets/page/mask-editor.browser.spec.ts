import { type Browser, chromium, type Page } from '@playwright/test';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  EDIT_MASK_ID,
  MASK_EDITOR_IDS,
  maskEditorTexts,
} from '../../../src/web/page-contract';
import {
  bundlePageModule,
  closePage,
  mountPage,
  type MountedPage,
} from '../../../test/support/page-module-browser';

/**
 * The mask editor in a real Chromium page (run by `npm run test:audit-browser`,
 * make ci-e2e): every way out of the dialog (Skip, the backdrop, Escape) must
 * enable the pencil again and asks first once something changed, a save that
 * fails keeps the dialog and its strokes, Undo and Show whole photo change the
 * pixels they should, and the brush paints the pixels it should (#1228) from
 * one finger at a time (#1227). The module is bundled from source as the page
 * build does; the markup is the shape of garment-page.tsx's MaskEditorDialog,
 * the confirmation sheet and garment-photo.tsx's pencil; the stored photos,
 * the save and the photo's fragment are routed.
 */

const ORIGIN = 'https://closet.test';
const SAVE_URL = `${ORIGIN}/wardrobe/1/nobg`;
const ORIGINAL_URL = `${ORIGIN}/file/original`;
const CUTOUT_URL = `${ORIGIN}/file/nobg`;
const FRAGMENT_URL = `${ORIGIN}/wardrobe/1/cutout?ownerId=2`;

/**
 * A stored photo the fake server draws: solid `fill`, or transparent without
 * one, its top left quarter `corner`.
 */
interface FakePhoto {
  width: number;
  height: number;
  fill?: string;
  corner?: string;
}

/** What one save meets: a status, no connection, or the saved photo. */
type SaveAnswer = number | 'offline' | 'saved';

declare global {
  interface Window {
    /** The next saves' answers in turn; 'saved' once used up. */
    saveAnswers: SaveAnswer[];
    saveCount: number;
    /** The width and height of the image the last save posted. */
    savedSize: [number, number];
    /** Set by a spec to hold the next save until it calls it. */
    holdSaves: boolean;
    releaseSave: () => void;
  }
}

/**
 * Runs in the page: the stored photos are drawn as `photos` says (one black
 * pixel for any other URL) and the save answers as `saveAnswers` says, so no
 * server is needed (a function, so the browser gets it serialised; it closes
 * over nothing).
 */
function fakeServer(fake: {
  saveUrl: string;
  saved: unknown;
  photos: Record<string, FakePhoto>;
}) {
  window.saveAnswers = [];
  window.saveCount = 0;
  window.holdSaves = false;
  window.fetch = async (input, init) => {
    const url = String(input);
    if (url === fake.saveUrl && init?.method === 'POST') {
      window.saveCount += 1;
      const posted = (init.body as FormData).get('nobgPhoto') as Blob;
      const sent = await createImageBitmap(posted);
      window.savedSize = [sent.width, sent.height];
      if (window.holdSaves) {
        await new Promise<void>((resolve) => (window.releaseSave = resolve));
      }
      const answer = window.saveAnswers.shift() ?? 'saved';
      if (answer === 'offline') throw new TypeError('Failed to fetch');
      return answer === 'saved'
        ? Response.json(fake.saved)
        : new Response('', { status: answer });
    }
    const photo = fake.photos[url] ?? { width: 1, height: 1, fill: 'black' };
    const canvas = new OffscreenCanvas(photo.width, photo.height);
    // A canvas with no context cannot be encoded, even when left transparent.
    const context = canvas.getContext('2d')!;
    if (photo.fill) {
      context.fillStyle = photo.fill;
      context.fillRect(0, 0, photo.width, photo.height);
    }
    if (photo.corner) {
      context.fillStyle = photo.corner;
      context.fillRect(0, 0, photo.width / 2, photo.height / 2);
    }
    return new Response(await canvas.convertToBlob({ type: 'image/png' }));
  };
}

const ids = MASK_EDITOR_IDS;
// The canvas is shown at half its pixels (40 px for an 80 px cutout), so a
// screen offset is half a canvas one; the wrapper, max-width and touch-action
// none are the page's overflow-auto, max-w-full and touch-none. A style sheet,
// as the module sets and clears the element's own style to zoom.
const CANVAS_STYLE = `<style>
  #mask-wrapper { width: 40px; overflow: auto; }
  #${ids.canvas} { display: block; width: 40px; max-width: 100%; touch-action: none; }
</style>`;
const TEXTS = {
  failed: 'Not saved, try again',
  gone: 'The photo was changed',
  notSaved: 'Your changes were not saved',
  notOpened: 'The editor could not open',
  discardQuestion: 'Discard?',
  discard: 'Discard',
};
const textAttributes = Object.entries(maskEditorTexts(TEXTS))
  .map(([name, value]) => `${name}="${value}"`)
  .join(' ');

/** The photo's view, as the page draws it and as the fragment answers it. */
const photoView = (cutoutUrl: string, mark: string) => `
  <div id="garment-photo" data-view="${mark}"><figure>
    <img alt="">
    <button id="${EDIT_MASK_ID}" type="button"
      data-original-url="${ORIGINAL_URL}" data-nobg-url="${cutoutUrl}"
      data-save-url="${SAVE_URL}" data-refresh-url="${FRAGMENT_URL}">Edit</button>
  </figure></div>`;

const MARKUP = `
  <div id="garment-photo-slot">${photoView(CUTOUT_URL, 'first')}</div>
  <div id="toast-host"></div>
  <dialog id="confirm-sheet" aria-label="Confirm">
    <p data-confirm-question></p>
    <button type="button" data-confirm-cancel autofocus>Cancel</button>
    <button type="button" data-confirm-accept>Confirm</button>
  </dialog>
  <dialog id="${ids.dialog}" data-sheet="dialog" aria-label="Edit cutout">
    <div class="modal-box">
      <button id="${ids.erase}" type="button" aria-pressed="true">Erase</button>
      <button id="${ids.restore}" type="button" aria-pressed="false">Restore</button>
      <input id="${ids.size}" type="range" min="4" max="80" value="10">
      <button id="${ids.undo}" type="button" disabled>Undo</button>
      <button id="${ids.showWhole}" type="button">Show whole photo</button>
      <button id="${ids.zoomIn}" type="button">Zoom in</button>
      <button id="${ids.zoomOut}" type="button" disabled>Zoom out</button>
      ${CANVAS_STYLE}
      <div id="mask-wrapper"><canvas id="${ids.canvas}"></canvas></div>
      <p id="${ids.error}" role="alert" ${textAttributes}></p>
      <button id="${ids.skip}" type="button">Skip</button>
      <button id="${ids.accept}" type="button"><span id="${ids.busy}" hidden>…</span>Accept</button>
    </div>
    <form method="dialog" class="modal-backdrop"><button id="backdrop">Close</button></form>
  </dialog>`;

let browser: Browser;
let bundle: string;

beforeAll(async () => {
  bundle = await bundlePageModule(
    "import { bindMaskEditor } from './views/assets/page/mask-editor.ts'; bindMaskEditor(document.getElementById('garment-photo-slot'));",
    { toast: 'public/js/toast.js' },
  );
  browser = await chromium.launch();
});
afterAll(async () => {
  await browser.close();
});

/** What the photo's fragment answers; its requests' URLs. */
interface Fragment {
  status: number;
  asked: string[];
}

function mounted(
  photos: Record<string, FakePhoto> = {},
  hasTouch = false,
  fragment: Fragment = { status: 200, asked: [] },
): Promise<MountedPage> {
  return mountPage(browser, {
    markup: MARKUP,
    bundle,
    hasTouch,
    // htmx reads the fragment by XHR, which only a page of this origin may.
    prepare: async (page) => {
      await page.route(`${ORIGIN}/**`, (route) => {
        const url = route.request().url();
        if (!url.startsWith(FRAGMENT_URL)) {
          return route.fulfill({
            contentType: 'text/html',
            body: '<!doctype html>',
          });
        }
        fragment.asked.push(url);
        return route.fulfill({
          status: fragment.status,
          contentType: 'text/html',
          body: photoView(`${ORIGIN}/file/nobg2`, 'refreshed'),
        });
      });
      await page.goto(`${ORIGIN}/`);
      await page.setContent(
        `<!doctype html><html lang="en"><head><title>t</title></head><body>${MARKUP}</body></html>`,
      );
      await page.addScriptTag({
        path: 'node_modules/htmx.org/dist/htmx.min.js',
      });
      await page.evaluate(fakeServer, {
        saveUrl: SAVE_URL,
        saved: {
          originalUrl: `${ORIGIN}/file/original2`,
          nobgUrl: `${ORIGIN}/file/nobg2`,
        },
        photos,
      });
    },
  });
}

async function openEditor(page: Page) {
  await page.click(`#${EDIT_MASK_ID}`);
  await page.waitForSelector(`#${ids.dialog}[open]`);
  expect(await page.isDisabled(`#${EDIT_MASK_ID}`)).toBe(true);
}

async function pencilEnabled(page: Page) {
  await expect
    .poll(() => page.isEnabled(`#${EDIT_MASK_ID}`), { timeout: 5000 })
    .toBe(true);
}

/** The editor open over `photos`, and where its canvas sits on screen. */
async function openOver(
  photos: Record<string, FakePhoto>,
  hasTouch = false,
  fragment?: Fragment,
) {
  const mount = await mounted(photos, hasTouch, fragment);
  await openEditor(mount.page);
  const box = await mount.page.locator(`#${ids.canvas}`).boundingBox();
  if (!box) throw new Error('the canvas has no box');
  expect(box.width).toBe(40);
  return { ...mount, box };
}

/** The RGBA of each canvas pixel. */
function pixelsAt(page: Page, points: [number, number][]) {
  return page.evaluate(
    ({ id, points }) => {
      const canvas = document.getElementById(id) as HTMLCanvasElement;
      const context = canvas.getContext('2d')!;
      return points.map(
        ([x, y]) => [...context.getImageData(x, y, 1, 1).data] as number[],
      );
    },
    { id: ids.canvas, points },
  );
}

const isOpen = (page: Page, id: string) =>
  page.evaluate(
    (dialog) => document.getElementById(dialog)!.hasAttribute('open'),
    id,
  );

const nextFrame = (page: Page) =>
  page.evaluate(() => new Promise((resolve) => requestAnimationFrame(resolve)));

async function isClosed(page: Page) {
  await expect.poll(() => isOpen(page, ids.dialog)).toBe(false);
}

async function errorSays(page: Page, text: string) {
  await expect
    .poll(() => page.textContent(`#${ids.error}`), { timeout: 5000 })
    .toBe(text);
}

async function toastSays(page: Page, text: string) {
  await page.waitForSelector(`#toast-host :text("${text}")`);
}

const alphas = (pixels: number[][]) => pixels.map((pixel) => pixel[3]);

const GREEN_CUTOUT = {
  [CUTOUT_URL]: { width: 80, height: 80, fill: 'rgb(0, 128, 0)' },
};

describe('the mask editor', () => {
  const ways: [string, (page: Page) => Promise<void>][] = [
    ['Skip', (page) => page.click(`#${ids.skip}`)],
    ['the backdrop', (page) => page.click('#backdrop')],
    ['Escape', (page) => page.keyboard.press('Escape')],
  ];

  it.each(ways)(
    'enables the pencil again when closed by %s',
    async (_, close) => {
      const { page, warnings } = await mounted();
      try {
        await openEditor(page);
        await close(page);
        await pencilEnabled(page);
        expect(
          await page.evaluate(
            (id) => document.getElementById(id)?.hasAttribute('open'),
            ids.dialog,
          ),
        ).toBe(false);
        expect(warnings).toEqual([]);
      } finally {
        await closePage(page);
      }
    },
  );

  it('takes the failure path, not a silent close, when Accept cannot encode', async () => {
    const { page, warnings } = await mounted();
    try {
      await page.evaluate(() => {
        HTMLCanvasElement.prototype.toBlob = (callback) => callback(null);
      });
      await openEditor(page);
      await page.click(`#${ids.accept}`);
      await errorSays(page, TEXTS.failed);
      expect(warnings.some((w) => w.includes('the save failed'))).toBe(true);
      expect(await isOpen(page, ids.dialog)).toBe(true);
    } finally {
      await closePage(page);
    }
  });

  it('says so when the photos cannot be loaded', async () => {
    const { page } = await mounted();
    try {
      await page.evaluate(() => {
        window.fetch = () => Promise.reject(new TypeError('Failed to fetch'));
      });
      await page.click(`#${EDIT_MASK_ID}`);
      await toastSays(page, TEXTS.notOpened);
      await pencilEnabled(page);
      expect(await isOpen(page, ids.dialog)).toBe(false);
    } finally {
      await closePage(page);
    }
  });
});

/** One stroke at the canvas's screen point (dx, dy). */
async function tap(
  page: Page,
  box: { x: number; y: number },
  dx: number,
  dy: number,
) {
  await page.mouse.move(box.x + dx, box.y + dy);
  await page.mouse.down();
  await page.mouse.up();
}

describe('saving', () => {
  it.each([
    ['no connection', 'offline' as const, TEXTS.failed],
    ['a server error', 500, TEXTS.failed],
    ['a changed photo', 409, TEXTS.gone],
    ['a removed photo', 404, TEXTS.gone],
  ])(
    'keeps the dialog and its pixels after %s, and saves on a second try',
    async (_, answer, text) => {
      const { page, box } = await openOver(GREEN_CUTOUT);
      try {
        await tap(page, box, 20, 20);
        await page.evaluate((next) => (window.saveAnswers = [next]), answer);
        await page.click(`#${ids.accept}`);
        await errorSays(page, text);
        expect(await isOpen(page, ids.dialog)).toBe(true);
        expect(alphas(await pixelsAt(page, [[40, 40]]))).toEqual([0]);
        expect(await page.isEnabled(`#${ids.accept}`)).toBe(true);

        await page.click(`#${ids.accept}`);
        await pencilEnabled(page);
        expect(await isOpen(page, ids.dialog)).toBe(false);
        expect(await page.evaluate(() => window.saveCount)).toBe(2);
      } finally {
        await closePage(page);
      }
    },
  );

  it('shows busy while saving, and takes neither a second Save nor a stroke', async () => {
    const { page, box } = await openOver(GREEN_CUTOUT);
    try {
      await page.evaluate(() => (window.holdSaves = true));
      await page.click(`#${ids.accept}`);
      await page.waitForFunction(() => window.saveCount === 1);
      expect(await page.isVisible(`#${ids.busy}`)).toBe(true);
      for (const id of [
        ids.accept,
        ids.erase,
        ids.restore,
        ids.showWhole,
        ids.undo,
        ids.size,
      ]) {
        expect(await page.isDisabled(`#${id}`)).toBe(true);
      }
      await page.click(`#${ids.accept}`, { force: true });
      await tap(page, box, 20, 20);
      expect(alphas(await pixelsAt(page, [[40, 40]]))).toEqual([255]);
      await page.evaluate(() => window.releaseSave());
      await pencilEnabled(page);
      expect(await page.evaluate(() => window.saveCount)).toBe(1);
    } finally {
      await closePage(page);
    }
  });

  it("swaps in the server's view of the photo, keeping ownerId, and the pencil works again", async () => {
    const fragment = { status: 200, asked: [] as string[] };
    const { page } = await openOver({}, false, fragment);
    try {
      await page.click(`#${ids.accept}`);
      await page.waitForSelector('[data-view="refreshed"]');
      expect(fragment.asked).toHaveLength(1);
      expect(new URL(fragment.asked[0]).searchParams.get('ownerId')).toBe('2');
      await pencilEnabled(page);
      await openEditor(page);
    } finally {
      await closePage(page);
    }
  });

  it('points the pencil and the photo at the saved URLs when the view cannot be had', async () => {
    const { page } = await openOver({}, false, { status: 500, asked: [] });
    try {
      await page.click(`#${ids.accept}`);
      await pencilEnabled(page);
      expect(await page.getAttribute(`#${EDIT_MASK_ID}`, 'data-nobg-url')).toBe(
        `${ORIGIN}/file/nobg2`,
      );
      expect(await page.getAttribute('#garment-photo img', 'src')).toBe(
        `${ORIGIN}/file/nobg2`,
      );
    } finally {
      await closePage(page);
    }
  });

  it('still shows the new photo when left during a save that succeeds', async () => {
    const { page, box } = await openOver(GREEN_CUTOUT);
    try {
      await tap(page, box, 20, 20);
      await page.evaluate(() => (window.holdSaves = true));
      await page.click(`#${ids.accept}`);
      await page.waitForFunction(() => window.saveCount === 1);
      await page.click(`#${ids.skip}`);
      await page.click('[data-confirm-accept]');
      await isClosed(page);
      expect(await page.isDisabled(`#${EDIT_MASK_ID}`)).toBe(true);
      await page.evaluate(() => window.releaseSave());
      await page.waitForSelector('[data-view="refreshed"]');
    } finally {
      await closePage(page);
    }
  });

  it('says so when left during a save that fails', async () => {
    const { page, box } = await openOver(GREEN_CUTOUT);
    try {
      await tap(page, box, 20, 20);
      await page.evaluate(() => {
        window.holdSaves = true;
        window.saveAnswers = ['offline'];
      });
      await page.click(`#${ids.accept}`);
      await page.waitForFunction(() => window.saveCount === 1);
      await page.click(`#${ids.skip}`);
      await page.click('[data-confirm-accept]');
      await isClosed(page);
      await page.evaluate(() => window.releaseSave());
      await toastSays(page, TEXTS.notSaved);
      await pencilEnabled(page);
    } finally {
      await closePage(page);
    }
  });
});

describe('leaving with unsaved strokes', () => {
  const ways: [string, (page: Page) => Promise<void>][] = [
    ['Keep as is', (page) => page.click(`#${ids.skip}`)],
    ['the backdrop', (page) => page.click('#backdrop')],
    ['Escape', (page) => page.keyboard.press('Escape')],
  ];

  it.each(ways)('asks first on %s', async (_, leave) => {
    const { page, box } = await openOver(GREEN_CUTOUT);
    try {
      await tap(page, box, 20, 20);
      await leave(page);
      await page.waitForSelector('#confirm-sheet[open]');
      await page.click('[data-confirm-cancel]');
      expect(await isOpen(page, ids.dialog)).toBe(true);
      expect(alphas(await pixelsAt(page, [[40, 40]]))).toEqual([0]);
      // Chromium sends a dialog's `close` with the next frame: a second ask
      // before it would find the first still open.
      await nextFrame(page);
      await leave(page);
      await page.click('[data-confirm-accept]');
      await pencilEnabled(page);
      expect(await isOpen(page, ids.dialog)).toBe(false);
      expect(await page.evaluate(() => window.saveCount)).toBe(0);
    } finally {
      await closePage(page);
    }
  });

  it('holds through repeated Escapes', async () => {
    const { page, box } = await openOver(GREEN_CUTOUT);
    try {
      await tap(page, box, 20, 20);
      for (let press = 0; press < 6; press += 1) {
        await page.keyboard.press('Escape');
      }
      expect(await isOpen(page, ids.dialog)).toBe(true);
    } finally {
      await closePage(page);
    }
  });

  it('does not ask once every change is undone', async () => {
    const { page, box } = await openOver(GREEN_CUTOUT);
    try {
      await tap(page, box, 20, 20);
      await page.click(`#${ids.undo}`);
      await page.click(`#${ids.skip}`);
      await pencilEnabled(page);
      expect(await isOpen(page, ids.dialog)).toBe(false);
    } finally {
      await closePage(page);
    }
  });
});

describe('undo and show whole photo', () => {
  it('undoes the last stroke only, one at a time', async () => {
    const { page, box } = await openOver(GREEN_CUTOUT);
    try {
      expect(await page.isDisabled(`#${ids.undo}`)).toBe(true);
      await tap(page, box, 10, 10);
      await tap(page, box, 30, 30);
      const both: [number, number][] = [
        [20, 20],
        [60, 60],
      ];
      expect(alphas(await pixelsAt(page, both))).toEqual([0, 0]);
      await page.click(`#${ids.undo}`);
      expect(alphas(await pixelsAt(page, both))).toEqual([0, 255]);
      await page.click(`#${ids.undo}`);
      expect(alphas(await pixelsAt(page, both))).toEqual([255, 255]);
      expect(await page.isDisabled(`#${ids.undo}`)).toBe(true);
    } finally {
      await closePage(page);
    }
  });

  it('keeps eight steps, and still asks when older changes remain', async () => {
    const { page, box } = await openOver(GREEN_CUTOUT);
    try {
      for (let step = 0; step < 10; step += 1) await tap(page, box, 20, 20);
      for (let step = 0; step < 8; step += 1) {
        await page.click(`#${ids.undo}`);
      }
      expect(await page.isDisabled(`#${ids.undo}`)).toBe(true);
      await page.click(`#${ids.skip}`);
      await page.waitForSelector('#confirm-sheet[open]');
    } finally {
      await closePage(page);
    }
  });

  it('paints the whole original where it lies, as one step', async () => {
    const { page } = await openOver({
      [CUTOUT_URL]: { width: 80, height: 80 },
      [ORIGINAL_URL]: { width: 40, height: 20, fill: 'rgb(255, 0, 0)' },
    });
    try {
      const points: [number, number][] = [
        [1, 21],
        [78, 58],
        [40, 10],
        [40, 70],
      ];
      await page.click(`#${ids.showWhole}`);
      expect(alphas(await pixelsAt(page, points))).toEqual([255, 255, 0, 0]);
      await page.click(`#${ids.undo}`);
      expect(alphas(await pixelsAt(page, points))).toEqual([0, 0, 0, 0]);
    } finally {
      await closePage(page);
    }
  });
});

// A photo with no cutout: the cutout's URL answers the original itself, which
// is seldom square (Photos getVariant).
describe('a photo with no cutout yet', () => {
  const RED = [255, 0, 0, 255];
  const BLUE = [0, 0, 255, 255];
  const CLEAR = [0, 0, 0, 0];

  const canvasSize = (page: Page) =>
    page.evaluate((id) => {
      const canvas = document.getElementById(id) as HTMLCanvasElement;
      return [canvas.width, canvas.height];
    }, ids.canvas);

  // The cutout red and the original blue tell which of the two a pixel is.
  // On the 80 px square: the pixels just inside and outside each side.
  const shapes: [string, number, number, [number, number][]][] = [
    [
      'portrait',
      40,
      80,
      [
        [20, 40],
        [59, 40],
        [19, 40],
        [60, 40],
      ],
    ],
    [
      'landscape',
      80,
      40,
      [
        [40, 20],
        [40, 59],
        [40, 19],
        [40, 60],
      ],
    ],
    // 39 px to share: 19 on the left, 20 on the right, as the server pads.
    [
      'an odd difference',
      41,
      80,
      [
        [19, 40],
        [59, 40],
        [18, 40],
        [60, 40],
      ],
    ],
    [
      'an odd height',
      80,
      41,
      [
        [40, 19],
        [40, 59],
        [40, 18],
        [40, 60],
      ],
    ],
  ];

  it.each(shapes)(
    'centres it on a square, where Show whole photo paints it (%s)',
    async (_, width, height, points) => {
      const { page } = await openOver({
        [CUTOUT_URL]: { width, height, fill: 'rgb(255, 0, 0)' },
        [ORIGINAL_URL]: { width, height, fill: 'rgb(0, 0, 255)' },
      });
      try {
        expect(await canvasSize(page)).toEqual([80, 80]);
        expect(await pixelsAt(page, points)).toEqual([RED, RED, CLEAR, CLEAR]);
        await page.click(`#${ids.showWhole}`);
        expect(await pixelsAt(page, points)).toEqual([
          BLUE,
          BLUE,
          CLEAR,
          CLEAR,
        ]);
      } finally {
        await closePage(page);
      }
    },
  );

  it.each([
    ['portrait', 40, 80, [22, 40], [18, 40]],
    ['landscape', 80, 40, [40, 22], [40, 18]],
  ] as const)(
    'restores up to its edge and no further (%s)',
    async (_, width, height, inside, outside) => {
      const { page, box } = await openOver({
        [CUTOUT_URL]: { width, height, fill: 'rgb(255, 0, 0)' },
        [ORIGINAL_URL]: { width, height, fill: 'rgb(0, 0, 255)' },
      });
      try {
        await page.click(`#${ids.restore}`);
        await tap(page, box, inside[0] / 2, inside[1] / 2);
        expect(await pixelsAt(page, [[...inside], [...outside]])).toEqual([
          BLUE,
          CLEAR,
        ]);
      } finally {
        await closePage(page);
      }
    },
  );

  it('gives back the erased pixels where they were', async () => {
    const photo = {
      width: 40,
      height: 80,
      fill: 'rgb(0, 0, 255)',
      corner: 'rgb(255, 0, 0)',
    };
    const { page, box } = await openOver({
      [CUTOUT_URL]: photo,
      [ORIGINAL_URL]: photo,
    });
    try {
      // Either side of the corner's right edge, and of its lower one.
      const points: [number, number][] = [
        [39, 30],
        [40, 30],
        [30, 39],
        [30, 40],
      ];
      const before = await pixelsAt(page, points);
      expect(before).toEqual([RED, BLUE, RED, BLUE]);
      await tap(page, box, 17, 17);
      expect(alphas(await pixelsAt(page, points))).toEqual([0, 0, 0, 0]);
      await page.click(`#${ids.restore}`);
      await tap(page, box, 17, 17);
      expect(await pixelsAt(page, points)).toEqual(before);
    } finally {
      await closePage(page);
    }
  });

  it('saves a square image', async () => {
    const { page } = await openOver({
      [CUTOUT_URL]: { width: 40, height: 80, fill: 'rgb(255, 0, 0)' },
    });
    try {
      await page.click(`#${ids.accept}`);
      await pencilEnabled(page);
      expect(await page.evaluate(() => window.savedSize)).toEqual([80, 80]);
    } finally {
      await closePage(page);
    }
  });

  it('counts no change for being opened', async () => {
    const { page } = await openOver({
      [CUTOUT_URL]: { width: 40, height: 80, fill: 'rgb(255, 0, 0)' },
    });
    try {
      expect(await page.isDisabled(`#${ids.undo}`)).toBe(true);
      await page.click(`#${ids.skip}`);
      await pencilEnabled(page);
      expect(await isOpen(page, ids.dialog)).toBe(false);
    } finally {
      await closePage(page);
    }
  });
});

// Size 10 screen px on a canvas drawn at half its pixels: a 20 canvas px radius.
describe('the brush', () => {
  it('erases a disc of the screen radius, scaled to the canvas, and no more', async () => {
    const { page, box } = await openOver(GREEN_CUTOUT);
    try {
      await page.mouse.move(box.x + 20, box.y + 20);
      await page.mouse.down();
      await page.mouse.up();
      expect(
        alphas(
          await pixelsAt(page, [
            [40, 40], // the centre
            [40, 55], // 15 canvas px out, inside the radius
            [40, 65], // 25 out
            [10, 10],
          ]),
        ),
      ).toEqual([0, 0, 255, 255]);
    } finally {
      await closePage(page);
    }
  });

  it('leaves no gap along a fast stroke', async () => {
    const { page, box } = await openOver(GREEN_CUTOUT);
    try {
      await page.mouse.move(box.x + 5, box.y + 20);
      await page.mouse.down();
      await page.mouse.move(box.x + 35, box.y + 20); // one event, 60 canvas px
      await page.mouse.up();
      const along = [10, 20, 30, 40, 50, 60, 70].map((x): [number, number] => [
        x,
        40,
      ]);
      expect(alphas(await pixelsAt(page, along))).toEqual(along.map(() => 0));
      expect(alphas(await pixelsAt(page, [[40, 70]]))).toEqual([255]);
    } finally {
      await closePage(page);
    }
  });

  it('restores the original where it lies on the centred square, and only there', async () => {
    // A 40 x 20 original on an 80 px cutout: it fills the band y 20..60.
    const { page, box } = await openOver({
      [CUTOUT_URL]: { width: 80, height: 80 },
      [ORIGINAL_URL]: { width: 40, height: 20, fill: 'rgb(255, 0, 0)' },
    });
    try {
      await page.click(`#${ids.restore}`);
      await page.mouse.move(box.x + 20, box.y + 12); // canvas (40, 24)
      await page.mouse.down();
      await page.mouse.up();
      const pixels = await pixelsAt(page, [
        [40, 24], // centre, in the band
        [40, 30], // in the band, inside the radius
        [40, 10], // inside the radius, above the band
        [65, 24], // in the band, 25 out
      ]);
      expect(pixels[0]).toEqual([255, 0, 0, 255]);
      expect(pixels[1]).toEqual([255, 0, 0, 255]);
      expect(alphas(pixels).slice(2)).toEqual([0, 0]);
    } finally {
      await closePage(page);
    }
  });
});

type Touch = { id: number; x: number; y: number };

/** Touch events through one CDP session: the browser's touch state is its. */
async function touchOn(page: Page) {
  const session = await page.context().newCDPSession(page);
  // A touch sent before the new dialog has been drawn reaches nothing.
  await nextFrame(page);
  await nextFrame(page);
  return (
    type: 'touchStart' | 'touchMove' | 'touchEnd' | 'touchCancel',
    touchPoints: Touch[],
  ) => session.send('Input.dispatchTouchEvent', { type, touchPoints });
}

const canvasBox = async (page: Page) =>
  (await page.locator(`#${ids.canvas}`).boundingBox())!;

const dataUrl = (page: Page) =>
  page.evaluate(
    (id) => (document.getElementById(id) as HTMLCanvasElement).toDataURL(),
    ids.canvas,
  );

/** How many canvas pixels are fully erased. */
const erased = (page: Page) =>
  page.evaluate((id) => {
    const canvas = document.getElementById(id) as HTMLCanvasElement;
    const { data } = canvas
      .getContext('2d')!
      .getImageData(0, 0, canvas.width, canvas.height);
    let count = 0;
    for (let at = 3; at < data.length; at += 4) if (data[at] === 0) count += 1;
    return count;
  }, ids.canvas);

/** Fingers 10 px either side of the canvas's centre, spread to `to` px. */
async function pinchTo(page: Page, to: number) {
  const box = await canvasBox(page);
  const touch = await touchOn(page);
  const at = (half: number) => [
    { id: 1, x: box.x + 20 - half, y: box.y + 20 },
    { id: 2, x: box.x + 20 + half, y: box.y + 20 },
  ];
  await touch('touchStart', at(10).slice(0, 1));
  await touch('touchStart', at(10));
  await touch('touchMove', at(to));
  await touch('touchEnd', []);
}

describe('with two fingers', () => {
  const opened = () => openOver(GREEN_CUTOUT, true);

  it("takes the first finger's stroke back and leaves nothing to discard", async () => {
    const { page, box } = await opened();
    try {
      const before = await dataUrl(page);
      const a = { id: 1, x: box.x + 5, y: box.y + 20 };
      const b = { id: 2, x: box.x + 35, y: box.y + 20 };
      const touch = await touchOn(page);
      await touch('touchStart', [a]);
      expect(await erased(page)).toBeGreaterThan(0);
      await touch('touchStart', [a, b]);
      await touch('touchMove', [{ ...a, x: a.x + 1 }, b]);
      await touch('touchEnd', []);
      expect(await dataUrl(page)).toBe(before);
      expect(await page.isDisabled(`#${ids.undo}`)).toBe(true);
      await page.click(`#${ids.skip}`);
      await pencilEnabled(page);
      expect(await isOpen(page, ids.dialog)).toBe(false);
    } finally {
      await closePage(page);
    }
  });

  it('lets a late second finger neither zoom nor paint a streak', async () => {
    const { page, box } = await opened();
    try {
      // Not at the canvas's top edge: Chromium's touch adjustment would give a
      // touch there to the button above.
      const a = { id: 1, x: box.x + 5, y: box.y + 20 };
      const b = { id: 2, x: box.x + 35, y: box.y + 34 };
      const touch = await touchOn(page);
      await touch('touchStart', [a]);
      expect(await erased(page)).toBeGreaterThan(0);
      const moved = { ...a, x: a.x + 20 };
      await touch('touchMove', [moved]);
      await page.waitForTimeout(300);
      await touch('touchStart', [moved, b]);
      await touch('touchMove', [moved, { ...b, x: b.x - 4 }]);
      await touch('touchEnd', []);
      expect(
        alphas(
          await pixelsAt(page, [
            [12, 40], // under finger A
            [70, 68], // under finger B
          ]),
        ),
      ).toEqual([0, 255]);
      expect((await canvasBox(page)).width).toBe(40);
      expect(await page.isEnabled(`#${ids.undo}`)).toBe(true);
    } finally {
      await closePage(page);
    }
  });

  it('zooms by their spread, up to six times, and paints nothing', async () => {
    const { page } = await opened();
    try {
      const before = await dataUrl(page);
      await pinchTo(page, 20);
      expect((await canvasBox(page)).width).toBeCloseTo(80, 0);
      expect(await page.isEnabled(`#${ids.zoomOut}`)).toBe(true);
      expect(
        await page.evaluate(
          () => document.getElementById('mask-wrapper')!.offsetHeight,
        ),
      ).toBe(40);
      expect(await dataUrl(page)).toBe(before);
      expect(await page.isDisabled(`#${ids.undo}`)).toBe(true);
    } finally {
      await closePage(page);
    }
  });

  it.each(['touchEnd', 'touchCancel'] as const)(
    'paints no dot with the finger left behind, then paints again (%s)',
    async (end) => {
      const { page, box } = await opened();
      try {
        const a = { id: 1, x: box.x + 10, y: box.y + 20 };
        const b = { id: 2, x: box.x + 30, y: box.y + 20 };
        const c = { id: 3, x: box.x + 20, y: box.y + 30 };
        const touch = await touchOn(page);
        await touch('touchStart', [a]);
        await touch('touchStart', [a, b]);
        // A third finger is ignored; then one lifts and the rest drift.
        await touch('touchStart', [a, b, c]);
        await touch('touchEnd', [b, c]);
        await touch('touchMove', [{ ...a, y: a.y + 10 }]);
        await touch(end, []);
        expect(await erased(page)).toBe(0);
        await touch('touchStart', [a]);
        await touch('touchEnd', []);
        expect(await erased(page)).toBeGreaterThan(0);
      } finally {
        await closePage(page);
      }
    },
  );

  it('pinches again with a finger put back, without painting', async () => {
    const { page, box } = await opened();
    try {
      const a = { id: 1, x: box.x + 10, y: box.y + 20 };
      const b = { id: 2, x: box.x + 30, y: box.y + 20 };
      const touch = await touchOn(page);
      await touch('touchStart', [a]);
      await touch('touchStart', [a, b]);
      await touch('touchEnd', [b]);
      await touch('touchStart', [a, { ...b, id: 3 }]);
      await touch('touchMove', [
        { ...a, x: a.x - 10 },
        { ...b, id: 3, x: b.x + 10 },
      ]);
      await touch('touchEnd', []);
      expect((await canvasBox(page)).width).toBeCloseTo(80, 0);
      expect(await erased(page)).toBe(0);
    } finally {
      await closePage(page);
    }
  });

  it('costs no undo step when the history is full', async () => {
    const { page, box } = await opened();
    try {
      for (let step = 0; step < 8; step += 1) {
        await tap(page, box, 3 + step * 4, 5);
      }
      const painted = await dataUrl(page);
      await pinchTo(page, 20);
      expect(await dataUrl(page)).toBe(painted);
      for (let step = 0; step < 8; step += 1) {
        await page.click(`#${ids.undo}`);
      }
      expect(await erased(page)).toBe(0);
      expect(await page.isDisabled(`#${ids.undo}`)).toBe(true);
    } finally {
      await closePage(page);
    }
  });

  it('changes nothing while saving', async () => {
    const { page } = await opened();
    try {
      await page.evaluate(() => (window.holdSaves = true));
      const before = await dataUrl(page);
      await page.click(`#${ids.accept}`);
      await page.waitForFunction(() => window.saveCount === 1);
      await pinchTo(page, 20);
      expect(await dataUrl(page)).toBe(before);
      await page.evaluate(() => window.releaseSave());
    } finally {
      await closePage(page);
    }
  });
});

describe('zoom', () => {
  const widthAfter = async (page: Page, id: string) => {
    await page.click(`#${id}`);
    return Math.round((await canvasBox(page)).width);
  };

  it('steps from fitted to six times and back, each button off at its end', async () => {
    const { page } = await openOver(GREEN_CUTOUT);
    try {
      expect(await page.isDisabled(`#${ids.zoomOut}`)).toBe(true);
      const widths: number[] = [];
      for (let press = 0; press < 5; press += 1) {
        widths.push(await widthAfter(page, ids.zoomIn));
      }
      expect(widths).toEqual([60, 80, 120, 160, 240]);
      expect(await page.isDisabled(`#${ids.zoomIn}`)).toBe(true);
      for (let press = 0; press < 5; press += 1) {
        await widthAfter(page, ids.zoomOut);
      }
      expect((await canvasBox(page)).width).toBe(40);
      expect(await page.isDisabled(`#${ids.zoomOut}`)).toBe(true);
      expect(await page.isEnabled(`#${ids.zoomIn}`)).toBe(true);
    } finally {
      await closePage(page);
    }
  });

  it('keeps the focus in the dialog when the button pressed turns off', async () => {
    const { page } = await openOver(GREEN_CUTOUT);
    try {
      await page.focus(`#${ids.zoomIn}`);
      for (let press = 0; press < 5; press += 1) {
        await page.keyboard.press('Enter');
      }
      expect(await page.evaluate(() => document.activeElement?.id)).toBe(
        ids.zoomOut,
      );
    } finally {
      await closePage(page);
    }
  });

  it('paints under the pointer, the disc finer by the zoom', async () => {
    const { page } = await openOver(GREEN_CUTOUT);
    try {
      await page.click(`#${ids.zoomIn}`);
      await page.click(`#${ids.zoomIn}`);
      // Twice zoomed about the middle: the wrapper shows canvas px 20..60,
      // one to a screen px, so the 10 px brush is a 10 px radius, not 20.
      const wrapper = (await page.locator('#mask-wrapper').boundingBox())!;
      await tap(page, wrapper, 10, 30);
      expect(
        alphas(
          await pixelsAt(page, [
            [30, 50],
            [30, 58],
            [30, 63],
            [43, 50],
          ]),
        ),
      ).toEqual([0, 0, 255, 255]);
      await page.click(`#${ids.undo}`);
      expect(await erased(page)).toBe(0);
      await page.click(`#${ids.showWhole}`);
      expect((await canvasBox(page)).width).toBe(80);
    } finally {
      await closePage(page);
    }
  });

  it('opens fitted again, and stays zoomed through a resize', async () => {
    const { page } = await openOver(GREEN_CUTOUT);
    try {
      await page.click(`#${ids.zoomIn}`);
      await page.setViewportSize({ width: 700, height: 400 });
      await nextFrame(page);
      expect((await canvasBox(page)).width).toBe(60);
      await page.click(`#${ids.skip}`);
      await pencilEnabled(page);
      await openEditor(page);
      expect((await canvasBox(page)).width).toBe(40);
      expect(await page.isDisabled(`#${ids.zoomOut}`)).toBe(true);
    } finally {
      await closePage(page);
    }
  });
});
