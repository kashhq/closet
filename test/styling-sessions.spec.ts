import type { Page } from '@playwright/test';
import { expect, test } from './support/fixtures';
import { createGarment } from './support/e2e-data';
import { E2E_PASSWORD, SAME_ORIGIN, signIn } from './support/e2e-session';
import { pageErrors } from './support/page-errors';
import { expectTouchTargets } from './support/touch-targets';

/**
 * The Wishlist inbox by styling session (#1359 PR B2; docs/plans/
 * 2026-11-30-styling-sessions.md, sections 6.1 and 6.3), as the installed
 * app on a phone: what only a real browser shows is the two sessions'
 * sections at 390 px, Set aside's native post landing with its toast, and
 * the toast's Undo (an htmx post answered with the page's own navigation)
 * bringing the session back. The sections, the moves' rows and the
 * statement counts are test/integration/agent-inbox.spec.ts's. And Today's
 * session card at its fullest (#1359 PR C, plan section 7): three rows still
 * leave the day's first row on the first screen.
 */

test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

/** One MCP tool call as the agent makes it, answering its structured result. */
async function callTool<T>(
  page: Page,
  token: string,
  name: string,
  args: Record<string, unknown>,
): Promise<T> {
  const res = await page.request.post('/mcp', {
    headers: {
      authorization: `Bearer ${token}`,
      accept: 'application/json, text/event-stream',
    },
    data: {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args },
    },
  });
  expect(res.ok(), name).toBe(true);
  const body = (await res.json()) as {
    result: { isError?: boolean; content: { text: string }[] };
  };
  expect(
    body.result.isError,
    `${name}: ${body.result.content[0]?.text}`,
  ).not.toBe(true);
  return JSON.parse(body.result.content[0].text) as T;
}

/** An agent token that can make changes, minted on the signed-in page. */
async function mintAgent(page: Page): Promise<string> {
  const minted = await page.request.post('/auth/tokens', {
    data: { name: 'Stylist', currentPassword: E2E_PASSWORD, writes: 'on' },
    headers: SAME_ORIGIN,
  });
  expect(minted.ok()).toBe(true);
  const token = /closet_[A-Za-z0-9_-]{43}/.exec(await minted.text())?.[0];
  expect(token).toBeDefined();
  return token!;
}

test('two sessions at phone width: Set aside one, and the toast’s Undo brings it back', async ({
  page,
}) => {
  const errors = pageErrors(page);
  await signIn(page, 'sessions');
  await createGarment(page, 'White tee');
  const token = await mintAgent(page);

  const sessions: Record<string, number> = {};
  for (const [title, needs] of [
    ['Autumn office layers', ['A navy blazer', 'Grey wool trousers']],
    ['A weekend away', ['A weekend bag']],
  ] as const) {
    const { id } = await callTool<{ id: number }>(
      page,
      token,
      'start_session',
      {
        title,
        brief: `What ${title} needs`,
      },
    );
    sessions[title] = id;
    for (const name of needs) {
      await callTool(page, token, 'create_option_group', {
        name,
        sessionId: id,
      });
    }
  }

  await page.goto('/wardrobe/wishlist');
  const office = page.locator(
    `[data-session="${sessions['Autumn office layers']}"]`,
  );
  const weekend = page.locator(
    `[data-session="${sessions['A weekend away']}"]`,
  );
  await expect(office).toBeVisible();
  await expect(weekend).toBeVisible();
  await expect(office).toContainText('Grey wool trousers');
  // Stacked on the phone, the newest first; nothing wider than the screen.
  const [first, second] = [
    await weekend.boundingBox(),
    await office.boundingBox(),
  ];
  expect(first!.y + first!.height).toBeLessThanOrEqual(second!.y);
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(390);
  await expectTouchTargets(page);

  await weekend
    .getByRole('button', { name: 'Set aside the session A weekend away' })
    .click();
  const toast = page.locator('#toast-host');
  await expect(toast).toContainText('Session set aside');
  await expect(weekend).toHaveCount(0);
  await expect(page.locator('[data-past-sessions="1"]')).toBeVisible();
  // The flags are dropped once read: a reload says nothing again.
  await expect(page).toHaveURL(/\/wardrobe\/wishlist$/);

  await toast.getByRole('button', { name: 'Undo' }).click();
  await expect(toast).toContainText('Session open again');
  await expect(weekend).toBeVisible();
  await expect(weekend).toContainText('A weekend bag');
  await expect(page.locator('[data-past-sessions]')).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('Today’s session card with three rows leaves the day’s first row on the first screen', async ({
  page,
}) => {
  const errors = pageErrors(page);
  await signIn(page, 'sessions-today');
  const jeans = await createGarment(page, 'Raw jeans', 'bottoms');
  const token = await mintAgent(page);
  for (const [title, top] of [
    ['Autumn office layers for the cold mornings', 'Navy knit'],
    ['A weekend away in the hills', 'Linen shirt'],
    ['Dinner with the in-laws', 'Silk blouse'],
  ] as const) {
    const sessionId = (
      await callTool<{ id: number }>(page, token, 'start_session', { title })
    ).id;
    await callTool(page, token, 'suggest_outfit', {
      sessionId,
      garmentIds: [await createGarment(page, top), jeans],
    });
    await callTool(page, token, 'finish_round', {
      sessionId,
      summary: `Ideas for ${title.toLowerCase()}, with what you own`,
    });
  }

  await page.goto('/');
  const card = page.locator('[data-today-sessions="3"]');
  await expect(card.locator('[data-today-session]')).toHaveCount(3);
  // The height budget: the card at its fullest (TODAY_SESSIONS rows, long
  // titles wrapping) still leaves the day's first row starting on the
  // first screen, where the phone opens.
  const firstRow = page.locator('[data-today-row]').first();
  await expect(firstRow).toBeVisible();
  const top = (await firstRow.boundingBox())!.y;
  expect(top).toBeLessThan(844);
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(390);
  await expectTouchTargets(page);
  expect(errors).toEqual([]);
});
