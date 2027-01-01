import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { garment, wardrobeShare } from '../../src/db/schema';
import { readCondition } from '../../src/web/wardrobe/garment-input';
import type { GarmentFields } from '../../src/web/wardrobe/garment-input';
import { updateGarmentFields } from '../../src/web/wardrobe/queries';
import { createWishlistItem } from './garments';
import {
  createTestApp,
  recordQueries,
  type TestApp,
  unescapeHtml,
  userIdOf,
} from './harness';
import { interleave } from './interleave';
import { createAccessToken, tool } from './mcp';

/**
 * An edit form saved after someone else wrote the garment (form-edit.ts):
 * only what the person changed is written. Each form here is the page's
 * own, parsed and posted back as a browser would (`open`, `save`), so a
 * field the form shows otherwise than it is stored would count as a change.
 */

type Fields = Record<string, string[]>;

/** The edit form's controls in `html` as a browser would submit them. */
function formFields(html: string): Fields {
  const form = /<form[^>]*action="\/wardrobe\/\d+(?:\?[^"]*)?"[\s\S]*?<\/form>/
    .exec(html)
    ?.at(0);
  if (!form) throw new Error('No edit form in the page');
  const fields: Fields = {};
  const add = (name: string | undefined, value: string) => {
    if (name) (fields[name] ??= []).push(value);
  };
  const attribute = (tag: string, name: string) => {
    const found = new RegExp(`\\s${name}="([^"]*)"`).exec(tag)?.[1];
    return found === undefined ? undefined : unescapeHtml(found);
  };
  for (const [tag] of form.matchAll(/<input[^>]*>/g)) {
    const ticked = /\schecked/.test(tag);
    if (/type="(checkbox|radio)"/.test(tag) && !ticked) continue;
    // A one-line input holds no line break, whatever its value says.
    const value = attribute(tag, 'value') ?? '';
    add(attribute(tag, 'name'), value.replaceAll(/[\r\n]/g, ''));
  }
  for (const [, tag, text] of form.matchAll(
    /<textarea([^>]*)>([\s\S]*?)<\/textarea>/g,
  )) {
    // The parser drops a textarea's first line break.
    add(attribute(tag, 'name'), unescapeHtml(text.replace(/^\n/, '')));
  }
  for (const [, tag, options] of form.matchAll(
    /<select([^>]*)>([\s\S]*?)<\/select>/g,
  )) {
    const all = [...options.matchAll(/<option[^>]*>/g)].map(([o]) => o);
    const chosen = all.find((option) => /\sselected/.test(option)) ?? all[0];
    add(attribute(tag, 'name'), attribute(chosen, 'value') ?? '');
  }
  return fields;
}

const TEE = {
  name: 'White tee',
  category: 'tops',
  props: '1',
  careLabel: '1',
  product: '1',
  details: '1',
  care: '1',
};

describe('an edit form saved after another write', () => {
  let t: TestApp;
  let ownerId: number;
  let token: string;
  let bob: string;

  const row = async (id: number) =>
    (await t.db.select().from(garment).where(eq(garment.id, id)))[0];

  const create = async (fields: Record<string, string | string[]> = {}) => {
    const res = await t.inject({
      method: 'POST',
      url: '/wardrobe',
      payload: { ...TEE, ...fields },
    });
    expect(res.statusCode, res.body).toBe(302);
    return Number(/^\/wardrobe\/(\d+)/.exec(String(res.headers.location))![1]);
  };

  const open = async (id: number, cookie?: string): Promise<Fields> => {
    const res = await t.inject({
      method: 'GET',
      url: `/wardrobe/${id}/edit${cookie ? `?ownerId=${ownerId}` : ''}`,
      headers: cookie ? { cookie } : {},
    });
    expect(res.statusCode, res.body).toBe(200);
    return formFields(res.body);
  };

  /** Posts `form` with the person's `typed` over it, line breaks as CRLF. */
  const save = (
    id: number,
    form: Fields,
    typed: Record<string, string | string[]> = {},
    cookie?: string,
  ) => {
    const body = new URLSearchParams();
    for (const [name, value] of Object.entries({ ...form, ...typed })) {
      for (const item of [value].flat()) {
        body.append(name, item.replaceAll(/\r\n?|\n/g, '\r\n'));
      }
    }
    return t.inject({
      method: 'POST',
      url: `/wardrobe/${id}${cookie ? `?ownerId=${ownerId}` : ''}`,
      payload: body.toString(),
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        ...(cookie && { cookie }),
      },
    });
  };

  const saved = async (...args: Parameters<typeof save>) => {
    const res = await save(...args);
    expect(res.statusCode, res.body).toBe(302);
    return row(args[0]);
  };

  /** What another surface writes meanwhile. */
  const meanwhile = async (id: number, fields: Partial<GarmentFields>) =>
    expect(await updateGarmentFields(t.db, id, ownerId, fields)).toBe(true);

  beforeAll(async () => {
    t = await createTestApp();
    ownerId = await userIdOf(t, t.owner.email);
    token = await createAccessToken(t);
    bob = await t.register('bob@example.com');
    await t.db.insert(wardrobeShare).values({
      grantorId: ownerId,
      granteeId: await userIdOf(t, 'bob@example.com'),
      permission: 'MANAGE',
      acceptedAt: new Date(),
      createdAt: new Date(),
    });
  });
  afterAll(() => t?.cleanup());

  it("keeps the agent's changes beside the person's; the same field is the form's", async () => {
    const id = await create();
    const form = await open(id);
    await tool(t, token, 'update_garment', {
      id,
      name: 'Agent name',
      brand: 'Muji',
      materials: ['cotton'],
      colors: ['blue'],
      type: 'polo',
      notes: 'From the agent',
    });
    expect(await saved(id, form, { name: 'My polo' })).toMatchObject({
      name: 'My polo',
      brand: 'Muji',
      materials: ['cotton'],
      colors: ['blue'],
      type: 'polo',
      notes: 'From the agent',
    });
  });

  it('an untouched form writes nothing, whatever it shows; gone, it is a 404', async () => {
    const id = await create({
      brand: 'Uniqlo',
      color: ['white', 'blue'],
      materials: ['linen', 'cotton'],
      type: 't-shirt',
      fabricWeight: '202',
      fabricWeightUnit: 'gsm',
      pricePaid: '12.5',
      rating: '4.7',
      size: 'm',
      condition: 'replace_soon',
      conditionNote: 'Thin',
      washAfterWears: '3',
    });
    // An agent's text keeps the line breaks it was sent with.
    await meanwhile(id, {
      notes: '\nOne\r\n"two" & <three>\nfour',
      brand: 'Uni\nqlo',
    });
    const form = await open(id);
    const { revision } = await row(id);
    const record = await recordQueries(() => save(id, form));
    expect(record.statements).toBe(2);
    expect((await row(id)).revision).toBe(revision);

    await t.inject({ method: 'DELETE', url: `/wardrobe/${id}` });
    expect((await save(id, form)).statusCode).toBe(404);
    expect((await save(id, form, { name: 'Ghost' })).statusCode).toBe(404);
    expect((await save(id, form, { condition: 'good' })).statusCode).toBe(404);
  });

  it('clears what the person cleared, in the one update', async () => {
    const id = await create({
      brand: 'Uniqlo',
      color: ['white'],
      materials: ['cotton'],
      notes: 'Old',
    });
    const form = await open(id);
    const record = await recordQueries(() =>
      save(id, form, { brand: '', color: [], materials: [], notes: '' }),
    );
    expect(record.statements).toBe(2);
    expect(await row(id)).toMatchObject({
      name: 'White tee',
      brand: null,
      colors: null,
      materials: null,
      notes: null,
    });
  });

  it('a new category drops a property set meanwhile that its role lacks', async () => {
    const id = await create();
    const form = await open(id);
    await meanwhile(id, { sleeve: 'long', careWash: 'cold', brand: 'Muji' });
    expect(await saved(id, form, { category: 'footwear' })).toMatchObject({
      category: 'footwear',
      sleeve: null,
      careWash: null,
      brand: 'Muji',
    });
  });

  it('judges a property against the category stored meanwhile', async () => {
    const id = await create();
    const form = await open(id);
    await meanwhile(id, { category: 'footwear', brand: 'Muji' });
    const typed = { type: 'polo', sleeve: 'short', warmth: '3' };
    const record = await recordQueries(() => save(id, form, typed));
    // session, the guarded update, begin, the lock, the garment, the
    // update, commit: only when what the edit stands on changed.
    expect(record.statements).toBe(7);
    expect(await row(id)).toMatchObject({
      category: 'footwear',
      type: null,
      sleeve: null,
      warmth: 3,
      brand: 'Muji',
    });
  });

  it('an update that waits on the other writer judges the row it committed', async () => {
    const id = await create();
    const form = await open(id);
    const [, res] = await interleave(
      t.db,
      (tx) =>
        updateGarmentFields(tx, id, ownerId, {
          category: 'footwear',
          brand: 'Muji',
        }),
      () => save(id, form, { sleeve: 'short' }),
    );
    expect(res.statusCode).toBe(302);
    expect(await row(id)).toMatchObject({
      category: 'footwear',
      sleeve: null,
      brand: 'Muji',
    });
  });

  describe('prices', () => {
    const usd = { listedPrice: '40', regularPrice: '60', currency: 'USD' };

    it('an amount typed in one currency is never filed under another', async () => {
      const id = await create({ ...usd, pricePaid: '30' });
      const form = await open(id);
      await meanwhile(id, {
        listedPrice: '35.00',
        regularPrice: '55.00',
        currency: 'EUR',
        pricePaid: '25.00',
        paidCurrency: 'EUR',
      });
      const typed = { listedPrice: '45', pricePaid: '31' };
      expect(await saved(id, form, typed)).toMatchObject({
        listedPrice: '45.00',
        regularPrice: '60.00',
        currency: 'USD',
        pricePaid: '31.00',
        paidCurrency: 'USD',
      });
    });

    it('a price set where the currency was cleared keeps its own', async () => {
      const id = await create({ listedPrice: '40' });
      const form = await open(id);
      await meanwhile(id, { listedPrice: null, currency: null });
      expect(await saved(id, form, { listedPrice: '45' })).toMatchObject({
        listedPrice: '45.00',
        currency: 'USD',
      });
    });

    it("keeps the other's regular price, unless it is below the listed one", async () => {
      const id = await create();
      const form = await open(id);
      await meanwhile(id, { regularPrice: '50.00', currency: 'USD' });
      expect(await saved(id, form, { listedPrice: '45' })).toMatchObject({
        listedPrice: '45.00',
        regularPrice: '50.00',
        currency: 'USD',
      });
      expect(await saved(id, form, { listedPrice: '55' })).toMatchObject({
        listedPrice: '55.00',
        regularPrice: null,
      });
    });
  });

  it('a condition and its note stay together', async () => {
    const id = await create({ condition: 'needs_repair' });
    const form = await open(id);
    const note = readCondition({
      condition: 'needs_repair',
      conditionNote: 'Hole',
    });
    await meanwhile(id, note);
    // Good has no note, whoever wrote it.
    expect(await saved(id, form, { condition: 'good' })).toMatchObject({
      condition: 'good',
      conditionNote: null,
    });
    // A note typed while someone else set it good is still about a problem.
    expect(await saved(id, form, { conditionNote: 'Torn' })).toMatchObject({
      condition: 'needs_repair',
      conditionNote: 'Torn',
    });
    await meanwhile(id, note);
    expect(await saved(id, form, { condition: 'replace_soon' })).toMatchObject({
      condition: 'replace_soon',
      conditionNote: 'Hole',
    });
  });

  it('a problem chosen with the note the form shows keeps it, set good meanwhile', async () => {
    const id = await create({
      condition: 'needs_repair',
      conditionNote: 'Hole',
    });
    const form = await open(id);
    await meanwhile(id, { condition: 'good', conditionNote: null });
    expect(await saved(id, form, { condition: 'replace_soon' })).toMatchObject({
      condition: 'replace_soon',
      conditionNote: 'Hole',
    });
  });

  it('a budget typed while the agent stopped the search keeps both', async () => {
    const id = await createWishlistItem(t, { name: 'Coat' });
    await meanwhile(id, { lookingFor: true, lookingForBudget: '100.00' });
    const form = await open(id);
    await meanwhile(id, { lookingFor: false });
    const row = await saved(id, form, { lookingForBudget: '150' });
    expect(row.lookingForBudget).toBe('150.00');
    expect(row.lookingForAt).not.toBeNull();
  });

  it('"Bought it" on another phone keeps its day and price, a refused save between', async () => {
    const id = await createWishlistItem(t, { name: 'Jacket' });
    const form = await open(id);
    const bought = await t.inject({
      method: 'POST',
      url: `/wardrobe/${id}/bought`,
      payload: { acquiredOn: '2026-09-20', pricePaid: '90' },
    });
    expect(bought.statusCode, bought.body).toBe(303);
    await meanwhile(id, { quantity: 2 });

    const refused = await save(id, form, {
      name: 'Rain jacket',
      sourceUrl: 'nowhere',
    });
    expect(refused.statusCode).toBe(400);
    const again = formFields(refused.body);
    // The base is the one the form was opened with, not the refused values.
    expect(again.opened).toEqual(form.opened);
    expect(await saved(id, again, { sourceUrl: '' })).toMatchObject({
      name: 'Rain jacket',
      status: 'closet',
      acquiredOn: '2026-09-20',
      pricePaid: '90.00',
      paidCurrency: 'USD',
      quantity: 2,
    });
  });

  it('a form without its opened values, or unreadable ones, writes what it posts', async () => {
    for (const opened of [[], ['{'], ['{"category":7}']]) {
      const id = await create({ brand: 'Uniqlo' });
      const form = await open(id);
      await meanwhile(id, { brand: 'Muji', sleeve: 'long' });
      const posted = { ...form, opened, props: [] };
      expect(await saved(id, posted, { name: 'Tee' })).toMatchObject({
        name: 'Tee',
        brand: 'Uniqlo',
        // Its marker missing, a group is left as stored.
        sleeve: 'long',
      });
    }
  });

  it("a MANAGE grantee's save keeps the owner's, never reads or sets the wash limit", async () => {
    const id = await create({ washAfterWears: '3' });
    const form = await open(id, bob);
    expect(JSON.parse(form.opened[0])).toMatchObject({ washAfterWears: '' });
    await meanwhile(id, { brand: 'Muji', category: 'footwear' });
    const typed = { name: 'By Bob', sleeve: 'short', washAfterWears: '1' };
    expect(await saved(id, form, typed, bob)).toMatchObject({
      name: 'By Bob',
      brand: 'Muji',
      sleeve: null,
      washAfterWears: 3,
    });
  });

  it('a clone or a new form carries no opened values', async () => {
    const id = await create();
    for (const url of [`/wardrobe/${id}/clone`, '/wardrobe/new']) {
      const res = await t.inject({ method: 'GET', url });
      expect(res.statusCode).toBe(200);
      expect(res.body).not.toContain('name="opened"');
    }
  });
});
