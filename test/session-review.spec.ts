import { execFileSync } from 'node:child_process';
import type { Page } from '@playwright/test';
import { expect, test } from './support/fixtures';
import { pageErrors } from './support/page-errors';

/**
 * The review queue (#1393; docs/plans/2026-12-15-session-review.md,
 * sections 4.1 to 4.3) walked start to finish on the demo persona's seeded
 * session, production's shape (12 needs, one already chosen): what only a
 * real browser shows is each This one's native post landing on the next
 * need with its toast, until the session's page says every need is
 * decided; at 1440 px the session's list stays beside the need, its row
 * marked current. The redirects, the rows and the statements are
 * test/integration/agent-inbox.spec.ts's.
 *
 * The seed writes the demo persona into the server's database, so the file
 * is serial and each test re-seeds it (`--reset`) before it walks: neither a
 * retry nor the other width inherits a session already decided.
 */

const PASSWORD = 'Closet-demo-1';
const DEMO = 'demo@closet.invalid';

test.describe.configure({ mode: 'serial' });

function seedDemo(): void {
  execFileSync(
    'node',
    [
      'dist/seed/seed.cli.js',
      '--persona',
      'demo',
      '--reset',
      '--password-stdin',
    ],
    { input: `${PASSWORD}\n`, stdio: ['pipe', 'ignore', 'inherit'] },
  );
}

async function signInAsDemo(page: Page): Promise<void> {
  await page.goto('/auth/login');
  await page.getByLabel('Email').fill(DEMO);
  await page.getByLabel('Password').fill(PASSWORD);
  await Promise.all([
    page.waitForURL((url) => !url.pathname.startsWith('/auth')),
    page.getByRole('button', { name: 'Sign in' }).click(),
  ]);
}

/** The seeded session's page, reached from the inbox as the owner would. */
async function openSession(page: Page): Promise<string> {
  await page.goto('/wardrobe/wishlist');
  const link = page.locator('a[href^="/wardrobe/wishlist/sessions/"]').first();
  const href = (await link.getAttribute('href'))!;
  await page.goto(href);
  await expect(page.locator('[data-review-progress]')).toContainText(
    '1 of 12 needs decided',
  );
  return href;
}

/**
 * This one on the agent's pick of every need, from the first one to decide:
 * each lands on the next need (or the session once none is left) with the
 * toast. `besideList`: the list is beside the need, its row current.
 */
async function walk(
  page: Page,
  sessionPath: string,
  besideList: boolean,
): Promise<void> {
  await page.locator('main [data-standing="to-decide"] a').first().click();
  for (let decided = 0; decided < 11; decided += 1) {
    await expect(page).toHaveURL(/\/wardrobe\/wishlist\/needs\/\d+/);
    const needPath = new URL(page.url()).pathname;
    const list = page.getByRole('navigation', { name: /^The needs of / });
    if (besideList) {
      await expect(list).toBeVisible();
      await expect(list.locator('[aria-current="page"]')).toHaveAttribute(
        'href',
        needPath,
      );
    } else {
      await expect(list).toBeHidden();
    }
    const pick = page.locator('[data-option]').filter({
      has: page.locator('[data-agent-pick]'),
    });
    await expect(pick).toHaveCount(1);
    await pick.getByRole('button', { name: 'This one' }).click();
    await expect(page.locator('#toast-host')).toContainText('Chosen');
    if (decided < 10) await expect(page).not.toHaveURL(needPath);
  }
  await expect(page).toHaveURL(sessionPath);
  await expect(page.locator('[data-review-progress]')).toContainText(
    '12 of 12 needs decided',
  );
  await expect(page.locator('[data-standing="to-decide"]')).toHaveCount(0);
}

test('a phone reviews the session start to finish, one need after another', async ({
  page,
}) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 390, height: 844 });
  const errors = pageErrors(page);
  seedDemo();
  await signInAsDemo(page);
  const sessionPath = await openSession(page);
  await walk(page, sessionPath, false);
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(390);
  expect(errors).toEqual([]);
});

test('a desktop reviews it with the session’s list beside each need', async ({
  page,
}) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 1440, height: 1000 });
  const errors = pageErrors(page);
  seedDemo();
  await signInAsDemo(page);
  const sessionPath = await openSession(page);
  await walk(page, sessionPath, true);
  expect(errors).toEqual([]);
});
