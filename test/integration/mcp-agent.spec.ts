import { and, eq, isNotNull, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  garment,
  optionGroup,
  outfit,
  outfitCalendar,
  outfitSlot,
  personalAccessToken,
  weekTemplate,
} from '../../src/db/schema';
import { MAX_OPTIONS_PER_GROUP } from '../../src/wardrobe/suggestions';
import { pickIdea } from '../../src/web/outfits/pick';
import { BY_PERSON } from '../../src/web/write-origin';
import { avoidPair } from '../../src/web/gallery/queries';
import { setGarmentStatus } from '../../src/web/wardrobe/status';
import {
  markSuggestion,
  suggestionRoom,
} from '../../src/web/wishlist/decisions';
import { FEEDBACK_MARGIN_MS } from '../../src/web/wishlist/feedback';
import {
  STUB_WEATHER_NOW,
  startWeatherStub,
  type WeatherStub,
} from '../support/weather-stub';
import { createGarment, createWishlistItem, garmentRow } from './garments';
import { createTestApp, type TestApp, userIdOf, asFixture } from './harness';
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
 * The agent's MCP tools (#337, docs/plans/2026-10-05-muse-suggestions.md
 * section 5), driven as a client: a need (create_option_group), its
 * options from product links (suggest_garment), an outfit
 * (suggest_outfit), what stands where (list_suggestions), the closet's
 * coverage, and the owner's decisions coming back (get_suggestion_feedback)
 * with the never-again rules: a dismissed product's link, a need set
 * aside and an outfit declined are refused. The plans' tools are gone.
 * Rows are asserted through t.db.
 */

interface Feedback {
  since: string | null;
  until: string;
  needs: {
    needId: number;
    decision: string;
    garment: { id: number } | null;
    reason: string | null;
    ownerNote: string | null;
  }[];
  picksSetAside: {
    garmentId: number;
    needId: number | null;
    reason: string | null;
    note: string | null;
    sourceUrl: string | null;
  }[];
  purchases: {
    garmentId: number;
    pricePaid: string | null;
    different: boolean;
    needId: number | null;
    at: string | null;
  }[];
  outfits: {
    outfitId: number;
    reaction: string;
    reason: string | null;
    at: string | null;
  }[];
  wears: { garmentId: number; wears: number; status: string }[];
}

describe('MCP: the agent’s tools', () => {
  let t: TestApp;
  let sites: LinkSites;
  let token: string;
  let tokenId: number;
  let strangerToken: string;
  let tee: number;
  let jeans: number;
  let shoes: number;
  let products = 0;
  /** The owner's and the stranger's styling sessions, which every write names (#1359). */
  let session: number;
  let strangerSession: number;

  const post = (url: string, payload: Record<string, unknown> = {}) =>
    t.inject({ method: 'POST', url, payload });

  /** A product page of its own, its link (a JSON-LD product with a photo and a price). */
  async function product(name: string, price = '120.00'): Promise<string> {
    const slug = `p${++products}`;
    sites.serve(`/img/${slug}.jpg`, jpeg(await productShot('#334455')));
    sites.serve(
      `/products/${slug}`,
      html(`<!doctype html><html><head><title>${name}</title>
      <script type="application/ld+json">${JSON.stringify({
        '@type': 'Product',
        name,
        brand: { '@type': 'Brand', name: 'Studio' },
        image: [sites.url(`/img/${slug}.jpg`)],
        offers: { price, priceCurrency: 'USD' },
      })}</script></head><body></body></html>`),
    );
    return sites.url(`/products/${slug}`);
  }

  const need = async (name: string, extra: Record<string, unknown> = {}) =>
    (
      await tool<{ id: number }>(t, token, 'create_option_group', {
        sessionId: session,
        name,
        ...extra,
      })
    ).id;

  async function suggest(
    groupId: number,
    url: string,
    extra: Record<string, unknown> = {},
  ) {
    return tool<{ id: number; listedPrice: string | null }>(
      t,
      token,
      'suggest_garment',
      {
        url,
        groupId,
        sessionId: session,
        ...extra,
      },
    );
  }

  const feedback = (args: Record<string, unknown> = {}) =>
    tool<Feedback>(t, token, 'get_suggestion_feedback', args);

  /**
   * The cursor moved to this instant, past the overlap a call leaves
   * (OWNER_LOCK_TIMEOUT_MS): the next call tells only what follows.
   */
  const caughtUp = () =>
    t.db
      .update(personalAccessToken)
      .set({ feedbackReadAt: sql`now()` })
      .where(eq(personalAccessToken.id, tokenId));

  const garmentCount = async () =>
    (await t.db.select({ id: garment.id }).from(garment)).length;

  beforeAll(async () => {
    sites = await startLinkSites();
    t = await createTestApp({}, { outboundFetch: sites.outboundFetch });
    token = await createAccessToken(t, { name: 'Stylist' });
    const [row] = await t.db
      .select({ id: personalAccessToken.id })
      .from(personalAccessToken)
      .where(eq(personalAccessToken.userId, t.owner.id));
    tokenId = row.id;
    const stranger = await t.register('stranger@example.com');
    strangerToken = await createAccessToken(t, { cookie: stranger });
    session = await startSession(t, token);
    strangerSession = await startSession(t, strangerToken);
    tee = await createGarment(t, { name: 'White tee', category: 'tops' });
    jeans = await createGarment(t, { name: 'Raw jeans', category: 'bottoms' });
    shoes = await createGarment(t, {
      name: 'Canvas shoes',
      category: 'footwear',
    });
  });

  afterAll(async () => {
    await t?.cleanup();
    await sites?.close();
  });

  describe('create_option_group', () => {
    it('opens a need with the agent’s token, its budget and note', async () => {
      const id = await need('  A navy blazer ', {
        budget: 300,
        note: 'Pairs with the raw jeans',
      });
      const [row] = await t.db
        .select()
        .from(optionGroup)
        .where(eq(optionGroup.id, id));
      expect(row).toMatchObject({
        ownerId: t.owner.id,
        name: 'A navy blazer',
        budget: '300.00',
        note: 'Pairs with the raw jeans',
        status: 'open',
        suggestedByTokenId: tokenId,
      });
    });

    it('refuses the name of a need still open, naming it, and of one set aside, with its reason', async () => {
      const id = await need('Chelsea boots');
      const again = await callTool(t, token, 'create_option_group', {
        sessionId: session,
        name: 'chelsea BOOTS',
      });
      expect(again.isError).toBe(true);
      expect(again.value.error).toContain(`id ${id}`);

      expect(
        (
          await post(`/wardrobe/wishlist/needs/${id}/dismiss`, {
            reason: 'not_now',
          })
        ).statusCode,
      ).toBe(303);
      const declined = await callTool(t, token, 'create_option_group', {
        sessionId: session,
        name: 'Chelsea boots',
      });
      expect(declined.isError).toBe(true);
      expect(declined.value.error).toContain('not_now');
      const rows = await t.db
        .select({ id: optionGroup.id })
        .from(optionGroup)
        .where(eq(optionGroup.ownerId, t.owner.id));
      expect(rows.filter((r) => r.id > id)).toEqual([]);
    });
  });

  describe('create_option_group, a need chosen', () => {
    it('refuses the name of a need the owner chose an option for until it is bought', async () => {
      const groupId = await need('A cashmere scarf');
      const scarf = await createWishlistItem(t, {
        name: 'Cashmere scarf',
        category: 'accessories',
      });
      await markSuggestion(t.db, t.owner.id, scarf, {
        tokenId,
        groupId,
        note: null,
        rank: null,
      });
      expect((await post(`/wardrobe/${scarf}/choose`)).statusCode).toBe(303);
      const chosen = await callTool(t, token, 'create_option_group', {
        sessionId: session,
        name: 'a cashmere scarf ',
      });
      expect(chosen.isError).toBe(true);
      expect(chosen.value.error).toContain(
        `chose an option for that need (id ${groupId})`,
      );

      expect(
        (
          await post(`/wardrobe/${scarf}/bought`, {
            acquiredOn: t.today(),
            pricePaid: '90',
          })
        ).statusCode,
      ).toBe(303);
      // Settled by a purchase: history, and the need may come round again.
      expect(await need('A cashmere scarf')).toBeGreaterThan(groupId);
    });
  });

  describe('suggest_garment', () => {
    it('imports the product onto the wishlist as an option of the need, with its note, rank, price and size', async () => {
      const groupId = await need('A wool overcoat', { budget: 400 });
      const url = await product('Wool Overcoat', '380.00');
      const saved = await suggest(groupId, url, {
        note: 'Heavy wool, fits over a blazer',
        rank: 1,
        listedPrice: 349,
        size: 'M',
        // The full details (#1441), in their fields rather than the note.
        materials: ['wool'],
        warmth: 5,
        retailer: 'Overcoat Co',
        styleCode: 'OC-349',
        rating: 4.7,
        reviewCount: 680,
      });
      const row = await garmentRow(t, saved.id);
      expect(row).toMatchObject({
        ownerId: t.owner.id,
        status: 'wishlist',
        name: 'Wool Overcoat',
        addedByTokenId: tokenId,
        suggestionGroupId: groupId,
        suggestionNote: 'Heavy wool, fits over a blazer',
        suggestionRank: 1,
        listedPrice: '349.00',
        currency: 'USD',
        materials: ['wool'],
        warmth: 5,
        retailer: 'Overcoat Co',
        styleCode: 'OC-349',
        rating: '4.70',
        reviewCount: 680,
        size: 'Medium', // the form's own normalizing
        sourceUrl: url,
      });
      expect(row?.suggestedAt).not.toBeNull();
    });

    it('refuses before the fetch: an unknown or another’s need, a need decided, one full', async () => {
      const url = await product('Never fetched');
      const before = await garmentCount();
      const hits = sites.hits.length;

      const unknown = await callTool(t, token, 'suggest_garment', {
        sessionId: session,
        url,
        groupId: 999_999,
      });
      expect(unknown.value.error).toBe('Need not found');
      const theirs = await need('A scarf');
      const stranger = await callTool(t, strangerToken, 'suggest_garment', {
        sessionId: strangerSession,
        url,
        groupId: theirs,
      });
      expect(stranger.value.error).toBe('Need not found');

      const decided = await need('A beanie');
      await post(`/wardrobe/wishlist/needs/${decided}/dismiss`, {
        reason: 'style',
      });
      const closed = await callTool(t, token, 'suggest_garment', {
        sessionId: session,
        url,
        groupId: decided,
      });
      expect(closed.isError).toBe(true);
      expect(closed.value.error).toContain('decided');

      const full = await need('A belt');
      for (let i = 0; i < MAX_OPTIONS_PER_GROUP; i++) {
        const id = await createWishlistItem(t, {
          name: `Belt ${i}`,
          category: 'accessories',
        });
        expect(
          await markSuggestion(t.db, t.owner.id, id, {
            tokenId,
            groupId: full,
            note: null,
            rank: null,
          }),
        ).toBe('marked');
      }
      const crowded = await callTool(t, token, 'suggest_garment', {
        sessionId: session,
        url,
        groupId: full,
      });
      expect(crowded.isError).toBe(true);
      expect(crowded.value.error).toContain(
        `${MAX_OPTIONS_PER_GROUP} open options`,
      );

      expect(await garmentCount()).toBe(before + MAX_OPTIONS_PER_GROUP);
      expect(sites.hits.length).toBe(hits);
    });

    it('refuses a product suggested already, its link’s tracking aside', async () => {
      const groupId = await need('A linen shirt');
      const url = await product('Linen Shirt');
      const first = await suggest(groupId, url);
      const again = await callTool(t, token, 'suggest_garment', {
        sessionId: session,
        url: `${url}?utm_source=agent#size`,
        groupId,
      });
      expect(again.isError).toBe(true);
      expect(again.value.error).toContain(`garment ${first.id}`);
    });
  });

  describe('suggest_outfit', () => {
    it('proposes closet garments with an option, once; the owner’s own and a declined set are refused', async () => {
      const groupId = await need('A grey knit');
      const knit = await suggest(groupId, await product('Grey Knit', '90.00'), {
        category: 'tops',
      });
      const proposed = await tool<{ id: number }>(t, token, 'suggest_outfit', {
        sessionId: session,
        garmentIds: [knit.id, jeans, shoes],
        note: 'Weekend, cool days',
      });
      const [row] = await t.db
        .select()
        .from(outfit)
        .where(eq(outfit.id, proposed.id));
      expect(row).toMatchObject({
        ownerId: t.owner.id,
        addedByTokenId: tokenId,
        proposalNote: 'Weekend, cool days',
        reaction: 'proposed',
      });
      expect(row.proposedAt).not.toBeNull();
      const slots = await t.db
        .select({
          garmentId: outfitSlot.garmentId,
          category: outfitSlot.category,
        })
        .from(outfitSlot)
        .where(eq(outfitSlot.outfitId, proposed.id))
        .orderBy(outfitSlot.position);
      expect(slots).toEqual([
        { garmentId: knit.id, category: 'tops' },
        { garmentId: jeans, category: 'bottoms' },
        { garmentId: shoes, category: 'footwear' },
      ]);

      const retry = await tool(t, token, 'suggest_outfit', {
        sessionId: session,
        garmentIds: [shoes, jeans, knit.id],
      });
      expect(retry).toEqual({ id: proposed.id, alreadyProposed: 'proposed' });

      expect(
        (await post(`/outfits/${proposed.id}/dismiss`, { reason: 'style' }))
          .statusCode,
      ).toBe(303);
      const declined = await callTool(t, token, 'suggest_outfit', {
        sessionId: session,
        garmentIds: [knit.id, jeans, shoes],
      });
      expect(declined.isError).toBe(true);
      expect(declined.value.error).toContain('declined');

      const own = await tool<{ id: number }>(t, token, 'create_outfit', {
        garmentIds: [tee, jeans],
      });
      const owners = await callTool(t, token, 'suggest_outfit', {
        sessionId: session,
        garmentIds: [tee, jeans],
      });
      expect(owners.isError).toBe(true);
      expect(owners.value.error).toContain(`outfit ${own.id}`);
    });

    it('an agent’s rename keeps its open proposal a proposal, and a planner’s one-off the planner’s', async () => {
      const rows = (id: number) =>
        t.db
          .select({
            origin: outfit.origin,
            name: outfit.name,
            notes: outfit.notes,
            reaction: outfit.reaction,
            proposedAt: outfit.proposedAt,
            sessionId: outfit.sessionId,
          })
          .from(outfit)
          .where(eq(outfit.id, id));
      const entries = (id: number) =>
        t.db
          .select({
            plannedBy: outfitCalendar.plannedBy,
            plannedByTokenId: outfitCalendar.plannedByTokenId,
          })
          .from(outfitCalendar)
          .where(eq(outfitCalendar.outfitId, id));

      const top = await createGarment(t, {
        name: 'Rename top',
        category: 'tops',
      });
      const bottom = await createGarment(t, {
        name: 'Rename bottom',
        category: 'bottoms',
      });
      const proposed = await tool<{ id: number }>(t, token, 'suggest_outfit', {
        sessionId: session,
        garmentIds: [top, bottom],
      });
      const [proposalBefore] = await rows(proposed.id);
      await tool(t, token, 'create_outfit', {
        outfitId: proposed.id,
        name: 'Quiet Sunday',
        notes: 'Layer up',
      });
      const [proposalAfter] = await rows(proposed.id);
      expect(proposalAfter).toEqual({
        ...proposalBefore,
        name: 'Quiet Sunday',
        notes: 'Layer up',
      });
      expect(proposalAfter).toMatchObject({
        origin: 'agent',
        reaction: 'proposed',
        sessionId: session,
      });

      const planned = await asFixture(t.db, (tx) =>
        pickIdea(tx, t.owner.id, {
          garmentIds: [shoes, tee],
          plan: { day: t.today(), occasion: 'work' },
          origin: 'planner',
          madeBy: BY_PERSON,
        }),
      );
      if (planned === 'not-found') throw new Error('garments not found');
      const entriesBefore = await entries(planned.id);
      expect(entriesBefore).not.toHaveLength(0);
      await tool(t, token, 'create_outfit', {
        outfitId: planned.id,
        name: 'Renamed one-off',
      });
      expect((await rows(planned.id))[0]).toMatchObject({
        origin: 'planner',
        name: 'Renamed one-off',
      });
      expect(await entries(planned.id)).toEqual(entriesBefore);
    });

    it('refuses an option the owner set aside, and another’s garment, writing nothing', async () => {
      const groupId = await need('A cardigan');
      const cardigan = await suggest(groupId, await product('Cardigan'));
      await post(`/wardrobe/${cardigan.id}/dismiss`, { reason: 'colour' });
      const before = await t.db.select({ id: outfit.id }).from(outfit);
      const aside = await callTool(t, token, 'suggest_outfit', {
        sessionId: session,
        garmentIds: [cardigan.id, jeans],
      });
      expect(aside.isError).toBe(true);
      const theirs = await callTool(t, strangerToken, 'suggest_outfit', {
        sessionId: strangerSession,
        garmentIds: [tee, jeans],
      });
      expect(theirs.isError).toBe(true);
      expect(await t.db.select({ id: outfit.id }).from(outfit)).toHaveLength(
        before.length,
      );
    });

    it('dryRun answers what the proposal would do and the Ideas score, writing nothing (#1476)', async () => {
      const shirt = await createGarment(t, {
        name: 'Striped shirt',
        category: 'tops',
      });
      const chinos = await createGarment(t, {
        name: 'Khaki chinos',
        category: 'bottoms',
      });
      expect(await avoidPair(t.db, t.owner.id, shirt, chinos)).toBe('added');
      const groupId = await need('A rain jacket');
      const jacket = await suggest(groupId, await product('Rain jacket'), {
        category: 'outerwear',
      });
      const dryRun = (garmentIds: number[], as = token, at = session) =>
        tool<{
          wouldPropose: boolean;
          alreadyProposed: { id: number; reaction: string } | null;
          refusal: { status: number; message: string } | null;
          occasion: string;
          formality: unknown;
          outfit: {
            garmentIds: number[];
            fits: boolean;
            problems: string[];
            brokenRules: string[];
            coloursGo: boolean;
          };
        }>(t, as, 'suggest_outfit', {
          sessionId: at,
          garmentIds,
          dryRun: true,
          occasion: 'work',
        });
      const before = await t.db.select({ id: outfit.id }).from(outfit);

      // An option with closet garments, top to toe, the clash flagged as
      // the Ideas card flags it.
      const clash = await dryRun([shoes, chinos, shirt, jacket.id]);
      expect(clash).toMatchObject({
        wouldPropose: true,
        alreadyProposed: null,
        refusal: null,
        occasion: 'work',
        outfit: {
          garmentIds: [jacket.id, shirt, chinos, shoes],
          fits: false,
          brokenRules: [expect.stringContaining('Striped shirt')],
        },
      });
      expect(clash.outfit.problems).toContain('breaks-rule');

      // The real proposal's refusals, as its status and words.
      await post(`/wardrobe/${jacket.id}/dismiss`, { reason: 'colour' });
      const aside = await dryRun([jacket.id, tee, jeans]);
      expect(aside.wouldPropose).toBe(false);
      expect(aside.refusal?.status).toBe(409);
      const theirs = await dryRun([tee, jeans], strangerToken, strangerSession);
      expect(theirs.refusal?.status).toBe(404);

      // A proposal in this session is the answer, as the real call's.
      const proposed = await tool<{ id: number }>(t, token, 'suggest_outfit', {
        sessionId: session,
        garmentIds: [shirt, jeans, shoes],
      });
      const again = await dryRun([shoes, shirt, jeans]);
      expect(again).toMatchObject({
        wouldPropose: false,
        alreadyProposed: { id: proposed.id, reaction: 'proposed' },
        refusal: null,
      });
      expect(await t.db.select({ id: outfit.id }).from(outfit)).toHaveLength(
        before.length + 1,
      );

      // A day and an occasion score a dry run only.
      const unscored = await callTool(t, token, 'suggest_outfit', {
        sessionId: session,
        garmentIds: [tee, shoes],
        occasion: 'work',
      });
      expect(unscored.isError).toBe(true);
    });

    it('ifFits proposes only an outfit that passes the checks, else answers them writing nothing (#1491)', async () => {
      const polo = await createGarment(t, {
        name: 'Navy polo',
        category: 'tops',
      });
      const cords = await createGarment(t, {
        name: 'Rust cords',
        category: 'bottoms',
      });
      expect(await avoidPair(t.db, t.owner.id, polo, cords)).toBe('added');
      const ifFits = (garmentIds: number[]) =>
        tool<{
          proposed: boolean;
          id?: number;
          wouldPropose: boolean;
          outfit: { fits: boolean; brokenRules: string[] };
        }>(t, token, 'suggest_outfit', {
          sessionId: session,
          garmentIds,
          ifFits: true,
          note: 'Easy Saturday',
        });
      const outfits = () => t.db.select({ id: outfit.id }).from(outfit);
      const before = await outfits();

      // A clash fails the checks, with no date or occasion named: they
      // come back, and nothing is written.
      const clash = await ifFits([polo, cords, shoes]);
      expect(clash).toMatchObject({
        proposed: false,
        wouldPropose: true,
        outfit: {
          fits: false,
          brokenRules: [expect.stringContaining('Navy polo')],
        },
      });
      expect(clash.id).toBeUndefined();
      expect(await outfits()).toHaveLength(before.length);

      // One that fits is proposed, as the plain call proposes it.
      const fits = await ifFits([polo, jeans, shoes]);
      expect(fits).toMatchObject({
        proposed: true,
        outfit: { fits: true, brokenRules: [] },
      });
      const [row] = await t.db
        .select()
        .from(outfit)
        .where(eq(outfit.id, fits.id!));
      expect(row).toMatchObject({
        reaction: 'proposed',
        proposalNote: 'Easy Saturday',
        addedByTokenId: tokenId,
      });

      // Again: proposed already in this session, answered, nothing written.
      expect(await ifFits([polo, jeans, shoes])).toMatchObject({
        proposed: false,
        alreadyProposed: { id: fits.id, reaction: 'proposed' },
      });
      expect(await outfits()).toHaveLength(before.length + 1);

      // Check only, or check and propose: never both.
      const both = await callTool(t, token, 'suggest_outfit', {
        sessionId: session,
        garmentIds: [polo, jeans],
        dryRun: true,
        ifFits: true,
      });
      expect(both.isError).toBe(true);
    });

    // The default occasion (all-day) is a guess: only one the call names
    // holds the outfit to its formality.
    it('ifFits holds an outfit to the formality of an occasion it names, never the default’s (#1491)', async () => {
      const dressy = async (name: string, category: string) => {
        const id = await createGarment(t, { name, category });
        await asFixture(t.db, (tx) =>
          tx.update(garment).set({ formality: 4 }).where(eq(garment.id, id)),
        );
        return id;
      };
      const garmentIds = [
        await dressy('Silk shirt', 'tops'),
        await dressy('Tuxedo trousers', 'bottoms'),
        shoes,
      ];
      const ifFits = (extra: Record<string, unknown>) =>
        tool<{
          proposed: boolean;
          id?: number;
          outfit: { fits: boolean; problems: string[] };
        }>(t, token, 'suggest_outfit', {
          sessionId: session,
          garmentIds,
          ifFits: true,
          ...extra,
        });

      const daytime = await ifFits({ occasion: 'daytime' });
      expect(daytime).toMatchObject({
        proposed: false,
        outfit: { fits: false, problems: ['too-dressy'] },
      });
      expect(daytime.id).toBeUndefined();

      // All day asks the same range, and is answered as unfit, yet proposed.
      expect(await ifFits({})).toMatchObject({
        proposed: true,
        id: expect.any(Number),
        outfit: { fits: false, problems: ['too-dressy'] },
      });
    });
  });

  // #1385: the profile's constraints warn on what the agent puts before
  // the owner, and never refuse it. A user of its own: the link imports'
  // budget is per user, and the owner's minute is spent by the rest.
  describe('the style profile constraints', () => {
    interface Conflict {
      kind: string;
      sentence: string;
    }
    let cookie: string;
    let as: string;
    let at: number;
    const needOf = async (name: string) =>
      (
        await tool<{ id: number }>(t, as, 'create_option_group', {
          sessionId: at,
          name,
        })
      ).id;
    /** An option without a fetch: create_garment's suggestion. */
    const option = (groupId: number, fields: Record<string, unknown>) =>
      tool<{ garment: { id: number }; conflicts: Conflict[] }>(
        t,
        as,
        'create_garment',
        {
          destination: 'suggestion',
          groupId,
          sessionId: at,
          sourceUrl: `https://shop.example/${String(fields.name)}`,
          ...fields,
        },
      );

    beforeAll(async () => {
      cookie = await t.register('constrained@example.com');
      as = await createAccessToken(t, { cookie });
      at = await startSession(t, as);
      const saved = await t.inject({
        method: 'POST',
        url: '/auth/profile/style',
        payload: {
          budget: 'mid',
          constraints: '1',
          avoidedMaterials: ['polyester'],
          'ceiling-outerwear': '200',
        },
        headers: { cookie },
      });
      expect(saved.statusCode, saved.body).toBe(303);
    });

    it('suggest_garment answers them for one product and for each option, saving every one', async () => {
      const groupId = await needOf('A light shell');
      const shell = await tool<{ id: number; conflicts: Conflict[] }>(
        t,
        as,
        'suggest_garment',
        {
          url: await product('Shell'),
          groupId,
          sessionId: at,
          category: 'outerwear',
          materials: ['polyester', 'nylon'],
          listedPrice: 250,
        },
      );
      expect(shell.conflicts).toEqual([
        {
          kind: 'material',
          materials: ['polyester'],
          sentence: 'Lists Polyester, which you avoid',
        },
        {
          kind: 'budget',
          from: 'category',
          category: 'outerwear',
          ceiling: '200.00',
          listedPrice: '250.00',
          currency: 'USD',
          sentence: 'Over your budget for Outerwear: up to 200.00 USD a piece',
        },
      ]);
      expect((await garmentRow(t, shell.id))?.status).toBe('wishlist');

      const many = await tool<{
        options: { index: number; status: string; conflicts?: Conflict[] }[];
      }>(t, as, 'suggest_garment', {
        options: [
          {
            url: await product('Cotton shell'),
            groupId,
            sessionId: at,
            category: 'outerwear',
            materials: ['cotton'],
            listedPrice: 150,
          },
          {
            url: await product('Dear tee'),
            groupId,
            sessionId: at,
            category: 'tops',
            listedPrice: 151,
          },
        ],
      });
      expect(many.options).toEqual([
        expect.objectContaining({ status: 'created', conflicts: [] }),
        // tops have no ceiling of their own: mid's 150 judges them.
        expect.objectContaining({
          status: 'created',
          conflicts: [
            expect.objectContaining({
              kind: 'budget',
              from: 'band',
              band: 'mid',
            }),
          ],
        }),
      ]);
    });

    it('create_garment’s suggestion answers them; a price in another currency is never judged', async () => {
      const created = await option(await needOf('A fleece'), {
        name: 'Fleece',
        category: 'outerwear',
        materials: ['fleece', 'polyester'],
        listedPrice: 900,
        currency: 'EUR',
      });
      expect(created.conflicts).toEqual([
        expect.objectContaining({ kind: 'material', materials: ['polyester'] }),
      ]);
    });

    it('suggest_outfit’s dry run judges only the pieces still to buy', async () => {
      const closet = (name: string, category: string) =>
        createGarment(t, { name, category, cookie });
      // A closet garment of an avoided material is the owner's already.
      const top = await closet('Poly tee', 'tops');
      await asFixture(t.db, (tx) =>
        tx
          .update(garment)
          .set({ materials: ['polyester'] })
          .where(eq(garment.id, top)),
      );
      const coat = await option(await needOf('A pricey coat'), {
        name: 'Coat',
        category: 'outerwear',
        listedPrice: 450,
      });
      const judged = await tool<{
        conflicts: { garmentId: number; conflicts: Conflict[] }[];
      }>(t, as, 'suggest_outfit', {
        sessionId: at,
        garmentIds: [
          coat.garment.id,
          top,
          await closet('Jeans', 'bottoms'),
          await closet('Boots', 'footwear'),
        ],
        dryRun: true,
      });
      expect(judged.conflicts).toEqual([
        {
          garmentId: coat.garment.id,
          conflicts: [
            expect.objectContaining({ kind: 'budget', from: 'category' }),
          ],
        },
      ]);
    });
  });

  describe('list_suggestions', () => {
    it('answers the inbox: open needs with their options and unlocks, still looking, set aside, and the outfits', async () => {
      const looking = await need('A raincoat');
      const groupId = await need('White sneakers', { budget: 150 });
      const sneaker = await suggest(
        groupId,
        await product('White Sneaker', '110.00'),
        { rank: 1, note: 'Clean leather' },
      );
      const list = await tool<{
        needs: {
          id: number;
          budget: string | null;
          options: {
            id: number;
            rank: number | null;
            note: string | null;
            unlocks: number | string | null;
          }[];
        }[];
        stillLooking: { id: number }[];
        setAside: {
          needs: { id: number; reason: string | null }[];
          options: { id: number; reason: string | null }[];
        };
        outfits: { id: number; reaction: string; reason: string | null }[];
      }>(t, token, 'list_suggestions');
      const sneakers = list.needs.find((n) => n.id === groupId)!;
      expect(sneakers.budget).toBe('150.00');
      expect(sneakers.options).toEqual([
        expect.objectContaining({
          id: sneaker.id,
          rank: 1,
          note: 'Clean leather',
        }),
      ]);
      expect(sneakers.options[0].unlocks).not.toBeNull();
      expect(list.stillLooking.map((n) => n.id)).toContain(looking);
      expect(list.setAside.needs.map((n) => n.reason)).toContain('not_now');
      expect(list.setAside.options.map((o) => o.reason)).toContain('colour');
      expect(
        list.outfits.some(
          (o) => o.reaction === 'declined' && o.reason === 'style',
        ),
      ).toBe(true);
    });

    // #1478: what the owner left undecided, from the inbox's own rows.
    it('answers `stale`: the open options suggested at least staleAfterDays ago', async () => {
      const groupId = await need('An overshirt');
      const old = await suggest(groupId, await product('Old Overshirt'));
      const fresh = await suggest(groupId, await product('New Overshirt'));
      // Aged by the clock that stamped it, the database's.
      await asFixture(t.db, (tx) =>
        tx
          .update(garment)
          .set({ suggestedAt: sql`now() - interval '10 days'` })
          .where(eq(garment.id, old.id)),
      );
      const stale = async (staleAfterDays?: number) =>
        (
          await tool<{ stale?: { id: number; ageDays: number }[] }>(
            t,
            token,
            'list_suggestions',
            staleAfterDays === undefined ? {} : { staleAfterDays },
          )
        ).stale;
      const listed = await stale(7);
      expect(listed).toContainEqual(
        expect.objectContaining({ id: old.id, needId: groupId, ageDays: 10 }),
      );
      expect(listed!.map((o) => o.id)).not.toContain(fresh.id);
      expect((await stale(11))!.map((o) => o.id)).not.toContain(old.id);
      expect(await stale()).toBeUndefined();

      await post(`/wardrobe/${old.id}/dismiss`, { reason: 'style' });
      expect((await stale(7))!.map((o) => o.id)).not.toContain(old.id);
    });
  });

  describe('get_suggestion_feedback', () => {
    it('round-trips a dismissal: the feedback tells it, writing nothing, and its link is never suggested again', async () => {
      const groupId = await need('A field jacket');
      const url = await product('Olive Field Jacket', '210.00');
      const jacket = await suggest(groupId, url);
      await caughtUp();

      await post(`/wardrobe/${jacket.id}/dismiss`, {
        reason: 'too_pricey',
        note: 'Under 150 please',
      });
      const told = await feedback();
      expect(told.since).not.toBeNull();
      expect(told.picksSetAside).toEqual([
        expect.objectContaining({
          garmentId: jacket.id,
          needId: groupId,
          reason: 'too_pricey',
          note: 'Under 150 please',
          sourceUrl: url,
        }),
      ]);
      // A pure read: told again until the round ends, the cursor untouched.
      const cursor = async () =>
        (
          await t.db
            .select({ at: personalAccessToken.feedbackReadAt })
            .from(personalAccessToken)
            .where(eq(personalAccessToken.id, tokenId))
        )[0].at;
      const kept = await cursor();
      const again = await feedback();
      expect(again.picksSetAside.map((p) => p.garmentId)).toEqual([jacket.id]);
      expect(Date.parse(again.until)).toBeGreaterThanOrEqual(
        Date.parse(told.until),
      );
      expect(await cursor()).toEqual(kept);
      await feedback({ all: true });
      expect(await cursor()).toEqual(kept);

      const before = await garmentCount();
      const refused = await callTool(t, token, 'suggest_garment', {
        sessionId: session,
        url,
        groupId,
      });
      expect(refused.isError).toBe(true);
      expect(refused.value.error).toContain('set this product aside');
      expect(refused.value.error).toContain('too_pricey');
      expect(await garmentCount()).toBe(before);
    });

    it('tells a choice, a purchase with the price paid and its wears, and an outfit loved; `all` tells everything again', async () => {
      const groupId = await need('A belt bag');
      const bag = await suggest(groupId, await product('Belt Bag', '60.00'));
      const loved = await tool<{ id: number }>(t, token, 'suggest_outfit', {
        sessionId: session,
        garmentIds: [bag.id, tee, jeans],
      });
      await caughtUp();

      expect((await post(`/wardrobe/${bag.id}/choose`)).statusCode).toBe(303);
      expect((await post(`/outfits/${loved.id}/love`)).statusCode).toBe(303);
      const chosen = await feedback();
      expect(chosen.needs).toEqual([
        expect.objectContaining({
          needId: groupId,
          decision: 'chosen',
          garment: expect.objectContaining({ id: bag.id }),
        }),
      ]);
      expect(chosen.outfits).toEqual([
        expect.objectContaining({ outfitId: loved.id, reaction: 'loved' }),
      ]);

      await caughtUp();
      expect(
        (
          await post(`/wardrobe/${bag.id}/bought`, {
            acquiredOn: t.today(),
            pricePaid: '55',
          })
        ).statusCode,
      ).toBe(303);
      const bought = await feedback();
      expect(bought.purchases).toEqual([
        expect.objectContaining({
          garmentId: bag.id,
          pricePaid: '55.00',
          different: false,
          needId: groupId,
        }),
      ]);
      expect(bought.purchases[0].at).not.toBeNull();
      expect(bought.needs).toEqual([
        expect.objectContaining({ needId: groupId, decision: 'bought' }),
      ]);
      expect(bought.wears).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            garmentId: bag.id,
            wears: 0,
            status: 'closet',
          }),
        ]),
      );
      expect((await garmentRow(t, bag.id))?.boughtAt).not.toBeNull();

      const everything = await feedback({ all: true });
      expect(everything.since).toBeNull();
      expect(everything.purchases.map((p) => p.garmentId)).toContain(bag.id);
      expect(everything.picksSetAside.length).toBeGreaterThan(0);
    });

    it('answers an until behind the read, so a decision stamped before the read and committed after it is told next round', async () => {
      const groupId = await need('A linen blazer');
      const blazer = await createWishlistItem(t, {
        name: 'Linen blazer',
        category: 'outerwear',
      });
      await markSuggestion(t.db, t.owner.id, blazer, {
        tokenId,
        groupId,
        note: null,
        rank: null,
      });
      // The last round ended a minute ago (its cursor behind its read).
      await t.db
        .update(personalAccessToken)
        .set({ feedbackReadAt: sql`now() - interval '1 minute'` })
        .where(eq(personalAccessToken.id, tokenId));
      const read = await feedback();
      const until = Date.parse(read.until);
      expect(until).toBeLessThan(Date.now() - FEEDBACK_MARGIN_MS / 2);
      // A decision whose transaction began a second after `until`, before
      // the read, and committed only now (decide stamps its start).
      await asFixture(t.db, (tx) =>
        tx
          .update(garment)
          .set({
            dismissedAt: new Date(until + 1_000),
            dismissedReason: 'colour',
          })
          .where(eq(garment.id, blazer)),
      );
      // The round ends as part A2's finish_round moves the cursor.
      await t.db
        .update(personalAccessToken)
        .set({
          feedbackReadAt: sql`greatest(${personalAccessToken.feedbackReadAt}, least(${read.until}::timestamptz, now()))`,
        })
        .where(eq(personalAccessToken.id, tokenId));
      const next = await feedback();
      expect(next.picksSetAside.map((p) => p.garmentId)).toContain(blazer);
    });

    it('tells a migrated reaction (no reacted_at) before the first round only', async () => {
      const [migrated] = await asFixture(t.db, (tx) =>
        tx
          .insert(outfit)
          .values({
            shareableId: crypto.randomUUID(),
            ownerId: t.owner.id,
            proposedAt: new Date(),
            addedByTokenId: tokenId,
            reaction: 'loved',
          })
          .returning({ id: outfit.id }),
      );
      const fresh = await createAccessToken(t, { name: 'Stylist again' });
      const first = await tool<Feedback>(t, fresh, 'get_suggestion_feedback');
      expect(first.since).toBeNull();
      expect(first.outfits).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ outfitId: migrated.id, at: null }),
        ]),
      );
      // Past a round's end (part A2's finish_round moves the cursor).
      await t.db
        .update(personalAccessToken)
        .set({ feedbackReadAt: sql`now()` })
        .where(eq(personalAccessToken.name, 'Stylist again'));
      const later = await tool<Feedback>(t, fresh, 'get_suggestion_feedback');
      expect(later.outfits.map((o) => o.outfitId)).not.toContain(migrated.id);
    });

    it('is the caller’s own: another user hears nothing of the owner’s decisions', async () => {
      const theirs = await tool<Feedback>(
        t,
        strangerToken,
        'get_suggestion_feedback',
      );
      expect(theirs).toMatchObject({
        needs: [],
        picksSetAside: [],
        purchases: [],
        outfits: [],
        wears: [],
      });
    });
  });

  describe('get_closet_coverage', () => {
    it('judges targets against the closet: owned, missing, and why', async () => {
      const answer = await tool<{
        targets: {
          target: number;
          status: string;
          fulfilledBy: { id: number; name: string | null }[];
          reason: string | null;
        }[];
      }>(t, token, 'get_closet_coverage', {
        targets: [
          { category: 'bottoms' },
          { category: 'outerwear', type: 'blazer', quantity: 2 },
        ],
      });
      expect(answer.targets).toEqual([
        expect.objectContaining({
          target: 0,
          status: 'owned',
          fulfilledBy: [
            expect.objectContaining({ id: jeans, name: 'Raw jeans' }),
          ],
          reason: null,
        }),
        expect.objectContaining({
          target: 1,
          status: 'missing',
          fulfilledBy: [],
          reason: 'nothing-matches',
        }),
      ]);
    });

    // The closet as get_wardrobe reads it (garmentSummaries, CLOSET_FILTERS),
    // oldest first as plans' closetPieces was: another user's, so the shared
    // closet above stays as it is.
    it('reads only the closet, counts copies, reports replace_soon and names takers oldest first', async () => {
      const cookie = await t.register('coverage@example.com');
      const coverageToken = await createAccessToken(t, { cookie });
      const userId = await userIdOf(t, 'coverage@example.com');
      const bottom = (name: string) =>
        createGarment(t, { name, category: 'bottoms', cookie });
      const oldChinos = await bottom('Old chinos');
      const twinJeans = await bottom('Twin jeans');
      const wornChinos = await bottom('Worn chinos');
      const archived = await bottom('Archived chinos');
      const wanted = await createWishlistItem(t, {
        name: 'Wanted chinos',
        category: 'bottoms',
        cookie,
      });
      await asFixture(t.db, (tx) =>
        tx
          .update(garment)
          .set({ quantity: 2 })
          .where(eq(garment.id, twinJeans)),
      );
      await asFixture(t.db, (tx) =>
        tx
          .update(garment)
          .set({ condition: 'replace_soon' })
          .where(eq(garment.id, wornChinos)),
      );
      expect(
        (await setGarmentStatus(t.db, archived, userId, { event: 'archive' }))
          .ok,
      ).toBe(true);

      const answer = await tool<{
        targets: {
          status: string;
          have: number;
          need: number;
          fulfilledBy: { id: number; copies: number }[];
          replaceSoon: { id: number }[];
          takenBy: { id: number; target: number }[];
          reason: string | null;
        }[];
      }>(t, coverageToken, 'get_closet_coverage', {
        targets: [
          { category: 'bottoms', quantity: 2 },
          { category: 'bottoms' },
        ],
      });
      const [pair, another] = answer.targets;
      // The ×2 jeans count 2: with the old chinos, 3 copies for 2 wanted.
      expect(pair).toMatchObject({ status: 'owned', have: 3, need: 2 });
      expect(pair.fulfilledBy).toEqual([
        expect.objectContaining({ id: oldChinos, copies: 1 }),
        expect.objectContaining({ id: twinJeans, copies: 2 }),
      ]);
      expect(pair.replaceSoon.map((g) => g.id)).toEqual([wornChinos]);
      // Both taken by the first target, named oldest first.
      expect(another).toMatchObject({
        status: 'missing',
        reason: 'replace-soon',
      });
      expect(another.takenBy).toEqual([
        expect.objectContaining({ id: oldChinos, target: 0 }),
        expect.objectContaining({ id: twinJeans, target: 0 }),
      ]);
      // The archive and the wishlist are not the closet.
      const named = JSON.stringify(answer);
      expect(named).not.toContain('Archived chinos');
      expect(named).not.toContain('Wanted chinos');
      for (const id of [archived, wanted]) {
        expect(named).not.toContain(`"id":${id},`);
      }
    });

    it('refuses a type of another category and a range upside down', async () => {
      const type = await callTool(t, token, 'get_closet_coverage', {
        targets: [{ category: 'tops', type: 'jeans' }],
      });
      expect(type.isError).toBe(true);
      const range = await callTool(t, token, 'get_closet_coverage', {
        targets: [{ category: 'tops', warmth: { min: 4, max: 2 } }],
      });
      expect(range.value.error).toBe('warmth: min is above max');
    });

    // #1477, with the weather off (the harness's): the week's occasions
    // alone. Another user's closet, so the fixture's stays as it is.
    it('reports what the closet has too much of, with its wears, and the occasions it cannot dress', async () => {
      const cookie = await t.register('situations@example.com');
      const situationsToken = await createAccessToken(t, { cookie });
      const userId = await userIdOf(t, 'situations@example.com');
      const made = async (name: string, category: string, type: string) => {
        const id = await createGarment(t, { name, category, cookie });
        await asFixture(t.db, (tx) =>
          tx
            .update(garment)
            .set({ type, colors: ['black'], formality: 2 })
            .where(eq(garment.id, id)),
        );
        return id;
      };
      const tees = [
        await made('Black tee 1', 'tops', 't-shirt'),
        await made('Black tee 2', 'tops', 't-shirt'),
        await made('Black tee 3', 'tops', 't-shirt'),
      ];
      await made('Black jeans', 'bottoms', 'jeans');
      await made('Black sneakers', 'footwear', 'sneakers');
      await asFixture(t.db, (tx) =>
        tx.insert(weekTemplate).values([
          { userId, weekday: 1, occasion: 'work' },
          { userId, weekday: 2, occasion: 'all-day' },
        ]),
      );
      await tool(t, situationsToken, 'mark_worn', { garmentId: tees[0] });

      const answer = await tool<{
        targets: { status: string }[];
        overRepresented: {
          target: number | null;
          category: string;
          type: string | null;
          colors: string[];
          allowed: number;
          counted: number;
          garments: { id: number; wearDays: number }[];
        }[];
        situationsJudged: number;
        judgedWithWeather: boolean;
        uncoveredSituations: {
          occasion: string;
          days: string[];
          weather: unknown;
          lacking: string[];
          closest: { garments: { id: number }[]; problems: string[] } | null;
        }[];
      }>(t, situationsToken, 'get_closet_coverage', {
        targets: [{ category: 'bottoms' }],
      });
      // The targets' answer is as it was.
      expect(answer.targets).toEqual([
        expect.objectContaining({ status: 'owned' }),
      ]);
      // Three black tees, a kind no target names: the worn one last.
      expect(answer.overRepresented).toEqual([
        expect.objectContaining({
          target: null,
          category: 'tops',
          type: 't-shirt',
          colors: ['black'],
          allowed: 2,
          counted: 3,
        }),
      ]);
      expect(
        answer.overRepresented[0].garments.map((g) => [g.id, g.wearDays]),
      ).toEqual([
        [tees[1], 0],
        [tees[2], 0],
        [tees[0], 1],
      ]);
      // All day is dressed; work asks formality 3 to 4 of a closet of 2s.
      expect(answer).toMatchObject({
        situationsJudged: 2,
        judgedWithWeather: false,
      });
      expect(answer.uncoveredSituations).toEqual([
        expect.objectContaining({
          occasion: 'work',
          days: [],
          weather: null,
          lacking: [
            'Nothing dressy enough: the occasion asks formality 3 to 4',
          ],
        }),
      ]);
      expect(answer.uncoveredSituations[0].closest?.problems).toEqual([
        'too-casual',
      ]);
    });
  });

  /**
   * #1358: the agent takes back its own open suggestions and corrects a
   * need. Robin's wardrobe, so the link import budget and the owner's
   * purchases above stay the fixture's own; two tokens of Robin's (the
   * drafting one and another) and a read-only one.
   */
  describe('withdraw_suggestion and update_need', () => {
    let robin: number;
    let robinCookie: string;
    /** The token that drafts Robin's suggestions. */
    let drafter: string;
    let drafterId: number;
    /** Another of Robin's tokens: any of them may withdraw. */
    let tidier: string;
    let tidierId: number;
    let readOnly: string;
    let robinSession: number;

    const robinPost = (url: string, payload: Record<string, unknown> = {}) =>
      t.inject({
        method: 'POST',
        url,
        payload,
        headers: { cookie: robinCookie },
      });

    const robinNeed = async (name: string) =>
      (
        await tool<{ id: number }>(t, drafter, 'create_option_group', {
          sessionId: robinSession,
          name,
        })
      ).id;

    /** A wishlist garment of Robin's marked as the drafter's pick (no link import). */
    async function robinPick(
      groupId: number | null,
      name: string,
      sourceUrl = '',
    ): Promise<number> {
      const id = await createWishlistItem(t, {
        name,
        cookie: robinCookie,
        sourceUrl,
      });
      expect(
        await markSuggestion(t.db, robin, id, {
          tokenId: drafterId,
          groupId,
          note: null,
          rank: null,
        }),
      ).toBe('marked');
      return id;
    }

    const groupRow = async (id: number) =>
      (await t.db.select().from(optionGroup).where(eq(optionGroup.id, id)))[0];

    const tokenIdOf = async (name: string) =>
      (
        await t.db
          .select({ id: personalAccessToken.id })
          .from(personalAccessToken)
          .where(
            and(
              eq(personalAccessToken.userId, robin),
              eq(personalAccessToken.name, name),
            ),
          )
      )[0].id;

    const inbox = async () => {
      const res = await t.inject({
        method: 'GET',
        url: '/wardrobe/wishlist',
        headers: { cookie: robinCookie },
      });
      expect(res.statusCode).toBe(200);
      return res.body;
    };

    beforeAll(async () => {
      robinCookie = await t.register('robin@example.com');
      robin = await userIdOf(t, 'robin@example.com');
      drafter = await createAccessToken(t, {
        cookie: robinCookie,
        name: 'Drafter',
      });
      tidier = await createAccessToken(t, {
        cookie: robinCookie,
        name: 'Tidier',
      });
      readOnly = await createAccessToken(t, {
        cookie: robinCookie,
        name: 'Reader',
        scope: { readOnly: true, ownWardrobeOnly: false },
      });
      drafterId = await tokenIdOf('Drafter');
      tidierId = await tokenIdOf('Tidier');
      robinSession = await startSession(t, drafter);
    });

    it('withdraws a need with its open options at one instant, by any of the owner’s tokens, leaving the owner’s own set-aside', async () => {
      const groupId = await robinNeed('A linen shirt');
      const open = await robinPick(groupId, 'Linen shirt');
      const turnedDown = await robinPick(groupId, 'Striped linen shirt');
      expect(
        (
          await robinPost(`/wardrobe/${turnedDown}/dismiss`, {
            reason: 'colour',
          })
        ).statusCode,
      ).toBe(303);

      const answer = await tool<{ needId: number; withdrawn: number[] }>(
        t,
        tidier,
        'withdraw_suggestion',
        { needId: groupId },
      );
      expect(answer).toEqual({
        needId: groupId,
        withdrawn: [open],
        outfits: [],
      });
      const need = await groupRow(groupId);
      expect(need).toMatchObject({
        status: 'dismissed',
        dismissedReason: 'withdrawn',
        withdrawnByTokenId: tidierId,
        suggestedByTokenId: drafterId,
      });
      const [pick, aside] = await Promise.all([
        garmentRow(t, open),
        garmentRow(t, turnedDown),
      ]);
      expect(pick).toMatchObject({
        dismissedReason: 'withdrawn',
        withdrawnByTokenId: tidierId,
        dismissedAt: need.decidedAt,
      });
      expect(aside).toMatchObject({
        dismissedReason: 'colour',
        withdrawnByTokenId: null,
      });

      // The owner sees it apart, by the token's name, with Undo.
      const page = await inbox();
      const withdrawnSection = page.slice(
        page.indexOf('data-inbox-section="withdrawn"'),
      );
      expect(withdrawnSection).toContain(`data-set-aside="need:${groupId}"`);
      expect(withdrawnSection).toContain('Withdrawn by Tidier');
      expect(withdrawnSection).toContain(
        `/wardrobe/wishlist/needs/${groupId}/undo`,
      );
      expect(
        page.slice(
          page.indexOf('data-inbox-section="set-aside"'),
          page.indexOf('data-inbox-section="withdrawn"'),
        ),
      ).not.toContain(`need:${groupId}`);

      // The agent reads it as its own act, apart from the owner's word.
      const listed = await tool<{
        setAside: { needs: { id: number }[]; options: { id: number }[] };
        withdrawn: { needs: { id: number }[]; options: { id: number }[] };
      }>(t, drafter, 'list_suggestions', {});
      expect(listed.withdrawn.needs.map((n) => n.id)).toEqual([groupId]);
      expect(listed.setAside.needs.map((n) => n.id)).not.toContain(groupId);

      // No feedback: the owner's colour is told, the withdrawal never.
      const told = await tool<Feedback>(t, drafter, 'get_suggestion_feedback', {
        all: true,
      });
      expect(told.needs.map((n) => n.needId)).not.toContain(groupId);
      expect(told.picksSetAside.map((p) => [p.garmentId, p.reason])).toEqual([
        [turnedDown, 'colour'],
      ]);

      // No "never again": the name may come round, and while it stands
      // the owner's Undo is refused rather than make two needs of one name.
      const again = await robinNeed('a linen SHIRT');
      expect(again).toBeGreaterThan(groupId);
      const refused = await robinPost(
        `/wardrobe/wishlist/needs/${groupId}/undo`,
      );
      expect(refused.statusCode).toBe(409);
      expect(refused.body).toContain('another need with this name');
      expect((await groupRow(groupId)).dismissedReason).toBe('withdrawn');
      expect((await garmentRow(t, open))?.dismissedReason).toBe('withdrawn');
      await tool(t, drafter, 'withdraw_suggestion', { needId: again });

      // The owner's Undo restores the need and what was withdrawn with it.
      expect(
        (await robinPost(`/wardrobe/wishlist/needs/${groupId}/undo`))
          .statusCode,
      ).toBe(303);
      expect(await groupRow(groupId)).toMatchObject({
        status: 'open',
        dismissedReason: null,
        withdrawnByTokenId: null,
        decidedAt: null,
      });
      expect(await garmentRow(t, open))?.toMatchObject({
        dismissedAt: null,
        dismissedReason: null,
        withdrawnByTokenId: null,
      });
      expect((await garmentRow(t, turnedDown))?.dismissedReason).toBe('colour');

      // And it may be withdrawn again, by the drafter this time.
      expect(
        await tool(t, drafter, 'withdraw_suggestion', { needId: groupId }),
      ).toEqual({ needId: groupId, withdrawn: [open], outfits: [] });
      expect((await groupRow(groupId)).withdrawnByTokenId).toBe(drafterId);
    });

    it('withdraws one option and a lone suggestion, whose link is then no longer refused', async () => {
      const groupId = await robinNeed('A trench coat');
      const kept = await robinPick(groupId, 'Beige trench');
      const dropped = await robinPick(groupId, 'Black trench');
      const url = sites.url('/products/lone-scarf');
      const lone = await robinPick(null, 'Silk scarf', url);
      expect(
        (await suggestionRoom(t.db, robin, groupId, url, robinSession)).same
          ?.id,
      ).toBe(lone);

      expect(
        await tool(t, drafter, 'withdraw_suggestion', { garmentId: dropped }),
      ).toEqual({ needId: groupId, withdrawn: [dropped], outfits: [] });
      expect(
        await tool(t, drafter, 'withdraw_suggestion', { garmentId: lone }),
      ).toEqual({ needId: null, withdrawn: [lone], outfits: [] });
      expect((await groupRow(groupId)).status).toBe('open');
      expect((await garmentRow(t, kept))?.dismissedAt).toBeNull();
      expect(
        (await suggestionRoom(t.db, robin, groupId, url, robinSession)).same,
      ).toBe(undefined);

      const page = await inbox();
      const withdrawnSection = page.slice(
        page.indexOf('data-inbox-section="withdrawn"'),
      );
      expect(withdrawnSection).toContain(`data-set-aside="pick:${dropped}"`);
      expect(withdrawnSection).toContain(`data-set-aside="pick:${lone}"`);

      // The lone one's own page offers the owner's Undo.
      const own = await t.inject({
        method: 'GET',
        url: `/wardrobe/${lone}`,
        headers: { cookie: robinCookie },
      });
      expect(own.body).toContain('Withdrawn by Drafter');
      expect((await robinPost(`/wardrobe/${lone}/undo`)).statusCode).toBe(303);
      expect((await garmentRow(t, lone))?.dismissedReason).toBeNull();
    });

    it('refuses the owner’s Undo of a withdrawal that would repeat the agent’s since: the same link, a full need', async () => {
      const undo = (path: string) => robinPost(`${path}/undo`);
      const expectRefused = async (path: string, says: string) => {
        const res = await undo(path);
        expect(res.statusCode, path).toBe(409);
        expect(res.body).toContain(says);
      };

      // A pick withdrawn, its link suggested again in the same need.
      const coats = await robinNeed('A wool coat');
      const link = sites.url('/products/wool-coat?utm_source=agent');
      const coat = await robinPick(coats, 'Wool coat', link);
      await tool(t, drafter, 'withdraw_suggestion', { garmentId: coat });
      expect(
        (await suggestionRoom(t.db, robin, coats, link, robinSession)).same,
      ).toBe(undefined);
      const resuggested = await robinPick(
        coats,
        'Wool coat',
        sites.url('/products/wool-coat'),
      );
      await expectRefused(`/wardrobe/${coat}`, 'among your suggestions again');
      expect((await garmentRow(t, coat))?.dismissedReason).toBe('withdrawn');

      // A need withdrawn, its pick's link suggested again under another need.
      const scarves = await robinNeed('A wool scarf');
      const scarfLink = sites.url('/products/wool-scarf');
      const scarf = await robinPick(scarves, 'Wool scarf', scarfLink);
      await tool(t, drafter, 'withdraw_suggestion', { needId: scarves });
      await robinPick(await robinNeed('A winter scarf'), 'Scarf', scarfLink);
      await expectRefused(
        `/wardrobe/wishlist/needs/${scarves}`,
        'among your suggestions again',
      );
      expect((await groupRow(scarves)).dismissedReason).toBe('withdrawn');
      expect((await garmentRow(t, scarf))?.dismissedReason).toBe('withdrawn');

      // A need filled since: a withdrawn pick, and the owner's own set-aside.
      const fill = async (groupId: number, from: number) => {
        for (let i = from; i < MAX_OPTIONS_PER_GROUP; i++) {
          await robinPick(groupId, `Coat ${i}`);
        }
      };
      await fill(coats, 1);
      await tool(t, drafter, 'withdraw_suggestion', {
        garmentId: resuggested,
      });
      await robinPick(coats, 'Coat 5');
      await expectRefused(`/wardrobe/${resuggested}`, 'options already');
      const [ownAside] = await t.db
        .select({ id: garment.id })
        .from(garment)
        .where(and(eq(garment.ownerId, robin), eq(garment.name, 'Coat 5')));
      expect(
        (
          await robinPost(`/wardrobe/${ownAside.id}/dismiss`, {
            reason: 'style',
          })
        ).statusCode,
      ).toBe(303);
      await robinPick(coats, 'Coat 6');
      await expectRefused(`/wardrobe/${ownAside.id}`, 'options already');
      expect((await garmentRow(t, ownAside.id))?.dismissedReason).toBe('style');
    });

    it('offers the need’s Undo on a pick’s page only for a pick withdrawn with its need', async () => {
      const groupId = await robinNeed('A leather belt');
      const alone = await robinPick(groupId, 'Brown belt');
      const withNeed = await robinPick(groupId, 'Black belt');
      await tool(t, drafter, 'withdraw_suggestion', { garmentId: alone });
      await tool(t, drafter, 'withdraw_suggestion', { needId: groupId });
      const page = async (id: number) =>
        (
          await t.inject({
            method: 'GET',
            url: `/wardrobe/${id}`,
            headers: { cookie: robinCookie },
          })
        ).body;
      const needUndo = `/wardrobe/wishlist/needs/${groupId}/undo`;
      const [own, joint] = await Promise.all([page(alone), page(withNeed)]);
      expect(own).toContain('data-suggestion-state="set-aside"');
      expect(own).not.toContain(needUndo);
      expect(joint).toContain('data-suggestion-state="need-set-aside"');
      expect(joint).toContain(needUndo);
    });

    it('refuses what the owner decided (409) and what is not theirs or no suggestion (404)', async () => {
      const groupId = await robinNeed('A denim jacket');
      const chosen = await robinPick(groupId, 'Light denim jacket');
      const sibling = await robinPick(groupId, 'Dark denim jacket');
      expect((await robinPost(`/wardrobe/${chosen}/choose`)).statusCode).toBe(
        303,
      );
      const asideGroup = await robinNeed('A rain hat');
      const asidePick = await robinPick(asideGroup, 'Bucket hat');
      expect(
        (await robinPost(`/wardrobe/${asidePick}/dismiss`, { reason: 'style' }))
          .statusCode,
      ).toBe(303);
      const ownItem = await createWishlistItem(t, {
        name: 'My own idea',
        cookie: robinCookie,
      });
      const refusal = async (bearer: string, args: Record<string, unknown>) => {
        const called = await callTool(t, bearer, 'withdraw_suggestion', args);
        expect(called.isError, JSON.stringify(args)).toBe(true);
        return String(called.value.error);
      };
      for (const args of [
        { needId: groupId },
        { garmentId: chosen },
        { garmentId: sibling },
        { garmentId: asidePick },
      ]) {
        expect(await refusal(drafter, args)).toContain('decided');
      }
      // Withdrawn already: a second call writes nothing.
      await tool(t, drafter, 'withdraw_suggestion', { needId: asideGroup });
      expect(await refusal(drafter, { needId: asideGroup })).toContain(
        'decided',
      );
      expect(await refusal(strangerToken, { needId: groupId })).toBe(
        'Need not found',
      );
      expect(await refusal(strangerToken, { garmentId: sibling })).toBe(
        'Garment not found',
      );
      expect(await refusal(drafter, { garmentId: ownItem })).toBe(
        'Garment not found',
      );
      expect(await refusal(drafter, { needId: 999_999 })).toBe(
        'Need not found',
      );
      expect(
        await refusal(drafter, { needId: groupId, garmentId: chosen }),
      ).toContain('needId or garmentId');
      expect(await groupRow(groupId)).toMatchObject({
        status: 'resolved',
        resolvedGarmentId: chosen,
      });
      expect((await garmentRow(t, ownItem))?.dismissedAt).toBeNull();
    });

    it('corrects an open need’s words, guarding its name as create_option_group does', async () => {
      const groupId = await robinNeed('A wool sweater');
      const other = await robinNeed('A cardigan');
      const corrected = await tool(t, drafter, 'update_need', {
        needId: groupId,
        name: 'A merino sweater',
        budget: 150,
        note: 'For the grey trousers',
      });
      expect(corrected).toEqual({
        id: groupId,
        name: 'A merino sweater',
        budget: '150.00',
        note: 'For the grey trousers',
      });
      // Only what is given changes; null clears.
      await tool(t, drafter, 'update_need', { needId: groupId, budget: null });
      expect(await groupRow(groupId)).toMatchObject({
        name: 'A merino sweater',
        budget: null,
        note: 'For the grey trousers',
        status: 'open',
        suggestedByTokenId: drafterId,
      });
      // Its own name in another case passes; another open need's is refused.
      await tool(t, tidier, 'update_need', {
        needId: groupId,
        name: 'a MERINO sweater',
      });
      const clash = await callTool(t, drafter, 'update_need', {
        needId: groupId,
        name: 'a cardigan',
      });
      expect(clash.isError).toBe(true);
      expect(clash.value.error).toContain(`id ${other}`);
      // A withdrawn need's name is free again.
      await tool(t, drafter, 'withdraw_suggestion', { needId: other });
      await tool(t, drafter, 'update_need', {
        needId: groupId,
        name: 'A cardigan',
      });
      expect((await groupRow(groupId)).name).toBe('A cardigan');
      // Decided, another's, unknown, or nothing to change.
      const decided = await callTool(t, drafter, 'update_need', {
        needId: other,
        note: 'Too late',
      });
      expect(decided.value.error).toContain('decided');
      const stranger = await callTool(t, strangerToken, 'update_need', {
        needId: groupId,
        note: 'Not mine',
      });
      expect(stranger.value.error).toBe('Need not found');
      const empty = await callTool(t, drafter, 'update_need', {
        needId: groupId,
      });
      expect(empty.isError).toBe(true);
      expect((await groupRow(other)).note).toBeNull();
    });

    it('offers neither tool to a read-only token', async () => {
      const res = await mcpRequest(t, readOnly, 'tools/list');
      const listed = res
        .json<{ result: { tools: { name: string }[] } }>()
        .result.tools.map((listed) => listed.name);
      expect(listed).toContain('list_suggestions');
      expect(listed).not.toContain('withdraw_suggestion');
      expect(listed).not.toContain('update_need');
    });

    it('names a withdrawal whose token is gone with the generic noun', async () => {
      const groupId = await robinNeed('A canvas tote');
      await tool(t, tidier, 'withdraw_suggestion', { needId: groupId });
      // Tokens are revoked, never deleted, but for the account's own
      // deletion: the foreign key's set null leaves the withdrawal.
      await asFixture(t.db, (tx) =>
        tx
          .delete(personalAccessToken)
          .where(eq(personalAccessToken.id, tidierId)),
      );
      expect(await groupRow(groupId)).toMatchObject({
        dismissedReason: 'withdrawn',
        withdrawnByTokenId: null,
      });
      const need = await t.inject({
        method: 'GET',
        url: `/wardrobe/wishlist/needs/${groupId}`,
        headers: { cookie: robinCookie },
      });
      expect(need.statusCode).toBe(200);
      expect(need.body).toContain('Withdrawn by Agent');
      expect(need.body).toContain(`/wardrobe/wishlist/needs/${groupId}/undo`);
    });
  });

  it('lists none of the plans’ tools, retired with plans (#337)', async () => {
    const res = await mcpRequest(t, token, 'tools/list');
    const listed = res
      .json<{ result: { tools: { name: string }[] } }>()
      .result.tools.map((listedTool) => listedTool.name);
    for (const name of [
      'create_plan',
      'propose_plan_item',
      'update_plan_item',
      'list_plans',
      'get_plan_gaps',
      'get_plan_feedback',
      'get_shopping_list',
      'add_candidate',
      'update_candidate',
      'compare_plans',
      'list_looks',
      'propose_look',
      'update_look',
    ]) {
      expect(listed).not.toContain(name);
    }
  });

  it('never marks anything owned: a suggestion leaves the wishlist only through Bought it', async () => {
    const owned = await t.db
      .select({ id: garment.id, boughtAt: garment.boughtAt })
      .from(garment)
      .where(
        and(
          isNotNull(garment.suggestedAt),
          eq(garment.status, 'closet'),
          eq(garment.ownerId, t.owner.id),
        ),
      );
    // The belt bag and the scarf, which the owner bought in the app.
    expect(owned).toHaveLength(2);
    for (const row of owned) expect(row.boughtAt).not.toBeNull();
  });
});

// #1491: the forecast is a guess at the day the outfit is for, until the
// call names it. An app of its own: the rest of this file scores without
// the weather.
describe('MCP: suggest_outfit’s ifFits and the weather', () => {
  let stub: WeatherStub;
  let t: TestApp;

  beforeAll(async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: STUB_WEATHER_NOW });
    stub = await startWeatherStub();
    t = await createTestApp(
      { WEATHER_ENABLED: 'true' },
      { weather: stub.options },
    );
    const home = await t.inject({
      method: 'POST',
      url: '/weather/home',
      payload: { name: 'Fort Greene', latitude: 40.69, longitude: -73.97 },
    });
    expect(home.statusCode).toBe(303);
  });

  afterAll(async () => {
    vi.useRealTimers();
    await t?.cleanup();
    await stub?.close();
  });

  it('holds an outfit to the forecast only for a date the call names', async () => {
    const token = await createAccessToken(t);
    const sessionId = await startSession(t, token);
    // Winter wear on the stub's late-September day.
    const warmest = async (name: string, category: string) => {
      const id = await createGarment(t, { name, category });
      await asFixture(t.db, (tx) =>
        tx.update(garment).set({ warmth: 5 }).where(eq(garment.id, id)),
      );
      return id;
    };
    const garmentIds = [
      await warmest('Down parka', 'outerwear'),
      await warmest('Thick wool jumper', 'tops'),
      await warmest('Lined trousers', 'bottoms'),
      await warmest('Snow boots', 'footwear'),
    ];
    const ifFits = (extra: Record<string, unknown>) =>
      tool<{
        proposed: boolean;
        id?: number;
        outfit: { fits: boolean; problems: string[] };
      }>(t, token, 'suggest_outfit', {
        sessionId,
        garmentIds,
        ifFits: true,
        ...extra,
      });

    const dated = await ifFits({ date: t.today() });
    expect(dated).toMatchObject({ proposed: false, outfit: { fits: false } });
    expect(dated.outfit.problems).toContain('too-warm');
    expect(dated.id).toBeUndefined();

    // Undated, the same day's forecast is answered and does not stop it.
    const undated = await ifFits({});
    expect(undated).toMatchObject({
      proposed: true,
      id: expect.any(Number),
      outfit: { fits: false },
    });
    expect(undated.outfit.problems).toContain('too-warm');
  });
});
