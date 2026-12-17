import { execFileSync } from 'node:child_process';
import type { Browser, Page } from '@playwright/test';
import { setWritesReachable } from './support/connectivity';
import { expect, test } from './support/fixtures';
import { SAME_ORIGIN } from './support/e2e-session';
import { pageErrors } from './support/page-errors';
import { expectTouchTargets } from './support/touch-targets';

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

/**
 * Every option card's box on a need's page (`[data-option]`), in the
 * page's coordinates (a tap may scroll the page, never move a card).
 */
async function cardBoxes(page: Page): Promise<number[][]> {
  return page.locator('[data-option]').evaluateAll((cards) =>
    cards.map((card) => {
      const box = card.getBoundingClientRect();
      return [box.x, box.y + window.scrollY, box.width, box.height];
    }),
  );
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
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 390, height: 844 });
  const errors = pageErrors(page);
  seedDemo();
  await signInAsDemo(page);
  const sessionPath = await openSession(page);
  await besideTheReview(page);
  await page.goto(sessionPath);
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
  // The width is used (#1395): the outfits fill a column beside the needs.
  const needs = await page.locator('#session-needs').boundingBox();
  const outfits = await page.locator('#session-outfits').boundingBox();
  expect(outfits!.x).toBeGreaterThan(needs!.x + needs!.width);
  expect(outfits!.y).toBeLessThan(needs!.y + needs!.height);
  expect(outfits!.x + outfits!.width - needs!.x).toBeGreaterThan(1000);
  // Not for me opens a sheet (#1394): the option cards share aligned rows,
  // so nothing of theirs may move while it is open.
  await page.locator('main [data-standing="to-decide"] a').first().click();
  await expect(page).toHaveURL(/\/wardrobe\/wishlist\/needs\/\d+/);
  const options = page.locator('[data-option]');
  await expect(options.first()).toBeVisible();
  const before = await cardBoxes(page);
  await options.first().getByRole('button', { name: 'Not for me' }).click();
  await expect(options.first().getByRole('dialog')).toBeInViewport();
  expect(await cardBoxes(page)).toEqual(before);
  await page.keyboard.press('Escape');
  await expect(options.first().getByRole('dialog')).toBeHidden();
  await page.goto(sessionPath);
  await walk(page, sessionPath, true);
  expect(errors).toEqual([]);
});

test('a phone loves an outfit and chooses its pieces from the session page', async ({
  browser,
  page,
}) => {
  test.setTimeout(60_000);
  await page.setViewportSize({ width: 390, height: 844 });
  const errors = pageErrors(page);
  seedDemo();
  await signInAsDemo(page);
  const sessionPath = await openSession(page);
  // Stacked on the phone: the needs, then the outfits, nothing wider.
  const outfits = page.locator('#session-outfits');
  expect((await outfits.boundingBox())!.y).toBeGreaterThan(
    (await page.locator('#session-needs').boundingBox())!.y,
  );
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(390);
  // One waiting on the owner, with pieces to buy: Love it, choose its pieces.
  const card = outfits
    .locator('[data-agent-outfit]')
    .filter({
      has: page.locator('[data-agent-primary="love-and-choose"]'),
    })
    .first();
  const id = await card.getAttribute('data-agent-outfit');
  await card
    .getByRole('button', { name: 'Love it, choose its pieces' })
    .click();
  await expect(page.locator('#toast-host')).toContainText('Loved');
  await expect(page).toHaveURL(sessionPath);
  // Loved, its pieces chosen: more needs decided than the seed's one.
  const loved = page.locator(`[data-agent-outfit="${id}"]`);
  await expect(loved).toHaveAttribute('data-reaction', 'loved');
  await expect(loved.locator('[data-agent-primary="choose"]')).toBeVisible();
  await expect(page.locator('[data-review-progress]')).not.toContainText(
    '1 of 12 needs decided',
  );
  await expectNeedAndGarmentTapTargets(browser, page);
  expect(errors).toEqual([]);
});

/**
 * Not for me and the toast's Undo (#1394, plan section 7): the reasons
 * first, a radio choice that sends nothing by itself, the note optional,
 * one Send; the toast's Undo, an htmx post from the status region, brings
 * the option back. A need set aside leads on to the next need.
 */
test('a phone declines options with and without a note, undoes from the toast, and sets a need aside', async ({
  page,
}) => {
  test.setTimeout(60_000);
  await page.setViewportSize({ width: 390, height: 844 });
  const errors = pageErrors(page);
  seedDemo();
  await signInAsDemo(page);
  await openSession(page);
  await page.locator('main [data-standing="to-decide"] a').first().click();
  await expect(page).toHaveURL(/\/wardrobe\/wishlist\/needs\/\d+/);
  const needPath = new URL(page.url()).pathname;
  const toast = page.locator('#toast-host');

  // With a note: a reason tapped sends nothing until Send.
  const first = page.locator('[data-option]').first();
  const optionId = await first.getAttribute('data-option');
  const before = await cardBoxes(page);
  await first.getByRole('button', { name: 'Not for me' }).click();
  // A sheet (#1394): the cards keep their boxes, the sheet is on screen.
  await expect(first.getByRole('dialog')).toBeInViewport();
  expect(await cardBoxes(page)).toEqual(before);
  await first.getByRole('radio', { name: 'The colour' }).check();
  await expect(page).toHaveURL(needPath);
  await first
    .getByLabel('A note for your agent (optional)')
    .fill('Too close to my navy one');
  await first.getByRole('button', { name: 'Send' }).click();
  await expect(toast).toContainText('Option set aside');
  await expect(page.locator(`[data-option="${optionId}"]`)).toHaveCount(0);

  // Undo from the toast: the option is back, on the same page.
  await toast.getByRole('button', { name: 'Undo' }).click();
  await expect(toast).toContainText('Back on your list');
  await expect(page.locator(`[data-option="${optionId}"]`)).toHaveCount(1);
  await expect(page).toHaveURL(needPath);

  // Without a note: a reason and Send.
  const again = page.locator(`[data-option="${optionId}"]`);
  await again.getByRole('button', { name: 'Not for me' }).click();
  await again.getByRole('radio', { name: 'Too pricey' }).check();
  await again.getByRole('button', { name: 'Send' }).click();
  await expect(toast).toContainText('Option set aside');
  await expect(toast.getByRole('button', { name: 'Undo' })).toBeVisible();

  // The whole need set aside: on to the next need, with its Undo.
  const footer = page
    .locator('footer')
    .filter({ hasText: 'Not this need right now' });
  await footer.getByRole('button', { name: 'Not this need right now' }).click();
  await footer.getByRole('radio', { name: 'Not now' }).check();
  await footer.getByRole('button', { name: 'Send' }).click();
  await expect(toast).toContainText('Need set aside');
  await expect(toast.getByRole('button', { name: 'Undo' })).toBeVisible();
  await expect(page).toHaveURL(/\/wardrobe\/wishlist\/needs\/\d+/);
  await expect(page).not.toHaveURL(needPath);
  await expect(page.locator('[data-option]').first()).toBeVisible();
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(390);
  expect(errors).toEqual([]);
});

// Questions answered in place (#1396, plan section 6): the seeded round's
// three questions each take an answer. What only a real browser shows is
// the native post landing back at its question, and offline the outbox
// queueing the answer under its own question and replaying it. The rows,
// refusals and replay's idempotence are test/integration/agent-requests.spec.ts's.
test.describe('answering the agent’s questions', () => {
  // As ask-agent.spec.ts: connectivity.js runs the same without a worker.
  test.use({ serviceWorkers: 'block' });

  test('a phone answers one question, then another offline that syncs on reconnect', async ({
    page,
  }) => {
    test.setTimeout(60_000);
    await page.setViewportSize({ width: 390, height: 844 });
    const errors = pageErrors(page);
    seedDemo();
    await signInAsDemo(page);
    const sessionPath = await openSession(page);
    const question = (n: number) => page.locator(`[data-question="${n}"]`);
    await expect(page.locator('[data-question]')).toHaveCount(3);

    await question(1).getByLabel('Your answer').fill('Merino, never scratchy');
    await question(1).getByRole('button', { name: 'Send' }).click();
    await expect(page).toHaveURL(new RegExp(`${sessionPath}#question-\\d+-1$`));
    await expect(
      question(1).locator('[data-answer-status="open"]'),
    ).toContainText('Sent, waiting for your agent');
    await expect(question(1).getByLabel('Your answer')).toHaveCount(0);

    await setWritesReachable(page, false);
    await question(2).getByLabel('Your answer').fill('No heels, please');
    await question(2).getByRole('button', { name: 'Send' }).click();
    await expect(question(2).getByText('Waiting to sync')).toBeVisible();
    await expect(question(3).getByText('Waiting to sync')).toBeHidden();
    // #1420: the queued answer takes the field's place, so no second one
    // can be queued for the question, on a copy that never saw the tap too.
    const queued = question(2).locator('[data-answer-queued]');
    await expect(queued).toHaveText('Answered');
    await expect(question(2).getByLabel('Your answer')).toHaveCount(0);
    await expect(question(2).getByRole('button', { name: 'Send' })).toHaveCount(
      0,
    );
    await expect(question(3).getByLabel('Your answer')).toBeVisible();
    await page.reload();
    await expect(queued).toHaveText('Answered');
    await expect(question(2).getByText('Waiting to sync')).toBeVisible();
    await expect(question(2).getByLabel('Your answer')).toHaveCount(0);

    await setWritesReachable(page, true);
    await expect(page.locator('#toast-host')).toContainText('1 change saved');
    // Saved, the region keeps "Answered" until the server's page shows the
    // answer (freshness.js swaps or offers it): the field never comes back.
    await expect(question(2).getByText('Waiting to sync')).toBeHidden();
    await expect(question(2).getByLabel('Your answer')).toHaveCount(0);
    await page.reload();
    // Replayed once: one answer under the question.
    await expect(question(2).locator('[data-answer]')).toHaveCount(1);
    await expect(
      question(2).locator('[data-answer-status="open"]'),
    ).toContainText('No heels, please');
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(390);

    // A replay refused for good puts the field back with what was typed.
    await setWritesReachable(page, false);
    await question(3).getByLabel('Your answer').fill('Flats only');
    await question(3).getByRole('button', { name: 'Send' }).click();
    await expect(question(3).locator('[data-answer-queued]')).toBeFocused();
    await page.route('**/requests', (route) =>
      route.request().method() === 'POST'
        ? route.fulfill({ status: 404 })
        : route.fallback(),
    );
    await setWritesReachable(page, true);
    await expect(question(3).getByLabel('Your answer')).toHaveValue(
      'Flats only',
    );
    await expect(question(3).locator('[data-answer-queued]')).toHaveCount(0);
    expect(errors).toEqual([]);
  });
});

/**
 * The screens beside the review (#1399), at 390 px, before the walk (the
 * demo account's sign-ins are rate limited, so no test of their own): a
 * card strip's step clear of the text, an option's price and decision on
 * the first screen above the dock, and the requests list asking from its
 * own button and previewing an answer on one line.
 */
async function besideTheReview(page: Page): Promise<void> {
  await page.locator('main [data-standing="to-decide"] a').first().click();
  // A card strip's step sits over the option's photo, clear of its text.
  const next = page
    .locator('.snap-strip-frame', { has: page.locator('[data-option]') })
    .locator('[data-snap-step="1"]');
  await expect(next).toBeVisible();
  // Both boxes in one task: the page may still scroll between two reads.
  const [step, photo] = await next.evaluate((button) => {
    const card = button.parentElement!.querySelector('[data-option]')!;
    return [button, card.firstElementChild!].map((el) => {
      const box = el.getBoundingClientRect();
      return { top: box.top, bottom: box.bottom };
    });
  });
  expect(step.top).toBeGreaterThanOrEqual(photo.top);
  expect(step.bottom).toBeLessThanOrEqual(photo.bottom);
  const option = await page
    .locator('[data-option]')
    .first()
    .getAttribute('data-option');
  await page.goto(`/wardrobe/${option}`);
  const dockTop = (await page.locator('.dock').boundingBox())!.y;
  const decision = page.locator('[data-suggestion-actions]');
  await expect(
    decision.getByRole('button', { name: 'This one' }),
  ).toBeVisible();
  const decided = (await decision.boundingBox())!;
  expect(decided.y + decided.height).toBeLessThanOrEqual(dockTop);
  const price = (await page
    .locator('[data-suggestion-state] [data-budget]')
    .boundingBox())!;
  expect(price.y + price.height).toBeLessThanOrEqual(dockTop);

  await page.goto('/requests');
  await page.getByRole('button', { name: 'Ask your agent' }).click();
  const sheet = page.getByRole('dialog', { name: 'Ask your agent' });
  await sheet
    .getByLabel('What should your agent do?')
    .fill('Is the camel coat worth it over the navy one?');
  await sheet.getByRole('button', { name: 'Ask', exact: true }).click();
  await expect(page).toHaveURL(/\/requests\/\d+$/);
  const id = Number(/\/requests\/(\d+)$/.exec(page.url())![1]);
  const minted = await page.request.post('/auth/tokens', {
    data: { name: 'Review Claude', currentPassword: PASSWORD, writes: 'on' },
    headers: SAME_ORIGIN,
  });
  const token = /closet_[A-Za-z0-9_-]{43}/.exec(await minted.text())![0];
  const answered = await page.request.post('/mcp', {
    headers: {
      authorization: `Bearer ${token}`,
      accept: 'application/json, text/event-stream',
    },
    data: {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'answer_agent_request',
        arguments: {
          id,
          answer:
            'The camel one: it goes with 50 outfits.\nThe navy one adds 12.',
        },
      },
    },
  });
  expect(answered.ok()).toBe(true);
  await page.goto('/requests');
  const row = page.locator(`[data-request="${id}"]`);
  await expect(row.locator('[data-request-status="answered"]')).toBeVisible();
  const preview = row.locator('[data-request-preview]');
  await expect(preview).toContainText(
    'The camel one: it goes with 50 outfits.',
  );
  // One line: the answer's second line is clamped away.
  const lineHeight = await preview.evaluate((el) =>
    parseFloat(getComputedStyle(el).lineHeight),
  );
  expect((await preview.boundingBox())!.height).toBeLessThanOrEqual(
    lineHeight + 1,
  );
  await expect(
    page.getByRole('button', { name: 'Ask your agent' }),
  ).toBeVisible();
}

/**
 * Tap targets (#1463): on a decided need's page Previous, View product and
 * Bought a different one, and on the garment page behind its pick the
 * Pairs with links, each take a 44 px fingertip (tapMisses). It runs in a
 * touch context holding the signed-in session's own cookies: this file
 * spends the demo account's sign-in budget (SIGN_IN_ACCOUNT_LIMIT, 5 a
 * minute), so it never signs in again.
 */
async function expectNeedAndGarmentTapTargets(
  browser: Browser,
  page: Page,
): Promise<void> {
  const context = await browser.newContext({
    baseURL: new URL(page.url()).origin,
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    storageState: await page.context().storageState(),
  });
  const phone = await context.newPage();
  await phone.goto('/wardrobe/wishlist');
  await phone
    .locator('a[href^="/wardrobe/wishlist/sessions/"]')
    .first()
    .click();
  await phone.locator('main [data-standing="to-decide"] a').first().click();
  const decide = async (): Promise<string> => {
    await expect(phone).toHaveURL(/\/wardrobe\/wishlist\/needs\/\d+/);
    const needPath = new URL(phone.url()).pathname;
    await phone
      .locator('[data-option]')
      .filter({ has: phone.locator('[data-agent-pick]') })
      .getByRole('button', { name: 'This one' })
      .click();
    await expect(phone).not.toHaveURL(needPath);
    return needPath;
  };
  await decide();
  await phone.goto(await decide());
  for (const name of [/Previous/, /View product/, 'Bought a different one']) {
    await expect(phone.getByRole('link', { name })).toBeVisible();
  }
  await shot(phone, 'need');
  await expectTouchTargets(phone, '[data-review-steps] a, main a.btn');

  await phone.getByRole('link', { name: 'Details' }).first().click();
  await expect(phone.locator('[data-goes-with-role] a').first()).toBeVisible();
  await shot(phone, 'garment');
  await expectTouchTargets(phone, '[data-goes-with-role] a');
  await context.close();
}

/** Screenshots for a PR when SHOT_PREFIX is set; nothing otherwise. */
async function shot(page: Page, name: string): Promise<void> {
  const prefix = process.env.SHOT_PREFIX;
  if (prefix) await page.screenshot({ path: `${prefix}-${name}.png` });
}
