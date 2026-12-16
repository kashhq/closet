import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ConfigError } from '../../src/config';
import { createTestApp, TestApp } from './harness';

describe('GET /manifest.json', () => {
  let t: TestApp;

  beforeAll(async () => {
    t = await createTestApp({ APP_NAME: 'Household Closet' });
  });

  afterAll(() => t?.cleanup());

  it('serves the web manifest from config', async () => {
    const res = await t.inject({ method: 'GET', url: '/manifest.json' });

    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe(
      'application/manifest+json; charset=utf-8',
    );
    const manifest = res.json();
    expect(manifest.name).toBe('Household Closet');
    expect(manifest.short_name).toBe('Household Closet');
    // Issue #48: the small rasters, smallest first (<pwa-install> shows the
    // first); the 1000 px icon.png is for link previews only. #1398: the
    // drawn icon is `any`, its full-bleed copy `maskable`, never one file
    // both; every shortcut has its tab's icon.
    expect(
      manifest.icons.map(
        (icon: { src: string; sizes: string; purpose: string }) => [
          icon.src,
          icon.sizes,
          icon.purpose,
        ],
      ),
    ).toEqual([
      ['/assets/icon-96.png', '96x96', 'any'],
      ['/assets/icon-192.png', '192x192', 'any'],
      ['/assets/icon-512.png', '512x512', 'any'],
      ['/assets/icon-maskable-192.png', '192x192', 'maskable'],
      ['/assets/icon-maskable-512.png', '512x512', 'maskable'],
    ]);
    expect(
      manifest.shortcuts.map(
        (shortcut: { url: string; icons: { src: string }[] }) => [
          shortcut.url,
          shortcut.icons.map((icon) => icon.src),
        ],
      ),
    ).toEqual([
      ['/', ['/assets/shortcut-today-96.png']],
      ['/wardrobe', ['/assets/shortcut-wardrobe-96.png']],
      ['/styling', ['/assets/shortcut-styling-96.png']],
      ['/wardrobe/new', ['/assets/shortcut-add-96.png']],
    ]);
    // Every icon the manifest names is served.
    const srcs: string[] = [
      ...manifest.icons.map((icon: { src: string }) => icon.src),
      ...manifest.shortcuts.flatMap((shortcut: { icons: { src: string }[] }) =>
        shortcut.icons.map((icon) => icon.src),
      ),
    ];
    for (const src of srcs) {
      const icon = await t.inject({ method: 'GET', url: src });
      expect(icon.statusCode, src).toBe(200);
    }
    // The installed app opens to Today (#15); its identity never moves.
    expect(manifest.start_url).toBe('/');
    expect(manifest.id).toBe('/wardrobe');
    // Issue #4: the install dialogs show none, so none are fetched.
    expect(manifest).not.toHaveProperty('screenshots');
  });

  // Issue #81: the title bar and splash take the light theme's page colour
  // (THEME_BASE_100, checked against main.css by theme-colors.spec.ts).
  it('colours the installed app from the theme', async () => {
    const res = await t.inject({ method: 'GET', url: '/manifest.json' });
    const manifest = res.json();
    expect(manifest.theme_color).toBe('#faf8f4');
    expect(manifest.background_color).toBe('#faf8f4');
  });

  it('gives the page a theme colour per colour scheme', async () => {
    const res = await t.inject({ method: 'GET', url: '/about' });
    expect(res.body).toContain(
      '<meta name="theme-color" media="(prefers-color-scheme: light)" content="#faf8f4"/>',
    );
    expect(res.body).toContain(
      '<meta name="theme-color" media="(prefers-color-scheme: dark)" content="#191512"/>',
    );
  });
});

describe('a custom ICON_NAME without its siblings (#1413)', () => {
  it('refuses the boot, naming each missing file', async () => {
    const boot = createTestApp({ ICON_NAME: 'custom.png' });
    await expect(boot).rejects.toBeInstanceOf(ConfigError);
    await expect(boot).rejects.toMatchObject({
      problems: [
        'custom.png',
        'custom-96.png',
        'custom-192.png',
        'custom-512.png',
        'custom-maskable-192.png',
        'custom-maskable-512.png',
      ].map((file) => expect.stringContaining(`public/assets/${file} is`)),
    });
  });
});
