import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { garment } from '../../src/db/schema';
import { ownerTransaction } from '../../src/web/auth/queries';
import { t as text } from '../../src/web/i18n';
import { acceptInvite, createInvite } from '../../src/web/sharing/queries';
import { garmentRow } from './garments';
import { createTestApp, type TestApp, userIdOf } from './harness';
import {
  html,
  jpeg,
  type LinkSites,
  productShot,
  startLinkSites,
} from './link-sites';
import {
  callTool,
  createAccessToken,
  mcpRequest,
  startSession,
  tool,
} from './mcp';

/**
 * create_garment (#1441): a garment from the details the agent gives, no
 * page fetched, to the closet, the wishlist or a need as a suggestion; and
 * the full details every garment tool shares (GarmentDetailsInput): the
 * listed, regular and paid prices with their currencies, the product's
 * details, quantity. Each edge case of the plan check is a case here:
 * another currency, a regular price below the listed one, quantity 0, a
 * blank field, a read-only token and a VIEW grantee.
 */

describe('MCP: create_garment and the garment details (#1441)', () => {
  let t: TestApp;
  let sites: LinkSites;
  let token: string;
  let session: number;
  let products = 0;

  const garmentCount = () => t.db.$count(garment);

  const create = (args: Record<string, unknown>) =>
    tool<{
      garment: Record<string, unknown> & { id: number };
      lookalikes?: { id: number }[];
    }>(t, token, 'create_garment', args);

  const need = async (name: string) =>
    (
      await tool<{ id: number }>(t, token, 'create_option_group', {
        sessionId: session,
        name,
        budget: 200,
      })
    ).id;

  /** A product link of its own: create_garment never fetches it. */
  const productLink = () => sites.url(`/products/manual-${++products}`);

  beforeAll(async () => {
    sites = await startLinkSites();
    sites.serve('/img/flat.jpg', jpeg(await productShot('#556677')));
    t = await createTestApp({}, { outboundFetch: sites.outboundFetch });
    token = await createAccessToken(t, { name: 'Stylist' });
    session = await startSession(t, token);
  });

  afterAll(async () => {
    await t?.cleanup();
    await sites?.close();
  });

  describe('the destinations', () => {
    it('saves an owned garment with its details in their fields, never fetching a page', async () => {
      const hits = sites.hits.length;
      const { garment: saved, lookalikes } = await create({
        destination: 'closet',
        name: 'Black loafers',
        category: 'footwear',
        brand: 'Mora',
        size: '42',
        quantity: 2,
        pricePaid: 100,
        retailer: 'Marshalls',
        styleCode: '1203A609-113',
        colorName: 'Black/Gum',
        sizeFit: 'true_to_size',
        materials: ['leather'],
        notes: 'Go half a size up next time',
      });
      expect(sites.hits.length).toBe(hits);
      expect(lookalikes).toEqual([]);
      expect(saved).toMatchObject({
        status: 'closet',
        quantity: 2,
        pricePaid: '100.00',
        paidCurrency: 'USD',
        listedPrice: null,
        retailer: 'Marshalls',
        sizeFit: 'true_to_size',
        hasPhoto: false,
      });
      expect(await garmentRow(t, saved.id)).toMatchObject({
        ownerId: t.owner.id,
        status: 'closet',
        brand: 'Mora',
        quantity: 2,
        pricePaid: '100.00',
        paidCurrency: 'USD',
        styleCode: '1203A609-113',
        colorName: 'Black/Gum',
        materials: ['leather'],
        priceCheckedAt: null,
      });
      expect(t.logs.ops('garment.created')).toContainEqual(
        expect.objectContaining({
          garmentId: saved.id,
          destination: 'closet',
          surface: 'mcp',
        }),
      );
    });

    it('saves a wishlist item with its sale listing in another currency, stamping when it was read', async () => {
      const { garment: saved } = await create({
        destination: 'wishlist',
        name: 'Linen shirt',
        category: 'tops',
        listedPrice: 58.8,
        regularPrice: 98,
        currency: 'EUR',
        rating: 4.7,
        reviewCount: 680,
        sourceUrl: productLink(),
      });
      const row = await garmentRow(t, saved.id);
      expect(row).toMatchObject({
        status: 'wishlist',
        listedPrice: '58.80',
        regularPrice: '98.00',
        currency: 'EUR',
        rating: '4.70',
        reviewCount: 680,
      });
      expect(row?.priceCheckedAt).toBeInstanceOf(Date);
      expect(saved).toMatchObject({ rating: 4.7, currency: 'EUR' });
    });

    it('suggests a product for a need, with suggest_garment’s provenance and refusals', async () => {
      const groupId = await need('A rain shell');
      const link = productLink();
      const { garment: saved } = await create({
        destination: 'suggestion',
        groupId,
        sessionId: session,
        note: 'Packs small, fits over a knit',
        rank: 1,
        name: 'Rain shell',
        category: 'outerwear',
        listedPrice: 150,
        sourceUrl: link,
      });
      expect(await garmentRow(t, saved.id)).toMatchObject({
        status: 'wishlist',
        suggestionGroupId: groupId,
        suggestionNote: 'Packs small, fits over a knit',
        suggestionRank: 1,
        sourceUrl: link,
      });
      expect(t.logs.ops('garment.suggested')).toContainEqual(
        expect.objectContaining({ garmentId: saved.id, needId: groupId }),
      );
      // The same product again is suggest_garment's refusal, writing nothing.
      const before = await garmentCount();
      const again = await callTool(t, token, 'create_garment', {
        destination: 'suggestion',
        groupId,
        sessionId: session,
        category: 'outerwear',
        sourceUrl: link,
      });
      expect(again.isError).toBe(true);
      expect(await garmentCount()).toBe(before);
    });

    it('refuses a field of another destination, and a suggestion without its need, session or link', async () => {
      const before = await garmentCount();
      const groupId = await need('A belt');
      for (const [args, message] of [
        [
          { destination: 'closet', groupId },
          text('refusal.createGarment.misplaced', {
            fields: 'groupId',
            destination: 'closet',
          }),
        ],
        [
          { destination: 'suggestion', ownerId: t.owner.id, groupId },
          text('refusal.createGarment.misplaced', {
            fields: 'ownerId',
            destination: 'suggestion',
          }),
        ],
        [
          { destination: 'suggestion', groupId, sessionId: session },
          text('refusal.createGarment.suggestionNeeds', {
            fields: 'sourceUrl',
          }),
        ],
      ] as const) {
        const answer = await callTool(t, token, 'create_garment', {
          category: 'accessories',
          ...args,
        });
        expect(answer).toEqual({ isError: true, value: { error: message } });
      }
      expect(await garmentCount()).toBe(before);
    });

    it('takes its photo from a link in the garment’s own save, and a refused link saves nothing', async () => {
      const { garment: saved } = await create({
        destination: 'closet',
        name: 'Flat-lay tee',
        category: 'tops',
        photoUrl: sites.url('/img/flat.jpg'),
      });
      expect(saved.hasPhoto).toBe(true);
      expect(await garmentRow(t, saved.id)).toMatchObject({
        photo: { cutoutStatus: 'pending' },
      });
      const before = await garmentCount();
      const refused = await callTool(t, token, 'create_garment', {
        destination: 'closet',
        name: 'No photo here',
        category: 'tops',
        photoUrl: sites.url('/img/missing.jpg'),
      });
      expect(refused.isError).toBe(true);
      expect(await garmentCount()).toBe(before);
    });
  });

  describe('the details’ edge cases', () => {
    it('refuses a regular price below the listed one; equal is no sale and stands', async () => {
      const before = await garmentCount();
      const below = await callTool(t, token, 'create_garment', {
        destination: 'wishlist',
        category: 'tops',
        listedPrice: 100,
        regularPrice: 90,
      });
      expect(below.isError).toBe(true);
      expect(JSON.stringify(below.value)).toContain(
        'The regular price is below the listed price',
      );
      expect(await garmentCount()).toBe(before);
      const { garment: equal } = await create({
        destination: 'wishlist',
        category: 'tops',
        listedPrice: 100,
        regularPrice: 100,
      });
      expect(equal).toMatchObject({
        listedPrice: '100.00',
        regularPrice: '100.00',
      });
      // An edit judges the merged listing: a new listed price above it.
      const raised = await callTool(t, token, 'update_garment', {
        id: equal.id,
        listedPrice: 120,
      });
      expect(raised.isError).toBe(true);
    });

    it('refuses clearing a currency while its price stays, and a currency no list knows', async () => {
      const { garment: saved } = await create({
        destination: 'closet',
        category: 'tops',
        pricePaid: 40,
        paidCurrency: 'GBP',
      });
      const cleared = await callTool(t, token, 'update_garment', {
        id: saved.id,
        paidCurrency: null,
      });
      expect(cleared).toEqual({
        isError: true,
        value: {
          error: text('refusal.form.fieldErrors', {
            field: 'paidCurrency',
            errors: text('validation.CURRENCY_CLEARED'),
          }),
        },
      });
      const unknown = await callTool(t, token, 'update_garment', {
        id: saved.id,
        paidCurrency: 'XYZ',
      });
      expect(unknown.isError).toBe(true);
      // Lower case is the schema's refusal: an ISO code is capitals.
      const lower = await callTool(t, token, 'update_garment', {
        id: saved.id,
        paidCurrency: 'gbp',
      });
      expect(lower.isError).toBe(true);
      expect(await garmentRow(t, saved.id)).toMatchObject({
        pricePaid: '40.00',
        paidCurrency: 'GBP',
      });
      // Both cleared together stand.
      await tool(t, token, 'update_garment', {
        id: saved.id,
        pricePaid: null,
        paidCurrency: null,
      });
      expect(await garmentRow(t, saved.id)).toMatchObject({
        pricePaid: null,
        paidCurrency: null,
      });
    });

    it('stamps the listing’s check time on a change, keeps it on none, and clears it with the listing', async () => {
      const { garment: saved } = await create({
        destination: 'wishlist',
        category: 'tops',
        listedPrice: 50,
      });
      const first = (await garmentRow(t, saved.id))!.priceCheckedAt!;
      const unchanged = await tool<{ garment: Record<string, unknown> }>(
        t,
        token,
        'update_garment',
        { id: saved.id, listedPrice: 50 },
      );
      expect((await garmentRow(t, saved.id))!.priceCheckedAt).toEqual(first);
      expect(unchanged.garment.priceCheckedAt).toBe(first.toISOString());
      const changed = await tool<{ garment: Record<string, unknown> }>(
        t,
        token,
        'update_garment',
        { id: saved.id, listedPrice: 45 },
      );
      const stamped = (await garmentRow(t, saved.id))!.priceCheckedAt!;
      expect(stamped.getTime()).toBeGreaterThan(first.getTime());
      // The answer reads the stamp back from the database.
      expect(changed.garment.priceCheckedAt).toBe(stamped.toISOString());
      await tool(t, token, 'update_garment', {
        id: saved.id,
        listedPrice: null,
      });
      expect(await garmentRow(t, saved.id)).toMatchObject({
        listedPrice: null,
        priceCheckedAt: null,
      });
    });

    it('takes a rating of 0 and 5, refuses 5.01 and a third decimal, and a review count of 0', async () => {
      for (const rating of [0, 5]) {
        const { garment: saved } = await create({
          destination: 'wishlist',
          category: 'tops',
          rating,
          reviewCount: 0,
        });
        expect(await garmentRow(t, saved.id)).toMatchObject({
          rating: `${rating}.00`,
          reviewCount: 0,
        });
      }
      const before = await garmentCount();
      for (const rating of [5.01, 4.666, -1]) {
        const answer = await callTool(t, token, 'create_garment', {
          destination: 'wishlist',
          category: 'tops',
          rating,
        });
        expect(answer.isError, String(rating)).toBe(true);
      }
      expect(await garmentCount()).toBe(before);
    });

    it('refuses quantity 0 and a blank or whitespace field at the schema, writing nothing', async () => {
      const before = await garmentCount();
      for (const refused of [
        { quantity: 0 },
        { name: '' },
        { retailer: '   ' },
        { styleCode: ' ' },
        { category: '  ' },
      ]) {
        const answer = await callTool(t, token, 'create_garment', {
          destination: 'closet',
          category: 'tops',
          ...refused,
        });
        expect(answer.isError, JSON.stringify(refused)).toBe(true);
      }
      expect(await garmentCount()).toBe(before);
    });

    it('sets quantity through update_garment, the copies rule’s bounds kept', async () => {
      const { garment: saved } = await create({
        destination: 'closet',
        name: 'White tee pack',
        category: 'tops',
      });
      await tool(t, token, 'update_garment', { id: saved.id, quantity: 5 });
      expect((await garmentRow(t, saved.id))?.quantity).toBe(5);
      const zero = await callTool(t, token, 'update_garment', {
        id: saved.id,
        quantity: 0,
      });
      expect(zero.isError).toBe(true);
      expect((await garmentRow(t, saved.id))?.quantity).toBe(5);
    });

    it('takes the full details on add_garment_from_link too, over the page', async () => {
      sites.serve(
        '/products/linked',
        html(`<!doctype html><html><head><title>Overshirt</title>
        <script type="application/ld+json">${JSON.stringify({
          '@type': 'Product',
          name: 'Wool Overshirt',
          offers: { price: '89.00', priceCurrency: 'USD' },
        })}</script></head><body></body></html>`),
      );
      const added = await tool<{ garment: { id: number } }>(
        t,
        token,
        'add_garment_from_link',
        {
          url: sites.url('/products/linked'),
          category: 'outerwear',
          regularPrice: 120,
          retailer: 'Overshirt Co',
          warmth: 3,
          materials: ['wool'],
        },
      );
      expect(await garmentRow(t, added.garment.id)).toMatchObject({
        listedPrice: '89.00',
        regularPrice: '120.00',
        currency: 'USD',
        retailer: 'Overshirt Co',
        warmth: 3,
        materials: ['wool'],
      });
    });
  });

  describe('the same product link', () => {
    type Saved = {
      garment: { id: number };
      sameLink?: { id: number; name: string; status: string }[];
    };
    const save = (
      destination: 'closet' | 'wishlist',
      name: string,
      sourceUrl?: string,
      args: Record<string, unknown> = {},
      as = token,
    ) =>
      tool<Saved>(t, as, 'create_garment', {
        destination,
        name,
        category: 'accessories',
        sourceUrl,
        ...args,
      });
    const match = (id: number, name: string, status: string) => ({
      id,
      name,
      category: 'accessories',
      status,
    });

    it('names the wishlist item and the closet garment with that link, whatever tracks it', async () => {
      const link = `${productLink()}?color=navy`;
      const first = await save('wishlist', 'Wished cap', link);
      expect(first).not.toHaveProperty('sameLink');
      const owned = await save('closet', 'Owned cap', `${link}&utm_source=x`);
      expect(owned.sameLink).toEqual([
        match(first.garment.id, 'Wished cap', 'wishlist'),
      ]);
      const third = await save('wishlist', 'Cap again', `${link}&gclid=1`);
      expect(third.sameLink).toEqual([
        match(first.garment.id, 'Wished cap', 'wishlist'),
        match(owned.garment.id, 'Owned cap', 'closet'),
      ]);
    });

    it('is absent for another colour, and for a save without a link', async () => {
      const link = productLink();
      await save('wishlist', 'Navy scarf', `${link}?color=navy`);
      expect(
        await save('closet', 'Red scarf', `${link}?color=red`),
      ).not.toHaveProperty('sameLink');
      expect(await save('wishlist', 'No link')).not.toHaveProperty('sameLink');
    });

    it('leaves it off a suggestion', async () => {
      const link = productLink();
      await save('closet', 'Owned watch', link);
      const suggested = await save('wishlist', 'Suggested watch', link, {
        destination: 'suggestion',
        groupId: await need('A watch'),
        sessionId: session,
      });
      expect(suggested).not.toHaveProperty('sameLink');
    });

    it('does not name a wishlist item set aside', async () => {
      const link = productLink();
      const aside = await save('wishlist', 'Set aside belt', link);
      await ownerTransaction(t.db, t.owner.id, 'spec', (tx) =>
        tx
          .update(garment)
          .set({ dismissedAt: new Date(), dismissedReason: 'too_pricey' })
          .where(eq(garment.id, aside.garment.id)),
      );
      expect(await save('wishlist', 'Belt', link)).not.toHaveProperty(
        'sameLink',
      );
    });

    it('lists three matches besides the garment just saved, wishlist first', async () => {
      const link = productLink();
      const wished = await save('wishlist', 'Wished sock', link);
      const older = await save('closet', 'Older sock', link);
      const newer = await save('closet', 'Newer sock', link);
      // The newest of all, so a cut to three made before leaving it out
      // would answer two.
      const saved = await save('closet', 'Saved sock', link);
      expect(saved.sameLink).toEqual([
        match(wished.garment.id, 'Wished sock', 'wishlist'),
        match(newer.garment.id, 'Newer sock', 'closet'),
        match(older.garment.id, 'Older sock', 'closet'),
      ]);
    });

    it('reads the shared wardrobe for a MANAGE grantee, never their own', async () => {
      const cookie = await t.register('link-manager@example.com');
      const invite = await createInvite(t.db, t.owner.id, 'MANAGE');
      await acceptInvite(
        t.db,
        invite.inviteToken,
        await userIdOf(t, 'link-manager@example.com'),
      );
      const manager = await createAccessToken(t, { cookie });
      const link = productLink();
      const owners = await save('wishlist', 'Owner’s tie', link);
      const own = await save('wishlist', 'Grantee’s tie', link, {}, manager);
      expect(own).not.toHaveProperty('sameLink');
      const managed = await save(
        'closet',
        'Tie for the owner',
        link,
        { ownerId: t.owner.id },
        manager,
      );
      expect(managed.sameLink).toEqual([
        match(owners.garment.id, 'Owner’s tie', 'wishlist'),
      ]);
    });
  });

  describe('who may', () => {
    it('is not there for a read-only token: an unknown tool, nothing written', async () => {
      const readOnly = await createAccessToken(t, {
        name: 'Reader',
        scope: { readOnly: true, ownWardrobeOnly: false },
      });
      const before = await garmentCount();
      const res = await mcpRequest(t, readOnly, 'tools/call', {
        name: 'create_garment',
        arguments: { destination: 'closet', category: 'tops' },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({
        result: {
          content: [
            {
              type: 'text',
              text: 'MCP error -32602: Tool create_garment not found',
            },
          ],
          isError: true,
        },
      });
      expect(await garmentCount()).toBe(before);
    });

    it('writes into a MANAGE share, and refuses a VIEW grantee and a stranger', async () => {
      const grantee = async (email: string, permission: 'VIEW' | 'MANAGE') => {
        const cookie = await t.register(email);
        const invite = await createInvite(t.db, t.owner.id, permission);
        const accepted = await acceptInvite(
          t.db,
          invite.inviteToken,
          await userIdOf(t, email),
        );
        expect(accepted.accepted).toBe(true);
        return createAccessToken(t, { cookie });
      };
      const manager = await grantee('create-manager@example.com', 'MANAGE');
      const viewer = await grantee('create-viewer@example.com', 'VIEW');
      const stranger = await createAccessToken(t, {
        cookie: await t.register('create-stranger@example.com'),
      });
      const args = {
        destination: 'closet',
        category: 'tops',
        name: 'For the owner',
        ownerId: t.owner.id,
      };
      const managed = await tool<{ garment: { id: number } }>(
        t,
        manager,
        'create_garment',
        args,
      );
      expect((await garmentRow(t, managed.garment.id))?.ownerId).toBe(
        t.owner.id,
      );
      const before = await garmentCount();
      expect(await callTool(t, viewer, 'create_garment', args)).toEqual({
        isError: true,
        value: { error: 'Forbidden' },
      });
      expect(await callTool(t, stranger, 'create_garment', args)).toEqual({
        isError: true,
        value: { error: 'Wardrobe not found' },
      });
      expect(await garmentCount()).toBe(before);
      // A VIEW grantee reads the garment's details, never its prices.
      const read = await tool<Record<string, unknown>>(
        t,
        viewer,
        'get_garment',
        { id: managed.garment.id, ownerId: t.owner.id },
      );
      expect(read).not.toHaveProperty('pricePaid');
      expect(read).toHaveProperty('retailer');
    });
  });
});
