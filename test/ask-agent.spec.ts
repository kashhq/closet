import { expect, test } from './support/fixtures';
import { setWritesReachable } from './support/connectivity';
import { createGarment } from './support/e2e-data';
import { SAME_ORIGIN, signIn } from './support/e2e-session';
import { pageErrors } from './support/page-errors';

/**
 * "Ask your agent" offline (#1286; docs/plans/2026-11-27-mcp-oauth.md
 * section 3.4), as the installed app on a phone: what only a real browser
 * shows is the outbox's half, the sheet's ask queued while the heartbeat
 * fails, its "Waiting to sync" (a reload too), and the replay on reconnect landing on
 * Today. The routes, the replay's idempotence and the markup are
 * test/integration/queued-writes.spec.ts's and authorization-account.spec.ts's.
 */

// The worker blocked, as in offline-writes.spec.ts: connectivity.js runs
// the same without one, and WebKit would send the heartbeat past the route.
test.use({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });

test('an ask queued offline syncs on reconnect and shows on Today', async ({
  page,
}) => {
  const errors = pageErrors(page);
  await signIn(page, 'ask-agent');
  // A closet that dresses: the first-run path offers only adding garments.
  await createGarment(page, 'White tee');
  await createGarment(page, 'Navy chinos', 'bottoms');
  await page.goto('/');
  const ask = page.locator('[data-ask-agent="today"]');
  const sheet = page.getByRole('dialog', { name: 'Ask your agent' });

  await setWritesReachable(page, false);
  await ask.getByRole('button', { name: 'Ask your agent' }).click();
  await sheet
    .getByLabel('What should your agent do?')
    .fill('What should I wear to the dinner tonight?');
  await sheet.getByRole('button', { name: 'Ask', exact: true }).click();
  // Queued: the sheet closes, the region and the banner say it waits.
  await expect(sheet).toBeHidden();
  await expect(ask.getByText('Waiting to sync')).toBeVisible();
  await expect(page.locator('#outbox-banner')).toContainText(
    '1 change waiting to sync',
  );
  // A copy that never saw the tap (its form's client id is the markup's
  // empty one) still finds the queued ask by its sheet.
  await page.reload();
  await expect(ask.getByText('Waiting to sync')).toBeVisible();

  await setWritesReachable(page, true);
  await expect(page.locator('#toast-host')).toContainText('1 change saved');
  await expect(ask.getByText('Waiting to sync')).toBeHidden();
  // Untouched since the reload, the page takes the server's newer copy
  // itself (freshness.js), the card with it.
  const card = page.locator('[data-today-requests="1"]');
  await expect(card).toContainText('What should I wear to the dinner tonight?');
  await expect(card).toContainText('Sent');
  await expect(card.locator('[data-no-agent]')).toBeVisible();
  expect(errors).toEqual([]);
});

test('an ask that cannot be sent keeps its text readable and copyable', async ({
  page,
}) => {
  const errors = pageErrors(page);
  // The clipboard as the test reads it: WebKit grants no clipboard
  // permission, and a refusal is wanted too.
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', {
      value: {
        writeText: (value: string) => {
          const root = document.documentElement;
          if ('refuse' in root.dataset) {
            return Promise.reject(new Error('refused'));
          }
          root.dataset.copied = value;
          return Promise.resolve();
        },
      },
    });
  });
  await signIn(page, 'ask-lost');
  const garment = await createGarment(page, 'Navy chinos', 'bottoms');
  await page.goto(`/wardrobe/${garment}`);
  const ask = page.locator('[data-ask-agent="garment"]');
  const sheet = page.getByRole('dialog', { name: 'Ask your agent' });
  const typed = `Hem these to <b>ankle</b> length?\n${'x'.repeat(200)}\n\n\n\n\n\nThanks`;

  await setWritesReachable(page, false);
  await ask.getByRole('button', { name: 'Ask your agent' }).click();
  await sheet.getByLabel('What should your agent do?').fill(typed);
  await sheet.getByRole('button', { name: 'Ask', exact: true }).click();
  await expect(sheet).toBeHidden();
  const removed = await page.request.delete(`/wardrobe/${garment}`, {
    headers: SAME_ORIGIN,
  });
  expect(removed.ok()).toBe(true);
  await setWritesReachable(page, true);

  const notice = page.locator('#outbox-notice');
  await expect(notice).toContainText('not saved, it was deleted');
  const kept = notice.locator('[data-outbox-text]');
  // As typed: markup is plain characters, line breaks kept, bounded height.
  expect(await kept.textContent()).toBe(typed);
  await expect(kept.locator('b')).toHaveCount(0);
  await expect(kept).toHaveCSS('white-space', 'pre-wrap');
  expect(
    await kept.evaluate((el) => ({
      wide: el.scrollWidth > el.clientWidth,
      tall: el.scrollHeight > el.clientHeight,
      // The fixed stack clips what overflows it, so the page never scrolls.
      offScreen: el.getBoundingClientRect().right > window.innerWidth,
    })),
  ).toEqual({ wide: false, tall: true, offScreen: false });

  // A redraw of an unchanged notice keeps what the person selected.
  await kept.selectText();
  await page.evaluate(() =>
    document.dispatchEvent(new Event('freshness:change')),
  );
  // The redraw reads the store first, and changes nothing to wait on.
  await page.waitForTimeout(500);
  expect(await page.evaluate(() => getSelection()?.toString())).toContain(
    'Thanks',
  );

  const copy = notice.getByRole('button', { name: 'Copy' });
  await copy.click();
  await expect(page.locator('#toast-host')).toContainText('Text copied');
  expect(await page.locator('html').getAttribute('data-copied')).toBe(typed);

  // Refused by the browser: the text is selected instead.
  await page.evaluate(() => {
    document.documentElement.dataset.refuse = '';
    getSelection()?.removeAllRanges();
  });
  await copy.click();
  await expect
    .poll(() => page.evaluate(() => getSelection()?.toString()))
    .toContain('Thanks');

  await notice.getByRole('button', { name: 'Dismiss' }).click();
  await expect(notice).toBeHidden();
  await expect(kept).toHaveCount(0);
  expect(errors).toEqual([]);
});
