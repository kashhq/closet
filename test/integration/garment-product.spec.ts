import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { garment } from '../../src/db/schema';
import { createGarment, createWishlistItem } from './garments';
import {
  createTestApp,
  type TestApp,
  unescapeHtml,
  asFixture,
} from './harness';
import { expectNativePostForms, expectNoRawI18nKeys } from './pages';

/**
 * The product link and the prices (garment.source_url; since #1441 the
 * listed, regular and paid prices with their currencies, #32 and link
 * import #6 before): the form saves and validates them, the page form's
 * one price is the price paid on a closet garment and the listing on a
 * wishlist item, a form cached before them (no `product=1`) leaves them
 * alone, the database refuses what the form would, and the garment page
 * links out safely.
 */

const PRODUCT_URL =
  'https://www.uniqlo.com/us/en/products/E422992-000/00?colorDisplayCode=00';

/** What a current closet garment form posts, the product fields included. */
const TEE = {
  name: 'White tee',
  category: 'tops',
  props: '1',
  product: '1',
  sourceUrl: PRODUCT_URL,
  pricePaid: '24.90',
  paidCurrency: '',
};

describe('garment product link and prices', () => {
  let t: TestApp;

  const post = (url: string, payload: Record<string, unknown>) =>
    t.inject({ method: 'POST', url, payload });

  const row = async (id: number) =>
    (await t.db.select().from(garment).where(eq(garment.id, id)))[0];

  const create = async (payload: Record<string, unknown>) => {
    const res = await post('/wardrobe', payload);
    expect(res.statusCode).toBe(302);
    return Number(/^\/wardrobe\/(\d+)/.exec(String(res.headers.location))![1]);
  };

  beforeAll(async () => {
    t = await createTestApp();
  });

  afterAll(() => t?.cleanup());

  describe('saving', () => {
    it('stores the link and the price paid with two decimals, in the household currency', async () => {
      const stored = await row(await create(TEE));
      expect(stored).toMatchObject({
        sourceUrl: PRODUCT_URL,
        pricePaid: '24.90',
        paidCurrency: 'USD',
        listedPrice: null,
        currency: null,
      });
    });

    it('reads prices as people type them', async () => {
      for (const [typed, price] of [
        ['49.9', '49.90'],
        ['$1,299', '1299.00'],
        [' 0 ', '0.00'],
        ['007.5', '7.50'],
      ]) {
        const stored = await row(await create({ ...TEE, pricePaid: typed }));
        expect(stored.pricePaid).toBe(price);
      }
    });

    it('keeps a price paid in its own currency', async () => {
      const stored = await row(
        await create({ ...TEE, pricePaid: '58.80', paidCurrency: 'eur' }),
      );
      expect(stored).toMatchObject({ pricePaid: '58.80', paidCurrency: 'EUR' });
    });

    it('stores blank fields as null', async () => {
      const stored = await row(
        await create({ ...TEE, sourceUrl: '  ', pricePaid: '' }),
      );
      expect(stored).toMatchObject({
        sourceUrl: null,
        pricePaid: null,
        paidCurrency: null,
      });
    });

    it('re-renders the form with a message for a link that is not http(s)', async () => {
      for (const sourceUrl of [
        'javascript:alert(1)',
        'data:text/html,<b>hi</b>',
        'ftp://example.com/tee',
        'www.uniqlo.com/tee',
      ]) {
        const res = await post('/wardrobe', { ...TEE, sourceUrl });
        expect(res.statusCode).toBe(400);
        expectNoRawI18nKeys(res);
        expect(res.body).toContain('Enter a web address starting with');
        // "More details" opens to show it, and the rest is kept.
        expect(res.body).toMatch(/<details[^>]*open/);
        expect(res.body).toContain('value="White tee"');
      }
    });

    it('re-renders the form with a message for a price that is not one', async () => {
      for (const pricePaid of ['-5', 'free', '1.999', '123456789', '1e3']) {
        const res = await post('/wardrobe', { ...TEE, pricePaid });
        expect(res.statusCode).toBe(400);
        expect(res.body).toContain('Enter a price such as 49.90');
      }
    });

    it('refuses a currency no ISO 4217 list knows, writing nothing', async () => {
      const before = await t.db.$count(garment);
      const res = await post('/wardrobe', { ...TEE, paidCurrency: 'XYZ' });
      expect(res.statusCode).toBe(400);
      expect(res.body).toContain('three-letter ISO code');
      expect(await t.db.$count(garment)).toBe(before);
    });

    it('leaves the stored link and prices alone when a form without them saves', async () => {
      const id = await create(TEE);
      // A form the installed app cached before the product fields: it posts
      // props=1 (it has the properties) but no `product` and no field.
      const res = await post(`/wardrobe/${id}`, {
        name: 'Renamed tee',
        category: 'tops',
        props: '1',
      });
      expect(res.statusCode).toBe(302);
      expect(await row(id)).toMatchObject({
        name: 'Renamed tee',
        sourceUrl: PRODUCT_URL,
        pricePaid: '24.90',
      });
    });

    it('takes no price from a form cached before #1441, which posts `price`', async () => {
      const id = await create(TEE);
      const res = await post(`/wardrobe/${id}`, {
        name: 'White tee',
        category: 'tops',
        product: '1',
        sourceUrl: PRODUCT_URL,
        price: '99.00',
      });
      expect(res.statusCode).toBe(302);
      expect(await row(id)).toMatchObject({
        pricePaid: '24.90',
        paidCurrency: 'USD',
        price: null,
      });
    });

    it('clears them when a current form sends them empty', async () => {
      const id = await create(TEE);
      await post(`/wardrobe/${id}`, {
        name: 'Plain',
        category: 'tops',
        product: '1',
        sourceUrl: '',
        pricePaid: '',
        paidCurrency: '',
      });
      expect(await row(id)).toMatchObject({
        sourceUrl: null,
        pricePaid: null,
        paidCurrency: null,
      });
    });

    it('carries them into a clone', async () => {
      const id = await create(TEE);
      const form = await t.inject({
        method: 'GET',
        url: `/wardrobe/${id}/clone`,
      });
      expect(unescapeHtml(form.body)).toContain(`value="${PRODUCT_URL}"`);
      expect(form.body).toMatch(/name="pricePaid"[^>]*value="24.90"/);
    });

    it('never carries a price paid into a clone that lands on the wishlist', async () => {
      const wish = await createWishlistItem(t, {
        name: 'Wanted loafers',
        listedPrice: '120',
      });
      // A price paid on a wishlist item (an agent's update_garment can set
      // one): the clone's form posts it back hidden, the writer drops it.
      await asFixture(t.db, (tx) =>
        tx
          .update(garment)
          .set({ pricePaid: '99.00', paidCurrency: 'USD' })
          .where(eq(garment.id, wish)),
      );
      const form = await t.inject({
        method: 'GET',
        url: `/wardrobe/${wish}/clone`,
      });
      expect(form.body).toMatch(/name="pricePaid"[^>]*value="99.00"/);
      const res = await post(`/wardrobe/${wish}/clone`, {
        name: 'Wanted loafers again',
        category: 'tops',
        product: '1',
        sourceUrl: '',
        listedPrice: '120.00',
        currency: 'USD',
        pricePaid: '99.00',
        paidCurrency: 'USD',
      });
      expect(res.statusCode, res.body).toBe(302);
      const clone = Number(
        /^\/wardrobe\/(\d+)/.exec(String(res.headers.location))![1],
      );
      expect(await row(clone)).toMatchObject({
        status: 'wishlist',
        listedPrice: '120.00',
        pricePaid: null,
        paidCurrency: null,
      });
    });

    it('stamps when the listing was read as it changes, keeps it when unchanged, and clears it with the listing', async () => {
      const wish = await createWishlistItem(t, {
        name: 'Rain shell',
        listedPrice: '150',
      });
      const first = (await row(wish)).priceCheckedAt;
      expect(first).toBeInstanceOf(Date);
      const save = (listedPrice: string) =>
        post(`/wardrobe/${wish}`, {
          name: 'Rain shell',
          category: 'tops',
          wishlist: '1',
          replaces: '',
          product: '1',
          sourceUrl: '',
          listedPrice,
          currency: 'USD',
        });
      expect((await save('150.00')).statusCode).toBe(302);
      expect((await row(wish)).priceCheckedAt).toEqual(first);
      // Each request is its own transaction: now() moves on.
      expect((await save('140')).statusCode).toBe(302);
      const changed = (await row(wish)).priceCheckedAt!;
      expect(changed.getTime()).toBeGreaterThan(first!.getTime());
      expect((await save('')).statusCode).toBe(302);
      expect(await row(wish)).toMatchObject({
        listedPrice: null,
        priceCheckedAt: null,
      });
    });
  });

  describe('the database', () => {
    it.each([
      ['source_url', sql`source_url = 'javascript:alert(1)'`],
      ['listed_price', sql`listed_price = -0.01, currency = 'USD'`],
      ['price_paid', sql`price_paid = -0.01, paid_currency = 'USD'`],
      ['currency', sql`currency = 'usd'`],
      ['paid_currency', sql`paid_currency = 'EURO'`],
      ['size_fit', sql`size_fit = 'roomy'`],
      ['rating', sql`rating = 5.01`],
      ['review_count', sql`review_count = -1`],
      // A price always says its currency.
      ['price_currency', sql`regular_price = 10`],
      // No check time without a listing.
      ['price_checked_at', sql`price_checked_at = now()`],
    ])('garment_%s_check refuses it', async (check, assignment) => {
      const id = await createGarment(t, { name: 'Target', category: 'tops' });
      await expect(
        asFixture(t.db, (tx) =>
          tx.execute(sql`update garment set ${assignment} where id = ${id}`),
        ),
      ).rejects.toMatchObject({
        cause: { code: '23514', constraint: `garment_${check}_check` },
      });
    });

    it('takes a rating of 0 and 5 and a review count of 0', async () => {
      const id = await createGarment(t, { name: 'Rated', category: 'tops' });
      for (const rating of ['0', '5']) {
        await asFixture(t.db, (tx) =>
          tx.execute(
            sql`update garment set rating = ${rating}::numeric, review_count = 0 where id = ${id}`,
          ),
        );
        expect(await row(id)).toMatchObject({
          rating: `${rating}.00`,
          reviewCount: 0,
        });
      }
    });
  });

  describe('the pages', () => {
    it('renders the stored values on the edit form, under the marker', async () => {
      const id = await create(TEE);
      const res = await t.inject({
        method: 'GET',
        url: `/wardrobe/${id}/edit`,
      });
      expect(res.statusCode).toBe(200);
      expectNativePostForms(res);
      expect(res.body).toContain('name="product" value="1"');
      expect(unescapeHtml(res.body)).toMatch(
        /name="sourceUrl"[^>]*value="https:\/\/www\.uniqlo\.com[^"]*"/,
      );
      // A closet garment's form edits its price paid and its listing.
      expect(res.body).toMatch(/name="pricePaid"[^>]*value="24.90"/);
      expect(res.body).toMatch(
        /type="text"[^>]*name="paidCurrency" value="USD"/,
      );
      expect(res.body).toMatch(/type="text"[^>]*name="listedPrice" value=""/);
    });

    it('shows the price paid in its currency and a "View product" link that opens a new tab', async () => {
      const id = await create({ ...TEE, paidCurrency: 'EUR' });
      const res = await t.inject({ method: 'GET', url: `/wardrobe/${id}` });
      expect(res.statusCode).toBe(200);
      expectNoRawI18nKeys(res);
      expect(res.body).toContain('>Price paid<');
      expect(res.body).toContain('€24.90');
      const link = /<a [^>]*>View product<\/a>/.exec(unescapeHtml(res.body));
      expect(link?.[0]).toContain(`href="${PRODUCT_URL}"`);
      expect(link?.[0]).toContain('target="_blank"');
      expect(link?.[0]).toContain('rel="noopener noreferrer"');
    });

    it('shows neither without them', async () => {
      const id = await create({ ...TEE, sourceUrl: '', pricePaid: '' });
      const res = await t.inject({ method: 'GET', url: `/wardrobe/${id}` });
      expect(res.body).not.toContain('View product');
      expect(res.body).not.toContain('>Price paid<');
      expect(res.body).not.toContain('>Listed price<');
    });
  });
});
