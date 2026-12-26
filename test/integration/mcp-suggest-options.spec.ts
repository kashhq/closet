import { eq, sql } from 'drizzle-orm';
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import {
  file,
  garment,
  optionGroup,
  pendingPhoto,
  stylingSession,
} from '../../src/db/schema';
import { MAX_PENDING_PER_USER } from '../../src/web/files/pending-photos';
import { t as text } from '../../src/web/i18n';
import { OPTIONS_FETCHED_AT_ONCE } from '../../src/web/mcp/tools/suggestions';
import { MAX_OPTIONS_PER_GROUP } from '../../src/wardrobe/suggestions';
import { createTestApp, type TestApp, userIdOf } from './harness';
import {
  html,
  jpeg,
  type LinkSites,
  productShot,
  startLinkSites,
} from './link-sites';
import { callTool, createAccessToken, tool } from './mcp';

/**
 * #1524: suggest_garment's `options` overlap their fetches, and answer and
 * write as if each option ran after the one before it. Every spec has its
 * own account, so its ten link imports a minute are its own.
 */
describe('suggest_garment with options fetched together', () => {
  let t: TestApp;
  let sites: LinkSites;
  /** A spec's own link-import wait; by default none is expected. */
  let wait: ((signal: AbortSignal) => Promise<void>) | undefined;

  interface Answers {
    options: {
      index: number;
      status: string;
      garmentId?: number;
      error?: string;
      needReused?: { id: number };
    }[];
    retryAfterSeconds?: number;
  }

  beforeAll(async () => {
    sites = await startLinkSites();
    sites.serve('/img/tee.jpg', jpeg(await productShot('#223355')));
    t = await createTestApp(
      {},
      {
        outboundFetch: sites.outboundFetch,
        linkImportWait: (_ms, signal) =>
          wait?.(signal) ?? Promise.reject(new Error('unexpected wait')),
      },
    );
  });

  afterAll(async () => {
    await t?.cleanup();
    await sites?.close();
  });

  afterEach(() => {
    wait = undefined;
    vi.useRealTimers();
  });

  /** A product page of the stand-in shop, `meanwhile` run before it answers. */
  const page = (slug: string, meanwhile?: () => Promise<void>) => {
    sites.serve(`/products/${slug}`, {
      ...html(`<!doctype html><html><head><title>${slug}</title>
      <meta property="og:image" content="${sites.url('/img/tee.jpg')}">
      </head><body></body></html>`),
      meanwhile,
    });
    return sites.url(`/products/${slug}`);
  };
  const missing = (slug: string) => sites.url(`/missing/${slug}`);

  let accounts = 0;
  const agent = async () => {
    const email = `options-${++accounts}@example.com`;
    const cookie = await t.register(email);
    const token = await createAccessToken(t, { cookie });
    const userId = await userIdOf(t, email);
    return {
      token,
      userId,
      suggest: (options: object[]) =>
        tool<Answers>(t, token, 'suggest_garment', { options }),
      picks: () =>
        t.db
          .select({ id: garment.id, sourceUrl: garment.sourceUrl })
          .from(garment)
          .where(eq(garment.ownerId, userId))
          .orderBy(garment.id),
      pending: () => t.db.$count(pendingPhoto, eq(pendingPhoto.userId, userId)),
    };
  };
  const named = (url: string, needName = 'A coat') => ({
    url,
    needName,
    sessionTitle: 'Autumn',
    category: 'outerwear',
  });
  const statuses = ({ options }: Answers) => options.map((one) => one.status);

  it(`fetches ${OPTIONS_FETCHED_AT_ONCE} at once and no more, and saves in index order though the first shop answers last`, async () => {
    const { suggest, picks } = await agent();
    let open = 0;
    let peak = 0;
    const together = Promise.withResolvers<void>();
    const others = Promise.withResolvers<void>();
    const urls = Array.from({ length: 10 }, (_, n) =>
      page(`order-${n}`, async () => {
        peak = Math.max(peak, ++open);
        // Nobody is answered until as many as may are asking: a call that
        // fetched one after another would never get here.
        if (open === OPTIONS_FETCHED_AT_ONCE) together.resolve();
        await together.promise;
        if (n === 0) await others.promise;
        if (n === OPTIONS_FETCHED_AT_ONCE - 1) others.resolve();
        open -= 1;
      }),
    );
    const answer = await suggest(
      urls.map((url, n) => named(url, n < 5 ? 'A coat' : 'A hat')),
    );
    expect(peak).toBe(OPTIONS_FETCHED_AT_ONCE);
    const saved = await picks();
    expect(saved.map((pick) => pick.sourceUrl)).toEqual(urls);
    expect(
      answer.options.map(({ index, status, garmentId }) => ({
        index,
        status,
        garmentId,
      })),
    ).toEqual(
      saved.map(({ id }, index) => ({
        index,
        status: 'created',
        garmentId: id,
      })),
    );
  });

  it('opens one session and one need for the options that name the same new ones', async () => {
    const { suggest, userId } = await agent();
    const answer = await suggest([
      named(page('same-1')),
      named(page('same-2'), 'a COAT'),
    ]);
    expect(statuses(answer)).toEqual(['created', 'created']);
    const needs = await t.db
      .select({ id: optionGroup.id })
      .from(optionGroup)
      .where(eq(optionGroup.ownerId, userId));
    expect(needs).toHaveLength(1);
    expect(answer.options[0].needReused).toBeUndefined();
    expect(answer.options[1].needReused?.id).toBe(needs[0].id);
    expect(
      await t.db.$count(stylingSession, eq(stylingSession.ownerId, userId)),
    ).toBe(1);
  });

  it('refuses the option past a need’s room unfetched, unless one before it gave its place back', async () => {
    const { suggest } = await agent();
    const over = Array.from({ length: MAX_OPTIONS_PER_GROUP + 1 }, (_, n) =>
      page(`over-${n}`),
    );
    const fetched = sites.hits.length;
    const full = await suggest(over.map((url) => named(url)));
    expect(statuses(full)).toEqual([
      ...Array<string>(MAX_OPTIONS_PER_GROUP).fill('created'),
      'refused',
    ]);
    expect(full.options.at(-1)!.error).toBe(
      text('refusal.need.full', { max: MAX_OPTIONS_PER_GROUP }),
    );
    expect(sites.hits.slice(fetched)).not.toContain(
      `/products/over-${MAX_OPTIONS_PER_GROUP}`,
    );

    // Full is told before suggested already, though the fifth is on its way.
    const { suggest: filling } = await agent();
    const hat = page('over-hat');
    const last = await filling([
      named(hat, 'A hat'),
      ...over.slice(1).map((url) => named(url)),
      named(hat),
    ]);
    expect(last.options.at(-1)!.error).toBe(
      text('refusal.need.full', { max: MAX_OPTIONS_PER_GROUP }),
    );

    const { suggest: again } = await agent();
    const given = await again(
      [missing('over'), ...over.slice(1)].map((url) => named(url)),
    );
    expect(statuses(given)).toEqual([
      'refused',
      ...Array<string>(MAX_OPTIONS_PER_GROUP).fill('created'),
    ]);
  });

  it('answers a product named twice `existing`, fetched once, and tries it again when the first was refused', async () => {
    const { suggest, picks } = await agent();
    const url = page('twice');
    const fetched = sites.hits.length;
    const answer = await suggest([
      named(url),
      named(`${url}?utm_source=x`),
      named(url, 'A hat'),
    ]);
    const [pick, ...more] = await picks();
    expect(more).toEqual([]);
    expect(answer.options).toMatchObject([
      { status: 'created', garmentId: pick.id },
      { status: 'existing', garmentId: pick.id },
      {
        status: 'refused',
        error: text('refusal.need.productSuggested', { id: pick.id }),
      },
    ]);
    expect(
      sites.hits.slice(fetched).filter((path) => path.includes('twice')),
    ).toHaveLength(1);

    // The shop answers the second time only.
    const flaky = missing('flaky');
    sites.serve('/missing/flaky', {
      status: 404,
      type: 'text/plain',
      body: '',
      meanwhile: () => {
        sites.serve('/missing/flaky', html('<title>Flaky</title>'));
        return Promise.resolve();
      },
    });
    const retried = await suggest([
      { ...named(flaky), name: 'Flaky' },
      { ...named(flaky), name: 'Flaky' },
    ]);
    expect(statuses(retried)).toEqual(['refused', 'created']);
  });

  it('never evicts a photo pending elsewhere while a full call runs', async () => {
    const { suggest, userId, pending } = await agent();
    const others = Array.from(
      { length: MAX_PENDING_PER_USER - 1 },
      (_, n) => `elsewhere-${userId}-${n}`,
    );
    await t.db.insert(pendingPhoto).values(
      others.map((fileName) => ({
        fileName,
        userId,
        createdAt: new Date(Date.now() - 60_000),
      })),
    );
    const answer = await suggest(
      Array.from({ length: 10 }, (_, n) =>
        named(page(`evict-${n}`), n < 5 ? 'A coat' : 'A hat'),
      ),
    );
    expect(statuses(answer)).toEqual(Array<string>(10).fill('created'));
    expect(await pending()).toBe(others.length);
  });

  it('an unexpected error ends the call: the options before it stay, the fetched ones after it leave nothing', async () => {
    const { suggest, token, picks, pending } = await agent();
    const broken = page('broken-1');
    const options = [page('broken-0'), broken, page('broken-2')].map((url) =>
      named(url),
    );
    await t.db.execute(sql`
      create function refuse_broken() returns trigger language plpgsql as $$
      begin raise exception 'broken on purpose'; end $$`);
    await t.db.execute(
      sql.raw(`create trigger refuse_broken before insert on garment for each row
        when (new.source_url = '${broken}') execute function refuse_broken()`),
    );
    const files = await t.db.$count(file);
    try {
      const failed = await callTool(t, token, 'suggest_garment', { options });
      expect(failed.isError).toBe(true);
    } finally {
      await t.db.execute(sql`drop function refuse_broken cascade`);
    }
    expect((await picks()).map((pick) => pick.sourceUrl)).toEqual([
      options[0].url,
    ]);
    expect(await pending()).toBe(0);
    expect(await t.db.$count(file)).toBe(files + 1);
    expect(sites.hits).toContain('/products/broken-2');

    expect(statuses(await suggest(options))).toEqual([
      'existing',
      'created',
      'created',
    ]);
  });

  it('a client gone while the budget is waited for: the options already begun are saved, no more are placed', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { suggest, token, userId, picks, pending } = await agent();
    const spent = await suggest(
      Array.from({ length: 9 }, (_, n) =>
        named(missing(`gone-${n}`), n < 5 ? 'A coat' : 'A hat'),
      ),
    );
    expect(statuses(spent)).toEqual(Array<string>(9).fill('refused'));
    vi.setSystemTime(Date.now() + 31_000);

    const entered = Promise.withResolvers<void>();
    wait = (signal) => {
      entered.resolve();
      return new Promise((resolve) =>
        signal.addEventListener('abort', () => resolve(), { once: true }),
      );
    };
    const shop = Promise.withResolvers<void>();
    const begun = page('gone-begun', () => shop.promise);
    const address = await t.app.listen({ host: '127.0.0.1', port: 0 });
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
          arguments: {
            options: [
              named(begun),
              named(page('gone-waiting')),
              named(page('gone-untried'), 'A scarf'),
            ],
          },
        },
      }),
    });
    await entered.promise;
    client.abort();
    await expect(call).rejects.toThrow();
    shop.resolve();
    await vi.waitFor(() =>
      expect(t.logs.messages('info', 'Mcp')).toContainEqual(
        expect.stringMatching(
          new RegExp(`^MCP suggest_garment by user ${userId} .*refused 499`),
        ),
      ),
    );
    expect((await picks()).map((pick) => pick.sourceUrl)).toEqual([begun]);
    expect(await pending()).toBe(0);
    expect(
      await t.db.$count(
        optionGroup,
        sql`${optionGroup.ownerId} = ${userId} and ${optionGroup.name} = 'A scarf'`,
      ),
    ).toBe(0);
  });
});
