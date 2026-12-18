import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { garmentWear, wardrobeShare } from '../../src/db/schema';
import { recapPeriod } from '../../src/web/insights/recap-period';
import {
  latestRecapYearBefore,
  readRecap,
} from '../../src/web/insights/queries';
import { createWishlistItem } from './garments';
import {
  createTestApp,
  OWNER_EMAIL,
  recordQueries,
  type TestApp,
  unescapeHtml,
  userIdOf,
  asFixture,
} from './harness';
import { expectFullPage, expectNoScriptNavigation } from './pages';

/**
 * The year in review (#26, docs/plans/2026-09-28-yearly-recap.md) over a
 * closet whose wears are written here on known days, the clock pinned to
 * 2026-09-27 in New York: the year's boundaries (a wear on January 1 and on
 * December 31), a past year's figures stopping at its December 31, an
 * archived garment still that year's, a wishlist item and another user's
 * wears changing nothing, additions by acquired date (undated ones left
 * out), the threshold's empty state, `?year=` as navigation state, and
 * that it is the signed-in user's own, like insights: a grantee or a
 * stranger passing `?ownerId=<owner>` gets a 404, never the owner's recap
 * nor their own under the owner's address (#680). The rules on made-up rows are src/wardrobe/recap.spec.ts; the
 * seed's Theo is insights-seed.spec.ts.
 */

const NOW = '2026-09-27T16:00:00Z';

const form = (fields: Record<string, string | string[]>) => {
  const body = new URLSearchParams();
  for (const [name, value] of Object.entries(fields)) {
    for (const item of [value].flat()) body.append(name, item);
  }
  return body.toString();
};

interface GarmentFields {
  name: string;
  category: string;
  color?: string[];
  price?: string;
  acquired?: string;
}

function section(html: string, id: string): string {
  const start = html.indexOf(`id="${id}"`);
  expect(start, id).toBeGreaterThan(-1);
  return html.slice(start, html.indexOf('</section>', start));
}

/** The `data-garment-id`s in section `id`, in order. */
function idsIn(html: string, id: string): number[] {
  return [...section(html, id).matchAll(/data-garment-id="(\d+)"/g)].map((m) =>
    Number(m[1]),
  );
}

describe('year in review', () => {
  let t: TestApp;
  let ownerId: number;
  let viewerCookie: string;
  let strangerCookie: string;
  let viewerJacket: number;
  const g: Record<string, number> = {};

  async function newGarment(fields: GarmentFields, cookie?: string) {
    const res = await t.inject({
      method: 'POST',
      url: '/wardrobe',
      payload: form({
        name: fields.name,
        category: fields.category,
        color: fields.color ?? [],
        dateAquired: fields.acquired ?? '',
        product: '1',
        pricePaid: fields.price ?? '',
        sourceUrl: '',
      }),
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        ...(cookie && { cookie }),
      },
    });
    expect(res.statusCode, res.body).toBe(302);
    return Number(/^\/wardrobe\/(\d+)\?/.exec(res.headers.location!)![1]);
  }

  async function wear(garmentId: number, days: string[], owner = ownerId) {
    await asFixture(t.db, (tx) =>
      tx
        .insert(garmentWear)
        .values(days.map((day) => ({ garmentId, ownerId: owner, day }))),
    );
  }

  const page = async (query = '', cookie?: string) => {
    const res = await t.inject({
      method: 'GET',
      url: `/wardrobe/recap${query}`,
      ...(cookie && { headers: { cookie } }),
    });
    expect(res.statusCode, res.body).toBe(200);
    return { res, html: unescapeHtml(res.body) };
  };

  beforeAll(async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(NOW) });
    t = await createTestApp();
    ownerId = t.owner.id;
    g.tee = await newGarment({
      name: 'White tee',
      category: 'tops',
      color: ['white'],
      price: '20',
      acquired: '2024-05-01',
    });
    g.jeans = await newGarment({
      name: 'Blue jeans',
      category: 'bottoms',
      color: ['blue'],
      price: '100',
      acquired: '2026-02-10',
    });
    g.coat = await newGarment({
      name: 'Black coat',
      category: 'outerwear',
      color: ['black'],
      price: '300',
      acquired: '2025-11-01',
    });
    g.sneakers = await newGarment({
      name: 'New sneakers',
      category: 'footwear',
      acquired: '2026-09-27',
    });
    g.undated = await newGarment({ name: 'Old shirt', category: 'tops' });
    g.wish = await createWishlistItem(t, { name: 'Wanted scarf' });

    // 2025: ten days of the tee, the last on New Year's Eve.
    await wear(g.tee, [
      ...[1, 2, 3, 4, 5, 6, 7, 8, 9].map((month) => `2025-0${month}-15`),
      '2025-12-31',
    ]);
    // 2026 up to today: 8 + 6 + 3 + 1 = 18 wears, the tee and jeans
    // together on four days.
    await wear(g.tee, [
      '2026-01-01',
      '2026-02-11',
      '2026-03-03',
      '2026-04-14',
      '2026-05-20',
      '2026-06-30',
      '2026-08-08',
      '2026-09-27',
    ]);
    await wear(g.jeans, [
      '2026-02-11',
      '2026-03-03',
      '2026-04-14',
      '2026-05-20',
      '2026-07-01',
      '2026-09-01',
    ]);
    await wear(g.coat, ['2026-01-06', '2026-01-07', '2026-02-12']);
    await wear(g.undated, ['2026-03-10']);
    // Worn out and archived since: still 2026's.
    const archived = await t.inject({
      method: 'POST',
      url: `/wardrobe/${g.coat}/archive`,
    });
    expect(archived.statusCode).toBeLessThan(400);
    // Nothing a wishlist item "wore" counts.
    await wear(g.wish, ['2026-03-03', '2026-04-14']);

    strangerCookie = await t.register('stranger@example.com');
    const strangerId = await userIdOf(t, 'stranger@example.com');
    const theirs = await newGarment(
      { name: 'Their tee', category: 'tops' },
      strangerCookie,
    );
    await wear(theirs, ['2026-03-03', '2026-04-14'], strangerId);

    viewerCookie = await t.register('viewer@example.com');
    const viewerId = await userIdOf(t, 'viewer@example.com');
    viewerJacket = await newGarment(
      { name: 'Viewer jacket', category: 'outerwear' },
      viewerCookie,
    );
    await wear(
      viewerJacket,
      [1, 2, 3, 4, 5, 6, 7, 8, 9]
        .map((month) => `2026-0${month}-02`)
        .concat('2026-09-03'),
      viewerId,
    );
    await t.db.insert(wardrobeShare).values({
      grantorId: ownerId,
      granteeId: viewerId,
      permission: 'VIEW',
      inviteToken: randomUUID(),
      createdAt: new Date(),
      acceptedAt: new Date(),
    });
  }, 60_000);

  afterAll(async () => {
    vi.useRealTimers();
    await t?.cleanup();
  });

  it('is the current year so far by default, through the household’s today', async () => {
    const { res, html } = await page();
    expectFullPage(res);
    expectNoScriptNavigation(res);
    expect(html).toContain('data-year="2026"');
    expect(html).toContain('data-from="2026-01-01"');
    expect(html).toContain('data-to="2026-09-27"');
    expect(html).toContain('Your 2026 so far');
    expect(html).toContain('Jan 1 – Sep 27, 2026');
  });

  // #733: opening the recap on January 1 must not greet one with the new
  // year's empty state when last year was a recap. The clock moves only
  // here and is put back, so the other cases keep their September.
  describe('opened without ?year= around New Year', () => {
    const NEW_YEARS_DAY = '2027-01-01T17:00:00Z'; // noon in New York
    const NEW_YEARS_EVE_LATE = '2027-01-01T04:30:00Z'; // 23:30 on December 31 in New York

    // A session lasts 30 days from its sign-in (SSO rule 3): September's
    // cookies have run out by New Year, so each signs in again then.
    let ownerCookie: string;
    let strangerNewYear: string;

    beforeAll(async () => {
      vi.setSystemTime(new Date(NEW_YEARS_DAY));
      ownerCookie = await t.login(OWNER_EMAIL);
      strangerNewYear = await t.login('stranger@example.com');
    });

    afterAll(() => {
      vi.setSystemTime(new Date(NOW));
    });

    it('opens on the latest year with enough wears while this year has too few', async () => {
      vi.setSystemTime(new Date(NEW_YEARS_DAY));
      const { html } = await page('', ownerCookie);
      expect(html).toContain('data-year="2026"');
      expect(html).toContain('data-to="2026-12-31"');
      expect(html).not.toContain('id="recap-empty"');
    });

    it('reads one more statement pair only then', async () => {
      vi.setSystemTime(new Date(NEW_YEARS_DAY));
      const january = await recordQueries(() => page('', ownerCookie));
      expect(january.statements).toBe(6);
    });

    it('keeps an explicit ?year= of this year its empty state', async () => {
      vi.setSystemTime(new Date(NEW_YEARS_DAY));
      const { html } = await page('?year=2027', ownerCookie);
      expect(html).toContain('data-year="2027"');
      expect(html).toContain('id="recap-empty"');
    });

    it('stays on the year just ending until midnight in the household’s zone', async () => {
      vi.setSystemTime(new Date(NEW_YEARS_EVE_LATE));
      const { html } = await page('', ownerCookie);
      expect(html).toContain('data-year="2026"');
      expect(html).toContain('Your 2026 so far');
    });

    it('opens on this year’s empty state when no year has enough', async () => {
      vi.setSystemTime(new Date(NEW_YEARS_DAY));
      const { html } = await page('', strangerNewYear);
      expect(html).toContain('data-year="2027"');
      expect(html).toContain('id="recap-empty"');
    });
  });

  it('counts the year’s wears and pieces: January 1 in, the wishlist and other users out', async () => {
    const summary = section((await page()).html, 'recap-summary');
    expect(summary).toMatch(/data-stat="wears"[^]*?>18</);
    expect(summary).toMatch(/data-stat="pieces"[^]*?>4</);
    expect(summary).toMatch(/data-stat="additions"[^]*?>2</);
  });

  it('ranks the most worn by the year’s wears, the archived coat included', async () => {
    const { html } = await page();
    expect(idsIn(html, 'recap-most-worn')).toEqual([
      g.tee,
      g.jeans,
      g.coat,
      g.undated,
    ]);
    expect(section(html, 'recap-most-worn')).toContain('Worn 8 times');
  });

  it('lists the year’s additions by acquired date, newest first, not the undated', async () => {
    const { html } = await page();
    expect(idsIn(html, 'recap-additions')).toEqual([g.sneakers, g.jeans]);
    const additions = section(html, 'recap-additions');
    expect(additions).toContain('Added Sun, Sep 27 · Not worn yet');
    expect(additions).toContain('Added Tue, Feb 10 · Worn 6 times');
  });

  it('takes best value per wear from the year’s pieces, over every wear so far', async () => {
    const { html } = await page();
    // The tee: $20 over 18 wears (2025's ten and 2026's eight).
    expect(idsIn(html, 'recap-best-value')).toEqual([g.tee, g.jeans]);
    expect(section(html, 'recap-best-value')).toContain(
      '$1.11 a wear · $20.00 over 18 days',
    );
  });

  it('shares the year’s wears among colours, and names the pair worn together most', async () => {
    const { html } = await page();
    const colours = section(html, 'recap-colours');
    const shares = [
      ...colours.matchAll(/data-colour="(\w+)" data-share="(\d+)"/g),
    ].map((m) => [m[1], Number(m[2])]);
    expect(shares).toEqual([
      ['white', 44],
      ['blue', 33],
      ['black', 17],
    ]);
    expect(colours).toContain('data-uncoloured="" data-share="6"');
    const pair = section(html, 'recap-pair');
    expect(pair).toContain(`data-pair="${g.tee}-${g.jeans}"`);
    expect(pair).toContain('4 days together');
  });

  it('gives the owner the image: a ‹ link to last year, the card’s data, no › link', async () => {
    const { html } = await page();
    expect(html).toContain('href="/wardrobe/recap?year=2025"');
    expect(html).not.toContain('rel="next"');
    expect(html).toContain('id="recap-export"');
    // The card's data rides on the button: htmx drops a <script> island
    // from a boosted page (#672).
    const island =
      /data-card="(\{.*?\})" data-page-module="recap-export"/s.exec(html);
    const card = JSON.parse(island![1]) as {
      fileName: string;
      title: string;
      stats: { value: string }[];
      mostWorn: { garments: { name: string; image: string | null }[] };
      pair: { detail: string } | null;
    };
    expect(card.fileName).toBe('closet-2026.png');
    expect(card.title).toBe('My 2026 so far');
    expect(card.stats.map((s) => s.value)).toEqual(['18', '4', '2']);
    expect(card.mostWorn.garments.map((m) => m.name)).toEqual([
      'White tee',
      'Blue jeans',
      'Black coat',
    ]);
    expect(card.pair!.detail).toBe('4 days together');
  });

  it('stops a past year at its December 31: later wears change nothing', async () => {
    const { html } = await page('?year=2025');
    expect(html).toContain('data-to="2025-12-31"');
    expect(html).toContain('Your 2025');
    expect(section(html, 'recap-summary')).toMatch(
      /data-stat="wears"[^]*?>10</,
    );
    // $20 over 2025's ten wears, not over all eighteen.
    expect(section(html, 'recap-best-value')).toContain(
      '$2.00 a wear · $20.00 over 10 days',
    );
    // Nothing was added in 2025 that is not the coat (acquired Nov 1).
    expect(idsIn(html, 'recap-additions')).toEqual([g.coat]);
    // › goes to the current year's bare address; no year before 2025 wore anything.
    expect(html).toContain(
      'href="/wardrobe/recap" class="btn btn-ghost btn-sm" rel="next"',
    );
    expect(html).not.toContain('rel="prev"');
  });

  it('shows a year below the threshold as its empty state, without the image', async () => {
    const { html } = await page('?year=2024');
    expect(html).toContain('id="recap-empty"');
    expect(html).toContain('Nothing was marked worn in 2024.');
    expect(html).toContain('id="recap-calendar"');
    expect(html).not.toContain('id="recap-export"');
    expect(html).not.toContain('id="recap-summary"');

    await wear(g.undated, ['2023-06-01', '2023-06-02']);
    const few = (await page('?year=2023')).html;
    expect(few).toContain(
      'Only 2 wears were marked in 2023. A recap needs 10.',
    );
  });

  // #1015: the year lookup counts by hand what the recap calls enough; they
  // must agree on what a wear is (distinct garment-days of owned garments).
  // That agreement is why readDefaultRecap's own `enough` check on the year
  // it found never fails: the page opens on the latest year passing both.
  // A user of its own, so the 2021 and 2022 wears touch no other case.
  it('picks a fallback year only when its recap is enough', async () => {
    const cookie = await t.register('fallback@example.com');
    const userId = await userIdOf(t, 'fallback@example.com');
    const tee = await newGarment(
      { name: 'Fallback tee', category: 'tops' },
      cookie,
    );
    const shirt = await newGarment(
      { name: 'Fallback shirt', category: 'tops' },
      cookie,
    );
    const scarf = await createWishlistItem(t, {
      name: 'Fallback scarf',
      cookie,
    });
    const days = (year: number, month: number, count: number) =>
      Array.from(
        { length: count },
        (_, i) => `${year}-${String(month).padStart(2, '0')}-0${i + 1}`,
      );

    // 2022: nine wears of owned garments plus a wishlist garment's: not enough.
    await wear(tee, days(2022, 1, 5), userId);
    await wear(shirt, days(2022, 2, 4), userId);
    await wear(scarf, days(2022, 3, 1), userId);
    expect(
      (await readRecap(t.db, userId, recapPeriod(2022, '2026-09-27'))).enough,
    ).toBe(false);
    expect(await latestRecapYearBefore(t.db, userId, 2023)).toBeNull();

    // 2021: exactly ten garment-days over two garments: enough.
    await wear(tee, days(2021, 1, 6), userId);
    await wear(shirt, days(2021, 2, 4), userId);
    const year = await latestRecapYearBefore(t.db, userId, 2023);
    expect(year).toBe(2021);
    expect(
      (await readRecap(t.db, userId, recapPeriod(year!, '2026-09-27'))).enough,
    ).toBe(true);

    // On January 1 the bare address skips 2022's near miss for 2021's recap.
    vi.setSystemTime(new Date('2027-01-01T17:00:00Z'));
    try {
      // September's session has run out by then (30 days).
      const { html } = await page('', await t.login('fallback@example.com'));
      expect(html).toContain('data-year="2021"');
      expect(html).not.toContain('id="recap-empty"');
    } finally {
      vi.setSystemTime(new Date(NOW));
    }
  });

  it('reads ?year= as navigation state: anything else is the current year', async () => {
    for (const year of ['2031', 'abc', '99', 'x'.repeat(3000)]) {
      const { html } = await page(`?year=${year}`);
      expect(html, year).toContain('data-year="2026"');
    }
  });

  // #169: the same three for a past year and an empty one; a grantee's
  // ?ownerId= is a 404 before any of them (#680).
  it('reads the owner row, then insights’ two statements, whatever the year', async () => {
    for (const query of ['', '?year=2025', '?year=2023', '?year=2019']) {
      const record = await recordQueries(() => page(query));
      expect(record.statements, query).toBe(3);
    }
  });

  // As insights: the share gives the grantee the owner's garments, never
  // the owner's wears, and naming the owner shows nobody's recap.
  it('is the signed-in user’s own: anyone else’s ?ownerId= is a 404', async () => {
    // Their own 2026: the jacket's ten wears, and the image of their recap.
    const { html } = await page('', viewerCookie);
    expect(idsIn(html, 'recap-most-worn')).toEqual([viewerJacket]);
    expect(section(html, 'recap-summary')).toMatch(
      /data-stat="wears"[^]*?>10</,
    );
    expect(html).toContain('id="recap-export"');
    expect(html).not.toContain('White tee');
    for (const [cookie, query] of [
      [viewerCookie, `?ownerId=${ownerId}`],
      [viewerCookie, `?ownerId=${ownerId}&year=2025`],
      [strangerCookie, `?ownerId=${ownerId}`],
      [strangerCookie, '?ownerId=abc'],
    ] as const) {
      const named = await recordQueries(async () => {
        const res = await t.inject({
          method: 'GET',
          url: `/wardrobe/recap${query}`,
          headers: { cookie },
        });
        expect(res.statusCode, query).toBe(404);
        expect(res.body, query).not.toContain('White tee');
        expect(res.body, query).not.toContain('Blue jeans');
      });
      expect(named.statements, query).toBe(1);
    }
  });

  it('is linked from insights', async () => {
    const insights = await t.inject({
      method: 'GET',
      url: '/wardrobe/insights',
    });
    expect(insights.body).toContain('href="/wardrobe/recap"');
  });
});
