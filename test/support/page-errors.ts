import { expect, type Page } from '@playwright/test';

/**
 * WebKit logs "Fetch API cannot load <url> due to access control checks."
 * when it refuses a fetch because the document is being navigated away, and
 * Playwright's WebKit reports that line as a page error although the app
 * catches the rejection: connectivity.js's /health/live probe and the install
 * dialog's /manifest.json read, cut off by the next page (#179). The app
 * fetches nothing cross-origin (the CSP's connect-src is 'self'), so the
 * line is never a real access-control failure.
 */
const REFUSED_WHILE_LEAVING =
  /Fetch API cannot load \S+ due to access control checks\./;

/**
 * Collects what went wrong in the page while a spec runs, for it to assert
 * none: uncaught errors, and with `console`, console errors too. (Native
 * dialogs fail every spec through test/support/fixtures.ts.)
 */
export function pageErrors(
  page: Page,
  options: { console?: boolean } = {},
): string[] {
  const errors: string[] = [];
  page.on('pageerror', (error) => {
    if (REFUSED_WHILE_LEAVING.test(error.stack ?? error.message)) return;
    errors.push(error.message);
  });
  if (options.console) {
    page.on('console', (message) => {
      if (message.type() !== 'error') return;
      if (REFUSED_WHILE_LEAVING.test(message.text())) return;
      errors.push(message.text());
    });
  }
  return errors;
}

/**
 * `page.goto` once the page's own htmx loads have answered: none in flight
 * (`htmx-request` is on each request's indicator) and no slot still waiting
 * to replace itself (`hx-trigger="load"` with `outerHTML`: the calendar's
 * weather line, whose request starts only once a swap that brought it has
 * settled). A request a navigation cuts off is an XHR error in WebKit,
 * which htmx logs as `htmx:sendError`, a console error pageErrors keeps,
 * where Chromium's is a silent abort (#978; docs/testing-webkit.md). A spec
 * collecting console errors that navigates away from such a page goes
 * through this.
 */
export async function gotoWhenIdle(page: Page, url: string): Promise<void> {
  await expect(
    page.locator('.htmx-request, [hx-trigger="load"][hx-swap="outerHTML"]'),
  ).toHaveCount(0);
  await page.goto(url);
}
