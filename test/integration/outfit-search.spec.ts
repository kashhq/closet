import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addDays } from '../../src/calendar-date';
import { eq } from 'drizzle-orm';
import {
  garment,
  outfit,
  outfitCalendar,
  outfitSlot,
} from '../../src/db/schema';
import { OUTFIT_PAGE_SIZE } from '../../src/web/outfits/page-size';
import { createGarment } from './garments';
import {
  asFixture,
  createTestApp,
  recordQueries,
  type TestApp,
  unescapeHtml,
  userIdOf,
} from './harness';
import { deviceToken } from './api';
import { createAccessToken, tool } from './mcp';

/**
 * The outfit search (searchFilter): the outfit's name and notes, and its
 * garments by the closet's rule, a word at a time. The Saved tab's `?q=`,
 * and the `keyword` of list_outfits and GET /api/v1/outfits.
 */

const OTHER_EMAIL = 'search-other@example.com';

let t: TestApp;
let blazer: number;
let jeans: number;
let tee: number;
let work: number;
let weekend: number;
let percent: number;
let empty: number;
let oneOff: number;

const get = async (url: string) => {
  const res = await t.inject({
    method: 'GET',
    url,
    headers: { 'hx-request': 'true' },
  });
  expect(res.statusCode, `${url}: ${res.body.slice(0, 300)}`).toBe(200);
  return unescapeHtml(res.body);
};

const idsOf = (html: string) =>
  [
    ...html.matchAll(/(?:<a href="\/outfits\/|name="outfitId" value=")(\d+)"/g),
  ].map((match) => Number(match[1]));

const search = async (q: string, query = '') =>
  idsOf(await get(`/outfits?${new URLSearchParams({ q })}${query}`));

/** An outfit of `ownerId` with a slot per garment (null: an empty slot). */
async function insertOutfit(
  ownerId: number,
  fields: { name?: string; notes?: string; origin?: 'planner' },
  garmentIds: (number | null)[],
): Promise<number> {
  return asFixture(t.db, async (tx) => {
    const [row] = await tx
      .insert(outfit)
      .values({ shareableId: randomUUID(), ownerId, ...fields })
      .returning({ id: outfit.id });
    await tx.insert(outfitSlot).values(
      garmentIds.map((garmentId, position) => ({
        outfitId: row.id,
        position,
        category: 'tops',
        garmentId,
      })),
    );
    return row.id;
  });
}

beforeAll(async () => {
  t = await createTestApp();
  blazer = await createGarment(t, {
    name: 'Blazer',
    category: 'outerwear',
    brand: 'J.Crew',
    notes: 'from Lisbon',
  });
  await asFixture(t.db, (tx) =>
    tx
      .update(garment)
      .set({ colors: ['grey'] })
      .where(eq(garment.id, blazer)),
  );
  jeans = await createGarment(t, { name: 'Jeans', category: 'bottoms' });
  tee = await createGarment(t, { name: 'Tee', category: 'tops' });
  work = await insertOutfit(t.owner.id, { name: 'Office' }, [blazer, jeans]);
  weekend = await insertOutfit(
    t.owner.id,
    { name: 'Weekend', notes: 'brunch by the river' },
    [tee, jeans],
  );
  percent = await insertOutfit(t.owner.id, { name: '100% cosy_knit' }, [tee]);
  empty = await insertOutfit(t.owner.id, { name: 'Bare' }, [null]);
  oneOff = await insertOutfit(
    t.owner.id,
    { name: 'Planned blazer', origin: 'planner' },
    [blazer],
  );
  await t.register(OTHER_EMAIL);
  await insertOutfit(
    await userIdOf(t, OTHER_EMAIL),
    { name: 'Office brunch 100% _' },
    [null],
  );
});

afterAll(() => t?.cleanup());

describe('searching the saved outfits', () => {
  it('finds an outfit by its name or its notes', async () => {
    expect(await search('offi')).toEqual([work]);
    expect(await search('  brunch river ')).toEqual([weekend]);
  });

  it('finds an outfit by a garment’s brand, colour, category or notes', async () => {
    expect(await search('jcrew')).toEqual([work]);
    expect(await search('grey')).toEqual([work]);
    expect(await search('outerwear')).toEqual([work]);
    expect(await search('lisbon')).toEqual([work]);
  });

  it('finds an outfit by words matching two of its garments', async () => {
    expect(await search('grey blazer jeans')).toEqual([work]);
    // Both words, never either: the tee is not with the blazer.
    expect(await search('blazer tee')).toEqual([]);
    // One word from the outfit's name, one from a garment.
    expect(await search('weekend jeans')).toEqual([weekend]);
  });

  it('takes % and _ literally, and an empty slot breaks nothing', async () => {
    expect(await search('%')).toEqual([percent]);
    expect(await search('_')).toEqual([percent]);
    expect(await search('bare')).toEqual([empty]);
  });

  it('searches the one-offs in their own list, and keeps the search on the tabs', async () => {
    expect(await search('blazer')).toEqual([work]);
    expect(await search('blazer', '&show=one-offs')).toEqual([oneOff]);
    const page = await get('/outfits?q=blazer');
    expect(page).toContain('href="/outfits?q=blazer&show=one-offs"');
    expect(page).toContain('value="blazer"');
    // Enter in the one-offs' box stays on the one-offs.
    expect(await get('/outfits?q=blazer&show=one-offs')).toContain(
      'name="show" value="one-offs"',
    );
    expect(page).toMatch(/href="\/outfits"[^>]*>Clear search/);
  });

  it('says what matched nothing, with the way back, never "no outfits"', async () => {
    const page = await get('/outfits?q=zeppelin');
    expect(idsOf(page)).toEqual([]);
    expect(page).toContain('No outfits match “zeppelin”.');
    expect(page).toContain('role="search"');
    expect(page).not.toContain('No saved outfits.');
  });

  it('a blank search is none, and a long one is cut, never refused', async () => {
    expect(await search('   ')).toEqual(
      [percent, weekend, work, empty].sort((a, b) => b - a),
    );
    expect(await search('x'.repeat(5000))).toEqual([]);
    // As many words as the box takes, and LIKE's own escape.
    expect(await search('a '.repeat(100))).toEqual([]);
    expect(await search('\\')).toEqual([]);
  });

  it('keeps the day being picked for, in the form, the tabs and the clear link', async () => {
    const day = addDays(t.today(), 2);
    const destination = `for=day:${day}&occasion=evening`;
    expect(await search('jcrew', `&${destination}`)).toEqual([work]);
    const page = await get(`/outfits?${destination}&q=jcrew`);
    expect(page).toContain(`name="for" value="day:${day}"`);
    expect(page).toContain('name="occasion" value="evening"');
    expect(page).toContain(
      `href="/outfits?${destination}&q=jcrew&show=one-offs"`,
    );
    expect(page).toMatch(
      /href="\/outfits\?[^"&]*&occasion=evening"[^>]*>Clear/,
    );
  });

  it('costs the statements of the page without one', async () => {
    const plain = await recordQueries(() => get('/outfits'));
    const searched = await recordQueries(() => get('/outfits?q=grey+jeans'));
    expect(searched.statements).toBe(plain.statements);
  });

  it('pages through the matches alone, repeating none', async () => {
    const matches: number[] = [];
    for (let i = 0; i < OUTFIT_PAGE_SIZE + 3; i += 1) {
      matches.unshift(
        await insertOutfit(t.owner.id, { name: 'Paged & found' }, [tee]),
      );
      await insertOutfit(t.owner.id, { name: 'Other' }, [tee]);
    }
    const first = await get('/outfits?q=paged+%26');
    const next = /hx-get="([^"]+)"[^>]*data-saved-more/.exec(first)![1];
    expect(next).toBe(
      `/outfits/tiles?q=paged+%26&before=${matches[OUTFIT_PAGE_SIZE - 1]}`,
    );
    const second = await get(next);
    expect([...idsOf(first), ...idsOf(second)]).toEqual(matches);
    expect(second).not.toContain('data-saved-more');
  });
});

const post = async (url: string, fields: Record<string, string>) => {
  const res = await t.inject({
    method: 'POST',
    url,
    payload: new URLSearchParams(fields).toString(),
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
  });
  expect(res.statusCode, res.body.slice(0, 300)).toBeLessThan(400);
  return res;
};

/** The hidden fields of the page's form to `action` (the search's or the picker's). */
function hiddenFields(html: string, action: string): Record<string, string> {
  const form = new RegExp(
    `<form[^>]*action="${action}"[^>]*>([\\s\\S]*?)</form>`,
  ).exec(html)![1];
  return Object.fromEntries(
    [...form.matchAll(/type="hidden" name="(\w+)" value="([^"]*)"/g)].map(
      (match) => [match[1], match[2]],
    ),
  );
}

const pickerEntries = (day: string) =>
  t.db
    .select({
      id: outfitCalendar.id,
      outfitId: outfitCalendar.outfitId,
      occasion: outfitCalendar.occasion,
    })
    .from(outfitCalendar)
    .where(eq(outfitCalendar.day, day));

describe('searching in the calendar’s and a trip’s pickers', () => {
  let day: string;
  let trip: number;

  beforeAll(async () => {
    day = addDays(t.today(), 10);
    await post('/calendar', {
      date: day,
      occasion: 'evening',
      week: day,
      outfitId: String(weekend),
    });
    const created = await post('/trips', {
      name: 'Away',
      destination: '',
      startsOn: day,
      endsOn: addDays(day, 2),
    });
    trip = Number(/^\/trips\/(\d+)/.exec(String(created.headers.location))![1]);
  });

  it('narrows both by a garment, among the owner’s outfits alone', async () => {
    expect(idsOf(await get(`/calendar/plan?for=day:${day}&q=jcrew`))).toEqual([
      work,
    ]);
    expect(idsOf(await get(`/trips/${trip}/outfits/new?q=jcrew`))).toEqual([
      work,
    ]);
    // The other account's outfit is named for the office too.
    expect(idsOf(await get(`/calendar/plan?for=day:${day}&q=office`))).toEqual([
      work,
    ]);
    expect(
      idsOf(await get(`/calendar/plan?for=day:${day}&q=blazer&show=one-offs`)),
    ).toEqual([oneOff]);
  });

  it('a search keeps the entry being changed, and picking replaces it', async () => {
    const [entry] = await pickerEntries(day);
    const address = `for=day:${day}&occasion=evening&replace=${entry.id}`;
    const opened = await get(`/calendar/plan?${address}`);
    // The box submits the page's own address, outside the picking form.
    const fields = hiddenFields(opened, '/calendar/plan');
    const searched = await get(
      `/calendar/plan?${new URLSearchParams({ ...fields, q: 'jcrew' })}`,
    );
    expect(idsOf(searched)).toEqual([work]);
    expect(searched).toContain(
      `href="/calendar/plan?${address}&q=jcrew&show=one-offs"`,
    );
    expect(searched).toContain(`href="/calendar/plan?${address}"`);

    await post('/calendar', {
      ...hiddenFields(searched, '/calendar'),
      outfitId: String(work),
    });
    expect(await pickerEntries(day)).toEqual([{ ...entry, outfitId: work }]);
  });

  it('says why an outfit already there cannot be picked, searched or not', async () => {
    const planned = await get(`/calendar/plan?for=day:${day}&q=jcrew`);
    expect(planned).toMatch(
      new RegExp(`value="${work}"[^>]*disabled[\\s\\S]*On this day`),
    );
    await post(`/trips/${trip}/outfits`, {
      outfitId: String(work),
      day: '',
      occasion: '',
    });
    expect(await get(`/trips/${trip}/outfits/new?q=jcrew`)).toMatch(
      new RegExp(`value="${work}"[^>]*disabled`),
    );
  });

  it('keeps the search across the occasion and day chips', async () => {
    const planned = await get(
      `/calendar/plan?for=day:${day}&occasion=work&q=grey+jeans`,
    );
    expect(planned).toContain(
      `href="/calendar/plan?for=day:${day}&occasion=evening&q=grey+jeans"`,
    );
    const slot = `day=${day}&occasion=work`;
    const add = await get(`/trips/${trip}/outfits/new?${slot}&q=grey+jeans`);
    expect(hiddenFields(add, `/trips/${trip}/outfits/new`)).toEqual({
      day,
      occasion: 'work',
    });
    for (const href of [
      `day=${addDays(day, 1)}&occasion=work&q=grey+jeans`,
      `day=${day}&occasion=evening&q=grey+jeans`,
      `occasion=work&q=grey+jeans`,
      `${slot}&q=grey+jeans&show=one-offs`,
      slot,
    ]) {
      expect(add).toContain(`href="/trips/${trip}/outfits/new?${href}"`);
    }
  });

  it('says what matched nothing; a blank search is the page without one', async () => {
    for (const page of [
      `/calendar/plan?for=day:${day}`,
      `/trips/${trip}/outfits/new?day=${day}`,
    ]) {
      const none = await get(`${page}&q=zeppelin`);
      expect(idsOf(none)).toEqual([]);
      expect(none).toContain('No outfits match “zeppelin”.');
      expect(none).toContain('role="search"');
      expect(await get(`${page}&q=+++`)).toBe(await get(page));
    }
  });

  it('costs the statements of the pickers without one', async () => {
    for (const page of [
      `/calendar/plan?for=day:${day}`,
      `/trips/${trip}/outfits/new?day=${day}`,
    ]) {
      const plain = await recordQueries(() => get(page));
      const searched = await recordQueries(() => get(`${page}&q=grey+jeans`));
      expect(searched.statements).toBe(plain.statements);
    }
  });

  it('keeps a next page narrowed', async () => {
    const matches: number[] = [];
    for (let i = 0; i < OUTFIT_PAGE_SIZE + 3; i += 1) {
      matches.unshift(
        await insertOutfit(t.owner.id, { name: 'Picked & found' }, [tee]),
      );
      await insertOutfit(t.owner.id, { name: 'Skipped' }, [tee]);
    }
    for (const page of [
      `/calendar/plan?for=day:${day}`,
      `/trips/${trip}/outfits/new?day=${day}`,
    ]) {
      const first = await get(`${page}&q=picked+%26`);
      const next = /hx-get="([^"]+)"[^>]*data-picker-more/.exec(first)![1];
      expect(next).toContain('q=picked+%26');
      const second = await get(next);
      expect([...idsOf(first), ...idsOf(second)]).toEqual(matches);
    }
  });
});

type Page = { ids: number[]; next: number | string | null };

/** The same search through a caller of listOutfitsPage: its keyword, a page at a time. */
type Ask = (
  keyword: string,
  page?: { limit: number; after?: number | string },
) => Promise<Page>;

describe.each<{ surface: string; connect: () => Promise<Ask> }>([
  {
    surface: 'list_outfits',
    connect: async () => {
      const token = await createAccessToken(t);
      return async (keyword, page) => {
        const { outfits, next } = await tool<{
          outfits: { id: number }[];
          next: number | null;
        }>(t, token, 'list_outfits', {
          keyword,
          limit: page?.limit,
          before: page?.after,
        });
        return { ids: outfits.map(({ id }) => id), next };
      };
    },
  },
  {
    surface: 'GET /api/v1/outfits',
    connect: async () => {
      const { token } = await deviceToken(t);
      return async (keyword, page) => {
        const query = new URLSearchParams({ keyword });
        if (page) query.set('limit', String(page.limit));
        if (page?.after) query.set('cursor', String(page.after));
        const res = await t.api(token, {
          method: 'GET',
          url: `/api/v1/outfits?${query}`,
        });
        expect(res.statusCode, res.body).toBe(200);
        const { data, pagination } = res.json<{
          data: { id: number }[];
          pagination: { nextCursor?: string };
        }>();
        return {
          ids: data.map(({ id }) => id),
          next: pagination.nextCursor ?? null,
        };
      };
    },
  },
])('searching through $surface', ({ connect }) => {
  it('finds the caller’s own outfits by words on two garments, a page at a time', async () => {
    const ask = await connect();
    expect(await ask(' grey jeans ')).toEqual({ ids: [work], next: null });
    expect(await ask('blazer tee')).toEqual({ ids: [], next: null });
    // The other account's outfit says brunch too.
    expect((await ask('brunch')).ids).toEqual([weekend]);

    const first = await ask('jeans', { limit: 1 });
    expect(first.ids).toEqual([weekend]);
    const second = await ask('jeans', { limit: 1, after: first.next! });
    expect(second).toEqual({ ids: [work], next: null });
  });
});
