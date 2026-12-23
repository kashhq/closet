import type { Page } from '@playwright/test';

/**
 * Tab as a keyboard user walks every control. Safari's Tab reaches only text
 * fields by default on macOS and iOS ("Press Tab to highlight each item" is
 * off), so buttons, links and radios are Option-Tab there, and in a Mac's
 * Playwright WebKit; the Linux build tabs to them either way (#978;
 * docs/testing-webkit.md). A spec walking the focus order presses this,
 * never a bare 'Tab'.
 */
export async function pressTab(page: Page): Promise<void> {
  const webkit = page.context().browser()?.browserType().name() === 'webkit';
  await page.keyboard.press(webkit ? 'Alt+Tab' : 'Tab');
}
