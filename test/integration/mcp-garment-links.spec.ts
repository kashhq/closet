import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { garment, pendingPhoto } from '../../src/db/schema';
import { t as text } from '../../src/web/i18n';
import { acceptInvite, createInvite } from '../../src/web/sharing/queries';
import {
  createGarment,
  createWishlistItem,
  garmentRow,
  jpegPhoto,
  photoFileName,
  photoRow,
  uploadPhoto,
} from './garments';
import { asFixture, createTestApp, type TestApp, userIdOf } from './harness';
import {
  html,
  jpeg,
  type LinkSites,
  productShot,
  startLinkSites,
} from './link-sites';
import { callTool, createAccessToken, startSession, tool } from './mcp';

/**
 * #1440: update_garment sets a garment's product link (`sourceUrl`) and
 * replaces its photo from an image link (`photoUrl`: fetched as a pending
 * photo, claimed and swapped in, its cutout queued); add_garment_from_link
 * takes both as overrides of the import. Five fetches between them: the
 * tools share one 10-a-minute budget.
 */
describe('MCP garment links: sourceUrl and photoUrl', () => {
  let t: TestApp;
  let sites: LinkSites;
  let token: string;
  let viewerToken: string;
  let photographed: number;

  type Answer = { garment: { id: number; sourceUrl: string | null } };

  beforeAll(async () => {
    sites = await startLinkSites();
    sites.serve('/img/tee.jpg', jpeg(await productShot('#223355')));
    sites.serve('/img/worn.jpg', jpeg(await productShot('#553322')));
    sites.serve(
      '/products/tee',
      html(`<!doctype html><html><head><title>Pocket Tee</title>
      <script type="application/ld+json">${JSON.stringify({
        '@type': 'Product',
        name: 'Heavyweight Pocket Tee',
        color: 'Navy',
        image: [sites.url('/img/tee.jpg')],
      })}</script></head><body></body></html>`),
    );
    t = await createTestApp({}, { outboundFetch: sites.outboundFetch });
    photographed = await createGarment(t, {
      name: 'Field jacket',
      category: 'outerwear',
    });
    await uploadPhoto(t, photographed, await jpegPhoto());
    token = await createAccessToken(t);

    const viewerCookie = await t.register('viewer@example.com');
    const viewerId = await userIdOf(t, 'viewer@example.com');
    viewerToken = await createAccessToken(t, { cookie: viewerCookie });
    const invite = await createInvite(t.db, t.owner.id, 'VIEW');
    expect(
      (await acceptInvite(t.db, invite.inviteToken, viewerId)).accepted,
    ).toBe(true);
  });

  afterAll(async () => {
    await t?.cleanup();
    await sites?.close();
  });

  it('update_garment sets and clears the product link, and refuses one that is not a link', async () => {
    const link = 'https://shop.test/products/field-jacket';
    const set = await tool<Answer>(t, token, 'update_garment', {
      id: photographed,
      sourceUrl: link,
    });
    expect(set.garment.sourceUrl).toBe(link);

    const refused = await callTool(t, token, 'update_garment', {
      id: photographed,
      sourceUrl: 'field jacket on the shop',
      name: 'Renamed',
    });
    expect(refused.isError).toBe(true);
    expect(refused.value.error).toContain(
      text('validation.SOURCE_URL_INVALID'),
    );
    // A refused value changes nothing, the other fields included.
    expect(await garmentRow(t, photographed)).toMatchObject({
      name: 'Field jacket',
      sourceUrl: link,
    });

    const cleared = await tool<Answer>(t, token, 'update_garment', {
      id: photographed,
      sourceUrl: null,
    });
    expect(cleared.garment.sourceUrl).toBeNull();
  });

  it('update_garment swaps in the photo at photoUrl, its cutout queued and the old one gone', async () => {
    const old = await photoFileName(t, photographed);
    const answer = await tool<Answer & { garment: { hasPhoto: boolean } }>(
      t,
      token,
      'update_garment',
      { id: photographed, photoUrl: sites.url('/img/worn.jpg') },
    );
    expect(answer.garment.hasPhoto).toBe(true);

    const now = await photoFileName(t, photographed);
    expect(now).not.toBe(old);
    expect(await photoRow(t, now)).toMatchObject({
      createdById: t.owner.id,
      cutoutStatus: 'pending',
    });
    expect(await photoRow(t, old)).toBeUndefined();
    expect(existsSync(join(t.dataPath, old))).toBe(false);
    // Claimed: nothing is left pending.
    expect(await t.db.$count(pendingPhoto)).toBe(0);
  });

  it('a photoUrl that is not an image, or not there, answers its reason and leaves the photo', async () => {
    const before = await photoFileName(t, photographed);
    const page = await callTool(t, token, 'update_garment', {
      id: photographed,
      photoUrl: sites.url('/products/tee'),
    });
    expect(page).toEqual({
      isError: true,
      value: {
        error: `unexpected-content-type: ${text('linkImport.PHOTO_LINK_REFUSED', { message: text('linkImport.UNEXPECTED_CONTENT_TYPE') })}`,
      },
    });
    const missing = await callTool(t, token, 'update_garment', {
      id: photographed,
      photoUrl: sites.url('/img/gone.jpg'),
    });
    expect(missing.isError).toBe(true);
    expect(missing.value.error).toMatch(/^http-status: /);

    expect(await photoFileName(t, photographed)).toBe(before);
    expect(await t.db.$count(pendingPhoto)).toBe(0);
  });

  it("refuses a VIEW share's photoUrl before fetching anything", async () => {
    const before = await photoFileName(t, photographed);
    const fetched = sites.hits.length;
    const answer = await callTool(t, viewerToken, 'update_garment', {
      id: photographed,
      ownerId: t.owner.id,
      photoUrl: sites.url('/img/worn.jpg'),
    });
    expect(answer).toEqual({ isError: true, value: { error: 'Forbidden' } });
    expect(sites.hits.length).toBe(fetched);
    expect(await photoFileName(t, photographed)).toBe(before);
  });

  it('add_garment_from_link keeps the sourceUrl and photoUrl given over the page', async () => {
    const link = 'https://shop.test/products/pocket-tee';
    const fetched = sites.hits.length;
    const added = await tool<Answer>(t, token, 'add_garment_from_link', {
      url: sites.url('/products/tee'),
      destination: 'closet',
      sourceUrl: link,
      photoUrl: sites.url('/img/worn.jpg'),
    });
    expect(added.garment.sourceUrl).toBe(link);
    // The photo link's image, and none of the page's.
    expect(sites.hits.slice(fetched)).toEqual([
      '/products/tee',
      '/img/worn.jpg',
    ]);
    expect(await garmentRow(t, added.garment.id)).toMatchObject({
      name: 'Heavyweight Pocket Tee',
      photo: { cutoutStatus: 'pending' },
    });
  });

  it('add_garment_from_link discards the fetched photo when the overrides are refused', async () => {
    const fetched = sites.hits.length;
    const refused = await callTool(t, token, 'add_garment_from_link', {
      url: sites.url('/products/tee'),
      destination: 'closet',
      category: 'tops',
      type: 'jeans',
      photoUrl: sites.url('/img/worn.jpg'),
    });
    expect(refused.isError).toBe(true);
    expect(refused.value.error).toMatch(/^jeans is not a type of tops: /);
    // Fetched, then refused (checkedType throws): the pending photo is gone.
    expect(sites.hits.slice(fetched)).toEqual([
      '/products/tee',
      '/img/worn.jpg',
    ]);
    expect(await t.db.$count(pendingPhoto)).toBe(0);
  });

  it.each(['', '   '])(
    'refuses a blank sourceUrl override (%j) on both import tools before anything is fetched',
    async (blank) => {
      const session = await startSession(t, token);
      const need = await tool<{ id: number }>(t, token, 'create_option_group', {
        sessionId: session,
        name: `A blank-link tee ${blank.length}`,
      });
      const fetched = sites.hits.length;
      const suggested = await callTool(t, token, 'suggest_garment', {
        sessionId: session,
        groupId: need.id,
        url: sites.url('/products/tee'),
        sourceUrl: blank,
      });
      expect(suggested.isError).toBe(true);
      const added = await callTool(t, token, 'add_garment_from_link', {
        url: sites.url('/products/tee'),
        sourceUrl: blank,
      });
      expect(added.isError).toBe(true);
      expect(sites.hits.length).toBe(fetched);
    },
  );

  it('does not re-suggest a set-aside product through a sourceUrl override', async () => {
    const link = sites.url('/products/set-aside-tee');
    const own = await createWishlistItem(t, {
      name: 'Set-aside tee',
      category: 'tops',
      sourceUrl: link,
    });
    await asFixture(t.db, (tx) =>
      tx
        .update(garment)
        .set({ dismissedAt: new Date(), dismissedReason: 'style' })
        .where(eq(garment.id, own)),
    );
    const session = await startSession(t, token);
    const need = await tool<{ id: number }>(t, token, 'create_option_group', {
      sessionId: session,
      name: 'A set-aside tee',
    });
    const fetched = sites.hits.length;
    const refused = await callTool(t, token, 'suggest_garment', {
      sessionId: session,
      groupId: need.id,
      url: sites.url('/products/tee'),
      sourceUrl: link,
    });
    expect(refused.isError).toBe(true);
    expect(refused.value.error).toContain(`garment ${own}`);
    expect(sites.hits.length).toBe(fetched);
  });
});
