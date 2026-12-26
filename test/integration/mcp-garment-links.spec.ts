import { existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { eq } from 'drizzle-orm';
import {
  agentRound,
  garment,
  garmentRepair,
  optionGroup,
  outfit,
  pendingPhoto,
  personalAccessToken,
  stylingSession,
} from '../../src/db/schema';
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
 * takes both as overrides of the import. Seven fetches between them: the
 * tools share one 10-a-minute budget, which a call waits out once when
 * at most 30 s of it remain (#1490): here the wait is recorded and passes
 * no time unless a spec moves the faked clock, so the retry finds a spent
 * window still spent.
 */
describe('MCP garment links: sourceUrl and photoUrl', () => {
  let t: TestApp;
  let sites: LinkSites;
  let token: string;
  let viewerToken: string;
  let photographed: number;

  type Answer = { garment: { id: number; sourceUrl: string | null } };

  /** Each link-import wait (AppOptions.linkImportWait), with the app's connections checked out meanwhile. */
  const waits: { ms: number; checkedOut: number }[] = [];
  /** Whether a wait moves the faked clock past the spent window. */
  let passTime = false;
  /** A spec's own wait in place of the recorded one: it holds the call until it settles. */
  let holdWait: ((signal: AbortSignal) => Promise<void>) | undefined;

  /** A product page of the stand-in shop, its photo the tee's. */
  const page = (slug: string) => {
    sites.serve(
      `/products/${slug}`,
      html(`<!doctype html><html><head><title>${slug}</title>
      <meta property="og:image" content="${sites.url('/img/tee.jpg')}">
      </head><body></body></html>`),
    );
    return sites.url(`/products/${slug}`);
  };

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
    t = await createTestApp(
      {},
      {
        outboundFetch: sites.outboundFetch,
        linkImportWait: (ms, signal) => {
          const pool = t.db.$client;
          waits.push({ ms, checkedOut: pool.totalCount - pool.idleCount });
          if (holdWait) return holdWait(signal);
          if (passTime) vi.setSystemTime(Date.now() + ms);
          return Promise.resolve();
        },
      },
    );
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

  // #1501: the repair goes in before the photo, so the refusal keeps it; the
  // retry answers that entry rather than logging (and costing) it twice.
  it('a refused photoUrl keeps the repair, and the retried call logs it once', async () => {
    const edit = {
      id: photographed,
      notes: 'Zip replaced at the tailor',
      repair: { kind: 'repair', note: 'New zip', cost: 15 },
    };
    const call = { ...edit, photoUrl: sites.url('/img/gone.jpg') };
    const repairs = () =>
      t.db.$count(garmentRepair, eq(garmentRepair.garmentId, photographed));
    const first = await callTool(t, token, 'update_garment', call);
    expect(first.isError).toBe(true);
    expect(first.value.error).toMatch(/^http-status: /);
    expect(await repairs()).toBe(1);

    const retried = await callTool(t, token, 'update_garment', call);
    expect(retried.isError).toBe(true);
    // And without the photo: still the one entry, answered as its repairId.
    const done = await tool<{ repairId: number }>(
      t,
      token,
      'update_garment',
      edit,
    );
    expect(await repairs()).toBe(1);
    const [logged] = await t.db
      .select({ id: garmentRepair.id, cost: garmentRepair.cost })
      .from(garmentRepair)
      .where(eq(garmentRepair.garmentId, photographed));
    expect(logged).toEqual({ id: done.repairId, cost: '15.00' });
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

  /**
   * #1442: suggest_garment's `options`, a round in one call, answered per
   * item. Its own account, so its ten fetches a minute are its own: the
   * mixed batch spends two, the round eight, the retry two more after the
   * clock moves past the window.
   */
  describe('suggest_garment with options', () => {
    let rounds: { token: string; cookie: string; session: number };
    type Answers = {
      options: {
        index: number;
        status: string;
        garmentId?: number;
        error?: string;
      }[];
      retryAfterSeconds?: number;
    };
    const need = async (name: string) =>
      (
        await tool<{ id: number }>(t, rounds.token, 'create_option_group', {
          sessionId: rounds.session,
          name,
        })
      ).id;
    const option = (groupId: number, url: string) => ({
      url,
      groupId,
      sessionId: rounds.session,
    });
    const picksOf = (groupId: number) =>
      t.db
        .select({ id: garment.id, sourceUrl: garment.sourceUrl })
        .from(garment)
        .where(eq(garment.suggestionGroupId, groupId))
        .orderBy(garment.id);

    beforeAll(async () => {
      const cookie = await t.register('rounds@example.com');
      const token = await createAccessToken(t, { cookie });
      rounds = { token, cookie, session: await startSession(t, token) };
    });

    it('answers each option: created, and refused for a set-aside product or an unknown need', async () => {
      const setAside = page('set-aside-coat');
      const own = await createWishlistItem(t, {
        name: 'Set-aside coat',
        category: 'outerwear',
        sourceUrl: setAside,
        cookie: rounds.cookie,
      });
      await asFixture(t.db, (tx) =>
        tx
          .update(garment)
          .set({ dismissedAt: new Date(), dismissedReason: 'style' })
          .where(eq(garment.id, own)),
      );
      const coats = await need('A wool coat');
      const [first, second] = [page('coat-1'), page('coat-2')];
      const answer = await tool<Answers>(t, rounds.token, 'suggest_garment', {
        options: [
          option(coats, first),
          option(coats, setAside),
          option(2_000_000_000, page('coat-3')),
          option(coats, second),
        ],
      });
      const picks = await picksOf(coats);
      expect(picks.map((pick) => pick.sourceUrl)).toEqual([first, second]);
      expect(answer).toEqual({
        options: [
          {
            index: 0,
            status: 'created',
            garmentId: picks[0].id,
            conflicts: [],
          },
          {
            index: 1,
            status: 'refused',
            error: expect.stringContaining(`garment ${own}`),
          },
          {
            index: 2,
            status: 'refused',
            error: text('refusal.notFound.need'),
          },
          {
            index: 3,
            status: 'created',
            garmentId: picks[1].id,
            conflicts: [],
          },
        ],
      });
    });

    it('refuses at the schema eleven options, or options beside one product, fetching nothing', async () => {
      const coats = await need('A rain coat');
      const fetched = sites.hits.length;
      const eleven = await callTool(t, rounds.token, 'suggest_garment', {
        options: Array.from({ length: 11 }, (_, n) =>
          option(coats, page(`rain-${n}`)),
        ),
      });
      expect(eleven.isError).toBe(true);
      expect(eleven.value.error).toMatch(/options/);
      const both = await callTool(t, rounds.token, 'suggest_garment', {
        ...option(coats, page('rain-both')),
        options: [option(coats, page('rain-other'))],
      });
      expect(both.isError).toBe(true);
      expect(both.value.error).toContain('not both');
      expect(sites.hits.length).toBe(fetched);
      expect(await picksOf(coats)).toEqual([]);
    });

    it('is not a read-only token’s', async () => {
      const readOnly = await createAccessToken(t, {
        cookie: rounds.cookie,
        scope: { readOnly: true, ownWardrobeOnly: false },
      });
      const coats = await need('A pea coat');
      const refused = await callTool(t, readOnly, 'suggest_garment', {
        options: [option(coats, page('pea-1'))],
      });
      expect(refused.isError).toBe(true);
      expect(refused.value.error).toContain('Tool suggest_garment not found');
      expect(await picksOf(coats)).toEqual([]);
    });

    it('leaves the rest rate_limited once the budget is spent past its one wait, and a retry completes the round without duplicates', async () => {
      // Two of the minute's ten went on the mixed batch: eight remain.
      const [boots, scarves] = [await need('Boots'), await need('A scarf')];
      waits.length = 0;
      const round = [
        ...['boot-1', 'boot-2', 'boot-3', 'boot-4', 'boot-5'].map((slug) =>
          option(boots, page(slug)),
        ),
        ...['scarf-1', 'scarf-2', 'scarf-3', 'scarf-4', 'scarf-5'].map((slug) =>
          option(scarves, page(slug)),
        ),
      ];
      const cut = await tool<Answers>(t, rounds.token, 'suggest_garment', {
        options: round,
      });
      expect(cut.options.map((answer) => answer.status)).toEqual([
        ...Array<string>(8).fill('created'),
        'rate_limited',
        'rate_limited',
      ]);
      expect(cut.options[9].error).toBe(text('refusal.rateLimit.linkImport'));
      expect(cut.retryAfterSeconds).toBeGreaterThan(0);
      expect(cut.retryAfterSeconds).toBeLessThanOrEqual(60);
      // The window has more than 30 s left: refused without a wait.
      expect(waits).toEqual([]);

      vi.useFakeTimers({ toFake: ['Date'] });
      let retried: Answers;
      const fetched = sites.hits.length;
      try {
        vi.setSystemTime(Date.now() + cut.retryAfterSeconds! * 1000);
        retried = await tool<Answers>(t, rounds.token, 'suggest_garment', {
          options: round,
        });
      } finally {
        vi.useRealTimers();
      }
      const picks = [...(await picksOf(boots)), ...(await picksOf(scarves))];
      expect(picks.map((pick) => pick.sourceUrl)).toEqual(
        round.map((one) => one.url),
      );
      expect(retried.options).toEqual(
        picks.map((pick, index) => ({
          index,
          status: index < 8 ? 'existing' : 'created',
          garmentId: pick.id,
          conflicts: [],
        })),
      );
      expect(retried.retryAfterSeconds).toBeUndefined();
      // Only the two new products were fetched (each page and its photo).
      expect(sites.hits.slice(fetched).sort()).toEqual([
        '/img/tee.jpg',
        '/img/tee.jpg',
        '/products/scarf-4',
        '/products/scarf-5',
      ]);
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('refuses an image link without a sourceUrl, saving nothing; with one, a replay answers existing', async () => {
      // A fresh link-import window: the round above spent the last one.
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(Date.now() + 61_000);
      const shots = await need('A tee shot');
      const image = sites.url('/img/tee.jpg');
      const product = page('tee-product');
      const pending = await t.db.$count(pendingPhoto);

      const refused = await tool<Answers>(t, rounds.token, 'suggest_garment', {
        options: [{ ...option(shots, image), name: 'Tee', category: 'tops' }],
      });
      expect(refused.options).toEqual([
        {
          index: 0,
          status: 'refused',
          error: text('linkImport.IMAGE_NEEDS_SOURCE_URL'),
        },
      ]);
      expect(await picksOf(shots)).toEqual([]);
      expect(await t.db.$count(pendingPhoto)).toBe(pending);

      const single = await callTool(t, rounds.token, 'suggest_garment', {
        ...option(shots, image),
        name: 'Tee',
        category: 'tops',
      });
      expect(single).toMatchObject({
        isError: true,
        value: { error: text('linkImport.IMAGE_NEEDS_SOURCE_URL') },
      });
      expect(await t.db.$count(pendingPhoto)).toBe(pending);

      const given = [
        {
          ...option(shots, image),
          name: 'Tee',
          category: 'tops',
          sourceUrl: product,
        },
      ];
      const created = await tool<Answers>(t, rounds.token, 'suggest_garment', {
        options: given,
      });
      const [pick] = await picksOf(shots);
      expect(pick.sourceUrl).toBe(product);
      expect(created.options).toEqual([
        { index: 0, status: 'created', garmentId: pick.id, conflicts: [] },
      ]);
      const replay = await tool<Answers>(t, rounds.token, 'suggest_garment', {
        options: given,
      });
      expect(replay.options).toEqual([
        { index: 0, status: 'existing', garmentId: pick.id, conflicts: [] },
      ]);
      expect(await picksOf(shots)).toHaveLength(1);
    });
  });

  /**
   * #1490: a one-off shopping ask without ceremony. suggest_garment opens
   * the session and the need by name, the later writes file into the only
   * open session, and finish_round ends the feedback the round was served.
   */
  describe('a shopping round without ceremony', () => {
    afterEach(() => {
      passTime = false;
      holdWait = undefined;
      vi.useRealTimers();
    });

    /** A new shopper's token with the minute's ten link imports spent, under `sessionTitle`. */
    const spentShopper = async (email: string, sessionTitle: string) => {
      const cookie = await t.register(email);
      const token = await createAccessToken(t, { cookie });
      const spent = await tool<{ options: { status: string }[] }>(
        t,
        token,
        'suggest_garment',
        {
          options: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((n) => ({
            url: page(`${sessionTitle.toLowerCase()}-spend-${n}`),
            needName: n <= 5 ? 'A first need' : 'A second need',
            sessionTitle,
          })),
        },
      );
      expect(spent.options.map((answer) => answer.status)).toEqual(
        Array<string>(10).fill('created'),
      );
      return token;
    };

    /** A wait the spec ends: `entered` settles once the call is in it. */
    const heldWait = (end: (signal: AbortSignal) => Promise<void>) => {
      let enter!: () => void;
      const entered = new Promise<void>((resolve) => (enter = resolve));
      holdWait = (signal) => {
        enter();
        return end(signal);
      };
      return entered;
    };

    it('is seven calls: the context, three products (the first opening the session and the need), goes_with_closet, an outfit, finish_round without a session or cursor', async () => {
      const cookie = await t.register('shopper@example.com');
      const token = await createAccessToken(t, { cookie });
      const ownerId = await userIdOf(t, 'shopper@example.com');
      const tee = await createGarment(t, {
        name: 'White tee',
        category: 'tops',
        cookie,
      });
      const trousers = await createGarment(t, {
        name: 'Grey trousers',
        category: 'bottoms',
        cookie,
      });
      let calls = 0;
      const call = <T>(name: string, args: Record<string, unknown> = {}) => {
        calls += 1;
        return tool<T>(t, token, name, args);
      };
      type Suggested = { id: number; groupId: number; sessionId: number };
      const jacket = (slug: string) => ({
        url: page(slug),
        name: 'Rain jacket',
        category: 'outerwear',
      });

      const context = await call<{ feedback: { until: string } }>(
        'get_styling_context',
      );
      const first = await call<Suggested>('suggest_garment', {
        ...jacket('rain-jacket-1'),
        needName: 'A rain jacket',
        budget: 250,
        needNote: 'Over the grey trousers',
        sessionTitle: 'Rain jacket',
        sessionBrief: 'One rain jacket',
        rank: 1,
      });
      // The open need by name (any case) and the only open session.
      const second = await call<Suggested>('suggest_garment', {
        ...jacket('rain-jacket-2'),
        needName: 'a RAIN jacket',
        rank: 2,
      });
      const third = await call<Suggested>('suggest_garment', {
        ...jacket('rain-jacket-3'),
        groupId: first.groupId,
        rank: 3,
      });
      await call('goes_with_closet', { garmentId: first.id });
      const proposed = await call<{ id: number }>('suggest_outfit', {
        garmentIds: [first.id, tee, trousers],
        note: 'For a wet commute',
      });
      const finished = await call<{
        round: { pieces: number; outfits: number } | null;
        feedbackRead: boolean;
      }>('finish_round', { summary: 'A rain jacket' });
      expect(calls).toBe(7);
      // What fell to a default or was reused is named in the answer.
      const used = { id: first.sessionId, title: 'Rain jacket' };
      expect(first).not.toHaveProperty('defaultedSession');
      expect(first).not.toHaveProperty('needReused');
      expect(second).toMatchObject({
        defaultedSession: used,
        needReused: {
          id: first.groupId,
          budget: '250.00',
          note: 'Over the grey trousers',
        },
      });
      expect(third).toMatchObject({ defaultedSession: used });
      expect(third).not.toHaveProperty('needReused');
      expect(proposed).toMatchObject({ defaultedSession: used });
      expect(finished).toMatchObject({ defaultedSession: used });

      const sessions = await t.db
        .select({
          id: stylingSession.id,
          title: stylingSession.title,
          brief: stylingSession.brief,
        })
        .from(stylingSession)
        .where(eq(stylingSession.ownerId, ownerId));
      expect(sessions).toEqual([
        { id: first.sessionId, title: 'Rain jacket', brief: 'One rain jacket' },
      ]);
      expect(
        await t.db
          .select({
            id: optionGroup.id,
            name: optionGroup.name,
            budget: optionGroup.budget,
            sessionId: optionGroup.sessionId,
          })
          .from(optionGroup)
          .where(eq(optionGroup.ownerId, ownerId)),
      ).toEqual([
        {
          id: first.groupId,
          name: 'A rain jacket',
          budget: '250.00',
          sessionId: first.sessionId,
        },
      ]);
      expect([second, third]).toEqual([
        expect.objectContaining({
          groupId: first.groupId,
          sessionId: first.sessionId,
        }),
        expect.objectContaining({
          groupId: first.groupId,
          sessionId: first.sessionId,
        }),
      ]);
      expect(
        (
          await t.db
            .select({ id: garment.id })
            .from(garment)
            .where(eq(garment.suggestionGroupId, first.groupId))
            .orderBy(garment.id)
        ).map((pick) => pick.id),
      ).toEqual([first.id, second.id, third.id]);
      const [proposal] = await t.db
        .select({ sessionId: outfit.sessionId })
        .from(outfit)
        .where(eq(outfit.id, proposed.id));
      expect(proposal.sessionId).toBe(first.sessionId);
      expect(finished).toMatchObject({
        round: { pieces: 3, outfits: 1 },
        feedbackRead: true,
      });
      expect(
        await t.db
          .select({ sessionId: agentRound.sessionId })
          .from(agentRound)
          .where(eq(agentRound.ownerId, ownerId)),
      ).toEqual([{ sessionId: first.sessionId }]);
      // The cursor moved to the `until` the context served.
      const [cursor] = await t.db
        .select({ at: personalAccessToken.feedbackReadAt })
        .from(personalAccessToken)
        .where(eq(personalAccessToken.userId, ownerId));
      expect(cursor.at!.toISOString()).toBe(
        new Date(context.feedback.until).toISOString(),
      );
    });

    it('waits out a spent link-import minute inside the call, holding no connection, and goes ahead', async () => {
      const cookie = await t.register('waiter@example.com');
      const token = await createAccessToken(t, { cookie });
      const product = (slug: string, needName: string) => ({
        url: page(slug),
        needName,
        sessionTitle: 'Accessories',
      });
      vi.useFakeTimers({ toFake: ['Date'] });
      passTime = true;
      waits.length = 0;
      const spent = await tool<{ options: { status: string }[] }>(
        t,
        token,
        'suggest_garment',
        {
          options: [
            ...[1, 2, 3, 4, 5].map((n) => product(`belt-${n}`, 'A belt')),
            ...[1, 2, 3, 4, 5].map((n) => product(`cap-${n}`, 'A cap')),
          ],
        },
      );
      expect(spent.options.map((answer) => answer.status)).toEqual(
        Array<string>(10).fill('created'),
      );
      expect(waits).toEqual([]);

      // More than 30 s left: answered at once (a proxy would cut the wait).
      const early = await callTool(t, token, 'suggest_garment', {
        ...product('scarf-0', 'A scarf'),
      });
      expect(early).toEqual({
        isError: true,
        value: { error: text('refusal.rateLimit.linkImport') },
      });
      expect(waits).toEqual([]);

      vi.setSystemTime(Date.now() + 31_000);
      const waited = await tool<{ id: number }>(t, token, 'suggest_garment', {
        ...product('scarf-1', 'A scarf'),
      });
      expect(waits).toEqual([
        { ms: expect.any(Number) as number, checkedOut: 0 },
      ]);
      expect(waits[0].ms).toBeGreaterThan(0);
      expect(waits[0].ms).toBeLessThanOrEqual(30_000);
      expect(await garmentRow(t, waited.id)).toMatchObject({
        sourceUrl: sites.url('/products/scarf-1'),
      });
    });

    it('lets one call of a user wait at a time: another answers rate_limited at once', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      const token = await spentShopper('queued@example.com', 'Hats');
      vi.setSystemTime(Date.now() + 31_000);
      waits.length = 0;
      let release!: () => void;
      const released = new Promise<void>((resolve) => (release = resolve));
      const entered = heldWait(() => released);
      const product = (slug: string) => ({
        url: page(slug),
        needName: 'A hat',
        sessionTitle: 'Hats',
      });

      const waiting = callTool(t, token, 'suggest_garment', product('hat-1'));
      await entered;
      const queued = await callTool(
        t,
        token,
        'suggest_garment',
        product('hat-2'),
      );
      expect(queued).toEqual({
        isError: true,
        value: { error: text('refusal.rateLimit.linkImport') },
      });
      expect(waits).toHaveLength(1);

      vi.setSystemTime(Date.now() + 30_000);
      release();
      const waited = await waiting;
      expect(waited.isError, JSON.stringify(waited.value)).toBe(false);
    });

    it('abandons a wait whose client disconnects: nothing is fetched or written after it', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      const token = await spentShopper('gone@example.com', 'Gloves');
      const { id: sessionId } = await tool<{ id: number }>(
        t,
        token,
        'start_session',
        { title: 'Gloves' },
      );
      const { id: groupId } = await tool<{ id: number }>(
        t,
        token,
        'create_option_group',
        { name: 'A mitten', sessionId },
      );
      vi.setSystemTime(Date.now() + 31_000);
      // The wait ends only when the client goes.
      const entered = heldWait(
        (signal) =>
          new Promise<void>((resolve) =>
            signal.addEventListener('abort', () => resolve(), { once: true }),
          ),
      );
      const address = await t.app.listen({ host: '127.0.0.1', port: 0 });
      const url = page('mitten-1');
      const fetched = sites.hits.length;
      const client = new AbortController();
      const call = fetch(`${address}/mcp`, {
        method: 'POST',
        signal: client.signal,
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'suggest_garment',
            arguments: { url, groupId, sessionId },
          },
        }),
      });
      await entered;
      client.abort();
      await expect(call).rejects.toThrow();

      await vi.waitFor(() =>
        expect(t.logs.messages('info', 'Mcp')).toContainEqual(
          expect.stringMatching(
            /^MCP suggest_garment by user \d+ \(token \d+\): refused 499 \(client disconnected during the link-import wait\)/,
          ),
        ),
      );
      expect(sites.hits.slice(fetched)).toEqual([]);
      expect(
        await t.db
          .select({ id: garment.id })
          .from(garment)
          .where(eq(garment.suggestionGroupId, groupId)),
      ).toEqual([]);
    });
  });
});
