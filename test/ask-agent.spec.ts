import { type Page, type Request } from '@playwright/test';
import { answerAsAgent } from './support/e2e-agent';
import { expect, test } from './support/fixtures';
import { setReachable, setWritesReachable } from './support/connectivity';
import { createGarment, createOutfit } from './support/e2e-data';
import { E2E_PASSWORD, SAME_ORIGIN, signIn } from './support/e2e-session';
import { householdToday } from './support/household-today';
import { pageErrors } from './support/page-errors';

/**
 * "Ask your agent" offline (#1286; docs/plans/2026-11-27-mcp-oauth.md
 * section 3.4), as the installed app on a phone: what only a real browser
 * shows is the outbox's half, the sheet's ask queued while the heartbeat
 * fails, its "Waiting to sync" (a reload too), and the replay on reconnect landing on
 * Today. The routes, the replay's idempotence and the markup are
 * test/integration/queued-writes.spec.ts's and authorization-account.spec.ts's.
 *
 * The same scenario then leaves Today in the background and comes back
 * (src/web/shell/freshness.md): the sheet's typed text is what a refresh on
 * return must not swap away. The page's clock jumps the hours.
 */

// The worker blocked, as in offline-writes.spec.ts: connectivity.js runs
// the same without one, and WebKit would send the heartbeat past the route.
test.use({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });

/** The app sent to the background, or brought back, as the page sees it. */
function setVisible(page: Page, visible: boolean) {
  return page.evaluate(
    (state) => {
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        get: () => state,
      });
      document.dispatchEvent(new Event('visibilitychange'));
    },
    visible ? 'visible' : 'hidden',
  );
}

test('an ask queued offline syncs on reconnect, and Today left open catches up', async ({
  page,
}) => {
  await page.clock.install();
  const errors = pageErrors(page);
  await signIn(page, 'ask-agent');
  // A closet that dresses: the first-run path offers only adding garments.
  const tee = await createGarment(page, 'White tee');
  const chinos = await createGarment(page, 'Navy chinos', 'bottoms');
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

  await test.step('a page left on screen is asked about again on return', async () => {
    const morning = await createOutfit(page, 'Morning look', tee);
    const office = await createOutfit(page, 'Office look', chinos);
    /** Another client of the account plans an outfit for today. */
    const planElsewhere = async (outfitId: number, occasion: string) =>
      expect(
        (
          await page.request.post('/calendar', {
            form: {
              outfitId: String(outfitId),
              date: householdToday(),
              occasion,
            },
            headers: SAME_ORIGIN,
          })
        ).ok(),
      ).toBe(true);
    const away = async (
      duration: string,
      meanwhile?: () => Promise<unknown>,
    ) => {
      await setVisible(page, false);
      await meanwhile?.();
      await page.clock.fastForward(duration);
      await setVisible(page, true);
    };
    let pageRequests = 0;
    const count = (request: Request) => {
      if (new URL(request.url()).pathname === '/') pageRequests += 1;
    };
    const planned = page.locator('main').getByText('Morning look').first();
    const freshness = page.locator('#freshness');

    page.on('request', count);
    await page.goto('/');
    await away('00:20', () => planElsewhere(morning, 'daytime'));
    await expect(planned).toBeHidden();
    expect(pageRequests).toBe(1);

    // Hours later: swapped in by itself, though tapped before it was left.
    await page.locator('#today-body').click({ position: { x: 5, y: 5 } });
    await away('10:00:00');
    await expect(planned).toBeVisible();
    await expect(freshness).toBeHidden();
    expect(pageRequests).toBe(2);
    page.off('request', count);

    // Text typed in the sheet, closed over it: offered, and kept.
    const open = ask.getByRole('button', { name: 'Ask your agent' });
    const words = sheet.getByLabel('What should your agent do?');
    await open.click();
    await words.fill('Something for the rain');
    await page.keyboard.press('Escape');
    await away('10:00:00', () => planElsewhere(office, 'work'));
    await expect(
      page.locator('#toast-host').getByText('Newer version of this page'),
    ).toBeVisible();
    await open.click();
    await expect(words).toHaveValue('Something for the rain');

    // The server out of reach: the page says how old it is, and asks again
    // once back online.
    await page.goto('/');
    const isToday = (url: URL) => url.pathname === '/';
    await page.route(isToday, (route) => route.abort());
    await away('10:00:00');
    await expect(freshness).toHaveText('Updated 10 hours ago');
    await page.unroute(isToday);
    await setReachable(page, false);
    await setReachable(page, true);
    await expect(freshness).toBeHidden();
  });
  expect(errors).toEqual([]);
});

test('a reply to an answer queued offline says so, and links once synced', async ({
  page,
}) => {
  const errors = pageErrors(page);
  await signIn(page, 'ask-reply');
  const asked = await page.request.post('/requests', {
    form: { body: 'Boots for Friday?' },
    headers: SAME_ORIGIN,
  });
  const url = new URL(asked.url()).pathname;
  const id = Number(url.split('/')[2]);
  await answerAsAgent(page, E2E_PASSWORD, id, 'Suede or leather?');
  await page.goto(url);
  const reply = page.locator('[data-reply-form]');

  await setWritesReachable(page, false);
  await reply.getByLabel('Reply').fill('Leather');
  await reply.getByRole('button', { name: 'Send' }).click();
  // Flipped, on a reload too, so nothing is sent twice.
  await expect(reply.getByText('Replied')).toBeFocused();
  await expect(reply.getByText('Waiting to sync')).toBeVisible();
  await page.reload();
  await expect(reply.getByText('Replied')).toBeVisible();
  await expect(reply.getByLabel('Reply')).toBeHidden();

  await setWritesReachable(page, true);
  await expect(page.locator('#toast-host')).toContainText('1 change saved');
  await page.reload();
  await expect(page.locator('[data-request-reply]')).toContainText(
    'You replied: Leather',
  );
  await page.locator('[data-request-reply] a').click();
  await expect(page.locator('[data-request-earlier]')).toContainText(
    'Suede or leather?',
  );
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
      // Redefined below, as a page with no clipboard.
      configurable: true,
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

  // Refused both ways: the text is selected instead.
  await page.evaluate(() => {
    document.documentElement.dataset.refuse = '';
    document.execCommand = () => false;
    getSelection()?.removeAllRanges();
  });
  await copy.click();
  await expect
    .poll(() => page.evaluate(() => getSelection()?.toString()))
    .toContain('Thanks');

  // Over plain HTTP there is no clipboard: the button is there and copies.
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', { value: undefined });
    document.addEventListener('copy', () => {
      const field = document.activeElement as HTMLTextAreaElement;
      document.documentElement.dataset.copied = field.value;
    });
  });
  await page.reload();
  await copy.click();
  await expect(page.locator('#toast-host')).toContainText('Text copied');
  expect(await page.locator('html').getAttribute('data-copied')).toBe(typed);

  await notice.getByRole('button', { name: 'Dismiss' }).click();
  await expect(notice).toBeHidden();
  await expect(kept).toHaveCount(0);
  expect(errors).toEqual([]);
});
