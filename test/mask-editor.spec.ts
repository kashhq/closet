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
