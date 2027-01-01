import {
  type Browser,
  chromium,
  type Page,
  type Route,
} from '@playwright/test';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  bundlePageModule,
  closePage,
} from '../../test/support/page-module-browser';

/**
 * outbox.ts's page-day wiring on a page with no service worker and no
 * freshness stamp (PWA_ENABLED off, #990, #993), driven by the real htmx in
 * Chromium: the e2e server runs with the PWA on, where `#freshness` stamps
 * the day and this path never decides it. What a `<time data-day-label>` says
 * is worded against the day the body on screen arrived (BodyArrivals), so a
 * wrong arrival shows as "today" where it should say "2 days ago", and the
 * reverse. The clock is the page's own (Playwright's), moved two days at a
 * time; the server is `page.route`.
 */

const ORIGIN = 'https://closet.test';
const DAY_MS = 24 * 60 * 60 * 1000;

/** The load's day, in the page's zone (UTC): the day `<time>` below words. */
const LOADED = new Date();
const LOADED_DAY = LOADED.toISOString().slice(0, 10);

/**
 * Every path answers this page: a signed-out one (no `data-account`, so the
 * outbox neither claims nor syncs), with the household's zone, one day label
 * and the three kinds of htmx request that move the arrival.
 */
const PAGE = `<!doctype html><html lang="en"><head><title>t</title>
<meta name="htmx-config" content='{"allowEval":false,"allowScriptTags":false,"disableInheritance":true,"historyCacheSize":3}'>
</head><body>
  <div id="app-status" data-time-zone="UTC"></div>
  <p id="path">__PATH__</p>
  <time id="label" data-day-label="relative" datetime="${LOADED_DAY}"></time>
  <a id="navigate" href="/b" hx-boost="true">Navigate</a>
  <a id="back-to-a" href="/a" hx-boost="true">A</a>
  <button id="filter" type="button" hx-get="/b?filter=1" hx-target="#results"
    hx-push-url="true">Filter</button>
  <button id="swap" type="button" hx-get="/fragment" hx-target="#results">Swap</button>
  <div id="results"></div>
</body></html>`;

let browser: Browser;
let bundle: string;

beforeAll(async () => {
  bundle = await bundlePageModule("import './views/assets/outbox.ts';", {
    toast: 'public/js/toast.js',
    'single-flight': 'views/assets/page/single-flight.ts',
  });
  browser = await chromium.launch();
});
afterAll(async () => {
  await browser.close();
});

/** The page at /a on its load day, htmx and the outbox loaded as the layout does. */
async function mounted(options: { historyCacheSize?: number } = {}) {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.clock.install({ time: LOADED });
  await page.route(`${ORIGIN}/**`, (route) => {
    const { pathname, search } = new URL(route.request().url());
    if (pathname === '/fragment' || search) {
      return route.fulfill({ contentType: 'text/html', body: 'fragment' });
    }
    const config = options.historyCacheSize ?? 3;
    return route.fulfill({
      contentType: 'text/html',
      body: PAGE.replace(
        '"historyCacheSize":3',
        `"historyCacheSize":${config}`,
      ).replace('__PATH__', pathname),
    });
  });
  await page.goto(`${ORIGIN}/a`);
  await page.addScriptTag({ path: 'node_modules/htmx.org/dist/htmx.min.js' });
  await page.addScriptTag({ content: bundle });
  await expectShown(page, '/a||today');
  return page;
}

/**
 * What the page shows, as `path|results|label`: waited for as a whole, since
 * the URL changes before htmx swaps the body in, and the body on its way out
 * words its label as well.
 */
function expectShown(page: Page, shown: string) {
  return expect
    .poll(
      () =>
        page.evaluate(() =>
          ['path', 'results', 'label']
            .map((id) => document.getElementById(id)?.textContent)
            .join('|'),
        ),
      { timeout: 5000 },
    )
    .toBe(shown);
}

/** Two days later by the page's clock (timers keep running). */
async function twoDaysLater(page: Page) {
  const now = await page.evaluate(() => Date.now());
  await page.clock.setFixedTime(now + 2 * DAY_MS);
}

describe('outbox page-day wiring without a service worker', () => {
  it('a boosted navigation brings a body that arrived now', async () => {
    const page = await mounted();
    await twoDaysLater(page);
    await page.click('#navigate');
    await expectShown(page, '/b||2 days ago');
    await closePage(page);
  });

  it('a fragment swap leaves the body where it arrived', async () => {
    const page = await mounted();
    await twoDaysLater(page);
    await page.click('#swap');
    await expectShown(page, '/a|fragment|today');
    await closePage(page);
  });

  it('a snapshot back on screen keeps its first arrival; a pushed URL is of the body it was pushed on', async () => {
    const page = await mounted();
    await twoDaysLater(page);
    await page.click('#navigate');
    await expectShown(page, '/b||2 days ago');
    await page.click('#filter');
    await expectShown(page, '/b|fragment|2 days ago');
    await page.goBack();
    await page.goBack();
    await expectShown(page, '/a||today');
    // Straight to the pushed URL: no restore of /b sets the arrival on the way.
    await page.evaluate(() => history.go(2));
    await expectShown(page, '/b|fragment|2 days ago');
    await closePage(page);
  });

  it('a path htmx no longer holds is fetched again and arrives now', async () => {
    const page = await mounted({ historyCacheSize: 0 });
    await twoDaysLater(page);
    await page.click('#navigate');
    await expectShown(page, '/b||2 days ago');
    await page.goBack();
    await expectShown(page, '/a||2 days ago');
    await closePage(page);
  });
});

/**
 * A signed-in page offline with the three queued-answer shapes the outbox
 * moves focus for (#1506): a Washed control whose other state is a button,
 * a question's answer whose other state is "Answered" (no control), and the
 * plain ask's sheet (no other state).
 */
const FOCUS_PAGE = `<!doctype html><html lang="en" data-connectivity="offline"><head><title>t</title></head><body>
  <div id="app-status" data-account="1" data-time-zone="UTC"></div>
  <input id="other" aria-label="Other">
  <div id="region" data-outbox-key="wash:1" data-outbox-path="/wardrobe/1/washed" data-outbox-label="Washed">
    <form method="post" action="/wardrobe/1/washed" data-offline-queue="wash">
      <input type="hidden" name="state" value="dirty">
      <button id="wash" type="submit">Washed</button>
    </form>
    <template data-outbox-state>
      <form method="post" action="/wardrobe/1/washed" data-offline-queue="wash">
        <input type="hidden" name="state" value="clean">
        <button id="undo" type="submit">Undo</button>
      </form>
    </template>
  </div>
  <div id="question" data-outbox-key="request:session:5:answer:1:1" data-outbox-path="/requests" data-outbox-label="Question">
    <form method="post" action="/requests" data-offline-queue="request">
      <input type="hidden" name="clientId" value="">
      <input type="hidden" name="subjectKind" value="session">
      <input type="hidden" name="subjectId" value="5">
      <textarea name="body">yes</textarea>
      <button id="answer" type="submit">Send</button>
    </form>
    <template data-outbox-state><p id="answered" tabindex="-1">Answered</p></template>
  </div>
  <div id="ask" data-outbox-key="request" data-outbox-path="/requests" data-outbox-label="Today">
    <button id="open" type="button">Ask</button>
    <dialog id="sheet">
      <form method="post" action="/requests" data-offline-queue="request">
        <input type="hidden" name="clientId" value="">
        <textarea id="body" name="body">hello</textarea>
        <button id="send" type="submit">Send</button>
      </form>
    </dialog>
  </div>
</body></html>`;

/**
 * Hooks over IndexedDB, installed before the page's scripts, to order a tap
 * against the draws deterministically: `__hold` keeps every readonly
 * transaction's completion (a draw's read) in `__held` until released,
 * `__afterWrite` runs once between a put's commit and the tap hearing of it,
 * `__writes` counts committed writes.
 */
const IDB_HOOKS = () => {
  const w = window as unknown as Record<string, unknown> & {
    __writes: number;
    __hold: boolean;
    __held: Array<() => void>;
    __afterWrite: ((tx: IDBTransaction, resume: () => void) => void) | null;
  };
  w.__writes = 0;
  w.__hold = false;
  w.__held = [];
  w.__afterWrite = null;
  const own = Object.getOwnPropertyDescriptor(
    IDBTransaction.prototype,
    'oncomplete',
  );
  if (!own?.set) return;
  const set = own.set;
  Object.defineProperty(IDBTransaction.prototype, 'oncomplete', {
    configurable: true,
    get: own.get,
    set(this: IDBTransaction, handler: ((e: Event) => void) | null) {
      if (typeof handler !== 'function') return set.call(this, handler);
      const tx = this;
      set.call(this, (event: Event) => {
        const proceed = () => handler.call(tx, event);
        if (tx.mode === 'readwrite') {
          w.__writes += 1;
          const hook = w.__afterWrite;
          w.__afterWrite = null;
          if (hook) return hook(tx, proceed);
        } else if (w.__hold) {
          w.__held.push(proceed);
          return;
        }
        proceed();
      });
    },
  });
};

async function focusPage() {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.addInitScript(IDB_HOOKS);
  await page.route(`${ORIGIN}/**`, (route) =>
    route.fulfill({ contentType: 'text/html', body: FOCUS_PAGE }),
  );
  await page.goto(`${ORIGIN}/a`);
  await page.addScriptTag({ content: bundle });
  return page;
}

const activeId = (page: Page) =>
  page.evaluate(() => document.activeElement?.id ?? '');

/** Submits a form with its button as the submitter and takes focus off everything (Safari gives a tapped button none). */
const tap = (page: Page, buttonId: string) =>
  page.evaluate((id) => {
    (document.activeElement as HTMLElement | null)?.blur();
    const button = document.getElementById(id) as HTMLButtonElement;
    button.form?.requestSubmit(button);
  }, buttonId);

const writes = (page: Page) =>
  page.evaluate(() => (window as unknown as { __writes: number }).__writes);

/** Another tab's announcement: this page re-reads the store and draws. */
const announceFromAnotherTab = (page: Page) =>
  page.evaluate(() => {
    const other = new BroadcastChannel('closet-outbox');
    other.postMessage({ drain: false });
    other.close();
  });

describe('outbox focus after a queued tap (#1506)', () => {
  it('moves focus to the flipped control when the tapped button took none (Safari)', async () => {
    const page = await focusPage();
    expect(await activeId(page)).toBe('');
    await tap(page, 'wash');
    await expect.poll(() => activeId(page)).toBe('undo');
    await closePage(page);
  });

  it('moves focus again on the second flip (Washed, then Undo)', async () => {
    const page = await focusPage();
    await tap(page, 'wash');
    await expect.poll(() => activeId(page)).toBe('undo');
    await tap(page, 'undo');
    await expect.poll(() => activeId(page)).toBe('wash');
    await closePage(page);
  });

  it("a stale draw of an older record, rendered before the tap's put is drawn, does not spend the tap", async () => {
    const page = await focusPage();
    await tap(page, 'wash');
    await expect.poll(() => activeId(page)).toBe('undo');
    // A draw reads the store (the Washed record) and is held before it renders.
    await page.evaluate(() => {
      (window as unknown as { __hold: boolean }).__hold = true;
    });
    await announceFromAnotherTab(page);
    await expect
      .poll(() =>
        page.evaluate(
          () => (window as unknown as { __held: unknown[] }).__held.length,
        ),
      )
      .toBe(1);
    await page.evaluate(() => {
      (window as unknown as { __hold: boolean }).__hold = false;
    });
    await tap(page, 'undo');
    await expect.poll(() => writes(page)).toBe(2);
    // The stale draw renders now: the shown Undo does not ask for what it read.
    await page.evaluate(() => {
      const w = window as unknown as { __held: Array<() => void> };
      for (const release of w.__held.splice(0)) release();
    });
    await expect.poll(() => activeId(page)).toBe('wash');
    await closePage(page);
  });

  it('a tap whose record is gone before its draw leaves no mark to move focus later', async () => {
    const page = await focusPage();
    // Another tab drains the record between this tab's put and its draw.
    await page.evaluate(() => {
      const w = window as unknown as {
        __saved: unknown[];
        __afterWrite: (tx: IDBTransaction, resume: () => void) => void;
      };
      w.__afterWrite = (tx, resume) => {
        const t = tx.db.transaction('writes', 'readwrite');
        const store = t.objectStore('writes');
        const all = store.getAll();
        all.onsuccess = () => {
          w.__saved = all.result;
        };
        store.clear();
        t.addEventListener('complete', resume);
      };
    });
    await tap(page, 'wash');
    await expect
      .poll(() =>
        page.evaluate(
          () => (window as unknown as { __saved?: unknown[] }).__saved?.length,
        ),
      )
      .toBe(1);
    // Let the tap's draw and the end of its put run: nothing flipped.
    await page.waitForTimeout(300);
    expect(await activeId(page)).toBe('');
    // A later write nobody tapped here arrives from another tab.
    await page.focus('#other');
    await page.evaluate(
      () =>
        new Promise<void>((resolve, reject) => {
          const w = window as unknown as { __saved: unknown[] };
          const open = indexedDB.open('closet-outbox');
          open.onerror = () => reject(open.error);
          open.onsuccess = () => {
            const t = open.result.transaction('writes', 'readwrite');
            for (const record of w.__saved) t.objectStore('writes').put(record);
            t.oncomplete = () => resolve();
          };
        }),
    );
    await announceFromAnotherTab(page);
    await page.locator('#undo').waitFor({ state: 'attached' });
    expect(await activeId(page)).toBe('other');
    await closePage(page);
  });

  it('lands focus on a question\'s "Answered" when it has no control', async () => {
    const page = await focusPage();
    await tap(page, 'answer');
    await expect.poll(() => activeId(page)).toBe('answered');
    await closePage(page);
  });

  it('returns focus to the ask button when the queued ask closes its sheet', async () => {
    const page = await focusPage();
    await page.evaluate(() =>
      (document.getElementById('sheet') as HTMLDialogElement).showModal(),
    );
    await tap(page, 'send');
    await expect.poll(() => activeId(page)).toBe('open');
    await closePage(page);
  });
});

/** An entry's worn control showing `outfitId`; none is a page from before it was posted. */
const entryPage = (outfitId?: number) => {
  const form = (worn: '1' | '0', button: string) =>
    `<form method="post" action="/calendar/1/worn" data-offline-queue="entry">
      <input type="hidden" name="worn" value="${worn}">
      ${worn === '1' && outfitId !== undefined ? `<input type="hidden" name="outfitId" value="${outfitId}">` : ''}
      <button id="${button}" type="submit">${button}</button>
    </form>`;
  return `<!doctype html><html lang="en" data-connectivity="offline"><head><title>t</title></head><body>
  <div id="app-status" data-account="1" data-time-zone="UTC"></div>
  <div data-outbox-key="entry:1" data-outbox-path="/calendar/1/worn" data-outbox-label="Look">
    ${form('1', 'wore')}
    <template data-outbox-state>${form('0', 'undo')}</template>
  </div>
</body></html>`;
};

describe('a queued worn mark on a page drawn again', () => {
  it.each([
    ['shows for the same outfit', 7, 7, 'undo'],
    ['leaves another outfit unworn', 7, 8, 'wore'],
    ['shows for a record that names no outfit', undefined, 7, 'undo'],
  ])('%s', async (_name, tapped, drawn, button) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    let body = entryPage(tapped);
    await page.route(`${ORIGIN}/**`, (route) =>
      route.fulfill({ contentType: 'text/html', body }),
    );
    await page.goto(`${ORIGIN}/a`);
    await page.addScriptTag({ content: bundle });
    await tap(page, 'wore');
    await expect.poll(() => page.locator('#undo').count()).toBe(1);

    body = entryPage(drawn);
    await page.reload();
    await page.addScriptTag({ content: bundle });
    await expect
      .poll(() => page.locator('[data-outbox="pending"]').count())
      .toBe(1);
    expect(
      await page.locator('[data-outbox-key] > form button').innerText(),
    ).toBe(button);
    await closePage(page);
  });
});

/**
 * A trip's packing list as the server draws it (an AutosaveForm over one
 * region per row), signed in and online, with htmx and autosave.js.
 */
const ROWS = [1, 2, 3, 4, 5];

const summary = (packed: number, oob = false) =>
  `<p id="summary"${oob ? ' hx-swap-oob="true"' : ''}><span id="count" data-packed-served="${packed}" data-packed-count="{packed} of 5">${packed} of 5</span></p>`;

const PACKING_PAGE = `<!doctype html><html lang="en"><head><title>t</title>
<meta name="htmx-config" content='{"allowEval":false,"disableInheritance":true}'>
</head><body>
  <div id="app-status" data-account="1" data-time-zone="UTC"
    data-text-outbox-full="Full" data-text-outbox-unavailable="Unavailable"></div>
  <section>
    ${summary(0)}
    <form method="post" action="/trips/1/packed" hx-post="/trips/1/packed"
      hx-trigger="change, submit" hx-sync="closest form:queue last"
      hx-target="find [data-autosave-status]" hx-swap="innerHTML"
      data-autosave data-offline-queue="packed">
      <ul>${ROWS.map(
        (
          n,
        ) => `<li data-outbox-key="packed:1:${n}" data-outbox-path="/trips/1/packed" data-outbox-label="Row ${n}">
        <input type="hidden" name="shown" value="${n}">
        <label><input type="checkbox" id="row${n}" name="packed" value="${n}">Row ${n}</label></li>`,
      ).join('')}</ul>
      <p data-autosave-status></p>
    </form>
  </section>
</body></html>`;

async function packingPage() {
  const context = await browser.newContext();
  const page = await context.newPage();
  /** Live saves not yet answered; the outbox's replays never get through. */
  const saves: Route[] = [];
  await page.route(`${ORIGIN}/**`, (route) => {
    const request = route.request();
    if (request.method() !== 'POST') {
      return route.fulfill({ contentType: 'text/html', body: PACKING_PAGE });
    }
    if (request.headers()['x-closet-queued']) return route.abort();
    saves.push(route);
  });
  await page.goto(`${ORIGIN}/trips/1`);
  await page.addScriptTag({ path: 'node_modules/htmx.org/dist/htmx.min.js' });
  await page.addScriptTag({ path: 'public/js/autosave.js' });
  await page.addScriptTag({ content: bundle });
  /** The nth live save, once it has been sent. */
  const save = async (n: number) => {
    await expect.poll(() => saves.length).toBe(n);
    return saves[n - 1];
  };
  /** Answers it as the route does: the status line, the summary out of band. */
  const saved = async (n: number, packed: number) =>
    (await save(n)).fulfill({
      contentType: 'text/html',
      body: `Saved${summary(packed, true)}`,
    });
  return { page, save, saved };
}

/** The pending records as `key=ticked`, in key order. */
const queued = (page: Page) =>
  page.evaluate(
    () =>
      new Promise<string[]>((resolve, reject) => {
        const open = indexedDB.open('closet-outbox');
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          if (!open.result.objectStoreNames.contains('writes')) {
            return resolve([]);
          }
          const all = open.result
            .transaction('writes')
            .objectStore('writes')
            .getAll();
          all.onsuccess = () => {
            const records = all.result as Array<{
              key: string;
              fields: { packed?: string[] };
            }>;
            resolve(
              records
                .map((r) => `${r.key}=${r.fields.packed?.length ?? 0}`)
                .sort(),
            );
          };
        };
      }),
  );

const count = (page: Page) => page.locator('#count').textContent();
const goOffline = (page: Page) =>
  page.evaluate(() => {
    document.documentElement.setAttribute('data-connectivity', 'offline');
  });

describe('outbox checklist saves on a dying link', () => {
  it('keeps every tick made behind a save that gets no answer', async () => {
    const { page, save } = await packingPage();
    for (const n of ROWS) await page.click(`#row${n}`);
    await (await save(1)).abort();
    // htmx then sends the one request it kept waiting.
    await (await save(2)).abort();
    await expect
      .poll(() => queued(page))
      .toEqual(ROWS.map((n) => `packed:1:${n}=1`));
    await expect.poll(() => count(page)).toBe('5 of 5');
    await closePage(page);
  });

  it('sends the last intent of a row ticked then unticked behind it', async () => {
    const { page, save } = await packingPage();
    await page.click('#row1');
    await save(1);
    await page.click('#row1');
    await (await save(1)).abort();
    await expect.poll(() => queued(page)).toEqual(['packed:1:1=0']);
    await closePage(page);
  });

  it('sends an unticked row whose tick the unanswered save may have landed', async () => {
    const { page, save, saved } = await packingPage();
    await page.click('#row3');
    await save(1);
    await page.click('#row1');
    await page.click('#row2');
    // Row 2's save carries row 1's tick; row 1's own was replaced by it.
    await saved(1, 1);
    await save(2);
    await page.click('#row1');
    await page.click('#row4');
    await (await save(2)).abort();
    await (await save(3)).abort();
    await expect
      .poll(() => queued(page))
      .toEqual(['packed:1:1=0', 'packed:1:2=1', 'packed:1:4=1']);
    await closePage(page);
  });

  it('counts from the last live save, not the page load', async () => {
    const { page, saved } = await packingPage();
    await page.click('#row1');
    await saved(1, 1);
    await expect.poll(() => count(page)).toBe('1 of 5');
    await goOffline(page);
    await page.click('#row1');
    await expect.poll(() => count(page)).toBe('0 of 5');
    expect(await queued(page)).toEqual(['packed:1:1=0']);
    await closePage(page);
  });

  it('confirms an overtaken answer as it was posted, counted once', async () => {
    const { page, save, saved } = await packingPage();
    await page.click('#row1');
    await save(1);
    await page.click('#row2');
    // autosave.js drops this answer: row 2 was ticked since it was sent.
    await saved(1, 1);
    await (await save(2)).abort();
    await expect.poll(() => queued(page)).toEqual(['packed:1:2=1']);
    await expect.poll(() => count(page)).toBe('2 of 5');
    await closePage(page);
  });

  it('leaves no row looking saved when the batch passes the cap', async () => {
    const { page, save } = await packingPage();
    await page.evaluate(
      () =>
        new Promise<void>((resolve, reject) => {
          const open = indexedDB.open('closet-outbox');
          open.onerror = () => reject(open.error);
          open.onsuccess = () => {
            const t = open.result.transaction('writes', 'readwrite');
            for (let n = 0; n < 198; n += 1) {
              t.objectStore('writes').put({
                id: `full-${n}`,
                account: '1',
                kind: 'packed',
                key: `packed:2:${n}`,
                path: '/trips/2/packed',
                fields: {},
                label: 'x',
                queuedAt: 0,
                attempts: 0,
                state: 'pending',
              });
            }
            t.oncomplete = () => resolve();
          };
        }),
    );
    for (const n of ROWS) await page.click(`#row${n}`);
    await (await save(1)).abort();
    await (await save(2)).abort();
    await expect.poll(() => page.locator('input:checked').count()).toBe(0);
    expect(await queued(page)).toHaveLength(198);
    await closePage(page);
  });
});
