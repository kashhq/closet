import { eq, type SQL } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { garment, optionGroup, wardrobeShare } from '../../src/db/schema';
import { markSuggestion } from '../../src/web/wishlist/decisions';
import {
  asFixture,
  createTestApp,
  type TestApp,
  unescapeHtml,
  userIdOf,
} from './harness';
import { expectNativePostForms, expectNoRawI18nKeys } from './pages';
import { openSession } from './styling-session';

/**
 * The garment form's prices and details (#1452, over #1441's columns): the
 * form edits every one and posts `details=1`, a form cached before it
 * leaves them alone, the garment page shows the details, a sale's regular
 * price is struck through beside the listed one wherever it shows (only
 * when above it), the day the listing was read follows it (#1467), an
 * option card shows its rating, and a VIEW grantee reads no price at all
 * (#680).
 */

/** Everything "More details" posts for a closet garment. */
const JACKET = {
  name: 'Field jacket',
  category: 'outerwear',
  props: '1',
  product: '1',
  sourceUrl: 'https://shop.example/field-jacket',
  pricePaid: '89.50',
  paidCurrency: 'eur',
  listedPrice: '99.00',
  regularPrice: '149.00',
  currency: 'EUR',
  details: '1',
  retailer: 'Shop Example',
  styleCode: 'FJ-2210',
  colorName: 'Olive drab',
  sizeFit: 'runs_large',
  rating: '4.7',
  reviewCount: '1203',
};

/** When a listing was read: Mar 4, 2026 in New York, Mar 5 in UTC. */
const CHECKED_AT = new Date('2026-03-05T02:00:00Z');

describe('garment details on the page and the form', () => {
  let t: TestApp;

  const get = (url: string, cookie?: string) =>
    t.inject({ method: 'GET', url, headers: cookie ? { cookie } : {} });
  const post = (url: string, payload: Record<string, unknown>) =>
    t.inject({ method: 'POST', url, payload });
  const row = async (id: number) =>
    (await t.db.select().from(garment).where(eq(garment.id, id)))[0];
  const create = async (payload: Record<string, unknown>) => {
    const res = await post('/wardrobe', payload);
    expect(res.statusCode, res.body).toBe(302);
    return Number(/^\/wardrobe\/(\d+)/.exec(String(res.headers.location))![1]);
  };
  const struck = (html: string) => html.match(/data-regular-price/g) ?? [];
  /** Dates a listing's read, as update_garment or a link import would. */
  const checkedAt = (where: SQL, at: Date | null) =>
    asFixture(t.db, (tx) =>
      tx.update(garment).set({ priceCheckedAt: at }).where(where),
    );

  beforeAll(async () => {
    t = await createTestApp();
  });

  afterAll(() => t?.cleanup());

  it('round-trips every price and detail through the form', async () => {
    const id = await create(JACKET);
    expect(await row(id)).toMatchObject({
      pricePaid: '89.50',
      paidCurrency: 'EUR',
      listedPrice: '99.00',
      regularPrice: '149.00',
      currency: 'EUR',
      retailer: 'Shop Example',
      styleCode: 'FJ-2210',
      colorName: 'Olive drab',
      sizeFit: 'runs_large',
      rating: '4.70',
      reviewCount: 1203,
    });
    const form = await get(`/wardrobe/${id}/edit`);
    expect(form.statusCode).toBe(200);
    expectNativePostForms(form);
    expectNoRawI18nKeys(form);
    const html = unescapeHtml(form.body);
    expect(html).toContain('name="details" value="1"');
    for (const [name, value] of [
      ['pricePaid', '89.50'],
      ['paidCurrency', 'EUR'],
      ['listedPrice', '99.00'],
      ['regularPrice', '149.00'],
      ['currency', 'EUR'],
      ['retailer', 'Shop Example'],
      ['styleCode', 'FJ-2210'],
      ['colorName', 'Olive drab'],
      ['rating', '4.70'],
      ['reviewCount', '1203'],
    ]) {
      expect(html, name).toMatch(
        new RegExp(`type="text"[^>]*name="${name}" value="${value}"`),
      );
    }
    expect(html).toMatch(/<option value="runs_large" selected/);

    // Saved back as shown, then each cleared.
    expect((await post(`/wardrobe/${id}`, JACKET)).statusCode).toBe(302);
    expect(await row(id)).toMatchObject({ rating: '4.70', reviewCount: 1203 });
    const cleared = await post(`/wardrobe/${id}`, {
      ...JACKET,
      retailer: '',
      styleCode: '',
      colorName: '',
      sizeFit: '',
      rating: '',
      reviewCount: '',
    });
    expect(cleared.statusCode).toBe(302);
    expect(await row(id)).toMatchObject({
      retailer: null,
      styleCode: null,
      colorName: null,
      sizeFit: null,
      rating: null,
      reviewCount: null,
    });
  });

  it('re-renders a rating out of range with its message, More details open', async () => {
    const res = await post('/wardrobe', { ...JACKET, rating: '5.5' });
    expect(res.statusCode).toBe(400);
    expect(res.body).toContain('Enter a rating out of 5');
    expect(res.body).toMatch(/<details[^>]*open/);
  });

  it('leaves the details alone when a form cached before them saves', async () => {
    const id = await create(JACKET);
    // A form cached between #1441 and #1452: the product marker and one
    // price, no `details` and none of its fields.
    const res = await post(`/wardrobe/${id}`, {
      name: 'Field jacket, renamed',
      category: 'outerwear',
      props: '1',
      product: '1',
      sourceUrl: JACKET.sourceUrl,
      pricePaid: '89.50',
      paidCurrency: 'EUR',
    });
    expect(res.statusCode).toBe(302);
    expect(await row(id)).toMatchObject({
      name: 'Field jacket, renamed',
      listedPrice: '99.00',
      regularPrice: '149.00',
      retailer: 'Shop Example',
      styleCode: 'FJ-2210',
      colorName: 'Olive drab',
      sizeFit: 'runs_large',
      rating: '4.70',
      reviewCount: 1203,
    });
  });

  it('keeps the stored details through a refused save of a form cached before them', async () => {
    const id = await create(JACKET);
    const cached = {
      name: 'Field jacket',
      category: '',
      props: '1',
      product: '1',
      sourceUrl: JACKET.sourceUrl,
      pricePaid: '89.50',
      paidCurrency: 'EUR',
    };
    const refused = await post(`/wardrobe/${id}`, cached);
    expect(refused.statusCode).toBe(400);
    const html = unescapeHtml(refused.body);
    expect(html).toMatch(/name="retailer"[^>]*value="Shop Example"/);
    expect(html).toMatch(/name="listedPrice"[^>]*value="99.00"/);
    // The corrected re-render posts as the form now does, details marker and all.
    const fields = {
      ...cached,
      category: 'outerwear',
      details: '1',
      listedPrice: '99.00',
      regularPrice: '149.00',
      currency: 'EUR',
      retailer: 'Shop Example',
      styleCode: 'FJ-2210',
      colorName: 'Olive drab',
      sizeFit: 'runs_large',
      rating: '4.70',
      reviewCount: '1203',
    };
    const fixed = await post(`/wardrobe/${id}`, fields);
    expect(fixed.statusCode).toBe(302);
    expect(await row(id)).toMatchObject({
      retailer: 'Shop Example',
      styleCode: 'FJ-2210',
      colorName: 'Olive drab',
      sizeFit: 'runs_large',
      rating: '4.70',
      reviewCount: 1203,
      listedPrice: '99.00',
    });
  });

  it('shows the details on the garment page, and strikes the regular price only above the listed one', async () => {
    const sale = await get(`/wardrobe/${await create(JACKET)}`);
    expect(sale.statusCode).toBe(200);
    expectNoRawI18nKeys(sale);
    const html = unescapeHtml(sale.body);
    for (const text of [
      'Shop Example',
      'FJ-2210',
      'Olive drab',
      'Runs large',
      '>Retailer<',
      '>Style code<',
      '>Size fit<',
    ]) {
      expect(html, text).toContain(text);
    }
    expect(struck(html)).toHaveLength(1);
    expect(html).toMatch(
      /€99\.00 <s[^>]*data-regular-price[^>]*>.*€149\.00<\/s>/,
    );

    const full = await get(
      `/wardrobe/${await create({ ...JACKET, regularPrice: '99.00' })}`,
    );
    expect(full.body).toContain('€99.00');
    expect(struck(full.body)).toHaveLength(0);
  });

  it("dates the listed price by the household's day it was read, and says nothing when never", async () => {
    // 02:00 UTC is still the evening before in New York (#1467).
    expect(t.timeZone).toBe('America/New_York');
    const id = await create(JACKET);
    await checkedAt(eq(garment.id, id), CHECKED_AT);
    const html = unescapeHtml((await get(`/wardrobe/${id}`)).body);
    expect(html).toMatch(
      /€149\.00<\/s> <span[^>]*data-price-checked[^>]*>as of <time datetime="2026-03-04"[^>]*>Mar 4, 2026<\/time><\/span>/,
    );

    await checkedAt(eq(garment.id, id), null);
    const never = await get(`/wardrobe/${id}`);
    expect(never.body).toContain('€99.00');
    expect(never.body).not.toContain('data-price-checked');
  });

  describe('an option of a need', () => {
    let needId: number;
    let ownerId: number;

    beforeAll(async () => {
      ownerId = t.owner.id;
      const [need] = await t.db
        .insert(optionGroup)
        .values({
          ownerId,
          name: 'A field jacket',
          budget: '200',
          sessionId: await openSession(t.db, ownerId),
        })
        .returning({ id: optionGroup.id });
      needId = need.id;
      const option = async (name: string, regularPrice: string) => {
        const id = await create({
          ...JACKET,
          name,
          to: 'wishlist',
          wishlist: '1',
          replaces: '',
          pricePaid: '',
          paidCurrency: '',
          currency: 'USD',
          regularPrice,
        });
        expect(
          await markSuggestion(t.db, ownerId, id, {
            tokenId: null,
            groupId: needId,
            note: null,
            rank: null,
          }),
        ).toBe('marked');
      };
      await option('On sale', '149.00');
      await option('Full price', '99.00');
    });

    it('shows the sale, the day it was read and the rating on the need page', async () => {
      await checkedAt(eq(garment.name, 'On sale'), CHECKED_AT);
      await checkedAt(eq(garment.name, 'Full price'), null);
      const res = await get(`/wardrobe/wishlist/needs/${needId}`);
      expect(res.statusCode).toBe(200);
      expectNoRawI18nKeys(res);
      const html = unescapeHtml(res.body);
      expect(struck(html)).toHaveLength(1);
      expect(html).toMatch(/\$99\.00 <s[^>]*>.*\$149\.00<\/s>/);
      expect(html.match(/data-price-checked/g)).toHaveLength(1);
      expect(html).toMatch(
        /\$149\.00<\/s> <span[^>]*data-price-checked[^>]*>as of <time datetime="2026-03-04"/,
      );
      expect(html).toContain('4.7 out of 5 · 1,203 reviews');
    });

    it('shows a VIEW grantee neither price, the rating and details still', async () => {
      const email = 'details-viewer@example.com';
      const cookie = await t.register(email);
      await t.db.insert(wardrobeShare).values({
        grantorId: ownerId,
        granteeId: await userIdOf(t, email),
        permission: 'VIEW',
        acceptedAt: new Date(),
        createdAt: new Date(),
      });
      const need = unescapeHtml(
        (
          await get(
            `/wardrobe/wishlist/needs/${needId}?ownerId=${ownerId}`,
            cookie,
          )
        ).body,
      );
      expect(need).toContain('On sale');
      expect(need).toContain('4.7 out of 5');
      expect(need).not.toContain('$99.00');
      expect(need).not.toContain('$149.00');
      expect(struck(need)).toHaveLength(0);
      expect(need).not.toContain('data-price-checked');

      const own = await create(JACKET);
      const page = await get(`/wardrobe/${own}?ownerId=${ownerId}`, cookie);
      expect(page.statusCode).toBe(200);
      const html = unescapeHtml(page.body);
      expect(html).toContain('Shop Example');
      for (const price of ['€99.00', '€149.00', '€89.50']) {
        expect(html, price).not.toContain(price);
      }
      expect(html).not.toContain('>Listed price<');
      expect(struck(html)).toHaveLength(0);
      expect(html).not.toContain('data-price-checked');
    });
  });
});
