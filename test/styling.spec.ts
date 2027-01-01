import { type Locator, type Page } from '@playwright/test';
import { expect, test } from './support/fixtures';
import { createGarment, createOutfitOf } from './support/e2e-data';
import { SAME_ORIGIN, signIn } from './support/e2e-session';
import { blockingScrollListeners } from './support/scroll-listeners';
import { pageErrors } from './support/page-errors';
import { MIN_TARGET_PX } from './support/touch-targets';
import {
  MOBILE_WEBKIT_CANNOT_SWIPE,
  WEBKIT_CANNOT_WATCH_WORKER,
} from './support/webkit-limits';

/**
 * Styling (#42) in a phone-sized browser: the strips are the browser's own
 * scroll-snap (a wheel or a swipe moves the choice, a tap on a neighbour
 * centres it) and public/js/styling.js writes the centred garment into the
 * row's field; Lock, Shuffle and the Save sheet. The integration tier
 * (test/integration/styling.spec.ts) covers each request's server side.
 */

test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

/** An outline button's fill (daisyUI); a leading one's is the theme's colour. */
const TRANSPARENT = 'rgba(0, 0, 0, 0)';

const row = (page: Page, role: string) =>
  page.locator(`[data-styling-row="${role}"]`).first();

/** The garment a row holds, as Save and Shuffle post it. */
const chosen = (rowLocator: Locator) =>
  rowLocator.locator('input[name="garmentId"]');

/**
 * Until `strip` has stopped on its chosen item: the first frame the item
 * sits at its place (centred, or a start strip's at its inset, where the
 * first item sits unscrolled: Styling's rows, #1400). Never counting frames
 * (#486): call it once the choice has moved (the observer marks the item as
 * it crosses the line, mid-scroll), so the chosen item is where the strip
 * is going.
 */
async function settled(strip: Locator) {
  await strip.evaluate(
    (el) =>
      new Promise<void>((resolve, reject) => {
        const centred = () => {
          const item = el.querySelector('[data-selected]')!;
          const box = el.getBoundingClientRect();
          const at = item.getBoundingClientRect();
          if ((el as HTMLElement).dataset.snapAnchor === 'start') {
            const first = el.querySelector<HTMLElement>('[data-snap-item]')!;
            return Math.abs(at.left - (box.left + first.offsetLeft)) < 2;
          }
          return (
            Math.abs(at.left + at.width / 2 - (box.left + box.width / 2)) < 1
          );
        };
        // Checked each frame, not at `scrollend` alone: a scroll that ended
        // just before this listened fires none (#1400's flake), and a strip
        // that never lands says where it stopped.
        const gaveUp = setTimeout(() => {
          const item = el.querySelector<HTMLElement>('[data-selected]')!;
          reject(
            new Error(
              `not settled: scrollLeft ${el.scrollLeft}, chosen ${item.dataset.snapValue} at ${item.offsetLeft}`,
            ),
          );
        }, 10_000);
        const frame = () => {
          if (!centred()) return requestAnimationFrame(frame);
          clearTimeout(gaveUp);
          resolve();
        };
        frame();
      }),
  );
}

/**
 * A thumb's tap on `role`'s garment where it shows in its strip, once the
 * strip has stopped scrolling. Not locator.click(): Playwright first scrolls
 * an element it judges out of view, and in a snapping strip that can centre
 * a peeking neighbour, make it the choice, and turn the tap into opening its
 * page (a CI flake under load, #113).
 */
async function tap(page: Page, rowLocator: Locator, garmentId: string) {
  const strip = rowLocator.locator('.styling-strip');
  await strip.scrollIntoViewIfNeeded();
  await settled(strip);
  const box = (await strip.boundingBox())!;
  const item = (await strip
    .locator(`[data-snap-value="${garmentId}"]`)
    .boundingBox())!;
  const left = Math.max(box.x, item.x);
  const right = Math.min(box.x + box.width, item.x + item.width);
  expect(right - left, 'the garment shows in its strip').toBeGreaterThan(8);
  await page.mouse.click((left + right) / 2, item.y + item.height / 2);
}

/**
 * What the fit line's debounce (`styling:outfit-changed delay:500ms`, in
 * StylingFit) has not yet fired: htmx's timer is invisible to the DOM, so
 * the page records when the event last reached the line.
 */
const FIT_DEBOUNCE_MS = 500;
const trackedPages = new WeakSet<Page>();
const TRACK_OUTFIT_CHANGES = () => {
  const w = window as unknown as { __fitChangedAt?: number };
  if (w.__fitChangedAt !== undefined) return;
  w.__fitChangedAt = -Infinity;
  document.addEventListener(
    'styling:outfit-changed',
    () => {
      w.__fitChangedAt = performance.now();
    },
    true,
  );
};

/**
 * Resolves once the fit line has answered an outfit holding `garmentId`
 * (any answer without one) and is at rest: no request in flight and no
 * debounced one still to start. The line asks by itself as a styling page
 * loads, after every rows answer (Shuffle sends it again out of band) and
 * after each preview change, so arm this before the load or the tap and
 * await it before leaving the page: a navigation that cuts a request off
 * is an XHR error in WebKit, which htmx logs as `htmx:sendError` (a console
 * error pageErrors keeps), where Chromium's is a silent abort (#1512;
 * docs/testing-webkit.md). Not gotoWhenIdle: the line's request starts a
 * frame after the swap or load, so an idle page can still be about to ask.
 */
function fitAnswer(page: Page, garmentId?: number): Promise<void> {
  if (!trackedPages.has(page)) {
    trackedPages.add(page);
    void page.addInitScript(TRACK_OUTFIT_CHANGES);
  }
  // The current document, if it predates the init script.
  const tracking = page.evaluate(TRACK_OUTFIT_CHANGES).catch(() => undefined);
  const settled = (async () => {
    await page.waitForResponse(
      (res) =>
        res.url().includes('/styling/fit?') &&
        (garmentId === undefined ||
          res.url().includes(`garmentId=${garmentId}&`)),
    );
    await tracking;
    await page.waitForFunction((debounce) => {
      const w = window as unknown as { __fitChangedAt?: number };
      return (
        document.querySelector('#styling-fit-line.htmx-request') === null &&
        performance.now() - (w.__fitChangedAt ?? -Infinity) > debounce + 100
      );
    }, FIT_DEBOUNCE_MS);
  })();
  // A step failing before the caller awaits must not be an unhandled rejection.
  settled.catch(() => undefined);
  return settled;
}

/**
 * Arrow keys as the keyboard sends them, to whatever has focus when each
 * arrives, all in one task: no frame, observer callback or `scrollend` runs
 * between them, so every key after the first lands while the strip's
 * scroll is in flight, the window #469's edges lived in. Then `after`, in
 * the same task. Returns the focused item's value after each key.
 */
function keysInFlight(
  strip: Locator,
  keys: string[],
  after: 'click-focused' | 'focus-lock' | 'none' = 'none',
) {
  return strip.evaluate(
    (el, { keys, after }) => {
      const trail = keys.map((key, i) => {
        document.activeElement!.dispatchEvent(
          new KeyboardEvent('keydown', {
            key,
            repeat: i > 0 && key === keys[i - 1],
            bubbles: true,
            cancelable: true,
          }),
        );
        // An item by its value; anything else (<body>) by its tag.
        const focused = document.activeElement as HTMLElement;
        return focused.dataset.snapValue ?? focused.tagName;
      });
      // Enter on a focused link or button is a click on it.
      if (after === 'click-focused') {
        (document.activeElement as HTMLElement).click();
      }
      if (after === 'focus-lock') {
        el.closest('[data-styling-row]')!
          .querySelector<HTMLElement>('.styling-lock')!
          .focus();
      }
      return trail;
    },
    { keys, after },
  );
}

/** A `desktop="grid"` strip at 1440: a grid of at least four tracks that scrolls nothing (SnapStrip, #1065). */
async function expectIdeaGrid(strip: Locator) {
  await expect(strip).toHaveAttribute('data-snap-desktop', 'grid');
  const box = await strip.evaluate((el) => {
    const style = getComputedStyle(el);
    return {
      display: style.display,
      overflowX: style.overflowX,
      scrolls: el.scrollWidth > el.clientWidth,
      tracks: style.gridTemplateColumns.split(' ').length,
    };
  });
  expect(box).toMatchObject({
    display: 'grid',
    overflowX: 'visible',
    scrolls: false,
  });
  expect(box.tracks).toBeGreaterThanOrEqual(4);
}

async function wardrobe(page: Page) {
  return {
    oldTee: await createGarment(page, 'Old tee', 'tops'),
    newTee: await createGarment(page, 'New tee', 'tops'),
    jeans: await createGarment(page, 'Jeans', 'bottoms'),
    boots: await createGarment(page, 'Boots', 'footwear'),
  };
}

test('style an outfit: swipe, tap, lock, shuffle and save through the sheet', async ({
  page,
  browserName,
  isMobile,
}) => {
  test.skip(browserName === 'webkit' && isMobile, MOBILE_WEBKIT_CANNOT_SWIPE);
  const errors = pageErrors(page, { console: true });
  await signIn(page, 'styling-save');
  const g = await wardrobe(page);

  await page.goto('/styling');
  await expect(page.locator('h1')).toHaveText('Styling');
  await expect(page.locator('[data-styling-row]')).toHaveCount(3);
  // Opens on "No garment" in every row, Shuffle leading (#665).
  const tops = row(page, 'top');
  for (const role of ['top', 'bottom', 'footwear']) {
    await expect(chosen(row(page, role))).toHaveValue('');
  }
  await expect(page.getByRole('button', { name: /Shuffle/ })).not.toHaveCSS(
    'background-color',
    TRANSPARENT,
  );
  // The bar's state, which Shuffle's emphasis keys on (#1517).
  const stylingBar = page.locator('[data-styling-bar]');
  await expect(stylingBar).not.toHaveAttribute('data-chosen');
  // Save waits for a garment (#1400), its reason announced.
  await expect(
    page.getByRole('button', { name: 'Save', exact: true }),
  ).toBeDisabled();
  await expect(
    page.getByRole('button', { name: 'Save', exact: true }),
  ).toHaveAccessibleDescription(/Save needs a garment/);
  await test.step('one tap on Shuffle fills the rows with an idea', async () => {
    // Jeans are the only bottom, so the idea holds them.
    const fitted = fitAnswer(page, g.jeans);
    await page.getByRole('button', { name: /Shuffle/ }).click();
    for (const role of ['top', 'bottom', 'footwear']) {
      await expect(chosen(row(page, role))).not.toHaveValue('');
    }
    // The emphasis follows the bar's own state, no swap of the bar: Save
    // leads now, Shuffle steps back, the empty hint is gone.
    const save = page.getByRole('button', { name: 'Save', exact: true });
    // Set on the preview's out-of-band redraw: the strips' first choice
    // matches the redrawn slots, so no swipe sets it (#1517).
    await expect(stylingBar).toHaveAttribute('data-chosen', '');
    await expect(save).toBeEnabled();
    await expect(save).not.toHaveAttribute('aria-describedby');
    await expect(save).not.toHaveCSS('background-color', TRANSPARENT);
    await expect(page.getByRole('button', { name: /Shuffle/ })).toHaveCSS(
      'background-color',
      TRANSPARENT,
    );
    await expect(
      page.getByText('Choose a garment to save, or Shuffle.'),
    ).toBeHidden();
    await fitted;
    await page.goto('/styling');
  });
  // Choose the newest tee for the steps below.
  await tap(page, tops, String(g.newTee));
  await expect(chosen(tops)).toHaveValue(String(g.newTee));
  await expect(tops.locator('[data-selected]')).toHaveAttribute(
    'data-snap-value',
    String(g.newTee),
  );

  // The keyboard (#311, #469): an arrow on a focused item moves focus to
  // the step's target at once, so nothing acts on the item being left and
  // nothing moves focus later. The strip is [No garment, new tee, old tee].
  const strip = tops.locator('.styling-strip');
  const item = (value: string | number) =>
    strip.locator(`[data-snap-value="${value}"]`);
  const [previous, next] = [
    tops.locator('[data-snap-step="-1"]'),
    tops.locator('[data-snap-step="1"]'),
  ];
  const lock = tops.getByRole('checkbox', { name: 'Lock Top' });
  await expect(previous).toBeEnabled();
  await expect(next).toBeEnabled();
  await item(g.newTee).focus();
  await test.step('focus moved away mid-scroll stays where it went', async () => {
    expect(await keysInFlight(strip, ['ArrowLeft'], 'focus-lock')).toEqual([
      '',
    ]);
    await expect(chosen(tops)).toHaveValue('');
    await expect(lock).toBeFocused();
    await expect(lock).not.toBeChecked();
    await settled(strip);
  });
  await test.step('a held arrow keeps focus on each step’s item', async () => {
    await item('').focus();
    // The third repeat has nowhere to go: focus stays on the last item.
    expect(
      await keysInFlight(strip, ['ArrowRight', 'ArrowRight', 'ArrowRight']),
    ).toEqual([String(g.newTee), String(g.oldTee), String(g.oldTee)]);
    await expect(chosen(tops)).toHaveValue(String(g.oldTee));
    await expect(item(g.oldTee)).toBeFocused();
    await expect(next).toBeDisabled();
    await expect(previous).toBeEnabled();
    await settled(strip);
  });
  await test.step('Enter right after an arrow acts on its item', async () => {
    // The new tee is not chosen yet, so Enter centres it rather than
    // opening the old tee, the item the arrow left.
    expect(await keysInFlight(strip, ['ArrowLeft'], 'click-focused')).toEqual([
      String(g.newTee),
    ]);
    await expect(chosen(tops)).toHaveValue(String(g.newTee));
    await expect(item(g.newTee)).toBeFocused();
    await expect(page).toHaveURL(/\/styling$/);
    await settled(strip);
  });

  // A swipe is the strip's own scrolling: wheel it one item on and the
  // older tee snaps to the start and becomes the choice.
  const box = (await strip.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.wheel(box.width / 3, 0);
  await expect(chosen(tops)).toHaveValue(String(g.oldTee));
  // The preview follows without a request (styling.js, #468; the bar's
  // strip on a phone, #664): the top row's slot holds its look.
  const topSlot = page.locator('#styling-preview [data-preview-slot="0"]');
  await expect(topSlot).toHaveAttribute(
    'data-preview-garment',
    String(g.oldTee),
  );
  await expect(topSlot.locator('svg, img')).toHaveCount(1);

  // A tap on the chosen "No garment" at the row's start keeps it; a tap on
  // the jeans beside it brings them to the start (#1400).
  const bottoms = row(page, 'bottom');
  await tap(page, bottoms, '');
  await expect(chosen(bottoms)).toHaveValue('');
  await tap(page, bottoms, String(g.jeans));
  await expect(chosen(bottoms)).toHaveValue(String(g.jeans));
  // Tapping the chosen garment would open its page: the URL stays here.
  await expect(page).toHaveURL(/\/styling$/);

  // Lock the old tee, then Shuffle: it stays, the rest come from ideas.
  // The lock is daisyUI's swap: the label is what a thumb taps.
  // Locked, the old tee's neighbour is inert: no step goes to it.
  await expect(previous).toBeEnabled();
  await tops.locator('label.swap').click();
  await expect(lock).toBeChecked();
  await expect(tops.locator('input[name="lock"]')).toHaveValue('1');
  await expect(previous).toBeDisabled();
  // Nothing on this page has chosen the boots yet: only Shuffle's idea asks with them.
  const fitted = fitAnswer(page, g.boots);
  await page.getByRole('button', { name: /Shuffle/ }).click();
  await expect(page.locator('#styling-rows input[name="seed"]')).toHaveCount(1);
  await expect(chosen(row(page, 'top'))).toHaveValue(String(g.oldTee));
  await expect(
    row(page, 'top').getByRole('checkbox', { name: 'Lock Top' }),
  ).toBeChecked();
  await expect(chosen(row(page, 'bottom'))).toHaveValue(String(g.jeans));
  await expect(chosen(row(page, 'footwear'))).toHaveValue(String(g.boots));

  // The listeners are read through the DevTools protocol, Chromium's alone.
  if (browserName === 'chromium') {
    expect(await blockingScrollListeners(page)).toEqual([]);
  }

  // Save opens the sheet: name it and save, a native post that leaves the page.
  await fitted;
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  const sheet = page.locator('#styling-save');
  await expect(sheet).toBeVisible();
  await sheet.getByRole('textbox', { name: 'Name' }).fill('Playwright look');
  await sheet.getByRole('button', { name: 'Save outfit' }).click();
  await page.waitForURL(/\/outfits\/\d+$/);
  await expect(page.locator('h1')).toHaveText('Playwright look');
  // Top to toe, whatever order the rows were touched in.
  await expect(page.locator('main a[href^="/wardrobe/"]')).toHaveText([
    'Old tee',
    'Jeans',
    'Boots',
  ]);

  await test.step('from a planned day: "Only for" that day, and back', async () => {
    const saved = page.url();
    const planned = await page.request.post('/calendar', {
      form: {
        date: '2030-10-10',
        outfitId: saved.split('/').pop()!,
        occasion: 'all-day',
      },
      headers: SAME_ORIGIN,
    });
    expect(planned.ok()).toBe(true);
    await page.goto('/calendar?week=2030-10-10');
    const day = page.locator('#day-2030-10-10');
    await day.getByRole('link', { name: /Playwright look/ }).click();
    await expect(chosen(tops)).toHaveValue(String(g.oldTee));
    // The newer tee sits before the chosen one, off the strip's start
    // (#1400): step back to it with the keyboard, once the page's script
    // has enabled the steps and the strip is at rest.
    await expect(tops.locator('[data-snap-step="-1"]')).toBeEnabled();
    await settled(tops.locator('.styling-strip'));
    await tops.locator('[data-snap-item][data-selected]').focus();
    await page.keyboard.press('ArrowLeft');
    await expect(chosen(tops)).toHaveValue(String(g.newTee));
    await page.getByRole('button', { name: 'Save changes' }).click();
    await expect(sheet).toBeVisible();
    await expect(
      sheet.getByRole('button', { name: 'Change the outfit everywhere' }),
    ).toBeVisible();
    expect(
      await sheet
        .locator('.modal-box')
        .evaluate((box) => box.scrollWidth - box.clientWidth),
    ).toBe(0);
    await sheet.getByRole('button', { name: 'Only for Thursday' }).click();
    await page.waitForURL(/\/calendar\?week=2030-10-10#day-2030-10-10$/);
    // The day holds the other outfit; the saved one is as it was.
    await expect(
      day.getByRole('link', { name: /Playwright look/ }),
    ).toHaveCount(0);
    await expect(day.getByRole('link', { name: /New tee/ })).toBeVisible();
    await page.goto(saved);
    await expect(page.locator('main a[href^="/wardrobe/"]')).toHaveText([
      'Old tee',
      'Jeans',
      'Boots',
    ]);
  });

  await test.step('the bar shows the outfit and how it meets the weather (#664)', async () => {
    // A parka over a far lighter top is too cold whatever the day
    // (assessOutfit's layer spread), so the chip never moves with the date.
    const parka = await createGarment(page, 'Parka', 'outerwear', {
      props: '1',
      warmth: '5',
    });
    const thin = await createGarment(page, 'Thin tee', 'tops', {
      props: '1',
      warmth: '1',
    });
    const home = await page.request.post('/weather/home', {
      form: {
        name: 'Fort Greene, New York, United States',
        latitude: '40.689167',
        longitude: '-73.975556',
      },
      headers: { ...SAME_ORIGIN, 'HX-Request': 'true' },
    });
    expect(home.ok()).toBe(true);
    // Today reads the forecast into the cache the fit line answers from.
    await page.goto('/');
    await page.goto('/styling');

    const bar = page.locator('#styling-aside');
    const layerSlot = bar.locator('#styling-preview [data-preview-slot="0"]');
    const fit = bar.locator('#styling-fit-line');
    // Opens empty (#665): the bar says so and judges nothing; choosing the
    // parka over a thin tee fills the slots and the fit line follows.
    await expect(bar).toContainText('Choose a garment to save, or Shuffle.');
    await expect(fit).toBeEmpty();
    await tap(page, row(page, 'layer'), String(parka));
    await tap(page, row(page, 'top'), String(thin));
    await expect(layerSlot).toBeVisible();
    await expect(layerSlot).toHaveAttribute(
      'data-preview-garment',
      String(parka),
    );
    await expect(fit).toContainText('May be too cold');

    // Choosing moves the strip and asks the fit line again.
    const layers = row(page, 'layer');
    let asked = fitAnswer(page);
    // "None" sits before the parka, off the strip's start (#1400): step
    // back to it with the keyboard.
    await layers.locator('[data-snap-item][data-selected]').focus();
    await page.keyboard.press('ArrowLeft');
    await expect(layerSlot).toHaveAttribute('data-preview-garment', '');
    await asked;
    asked = fitAnswer(page);
    await tap(page, layers, String(parka));
    await expect(layerSlot).toHaveAttribute(
      'data-preview-garment',
      String(parka),
    );
    await asked;
    await expect(fit).toContainText('May be too cold');

    // The bar rides on the dock, and Save keeps a thumb's target.
    const dock = (await page.locator('.dock').boundingBox())!;
    const box = async () => (await bar.boundingBox())!;
    expect((await box()).y + (await box()).height).toBeLessThanOrEqual(
      dock.y + 1,
    );
    const save = bar.getByRole('button', { name: 'Save', exact: true });
    expect((await save.boundingBox())!.height).toBeGreaterThanOrEqual(
      MIN_TARGET_PX,
    );

    // At the rows' end the bar sits below the last row and "Add a row".
    await page.evaluate(() =>
      window.scrollTo(0, document.documentElement.scrollHeight),
    );
    const barTop = (await box()).y;
    for (const last of [
      page.locator('[data-styling-row]').last(),
      page.locator('summary', { hasText: 'Add a row' }),
    ]) {
      const at = (await last.boundingBox())!;
      expect(at.y + at.height).toBeLessThanOrEqual(barTop + 1);
    }

    // A tap opens the strip into the whole outfit.
    const strip = (await layerSlot.boundingBox())!.height;
    await bar.locator('summary').click();
    await expect(bar.locator('details')).toHaveAttribute('open', '');
    expect((await layerSlot.boundingBox())!.height).toBeGreaterThan(strip);

    // The summary is named by visible text, and the fit line sits outside
    // it, so its notes are read.
    await expect(bar.locator('summary')).toContainText('The outfit');
    await expect(bar.locator('summary #styling-fit-line')).toHaveCount(0);
    await expect(bar.locator('summary')).not.toHaveAttribute('aria-label');

    // A tall outfit stays reachable: on a short screen (the room five pieces
    // need) the open bar's heading is under the app bar's edge, not behind it.
    await page.setViewportSize({ width: 390, height: 480 });
    const appBar = (await page.locator('.app-bar').boundingBox())!;
    const heading = page.locator('#styling-preview p').first();
    await expect(heading).toBeVisible();
    expect((await heading.boundingBox())!.y).toBeGreaterThanOrEqual(
      appBar.y + appBar.height - 1,
    );
    expect((await bar.boundingBox())!.y).toBeGreaterThanOrEqual(
      appBar.y + appBar.height - 1,
    );
  });

  await test.step('a strip opened deep in its cycle loads the newer garments as it scrolls back (#996)', async () => {
    // Twelve socks: the oldest's window is the ten newer than it, so the
    // newest is behind the strip's leading sentinel.
    const socks: number[] = [];
    for (let i = 0; i < 12; i++) {
      socks.push(await createGarment(page, `Sock ${i}`, 'accessories'));
    }
    await test.step('from lg every row has one tile size and one origin (#732), the regular tile (#1073)', async () => {
      await page.setViewportSize({ width: 1280, height: 900 });
      const fitted = fitAnswer(page, socks[0]);
      await page.goto(`/styling?with=${socks[0]}`);
      await expect(row(page, 'accessory')).toBeVisible();
      // The first item's place in its strip does not move with the scroll
      // (offsetLeft), so a row placed differently shows here.
      const firstTiles = await page
        .locator('[data-styling-row] .styling-strip')
        .evaluateAll((strips) =>
          strips.map((strip) => {
            const first = strip.querySelector<HTMLElement>('[data-snap-item]')!;
            return {
              left: first.offsetLeft,
              width: first.offsetWidth,
              strip: strip.getBoundingClientRect().left,
            };
          }),
        );
      expect(firstTiles.length).toBeGreaterThanOrEqual(4);
      expect(new Set(firstTiles.map((tile) => tile.left)).size).toBe(1);
      expect(new Set(firstTiles.map((tile) => tile.width))).toEqual(
        new Set([112]),
      );
      expect(new Set(firstTiles.map((tile) => tile.strip)).size).toBe(1);
      await fitted;
    });
    await test.step('from lg the outfit is the panel beside the rows, in view at their end, and follows a choice (#1073)', async () => {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto('/styling');
      const aside = page.locator('#styling-aside');
      await expect(row(page, 'accessory')).toBeVisible();
      await expect(aside).toBeVisible();
      // One task, so both boxes are of the same layout.
      const { rowsBox, asideBox } = await page.evaluate(() => {
        const box = (selector: string) =>
          document
            .querySelector(selector)!
            .getBoundingClientRect()
            .toJSON() as DOMRect;
        return {
          rowsBox: box('#styling-rows'),
          asideBox: box('#styling-aside'),
        };
      });
      expect(asideBox.left).toBeGreaterThanOrEqual(rowsBox.right);
      expect(asideBox.top).toBeLessThan(rowsBox.bottom);
      const save = aside.getByRole('button', { name: 'Save', exact: true });
      await expect(save).toBeInViewport();
      await page.evaluate(() =>
        window.scrollTo(0, document.documentElement.scrollHeight),
      );
      await expect(aside.locator('#styling-preview')).toBeInViewport();
      await expect(save).toBeInViewport();
      const sockFitted = fitAnswer(page, socks[11]);
      await tap(page, row(page, 'accessory'), String(socks[11]));
      await expect(
        aside.locator(`[data-preview-garment="${socks[11]}"]`),
      ).toBeVisible();
      await sockFitted;

      // An outfit taller than a short window: the preview scrolls inside
      // the aside, whose cap it never pushes past, and Shuffle and Save
      // stay in view.
      const layered = await createOutfitOf(page, 'Layered', [
        ...[g.oldTee, g.newTee, await createGarment(page, 'Cami', 'tops')].map(
          (id) => ({ id, category: 'tops' }),
        ),
        { id: await createGarment(page, 'Vest', 'tops'), category: 'tops' },
        { id: g.jeans, category: 'bottoms' },
        { id: g.boots, category: 'footwear' },
      ]);
      await page.setViewportSize({ width: 1440, height: 700 });
      const layeredFitted = fitAnswer(page, g.boots);
      await page.goto(`/styling?outfit=${layered}`);
      const details = aside.locator('[data-preview-toggle]');
      await expect(
        details.locator(`[data-preview-garment="${g.boots}"]`),
      ).toBeVisible();
      const scrolls = await page.evaluate(() => {
        const of = (el: Element) => ({
          overflow: el.scrollHeight - el.clientHeight,
        });
        return {
          details: of(document.querySelector('[data-preview-toggle]')!),
          aside: of(document.querySelector('#styling-aside')!),
        };
      });
      expect(scrolls.details.overflow).toBeGreaterThan(0);
      expect(scrolls.aside.overflow).toBeLessThanOrEqual(1);
      const shuffle = aside.locator('[data-styling-shuffle]');
      const saveChanges = aside.getByRole('button', { name: 'Save changes' });
      await expect(shuffle).toBeInViewport({ ratio: 1 });
      await expect(saveChanges).toBeInViewport({ ratio: 1 });
      await details.evaluate((el) => {
        el.scrollTop = el.scrollHeight;
      });
      await expect(
        details.locator(`[data-preview-garment="${g.boots}"]`),
      ).toBeInViewport();
      await expect(saveChanges).toBeInViewport({ ratio: 1 });
      await layeredFitted;
    });
    await test.step('the newer page lands on a still strip, and an empty one only removes the sentinel', async (step) => {
      // The newer page is held and emptied on the context: the service
      // worker's fetch is what reaches the network.
      step.skip(browserName === 'webkit', WEBKIT_CANNOT_WATCH_WORKER);
      await page.setViewportSize({ width: 390, height: 844 });
      const accessories = row(page, 'accessory');
      const strip = accessories.locator('.styling-strip');
      const sock = (i: number) =>
        strip.locator(`[data-snap-value="${socks[i]}"]`);
      const newer = /\/styling\/garments\?.*\bafter=/;
      /** Opens on the oldest sock ("Style this", locked), unlocked to scroll, then swipes fast back to the window's first: the sentinel before it comes into view. */
      const swipeBackFromOldest = async () => {
        await page.goto(`/styling?with=${socks[0]}`);
        await expect(chosen(accessories)).toHaveValue(String(socks[0]));
        await expect(sock(11)).toHaveCount(0);
        await accessories.locator('label.swap').click();
        // No re-snap: Chromium's puts a pushed snap target back after layout
        // and would hide a late anchor; WebKit's does not. Only snap-strip.js
        // keeps the chosen sock in place here.
        await strip.evaluate((el) => {
          el.style.scrollSnapType = 'none';
        });
        // To the start, the inset (scroll-padding), where the row's choice sits (#1400).
        await sock(10).evaluate((el) =>
          el.scrollIntoView({ inline: 'start', block: 'nearest' }),
        );
        await expect(chosen(accessories)).toHaveValue(String(socks[10]));
      };

      // The newer page is held until the strip has stopped on its choice, so
      // it lands on a still strip, as it does after a swipe's response. On
      // the context: the service worker's fetch is what reaches the network.
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      let requested!: () => void;
      const asked = new Promise<void>((resolve) => (requested = resolve));
      await page.context().route(newer, async (route) => {
        requested();
        await held;
        await route.continue();
      });
      await swipeBackFromOldest();
      await asked;
      // One step on, so the page pushes the choice far enough that sock 10,
      // which the observer watches, would slide onto the choice line.
      await settled(strip);
      await sock(10).focus();
      await page.keyboard.press('ArrowRight');
      await expect(chosen(accessories)).toHaveValue(String(socks[9]));
      await settled(strip);
      // Every choose from here, and what sits on the choice line once the
      // page has landed and the strip is rescanned: a fresh observer's first
      // look comes after the strip's own has seen the same layout.
      await strip.evaluate((el) => {
        const chooses: string[] = [];
        el.addEventListener('snap-strip:choose', (event) => {
          const { item } = (event as CustomEvent<{ item: HTMLElement }>).detail;
          chooses.push(item.dataset.snapValue!);
        });
        (el as HTMLElement & { landed?: Promise<string[]> }).landed =
          new Promise((resolve) => {
            el.addEventListener(
              'snap-strip:watch',
              () => {
                const look = new IntersectionObserver(
                  (entries) => {
                    look.disconnect();
                    const middle = entries.find((entry) => entry.isIntersecting)
                      ?.target as HTMLElement | undefined;
                    resolve([
                      ...chooses,
                      `centred ${middle?.dataset.snapValue}`,
                    ]);
                  },
                  // A start strip's line (snap-strip.js, #1400).
                  { root: el, rootMargin: '0px -95% 0px -5%', threshold: 0 },
                );
                for (const item of el.querySelectorAll('[data-snap-item]')) {
                  look.observe(item);
                }
              },
              { once: true },
            );
          });
      });
      release();
      // The newest sock lands before the choice, which no choose touched and
      // which stays at the start (snap-strip.js's anchor, put back at the swap).
      expect(
        await strip.evaluate(
          (el) => (el as HTMLElement & { landed?: Promise<string[]> }).landed,
        ),
      ).toEqual([`centred ${socks[9]}`]);
      await expect(sock(11)).toHaveCount(1);
      await expect(accessories.locator('[data-strip-more]')).toHaveCount(0);
      await expect(chosen(accessories)).toHaveValue(String(socks[9]));
      // And the loaded sock is a step away like any other.
      await page.keyboard.press('ArrowLeft');
      await expect(chosen(accessories)).toHaveValue(String(socks[10]));
      await settled(strip);
      await page.keyboard.press('ArrowLeft');
      await expect(chosen(accessories)).toHaveValue(String(socks[11]));
      await page.context().unroute(newer);

      // An empty answer (the newer garments gone meanwhile) only removes the
      // sentinel. The chosen sock stays put, and no anchor outlives the
      // request: a rescan moves nothing and the next swipe still chooses.
      await page
        .context()
        .route(newer, (route) =>
          route.fulfill({ status: 200, contentType: 'text/html', body: '' }),
        );
      await swipeBackFromOldest();
      await expect(accessories.locator('[data-strip-more]')).toHaveCount(0);
      await expect(sock(11)).toHaveCount(0);
      expect(
        await strip.evaluate((el) => {
          const before = el.scrollLeft;
          el.dispatchEvent(new CustomEvent('htmx:load', { bubbles: true }));
          return el.scrollLeft - before;
        }),
      ).toBe(0);
      await sock(10).focus();
      await page.keyboard.press('ArrowRight');
      await expect(chosen(accessories)).toHaveValue(String(socks[9]));
      await page.context().unroute(newer);
    });
  });

  await test.step('from lg Today and Ideas lay their cards out as a grid, and Ideas pages as its last row scrolls in (#1065)', async () => {
    // Three more bottoms: a dozen tops and bottoms, past one page of six.
    for (const name of ['Chinos', 'Cords', 'Shorts']) {
      await createGarment(page, name, 'bottoms');
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/');
    await expectIdeaGrid(
      page.locator('[data-today-row="ideas"] [data-snap-strip]'),
    );
    // A short window, so the grid's last row (with the sentinel) starts
    // below the fold: these cards have no photos and two rows fit in 900.
    await page.setViewportSize({ width: 1440, height: 480 });
    await page.goto('/outfits/ideas');
    const strip = page.locator('#idea-strip');
    await expectIdeaGrid(strip);
    const cards = strip.locator('[data-idea]');
    await expect(cards).toHaveCount(6);
    await expect(strip.locator('[data-ideas-more]')).not.toBeInViewport();
    const firstRow = await cards.evaluateAll(
      (all) =>
        all.filter(
          (card) =>
            card.getBoundingClientRect().top ===
            all[0].getBoundingClientRect().top,
        ).length,
    );
    expect(firstRow).toBeGreaterThanOrEqual(4);
    // The page's own scroll brings the sentinel in: the grid itself never
    // scrolls.
    await page.mouse.wheel(0, 4000);
    await expect.poll(() => cards.count()).toBeGreaterThan(6);
    await page.setViewportSize({ width: 390, height: 844 });
  });

  await test.step('Goes-with is a row from lg: steps page it, arrows move focus, nothing is chosen, and crossing lg switches its mode (#1065)', async () => {
    for (const name of ['Polo', 'Henley']) {
      await createGarment(page, name, 'tops');
    }
    const wanted = await createGarment(page, 'Wanted tee', 'tops', {
      to: 'wishlist',
      wishlist: '1',
      replaces: '',
      product: '1',
    });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`/wardrobe/${wanted}`);
    const strip = page.locator('[data-goes-with-strip]');
    const items = strip.locator('[data-snap-item]');
    await expect(strip).toHaveAttribute('data-snap-desktop', 'row');
    expect(await items.count()).toBeGreaterThan(2);
    const selected = () =>
      items.evaluateAll((all) =>
        all.findIndex((item) => item.hasAttribute('data-selected')),
      );
    expect(await selected()).toBe(0);
    const frame = strip.locator('xpath=..');
    const next = frame.locator('[data-snap-step="1"]');
    const previous = frame.locator('[data-snap-step="-1"]');
    await expect(previous).toHaveAttribute('aria-disabled', 'true');
    await expect(next).toHaveAttribute('aria-disabled', 'false');

    // The next button pages by the visible width; the buttons re-sync from
    // the scroll position when the scroll ends, until the end disables Next.
    const scrollEnd = () =>
      strip.evaluate(
        (el) =>
          new Promise<void>((resolve) =>
            el.addEventListener('scrollend', () => resolve(), { once: true }),
          ),
      );
    for (let paged = 0; paged < 10; paged += 1) {
      if ((await next.getAttribute('aria-disabled')) === 'true') break;
      const ended = scrollEnd();
      // The spec's context is a touch one, where CSS hides the buttons
      // (`fine:` only); the document's click handler serves them all the same.
      await next.evaluate((button: HTMLElement) => button.click());
      await ended;
    }
    expect(await strip.evaluate((el) => el.scrollLeft)).toBeGreaterThan(0);
    await expect(next).toHaveAttribute('aria-disabled', 'true');
    await expect(previous).toHaveAttribute('aria-disabled', 'false');
    expect(await selected()).toBe(0);

    // Arrow keys move focus item to item and choose nothing.
    await strip.focus();
    await page.keyboard.press('ArrowRight');
    await expect(items.nth(0)).toBeFocused();
    await page.keyboard.press('ArrowRight');
    await expect(items.nth(1)).toBeFocused();
    await page.keyboard.press('ArrowLeft');
    await expect(items.nth(0)).toBeFocused();
    expect(await selected()).toBe(0);

    // In strip mode a choice lands only after the centring scroll, so a tap
    // is judged once the strip has stopped moving (a steady scrollLeft over
    // ten frames) and the observer has had its frame.
    const settled = () =>
      strip.evaluate(
        (el) =>
          new Promise<void>((resolve) => {
            let last = NaN;
            let steady = 0;
            const frame = () => {
              steady = el.scrollLeft === last ? steady + 1 : 0;
              last = el.scrollLeft;
              if (steady >= 10) resolve();
              else requestAnimationFrame(frame);
            };
            requestAnimationFrame(frame);
          }),
      );

    // A tap on a neighbour is the tile's own, not a choice.
    await items.nth(1).click();
    await settled();
    expect(await selected()).toBe(0);

    // Below lg the same strip is a strip again: a tap centres and chooses.
    await page.setViewportSize({ width: 390, height: 844 });
    await items.nth(1).click();
    await expect.poll(selected).toBe(1);
    // And back at lg a tap chooses nothing.
    await page.setViewportSize({ width: 1440, height: 900 });
    await items.nth(2).click();
    await settled();
    expect(await selected()).toBe(1);

    // A window resized within lg re-syncs the steps from the strip's box,
    // with no scroll to end (#1117). The page's row overflows at every lg
    // width (its column is capped), so two tiles are sized to fit the strip
    // at 1440 and not at 1024: narrower, Next comes on; wide again, the row
    // stops overflowing and both steps are disabled. Snapping off: with the
    // row fitting, both tiles' snap positions are 0, and the re-snap after
    // the resize may pick the second, scrolling to the row's end (WebKit
    // did, 1 run in 2: the steps followed that scroll, as they should, #978).
    // Pages never fit so (their column is capped), and #1117 is the box.
    await strip.evaluate((el) => {
      const tiles = [...el.querySelectorAll<HTMLElement>('[data-snap-item]')];
      const gap = parseFloat(getComputedStyle(el).columnGap) || 0;
      const width = (el.clientWidth - 24 - gap) / 2;
      tiles.forEach((tile, index) => {
        if (index < 2) tile.style.width = `${width}px`;
        else tile.style.display = 'none';
      });
      el.style.scrollSnapType = 'none';
      el.scrollTo({ left: 0, behavior: 'instant' });
    });
    await page.setViewportSize({ width: 1024, height: 900 });
    await expect(next).toHaveAttribute('aria-disabled', 'false');
    await expect(previous).toHaveAttribute('aria-disabled', 'true');
    await page.setViewportSize({ width: 1440, height: 900 });
    await expect(next).toHaveAttribute('aria-disabled', 'true');
    await expect(previous).toHaveAttribute('aria-disabled', 'true');
  });

  expect(errors, errors.join('\n')).toEqual([]);
});
