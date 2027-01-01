import { eq } from 'drizzle-orm';
import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { recordCutoutEvent } from '../../src/cutout/queries';
import { file } from '../../src/db/schema';
import { imageUrl } from '../../src/web/files/image-url';
import { variantFileName } from '../../src/web/files/image-variant';
import { readPhotoRef } from '../../src/web/files/queries';
import { fakeRunner, variantPath } from './cutouts';
import {
  createGarment,
  jpegPhoto,
  photoFileName,
  photoRow,
  pngCutout,
  uploadPhoto,
} from './garments';
import {
  asFixture,
  createTestApp,
  multipart,
  type TestApp,
  unescapeHtml,
} from './harness';
import { HX_FRAGMENT } from './pages';

/** "Remove the background again": the photo sheet's button and its post. */
describe('cutouts: removing the background again', () => {
  let t: TestApp;

  beforeAll(async () => {
    t = await createTestApp();
  });

  afterEach(async () => {
    await t.cutouts.stop();
  });

  afterAll(() => t?.cleanup());

  async function garment(name: string) {
    const id = await createGarment(t, { name });
    await uploadPhoto(t, id, await jpegPhoto());
    return { id, fileName: await photoFileName(t, id) };
  }

  async function stored(fileName: string) {
    const row = await photoRow(t, fileName);
    if (!row) throw new Error(`No photo ${fileName}`);
    return row;
  }

  const redo = (id: number) =>
    t.inject({ method: 'POST', url: `/wardrobe/${id}/cutout/redo` });
  const get = async (url: string) =>
    unescapeHtml(
      (await t.inject({ method: 'GET', url, headers: HX_FRAGMENT })).body,
    );

  async function saveMask(id: number) {
    const body = await multipart(
      {},
      {
        nobgPhoto: {
          data: await pngCutout(320, 240),
          filename: 'c.png',
          contentType: 'image/png',
        },
      },
    );
    const saved = await t.inject({
      method: 'POST',
      url: `/wardrobe/${id}/nobg`,
      payload: body.payload,
      headers: body.headers,
    });
    expect(saved.statusCode).toBe(200);
  }

  it('redoes a touched-up cutout under a new version and deletes the old files', async () => {
    const { id, fileName } = await garment('Touched up');
    await saveMask(id);
    const edited = await stored(fileName);
    const old = [
      await variantPath(t, fileName, 'nobg'),
      await variantPath(t, fileName, 'thumb'),
    ];
    expect(old.map((path) => existsSync(path))).toEqual([true, true]);

    // The touch-up is confirmed first, on the page and in the fragment the
    // mask editor swaps after its save.
    for (const url of [`/wardrobe/${id}`, `/wardrobe/${id}/cutout`]) {
      expect(await get(url)).toMatch(
        /action="\/wardrobe\/\d+\/cutout\/redo"[^>]*data-confirm="Replace your touch-up/,
      );
    }

    const res = await redo(id);
    expect(res.statusCode).toBe(303);
    expect(res.headers.location).toBe(`/wardrobe/${id}`);
    expect(await photoRow(t, fileName)).toMatchObject({
      cutoutStatus: 'pending',
      variantKey: null,
      version: edited.version + 1,
    });
    expect(old.map((path) => existsSync(path))).toEqual([false, false]);
    // Pending: no button.
    expect(await get(`/wardrobe/${id}`)).not.toContain('/cutout/redo');

    t.cutouts.start(fakeRunner());
    await t.cutouts.whenIdle();
    const ready = await stored(fileName);
    expect(ready.cutoutStatus).toBe('ready');
    expect(ready.version).toBeGreaterThan(edited.version + 1);
    // The finished poll brings the button back, with nothing to confirm.
    const fragment = await get(`/wardrobe/${id}/cutout?poll=3`);
    expect(fragment).toContain('hx-swap-oob="true"');
    expect(fragment).toContain(`/wardrobe/${id}/cutout/redo`);
    expect(fragment).not.toContain('data-confirm');
  });

  it('leaves a pending cutout and a selfie as they are', async () => {
    const { id, fileName } = await garment('Refused');
    const pending = await stored(fileName);
    await redo(id);
    expect(await photoRow(t, fileName)).toMatchObject({
      cutoutStatus: 'pending',
      version: pending.version,
    });

    await asFixture(t.db, (tx) =>
      tx
        .update(file)
        .set({ cutoutStatus: 'unwanted', cutoutRequestedAt: null })
        .where(eq(file.fileName, fileName)),
    );
    await redo(id);
    expect(await photoRow(t, fileName)).toMatchObject({
      cutoutStatus: 'unwanted',
      version: pending.version,
    });
  });

  it('discards the late result of a job started before the redo', async () => {
    const { id, fileName } = await garment('Late job');
    const started = await recordCutoutEvent(t.db, fileName, {
      type: 'start',
      worker: 'spec',
    });
    if (!started.ok || started.state.jobVersion === null) {
      throw new Error('not started');
    }
    await saveMask(id);
    await redo(id);
    const late = await recordCutoutEvent(t.db, fileName, {
      type: 'succeed',
      jobVersion: started.state.jobVersion,
      variantKey: 'a1b2c3d4e5f6',
    });
    expect(late).toEqual({ ok: false, reason: 'stale' });
  });

  it("drops a browser-made cutout, so the photo shows as taken while it's redone", async () => {
    const { id, fileName } = await garment('Old browser cutout');
    // A photo from before server-side removal: none, its nobg and thumb
    // unkeyed.
    await asFixture(t.db, (tx) =>
      tx
        .update(file)
        .set({ cutoutStatus: 'none', cutoutRequestedAt: null })
        .where(eq(file.fileName, fileName)),
    );
    const paths = (['nobg', 'thumb'] as const).map((variant) =>
      join(t.dataPath, variantFileName(fileName, variant)),
    );
    const stale = await pngCutout(320, 240);
    await Promise.all(paths.map((path) => writeFile(path, stale)));

    await redo(id);

    expect(paths.map((path) => existsSync(path))).toEqual([false, false]);
    const row = await stored(fileName);
    expect(row.cutoutStatus).toBe('pending');
    // The missing cutout serves the original, at the new version's URL.
    const ref = readPhotoRef(row);
    const shown = await t.inject({
      method: 'GET',
      url: imageUrl(ref, 'nobg'),
    });
    const original = await t.inject({
      method: 'GET',
      url: imageUrl(ref, 'original'),
    });
    expect(shown.statusCode).toBe(200);
    expect(shown.rawPayload.equals(original.rawPayload)).toBe(true);
  });
});
