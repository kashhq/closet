import { type Browser, chromium, type Page } from '@playwright/test';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  APP_STATUS_ID,
  pushAction,
  pushShownIn,
  statusTextAttribute,
} from '../../../src/web/page-contract';
import {
  bundlePageModule,
  closePage,
} from '../../../test/support/page-module-browser';

/**
 * push.ts keeping a device's subscription (run by `npm run
 * test:audit-browser`, make ci-e2e): one lost, renewed or made with an old
 * VAPID key is replaced for the account that had turned it on, and where the
 * browser wants a tap the person is told once. Headless Chromium has no push
 * service, so PushManager is a stand-in whose state is this spec's
 * (`BrowserPush`), which outlives a document as the browser's does; the
 * server is `page.route`.
 */

const ORIGIN = 'https://closet.test';
const STOPPED = 'Notifications stopped';
const MARKER = 'closet:push';
/** Two VAPID public keys, as 65-byte points in base64url. */
const KEY = `B${'A'.repeat(86)}`;
const OLD_KEY = `B${'B'.repeat(85)}A`;

interface Held {
  endpoint: string;
  key: string;
}

/** What the browser and the server hold, and what each was asked. */
interface World {
  account: string;
  held: Held | null;
  /** How subscribe() fails, by DOMException name. */
  subscribeFails: string | null;
  /** How many subscriptions were made; names the next one's endpoint. */
  made: number;
  posts: { path: string; body: Record<string, unknown> }[];
}

let browser: Browser;
let bundle: string;

beforeAll(async () => {
  bundle = await bundlePageModule(
    `import { syncSubscription } from './views/assets/page/push.ts';
     Object.assign(window, { sync: () => syncSubscription().then((s) => s?.endpoint ?? null, () => 'failed') });`,
    { toast: 'public/js/toast.js' },
  );
  browser = await chromium.launch();
});
afterAll(async () => {
  await browser.close();
});

const attrs = (record: Record<string, string>) =>
  Object.entries(record)
    .map(([name, value]) => `${name}="${value}"`)
    .join(' ');

const document = (body: string, account: string) =>
  `<!doctype html><html lang="en"><head><title>t</title></head><body>
  <div id="${APP_STATUS_ID}" data-account="${account}" ${statusTextAttribute('push-stopped')}="${STOPPED}">
    <div id="toast-host"></div></div>${body}</body></html>`;

const SETTINGS = `<push-settings>
  <p ${attrs(pushShownIn('on'))} hidden>On</p><p ${attrs(pushShownIn('off'))} hidden>Off</p>
  <button ${attrs(pushAction('enable'))}>Enable</button>
  <button ${attrs(pushAction('disable'))}>Disable</button></push-settings>`;

/** Runs in the page before its scripts: the browser half, over the spec's state. */
function standIn() {
  const calls = window as unknown as Record<
    'heldPush' | 'makePush' | 'dropPush',
    (key?: string) => Promise<Held | { fails: string } | null>
  >;
  const bytes = (key: string) =>
    Uint8Array.from(
      atob(key.replace(/-/g, '+').replace(/_/g, '/') + '='),
      (char) => char.charCodeAt(0),
    ).buffer;
  const subscription = ({ endpoint, key }: Held) => ({
    endpoint,
    options: { applicationServerKey: bytes(key) },
    toJSON: () => ({ endpoint, keys: { p256dh: 'p', auth: 'a' } }),
    unsubscribe: async () => {
      await calls.dropPush();
      return true;
    },
  });
  const pushManager = {
    getSubscription: async () => {
      const held = (await calls.heldPush()) as Held | null;
      return held && subscription(held);
    },
    subscribe: async (options: { applicationServerKey: Uint8Array }) => {
      const key = btoa(String.fromCharCode(...options.applicationServerKey))
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/, '');
      const made = (await calls.makePush(key)) as Held | { fails: string };
      if ('fails' in made) throw new DOMException('refused', made.fails);
      return subscription(made);
    },
  };
  const registration = { pushManager };
  Object.defineProperty(navigator, 'serviceWorker', {
    value: {
      ready: Promise.resolve(registration),
      getRegistration: () => Promise.resolve(registration),
    },
  });
  Object.defineProperty(window, 'PushManager', { value: class {} });
  Object.defineProperty(window, 'Notification', {
    value: { permission: 'granted' },
  });
}

/** A browser profile where `world` holds, on a server whose key is KEY. */
async function withBrowser(
  initial: Partial<World>,
  test: (page: Page, world: World) => Promise<void>,
) {
  const world: World = {
    account: '1',
    held: null,
    subscribeFails: null,
    made: 0,
    posts: [],
    ...initial,
  };
  const page = await (await browser.newContext()).newPage();
  await page.exposeFunction('heldPush', () => world.held);
  await page.exposeFunction('dropPush', () => {
    world.held = null;
  });
  await page.exposeFunction('makePush', (key: string) => {
    if (world.subscribeFails) return { fails: world.subscribeFails };
    // As the browser: one subscription at a time, and never another key's.
    if (world.held && world.held.key !== key) {
      return { fails: 'InvalidStateError' };
    }
    world.held ??= { endpoint: `${ORIGIN}/push-${++world.made}`, key };
    return world.held;
  });
  await page.addInitScript(standIn);
  await page.route(`${ORIGIN}/**`, async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path === '/push/vapid-public-key') return route.fulfill({ body: KEY });
    if (request.method() === 'POST') {
      const body = request.postDataJSON() as Record<string, unknown>;
      world.posts.push({ path, body });
      const stale =
        path === '/push/subscribe' && body.applicationServerKey !== KEY;
      return route.fulfill({ status: stale ? 409 : 204 });
    }
    return route.fulfill({
      contentType: 'text/html',
      body: document(
        path === '/settings'
          ? SETTINGS
          : path === '/login'
            ? '<push-signed-out></push-signed-out>'
            : '',
        world.account,
      ),
    });
  });
  try {
    await test(page, world);
  } finally {
    await closePage(page);
  }
}

/** A new document, and what syncSubscription() answered in it. */
async function open(page: Page, path = '/'): Promise<string | null> {
  await page.goto(`${ORIGIN}${path}`);
  await page.addScriptTag({ content: bundle });
  return page.evaluate(() =>
    (window as unknown as { sync: () => Promise<string | null> }).sync(),
  );
}

const markerOf = (page: Page) =>
  page.evaluate(
    (key) =>
      JSON.parse(localStorage.getItem(key) ?? 'null') as Record<
        string,
        unknown
      > | null,
    MARKER,
  );
const toasts = (page: Page) => page.locator('#toast-host > *').allInnerTexts();
const subscribes = (world: World) =>
  world.posts
    .filter((post) => post.path === '/push/subscribe')
    .map(({ body }) => [body.endpoint, body.replaces]);

const FIRST = `${ORIGIN}/first`;
const turnedOn = { held: { endpoint: FIRST, key: KEY } };

describe('a push subscription the browser changed', () => {
  it('lost: subscribed again without a tap, naming the one it replaces', async () => {
    await withBrowser({ ...turnedOn }, async (page, world) => {
      expect(await open(page)).toBe(FIRST);
      expect(await markerOf(page)).toEqual({ endpoint: FIRST, account: '1' });
      world.held = null;
      expect(await open(page)).toBe(`${ORIGIN}/push-1`);
      expect(subscribes(world)).toEqual([
        [FIRST, undefined],
        [`${ORIGIN}/push-1`, FIRST],
      ]);
      expect(await markerOf(page)).toMatchObject({
        endpoint: `${ORIGIN}/push-1`,
      });
      expect(await toasts(page)).toEqual([]);
    });
  });

  it('renewed by the browser: the new one is sent with the old one’s endpoint', async () => {
    await withBrowser({ ...turnedOn }, async (page, world) => {
      await open(page);
      world.held = { endpoint: `${ORIGIN}/renewed`, key: KEY };
      expect(await open(page)).toBe(`${ORIGIN}/renewed`);
      expect(subscribes(world).at(-1)).toEqual([`${ORIGIN}/renewed`, FIRST]);
    });
  });

  it('made with an old key: replaced by one with the server’s', async () => {
    await withBrowser({ ...turnedOn }, async (page, world) => {
      await open(page);
      world.held = { endpoint: FIRST, key: OLD_KEY };
      expect(await open(page)).toBe(`${ORIGIN}/push-1`);
      expect(world.held).toEqual({ endpoint: `${ORIGIN}/push-1`, key: KEY });
      expect(subscribes(world).slice(1)).toEqual([
        [FIRST, undefined],
        [`${ORIGIN}/push-1`, FIRST],
      ]);
    });
  });

  it('made with an old key and no marker: dropped and said, and only a tap subscribes, naming it', async () => {
    await withBrowser(
      { held: { endpoint: FIRST, key: OLD_KEY } },
      async (page, world) => {
        expect(await open(page, '/settings')).toBeNull();
        expect(world).toMatchObject({ held: null, made: 0 });
        expect(await toasts(page)).toEqual([STOPPED]);
        await page.getByText('Off').waitFor();
        await page.getByRole('button', { name: 'Enable' }).click();
        await page.getByText('On', { exact: true }).waitFor();
        expect(world.held).toEqual({ endpoint: `${ORIGIN}/push-1`, key: KEY });
        expect(subscribes(world).at(-1)).toEqual([`${ORIGIN}/push-1`, FIRST]);
      },
    );
  });

  it('two tabs at once with an old key: one renews, the other confirms it', async () => {
    await withBrowser({ ...turnedOn }, async (page, world) => {
      await open(page);
      world.held = { endpoint: FIRST, key: OLD_KEY };
      const both = await page.evaluate(
        async ({ origin, bundle }) => {
          // Two more tabs of the same profile, as frames: each its own
          // module, over the same storage, locks and subscription.
          type Synced = Window & { sync: () => Promise<string | null> };
          const tab = () =>
            new Promise<Synced>((loaded) => {
              const frame = window.document.createElement('iframe');
              frame.src = `${origin}/other`;
              frame.onload = () => loaded(frame.contentWindow as Synced);
              window.document.body.append(frame);
            });
          const tabs = [await tab(), await tab()];
          for (const { document } of tabs) {
            const script = document.createElement('script');
            script.textContent = bundle;
            document.body.append(script);
          }
          return Promise.all(tabs.map((each) => each.sync()));
        },
        { origin: ORIGIN, bundle },
      );
      const renewed = `${ORIGIN}/push-1`;
      expect(both).toEqual([renewed, renewed]);
      expect(world).toMatchObject({ made: 1, held: { endpoint: renewed } });
      expect(subscribes(world).slice(1)).toEqual([
        [FIRST, undefined],
        [renewed, FIRST],
        [renewed, undefined],
      ]);
    });
  });

  it('refused without a tap: says so once, and the tap brings the choices back', async () => {
    await withBrowser({ ...turnedOn }, async (page, world) => {
      await open(page);
      Object.assign(world, { held: null, subscribeFails: 'NotAllowedError' });
      expect(await open(page)).toBeNull();
      expect(await toasts(page)).toEqual([STOPPED]);
      expect(await open(page, '/settings')).toBeNull();
      expect(await toasts(page)).toEqual([]);

      world.subscribeFails = null;
      await page.getByText('Off').waitFor();
      await page.getByRole('button', { name: 'Enable' }).click();
      await page.getByText('On', { exact: true }).waitFor();
      expect(subscribes(world).at(-1)).toEqual([`${ORIGIN}/push-1`, FIRST]);

      // Lost again later: a new loss, said again.
      Object.assign(world, { held: null, subscribeFails: 'NotAllowedError' });
      await open(page);
      expect(await toasts(page)).toEqual([STOPPED]);
    });
  });

  it('the push service out of reach: quiet, and tried again on the next document', async () => {
    await withBrowser({ ...turnedOn }, async (page, world) => {
      await open(page);
      Object.assign(world, { held: null, subscribeFails: 'AbortError' });
      expect(await open(page)).toBe('failed');
      expect(await toasts(page)).toEqual([]);
      world.subscribeFails = null;
      expect(await open(page)).toBe(`${ORIGIN}/push-1`);
    });
  });

  it('another account’s: never subscribed without a tap, nor named', async () => {
    await withBrowser({ ...turnedOn }, async (page, world) => {
      await open(page);
      Object.assign(world, { held: null, account: '2' });
      expect(await open(page)).toBeNull();
      expect(world.made).toBe(0);
      world.held = { endpoint: `${ORIGIN}/theirs`, key: KEY };
      await open(page);
      expect(subscribes(world).at(-1)).toEqual([`${ORIGIN}/theirs`, undefined]);
      expect(await markerOf(page)).toMatchObject({ account: '2' });
    });
  });

  it('turned off by the person, or signed out: stays off', async () => {
    await withBrowser({ ...turnedOn }, async (page, world) => {
      await open(page, '/settings');
      await page.getByText('On', { exact: true }).waitFor();
      await page.getByRole('button', { name: 'Disable' }).click();
      await page.getByText('Off').waitFor();
      expect(await markerOf(page)).toBeNull();
      expect(await open(page)).toBeNull();

      world.held = { endpoint: FIRST, key: KEY };
      await open(page);
      await page.goto(`${ORIGIN}/login`);
      await page.addScriptTag({ content: bundle });
      await expect.poll(() => world.held).toBeNull();
      expect(await markerOf(page)).toBeNull();
      expect(await open(page)).toBeNull();
      expect(world.made).toBe(0);
    });
  });
});
