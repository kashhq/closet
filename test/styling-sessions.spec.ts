import type { Page } from '@playwright/test';
import { expect, test } from './support/fixtures';
import { addDays } from '../src/calendar-date';
import { createGarment, createOutfit } from './support/e2e-data';
import { E2E_PASSWORD, SAME_ORIGIN, signIn } from './support/e2e-session';
import { householdToday } from './support/household-today';
import { pageErrors } from './support/page-errors';
import { expectTouchTargets } from './support/touch-targets';

/**
 * The Wishlist inbox as a list of styling sessions (#1397; docs/plans/
 * 2026-12-15-session-review.md, section 4.4), as the installed app: what
 * only a real browser shows is the cards stacked at 390 px and side by side
 * at 1440 px, each its row's height, with nothing wider than the screen;
 * Review leading to the session's page, whose Set aside lands with its
 * toast, and the toast's Undo (an htmx post answered with the page's own
 * navigation) bringing the session back. The cards' content, the moves'
 * rows and the statement counts are test/integration/agent-inbox.spec.ts's.
 * And Today's first screen (plan section 8): three session rows, a
 * housekeeping line (#1384) and three requests together still leave the
 * day's first row on it.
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

test('the inbox’s session cards at 390 and 1440 px; Review, then the session’s Set aside and its toast’s Undo', async ({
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
  await expect(office).toContainText('0 of 2 needs decided');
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

  // A desktop window: the cards side by side, one row's height.
  await page.setViewportSize({ width: 1440, height: 900 });
  const [left, right] = [
    await weekend.boundingBox(),
    await office.boundingBox(),
  ];
  expect(left!.y).toBe(right!.y);
  expect(left!.height).toBe(right!.height);
  expect(left!.x + left!.width).toBeLessThanOrEqual(right!.x);
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(1440);
  await page.setViewportSize({ width: 390, height: 844 });

  await weekend.getByRole('link', { name: 'Review A weekend away' }).click();
  await expect(page).toHaveURL(
    new RegExp(`/wardrobe/wishlist/sessions/${sessions['A weekend away']}$`),
  );
  await expect(page.locator('[data-looking]')).toHaveCount(0);
  await page
    .getByRole('button', { name: 'Set aside the whole session' })
    .click();
  const toast = page.locator('#toast-host');
  await expect(toast).toContainText('Session set aside');
  await expect(
    page.locator('[data-session-verdict="set_aside"]'),
  ).toBeVisible();

  await toast.getByRole('button', { name: 'Undo' }).click();
  await expect(toast).toContainText('Session open again');
  await expect(page.locator('[data-session-verdict]')).toHaveCount(0);
  await page.goto('/wardrobe/wishlist');
  await expect(weekend).toBeVisible();
  await expect(page.locator('[data-past-sessions]')).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('Today’s agent block with three session rows, a housekeeping line and three requests leaves the day’s first row on the first screen', async ({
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

  // A housekeeping proposal: its line sits between the sessions and the requests.
  await callTool(page, token, 'propose_housekeeping', {
    action: 'archive',
    reason: 'Not worn in a year',
    garmentIds: [
      await createGarment(page, 'Old fleece'),
      await createGarment(page, 'Faded hoodie'),
    ],
  });

  // Three requests, long enough to be cut to their line.
  for (const body of [
    'What should I wear to the dinner on Friday with the in-laws, smart but not stiff?',
    'Pack me for the weekend in the hills, two nights, rain likely on Saturday',
    'Find me three cheaper options for the navy knit, under forty if you can',
  ]) {
    const asked = await page.request.post('/requests', {
      form: { body },
      headers: SAME_ORIGIN,
    });
    expect(asked.ok()).toBe(true);
  }

  // And yesterday's plan never marked worn, of someone who logs wears: the
  // line about it, its longest.
  const yesterday = addDays(householdToday(), -1);
  await createOutfit(
    page,
    'The long navy outfit for the cold office mornings',
    jeans,
    yesterday,
  );
  const wore = await page.request.post(`/wardrobe/${jeans}/wears`, {
    form: { day: addDays(yesterday, -2), worn: '1' },
    headers: SAME_ORIGIN,
  });
  expect(wore.ok()).toBe(true);

  await page.goto('/');
  const line = page.locator('[data-yesterday]');
  await expect(line.getByRole('button', { name: 'Worn?' })).toBeVisible();
  expect((await line.boundingBox())!.height).toBeLessThanOrEqual(50);
  const sessions = page.locator('[data-today-sessions="3"]');
  await expect(sessions.locator('[data-today-session]')).toHaveCount(3);
  const requests = page.locator('[data-today-requests="3"]');
  await expect(requests.locator('[data-request]')).toHaveCount(3);
  const housekeeping = page.locator('[data-today-housekeeping="1"]');
  await expect(housekeeping).toContainText(
    'Your agent suggests archiving 2 garments',
  );
  // Long titles and questions are cut, never wrapped: each line of a row
  // is one line high, and a row about one control high (48 px and a hairline).
  const lines = page.locator(
    '[data-today-session] p.truncate, [data-request] span.truncate',
  );
  await expect(lines).toHaveCount(9);
  for (const line of await lines.all()) {
    expect((await line.boundingBox())!.height).toBeLessThanOrEqual(21);
  }
  for (const row of await page
    .locator('[data-today-session], [data-today-housekeeping], [data-request]')
    .all()) {
    expect((await row.boundingBox())!.height).toBeLessThanOrEqual(50);
  }
  // The height budget: the block at its fullest (TODAY_SESSIONS rows, the
  // housekeeping line and TODAY_REQUESTS rows) still leaves the day's first row starting on the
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
