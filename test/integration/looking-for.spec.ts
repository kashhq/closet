import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { addDays } from '../../src/calendar-date';
import { garment, outfit } from '../../src/db/schema';
import { acceptInvite, createInvite } from '../../src/web/sharing/queries';
import { markSuggestion } from '../../src/web/wishlist/decisions';
import { deviceToken, expectProblem } from './api';
import { createGarment, createWishlistItem, garmentRow } from './garments';
import {
  createTestApp,
  hasText,
  type TestApp,
  unescapeHtml,
  userIdOf,
} from './harness';
import { callTool, createAccessToken, startSession, tool } from './mcp';

/**
 * "Looking for" (#1535): a wishlist item that is a kind of piece the owner
 * has not found yet ("a wool coat"), recorded with its category alone and
 * styled with. Its mark is no status: it stays a wishlist item, out of every
 * closet read and every plan. What clears it is an untick, or "Bought it",
 * never a form that does not know it; its budget is `private`.
 */

const BUDGET = '431.27';

describe('looking for', () => {
  let t: TestApp;
  let ownerId: number;
  let device: string;
  let viewer: { cookie: string; token: string };
  let manager: { cookie: string; token: string };
  let agent: string;
  let tee: number;
  let jeans: number;
  let shoes: number;
  /** What each test marks, edits and buys. */
  let coat: number;

  const get = (url: string, cookie?: string) =>
    t.inject({ method: 'GET', url, headers: cookie ? { cookie } : {} });
  const post = (
    url: string,
    payload: Record<string, unknown> = {},
    cookie?: string,
  ) =>
    t.inject({
      method: 'POST',
      url,
      payload,
      headers: cookie ? { cookie } : {},
    });
  const api = (
    method: 'GET' | 'POST' | 'PATCH',
    url: string,
    payload?: object,
    as = device,
  ) => t.api(as, { method, url: `/api/v1${url}`, payload });

  const marked = async (id: number) => {
    const row = (await garmentRow(t, id))!;
    return {
      lookingFor: row.lookingForAt !== null,
      budget: row.lookingForBudget,
    };
  };

  /** As the form saves one: its category, the marker and the tick, no link, no photo. */
  const lookFor = async (
    fields: Record<string, unknown> = {},
    { query = '', cookie }: { query?: string; cookie?: string } = {},
  ) => {
    const res = await post(
      `/wardrobe${query}`,
      {
        category: 'outerwear',
        to: 'wishlist',
        wishlist: '1',
        looking: '1',
        lookingFor: 'true',
        ...fields,
      },
      cookie,
    );
    expect(res.statusCode, res.body).toBe(302);
    return Number(/^\/wardrobe\/(\d+)/.exec(String(res.headers.location))![1]);
  };

  const shareWith = async (email: string, permission: 'VIEW' | 'MANAGE') => {
    const cookie = await t.register(email);
    const invite = await createInvite(t.db, ownerId, permission);
    const joined = await acceptInvite(
      t.db,
      invite.inviteToken,
      await userIdOf(t, email),
    );
    expect(joined).toBeTruthy();
    return { cookie, token: (await deviceToken(t, { email })).token };
  };

  const outfitWith = async (name: string, ids: number[]) => {
    const res = await post('/outfits', {
      name,
      notes: '',
      category: ids.map(() => 'tops'),
      garmentId: ids.map(String),
    });
    expect(res.statusCode, res.body).toBe(302);
    return Number(/^\/outfits\/(\d+)/.exec(String(res.headers.location))![1]);
  };

  beforeAll(async () => {
    t = await createTestApp();
    ownerId = t.owner.id;
    device = (await deviceToken(t)).token;
    agent = await createAccessToken(t, { name: 'Stylist' });
    viewer = await shareWith('looking-viewer@example.com', 'VIEW');
    manager = await shareWith('looking-manager@example.com', 'MANAGE');
    tee = await createGarment(t, { name: 'White tee', category: 'tops' });
    jeans = await createGarment(t, { name: 'Raw jeans', category: 'bottoms' });
    shoes = await createGarment(t, { name: 'Sneakers', category: 'footwear' });
  });

  beforeEach(async () => {
    coat = await lookFor({ name: 'Wool coat', lookingForBudget: BUDGET });
  });

  afterAll(async () => {
    await t?.cleanup();
  });

  describe('adding and editing one', () => {
    it('is saved with its category alone, in its own group of the Wishlist', async () => {
      const id = await lookFor();
      expect(await marked(id)).toEqual({ lookingFor: true, budget: null });
      const plain = await createWishlistItem(t, { name: 'Linen shirt' });

      const page = (await get('/wardrobe/wishlist')).body;
      const group = /data-inbox-section="looking-for"[\s\S]*?<\/ul>/.exec(
        page,
      )![0];
      expect(group).toContain(`data-looking-for="${id}"`);
      expect(group).toContain(`data-looking-for="${coat}"`);
      expect(group).toContain(`Up to $${BUDGET}`);
      expect(group).not.toContain(`/wardrobe/${plain}"`);
      const own = page.slice(page.indexOf(group) + group.length);
      expect(own).toContain('Linen shirt');
      expect(own).not.toContain('Wool coat');
    });

    it('the form is reached ticked, with no link asked for; the plain wishlist form is not ticked', async () => {
      const wishlist = unescapeHtml((await get('/wardrobe/wishlist')).body);
      expect(wishlist).toContain('/wardrobe/new?to=wishlist&looking=1');
      const tick = (body: string) =>
        /<input[^>]*name="lookingFor"[^>]*>/.exec(body)?.[0];
      const looking = (await get('/wardrobe/new?to=wishlist&looking=1')).body;
      expect(tick(looking)).toContain('checked');
      expect(looking).not.toContain('/wardrobe/add-from-link');
      const plain = (await get('/wardrobe/new?to=wishlist')).body;
      expect(tick(plain)).not.toContain('checked');
      expect(tick((await get('/wardrobe/new')).body)).toBeUndefined();
    });

    it('a refused form keeps the tick and the budget, and says what is wrong with it', async () => {
      const res = await post('/wardrobe', {
        category: 'outerwear',
        to: 'wishlist',
        wishlist: '1',
        looking: '1',
        lookingFor: 'true',
        lookingForBudget: 'lots',
      });
      expect(res.statusCode).toBe(400);
      expect(res.body).toContain('Enter a price such as 49.90');
      expect(res.body).toContain('value="lots"');
      expect(res.body).toMatch(/<input[^>]*name="lookingFor"[^>]*checked/);
    });

    it('a form that does not know it leaves the mark and the budget alone', async () => {
      // The edit form as cached before #1535: no `looking` marker.
      const res = await post(`/wardrobe/${coat}`, {
        name: 'Long wool coat',
        category: 'outerwear',
        wishlist: '1',
        product: '1',
        sourceUrl: 'https://shop.example/coat',
      });
      expect(res.statusCode, res.body).toBe(302);
      expect((await garmentRow(t, coat))!.name).toBe('Long wool coat');
      expect(await marked(coat)).toEqual({ lookingFor: true, budget: BUDGET });
    });

    it('saved unticked it is an ordinary wishlist item, its budget gone', async () => {
      const res = await post(`/wardrobe/${coat}`, {
        name: 'Wool coat',
        category: 'outerwear',
        wishlist: '1',
        looking: '1',
        lookingForBudget: BUDGET,
      });
      expect(res.statusCode, res.body).toBe(302);
      expect(await marked(coat)).toEqual({ lookingFor: false, budget: null });
      expect((await garmentRow(t, coat))!.status).toBe('wishlist');
    });

    it('"Bought it" clears both, and it is a closet garment', async () => {
      const res = await post(`/wardrobe/${coat}/bought`, {
        acquiredOn: t.today(),
        price: '',
      });
      expect(res.statusCode, res.body).toBe(303);
      expect((await garmentRow(t, coat))!.status).toBe('closet');
      expect(await marked(coat)).toEqual({ lookingFor: false, budget: null });
    });

    it('a closet garment is never marked, whatever its form posts', async () => {
      const res = await post(`/wardrobe/${tee}`, {
        name: 'White tee',
        category: 'tops',
        looking: '1',
        lookingFor: 'true',
        lookingForBudget: '10',
      });
      expect(res.statusCode, res.body).toBe(302);
      expect(await marked(tee)).toEqual({ lookingFor: false, budget: null });
    });
  });

  describe('its mark', () => {
    it('is on its page and in an outfit, with its category’s outline and no "To buy"', async () => {
      const page = (await get(`/wardrobe/${coat}`)).body;
      expect(hasText(page, 'Looking for')).toBe(true);
      expect(page).toContain(`$${BUDGET}`);

      const look = await outfitWith('Winter walk', [tee, jeans, coat]);
      const view = (await get(`/outfits/${look}`)).body;
      expect(view).toContain('data-mark="looking-for"');
      expect(view).not.toContain('data-mark="to-buy"');
    });

    it('is on its Styling row', async () => {
      const look = await outfitWith('Winter styling', [tee, jeans, coat]);
      const rows = (await get(`/styling?outfit=${look}`)).body;
      expect(rows).toContain('data-mark="looking-for"');
      expect(rows).toContain('Wool coat');
    });
  });

  describe('never counts as owned', () => {
    it('is out of the closet, Ideas, insights and coverage', async () => {
      // The one piece of its category, so any read that took it would show it.
      const hat = await lookFor({ name: 'Felt fedora', category: 'headwear' });
      for (const url of [
        '/wardrobe',
        '/outfits/ideas',
        '/',
        '/wardrobe/insights',
      ]) {
        const res = await get(url);
        expect(res.statusCode, url).toBeLessThan(400);
        expect(res.body, url).not.toContain('Felt fedora');
        expect(res.body, url).not.toContain(`/wardrobe/${hat}"`);
      }
      const closet = await tool(t, agent, 'get_wardrobe');
      expect(JSON.stringify(closet)).not.toContain('Felt fedora');
      const covered = await tool<{ targets: object[] }>(
        t,
        agent,
        'get_closet_coverage',
        { targets: [{ name: 'A hat', category: 'headwear' }] },
      );
      expect(JSON.stringify(covered)).not.toContain('Felt fedora');
    });

    it('an outfit holding one is refused by the calendar and a trip', async () => {
      const look = await outfitWith('Winter plan', [tee, jeans, coat]);
      const day = addDays(t.today(), 3);
      const planned = await api('POST', '/calendar-entries', {
        outfitId: look,
        day,
      });
      expect(planned.statusCode, planned.body).toBe(409);
      const trip = await post('/trips', {
        name: 'Winter trip',
        destination: '',
        startsOn: day,
        endsOn: addDays(day, 2),
        notes: '',
      });
      const tripId = /^\/trips\/(\d+)/.exec(String(trip.headers.location))![1];
      const packed = await post(`/trips/${tripId}/outfits`, {
        outfitId: look,
      });
      expect(packed.statusCode, packed.body).toBe(409);
    });
  });

  describe('a share', () => {
    it('VIEW sees the mark and never the budget', async () => {
      const list = await get(
        `/wardrobe/wishlist?ownerId=${ownerId}`,
        viewer.cookie,
      );
      expect(list.body).toContain(`data-looking-for="${coat}"`);
      const page = await get(
        `/wardrobe/${coat}?ownerId=${ownerId}`,
        viewer.cookie,
      );
      expect(hasText(page.body, 'Looking for')).toBe(true);
      const answers = [
        list.body,
        page.body,
        (
          await api(
            'GET',
            `/garments/${coat}?ownerId=${ownerId}`,
            undefined,
            viewer.token,
          )
        ).body,
        (
          await api(
            'GET',
            `/wishlist?ownerId=${ownerId}`,
            undefined,
            viewer.token,
          )
        ).body,
        (
          await api(
            'GET',
            `/changes?ownerId=${ownerId}`,
            undefined,
            viewer.token,
          )
        ).body,
      ];
      for (const body of answers) expect(body).not.toContain(BUDGET);
      expect(answers[2]).toContain('"lookingFor":true');
      expect(answers[3]).toContain('"lookingFor":true');
    });

    it('MANAGE adds and edits one; VIEW cannot', async () => {
      const query = `?ownerId=${ownerId}`;
      const id = await lookFor(
        { name: 'Rain hat', lookingForBudget: '40' },
        { query, cookie: manager.cookie },
      );
      expect((await garmentRow(t, id))!.ownerId).toBe(ownerId);
      const edit = { lookingForBudget: '60.00' };
      const edited = await api(
        'PATCH',
        `/garments/${id}${query}`,
        edit,
        manager.token,
      );
      expect(edited.statusCode, edited.body).toBeLessThan(300);
      expect(await marked(id)).toEqual({ lookingFor: true, budget: '60.00' });
      const refused = await api(
        'PATCH',
        `/garments/${id}${query}`,
        edit,
        viewer.token,
      );
      expect(refused.statusCode).toBe(403);
    });
  });

  describe('the API', () => {
    it('adds, reads, syncs and clears one', async () => {
      const created = await api('POST', '/garments', {
        category: 'outerwear',
        destination: 'wishlist',
        lookingFor: true,
        lookingForBudget: '300.00',
      });
      expect(created.statusCode, created.body).toBe(201);
      const { id } = created.json<{ id: number }>();
      const read = async () =>
        (await api('GET', `/garments/${id}`)).json<Record<string, unknown>>();
      expect(await read()).toMatchObject({
        status: 'wishlist',
        lookingFor: true,
        lookingForBudget: '300.00',
      });
      const feed = (await api('GET', '/changes')).body;
      expect(feed).toContain('"lookingForBudget":"300.00"');

      const cleared = await api('PATCH', `/garments/${id}`, {
        lookingFor: false,
      });
      expect(cleared.statusCode, cleared.body).toBeLessThan(300);
      const after = await read();
      expect(after.lookingFor).toBe(false);
      expect(after).not.toHaveProperty('lookingForBudget');
    });

    it('refuses the mark on a closet garment or a suggestion, and a budget without the mark, naming the field', async () => {
      const pick = await createWishlistItem(t, { name: 'Agent coat' });
      expect(
        await markSuggestion(t.db, ownerId, pick, {
          tokenId: null,
          groupId: null,
          note: null,
          rank: null,
        }),
      ).toBe('marked');
      const plain = await createWishlistItem(t, { name: 'Plain coat' });
      const cases: [ReturnType<typeof api>, string][] = [
        [api('PATCH', `/garments/${tee}`, { lookingFor: true }), 'lookingFor'],
        [api('PATCH', `/garments/${pick}`, { lookingFor: true }), 'lookingFor'],
        [
          api('PATCH', `/garments/${plain}`, { lookingForBudget: '10.00' }),
          'lookingForBudget',
        ],
        [
          api('POST', '/garments', { category: 'tops', lookingFor: true }),
          'lookingFor',
        ],
      ];
      for (const [answer, field] of cases) {
        const problem = expectProblem(await answer, 400, 'validation');
        expect(JSON.stringify(problem)).toContain(`/${field}"`);
      }
      for (const id of [tee, pick, plain]) {
        expect(await marked(id)).toEqual({ lookingFor: false, budget: null });
      }
    });

    it('a piece looked for never becomes an agent’s option', async () => {
      expect(
        await markSuggestion(t.db, ownerId, coat, {
          tokenId: null,
          groupId: null,
          note: null,
          rank: null,
        }),
      ).not.toBe('marked');
      expect(await marked(coat)).toEqual({ lookingFor: true, budget: BUDGET });
    });
  });

  describe('the agent', () => {
    it('records one as its own, styles with it, and reads it back in the context', async () => {
      const { garment: saved } = await tool<{ garment: { id: number } }>(
        t,
        agent,
        'create_garment',
        {
          destination: 'wishlist',
          name: 'Camel overcoat',
          category: 'outerwear',
          lookingFor: true,
          lookingForBudget: 250,
        },
      );
      expect(saved).toMatchObject({
        status: 'wishlist',
        lookingFor: true,
        lookingForBudget: '250.00',
      });
      const [row] = await t.db
        .select({ by: garment.addedByTokenId, suggested: garment.suggestedAt })
        .from(garment)
        .where(eq(garment.id, saved.id));
      expect(row.by).not.toBeNull();
      expect(row.suggested).toBeNull();

      const sessionId = await startSession(t, agent);
      const proposed = await tool<{ id: number }>(t, agent, 'suggest_outfit', {
        sessionId,
        name: 'Camel layers',
        garmentIds: [tee, jeans, shoes, saved.id],
      });
      const look = await tool(t, agent, 'get_outfit', { id: proposed.id });
      expect(JSON.stringify(look)).toContain('"lookingFor":true');
      expect(await t.db.$count(outfit, eq(outfit.name, 'Camel layers'))).toBe(
        1,
      );

      const context = await tool<{ lookingFor: Record<string, unknown>[] }>(
        t,
        agent,
        'get_styling_context',
        { sections: ['lookingFor'] },
      );
      expect(context.lookingFor).toContainEqual(
        expect.objectContaining({
          id: saved.id,
          name: 'Camel overcoat',
          category: 'outerwear',
          lookingForBudget: '250.00',
        }),
      );
      const wishlist = await tool(t, agent, 'list_wishlist');
      expect(JSON.stringify(wishlist)).toContain('"lookingFor":true');
      const inbox = (await get('/wardrobe/wishlist')).body;
      expect(inbox).toContain('Stylist');
    });

    it('update_garment sets and clears it; the closet and a suggestion are refused', async () => {
      await tool(t, agent, 'update_garment', {
        id: coat,
        lookingForBudget: 200,
      });
      expect(await marked(coat)).toEqual({
        lookingFor: true,
        budget: '200.00',
      });
      await tool(t, agent, 'update_garment', { id: coat, lookingFor: false });
      expect(await marked(coat)).toEqual({ lookingFor: false, budget: null });
      const refusals = [
        await callTool(t, agent, 'update_garment', {
          id: tee,
          lookingFor: true,
        }),
        await callTool(t, agent, 'create_garment', {
          destination: 'closet',
          category: 'tops',
          lookingFor: true,
        }),
      ];
      for (const { isError } of refusals) expect(isError).toBe(true);
      expect(await marked(tee)).toEqual({ lookingFor: false, budget: null });
    });

    it('a shared wardrobe’s context has what its owner looks for, without the budget', async () => {
      const viewerAgent = await createAccessToken(t, {
        name: 'Theirs',
        cookie: viewer.cookie,
      });
      const context = await tool<{ lookingFor: { id: number }[] }>(
        t,
        viewerAgent,
        'get_styling_context',
        { sections: ['lookingFor'], ownerId },
      );
      expect(context.lookingFor.map(({ id }) => id)).toContain(coat);
      expect(JSON.stringify(context)).not.toContain(BUDGET);
    });
  });
});
