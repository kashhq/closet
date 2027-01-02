import { expect, test } from './support/fixtures';
import { addPhotographedGarment } from './support/e2e-data';
import { signIn } from './support/e2e-session';
import { MASK_EDITOR_IDS, EDIT_MASK_ID } from '../src/web/page-contract';

/**
 * Touching up a cutout on a phone, against the real app: the signal drops as
 * the strokes are saved. What only a real browser shows: the canvas keeps
 * them under the open dialog, and the save that follows swaps the server's
 * own view of the photo in.
 */

test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

test('a save with no connection keeps the editor and its strokes, and the next one lands', async ({
  page,
  context,
}) => {
  await signIn(page, 'mask-editor');
  const garmentId = await addPhotographedGarment(page, 'Green coat');
  await page.goto(`/wardrobe/${garmentId}`);

  const pencil = page.locator(`#${EDIT_MASK_ID}`);
  const dialog = page.locator(`#${MASK_EDITOR_IDS.dialog}`);
  const canvas = page.locator(`#${MASK_EDITOR_IDS.canvas}`);
  const pixels = () =>
    canvas.evaluate((element) => (element as HTMLCanvasElement).toDataURL());
  await expect(pencil).toBeVisible();
  const before = await pencil.getAttribute('data-nobg-url');
  await pencil.tap();
  await expect(dialog).toBeVisible();
  await canvas.tap();
  const painted = await pixels();

  await context.setOffline(true);
  await page.locator(`#${MASK_EDITOR_IDS.accept}`).tap();
  await expect(page.locator(`#${MASK_EDITOR_IDS.error}`)).toHaveText(
    'Not saved. Your changes are still here: try again.',
  );
  expect(await pixels()).toBe(painted);

  await context.setOffline(false);
  const view = page.waitForResponse((response) =>
    response.url().includes(`/wardrobe/${garmentId}/cutout?saved=`),
  );
  await page.locator(`#${MASK_EDITOR_IDS.accept}`).tap();
  expect((await view).ok()).toBe(true);
  await expect(dialog).toBeHidden();
  await expect(pencil).toBeEnabled();
  await expect(pencil).not.toHaveAttribute('data-nobg-url', before!);
});

test('a pinch zooms the cutout under a sheet that stays put, and paints nothing', async ({
  page,
  context,
}) => {
  await signIn(page, 'mask-editor-zoom');
  const garmentId = await addPhotographedGarment(page, 'Green scarf');
  await page.goto(`/wardrobe/${garmentId}`);
  await page.locator(`#${EDIT_MASK_ID}`).tap();
  const canvas = page.locator(`#${MASK_EDITOR_IDS.canvas}`);
  await expect(canvas).toBeVisible();
  /** The canvas's width on screen, and what must not move around it. */
  const shown = () =>
    canvas.evaluate((element) => {
      const sheet = element.closest('.modal-box')!;
      return {
        width: (element as HTMLCanvasElement).offsetWidth,
        wrapper: element.parentElement!.offsetHeight,
        sheet: [sheet.scrollHeight, sheet.scrollTop],
        page: [document.documentElement.scrollWidth, visualViewport!.scale],
      };
    });
  // The sheet has slid in, and a frame of it was drawn for touches to reach.
  await canvas.click({ trial: true });
  const fitted = await shown();
  const box = (await canvas.boundingBox())!;
  const fingers = (apart: number) =>
    [-apart, apart].map((dx, id) => ({
      id,
      x: box.x + box.width / 2 + dx,
      y: box.y + box.height / 2,
    }));

  const session = await context.newCDPSession(page);
  for (const [type, touchPoints] of [
    ['touchStart', fingers(40).slice(0, 1)],
    ['touchStart', fingers(40)],
    ['touchMove', fingers(80)],
    ['touchEnd', []],
  ] as const) {
    await session.send('Input.dispatchTouchEvent', {
      type,
      touchPoints: [...touchPoints],
    });
  }

  await expect.poll(async () => (await shown()).width).toBe(fitted.width * 2);
  expect(await shown()).toEqual({ ...fitted, width: fitted.width * 2 });
  expect(fitted.page).toEqual([390, 1]);
  await expect(page.locator(`#${MASK_EDITOR_IDS.undo}`)).toBeDisabled();
});
