import { PassThrough } from 'node:stream';
import { and, eq, inArray } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  garment,
  optionGroup,
  outfit,
  outfitSlot,
  syncTombstone,
  user,
} from '../../src/db/schema';
import { runDeleteStaleProposals } from '../../src/maintenance/delete-stale-proposals';
import { decide, markSuggestion } from '../../src/web/wishlist/decisions';
import { deviceToken } from './api';
import { createGarment, createWishlistItem } from './garments';
import {
  asFixture,
  createTestApp,
  recordQueries,
  type TestApp,
  unescapeHtml,
  userIdOf,
} from './harness';
import { callTool, mintToken, tool } from './mcp';

/**
 * A session's outfits on its page (#1395, docs/plans/2026-12-15-session-
 * review.md section 5): the cards, those needing a replacement apart and
 * out of every count (the session's, Done's gate, Today's), Love and choose
 * its pieces, Change this and the agent hearing it as `revise`, the need
 * page's "in N of this session's outfits", and the one-off delete of stale
 * proposals (maintenance:delete-stale-proposals). Each test has an account
 * of its own; the matrix rows are authorization-outfits.routes.ts', the API
 * twins' counts api-statements.spec.ts'.
 */
describe('a session’s outfits', () => {
  let t: TestApp;
  let accounts = 0;

  beforeAll(async () => {
    t = await createTestApp();
  });

  afterAll(() => t?.cleanup());

  /** A new account with an agent token, a session, and its closet tee, jeans and shoes. */
  async function account() {
    const email = `session-outfits-${++accounts}@example.com`;
    const cookie = await t.register(email);
    const userId = await userIdOf(t, email);
    const minted = await mintToken(t, userId, 'Stylist');
    if (!minted.created) throw new Error('No token');
    const call = <T>(name: string, args: Record<string, unknown> = {}) =>
      tool<T>(t, minted.token, name, args);
    const closet = (name: string, category: string) =>
      createGarment(t, { name, category, cookie });
    const tee = await closet('Tee', 'tops');
    const jeans = await closet('Jeans', 'bottoms');
    const shoes = await closet('Shoes', 'footwear');
    const session = (
      await call<{ id: number }>('start_session', { title: 'Office layers' })
    ).id;
    let picks = 0;
    return {
      email,
      userId,
      cookie,
      token: minted.token,
      tokenId: minted.id,
      call,
      session,
      tee,
      jeans,
      shoes,
      need: async (name: string) =>
        (
          await call<{ id: number }>('create_option_group', {
            name,
            sessionId: session,
          })
        ).id,
      /** A pick of the need, by the agent's token. */
      pick: async (groupId: number, name: string, category = 'outerwear') => {
        const id = await createWishlistItem(t, {
          name,
          category,
          listedPrice: '120',
          sourceUrl: `https://shop.example/p/${userId}-${++picks}`,
          cookie,
        });
        expect(
          await markSuggestion(t.db, userId, id, {
            tokenId: minted.id,
            groupId,
            note: null,
            rank: null,
          }),
        ).toBe('marked');
        return id;
      },
      outfit: async (garmentIds: number[], name?: string) =>
        (
          await call<{ id: number }>('suggest_outfit', {
            garmentIds,
            sessionId: session,
            name,
          })
        ).id,
      get: async (url: string) =>
        unescapeHtml(
          (await t.inject({ method: 'GET', url, headers: { cookie } })).body,
        ),
      post: (url: string, payload: Record<string, string> = {}) =>
        t.inject({ method: 'POST', url, payload, headers: { cookie } }),
    };
  }
  type Account = Awaited<ReturnType<typeof account>>;

  const pageOf = (a: Account) => `/wardrobe/wishlist/sessions/${a.session}`;

  const outfitRow = async (id: number) =>
    (await t.db.select().from(outfit).where(eq(outfit.id, id)))[0];

  const counts = async (a: Account) => {
    const { sessions } = await a.call<{
      sessions: {
        id: number;
        counts: { outfitsWaiting: number; decided: number };
      }[];
    }>('list_sessions');
    return sessions.find((s) => s.id === a.session)!.counts;
  };

  /** One card's markup: up to the next card. */
  const cardOf = (html: string, id: number) => {
    const start = html.indexOf(`data-agent-outfit="${id}"`);
    if (start === -1) return undefined;
    const next = html.indexOf('data-agent-outfit="', start + 1);
    return html.slice(start, next === -1 ? undefined : next);
  };

  it('lists its outfits; one holding a piece gone waits on the agent: apart, and out of the counts, Done’s gate and Today', async () => {
    const a = await account();
    const coats = await a.need('A coat');
    const coat = await a.pick(coats, 'Wool coat');
    const scarves = await a.need('A scarf');
    const scarf = await a.pick(scarves, 'Grey scarf', 'accessories');
    const waiting = await a.outfit([a.tee, a.jeans, coat], 'Office');
    const broken = await a.outfit([a.tee, a.jeans, scarf], 'Cold office');
    await a.call('finish_round', { sessionId: a.session, summary: 'Two' });
    expect(await counts(a)).toMatchObject({ outfitsWaiting: 2 });

    // The owner sets the scarf aside: its outfit can't be worn as proposed.
    expect(
      (await a.post(`/wardrobe/${scarf}/dismiss`, { reason: 'colour' }))
        .statusCode,
    ).toBe(303);
    expect(await counts(a)).toEqual(
      expect.objectContaining({ outfitsWaiting: 1, decided: 0 }),
    );
    const html = await a.get(pageOf(a));
    expect(html).toContain('1 outfit to look at');
    const replace = html.indexOf('data-agent-replace=');
    expect(html.indexOf(`data-agent-outfit="${waiting}"`)).toBeLessThan(
      replace,
    );
    expect(html.indexOf(`data-agent-outfit="${broken}"`)).toBeGreaterThan(
      replace,
    );
    expect(cardOf(html, broken)).toContain(
      'Needs a replacement: Grey scarf was set aside',
    );
    // The Outfits tab: a line for the session; a link from before (#1359's
    // filter, a reaction's toast on it) lands on the session's outfits.
    expect(await a.get('/outfits')).toContain(
      'Office layers: 1 outfit to look at, 1 needs a replacement',
    );
    const before = await t.inject({
      method: 'GET',
      url: `/outfits?session=${a.session}&decided=love`,
      headers: { cookie: a.cookie },
    });
    expect(before.statusCode).toBe(302);
    expect(before.headers.location).toBe(
      `${pageOf(a)}?decided=love#session-outfits`,
    );
    const today = await a.get('/');
    expect(today).toContain(`data-today-session="${a.session}"`);
    expect(today).toContain(
      'Office layers</p><p class="truncate text-xs text-muted">1 outfit',
    );

    // Decide the rest: the coat need set aside, then the outfit holding it
    // needs a replacement too, and nothing waits on the owner.
    expect(
      (
        await a.post(`/wardrobe/wishlist/needs/${coats}/dismiss`, {
          reason: 'not_now',
        })
      ).statusCode,
    ).toBe(303);
    expect(
      (
        await a.post(`/wardrobe/wishlist/needs/${scarves}/dismiss`, {
          reason: 'not_now',
        })
      ).statusCode,
    ).toBe(303);
    expect(await counts(a)).toMatchObject({ outfitsWaiting: 0 });
    expect(await a.get('/')).not.toContain(`data-today-session="${a.session}"`);
    // Done is the session's move now, and the machine takes it.
    const done = await a.post(`${pageOf(a)}/done`, { returnTo: pageOf(a) });
    expect(done.statusCode, done.body).toBe(303);
    // The proposals stay proposed, on the session's page; the tab's line
    // goes with the open session, as nothing there is the owner's to do.
    expect((await outfitRow(broken)).reaction).toBe('proposed');
    expect(cardOf(await a.get(pageOf(a)), broken)).toBeDefined();
    expect(await a.get('/outfits')).not.toContain(
      `data-agent-session="${a.session}"`,
    );
  });

  it('Love and choose its pieces: loved, each open need’s option chosen', async () => {
    const a = await account();
    const coats = await a.need('A coat');
    const coat = await a.pick(coats, 'Wool coat');
    const otherCoat = await a.pick(coats, 'Rain coat');
    const scarves = await a.need('A scarf');
    const scarf = await a.pick(scarves, 'Grey scarf', 'accessories');
    const look = await a.outfit([a.tee, coat, scarf], 'Layered');

    const res = await a.post(`/outfits/${look}/love-and-choose`, {
      returnTo: pageOf(a),
    });
    expect(res.statusCode).toBe(303);
    expect(res.headers.location).toBe(`${pageOf(a)}?decided=love-chose`);
    expect(await outfitRow(look)).toMatchObject({ reaction: 'loved' });
    const needs = await t.db
      .select({
        id: optionGroup.id,
        status: optionGroup.status,
        resolvedGarmentId: optionGroup.resolvedGarmentId,
      })
      .from(optionGroup)
      .where(inArray(optionGroup.id, [coats, scarves]))
      .orderBy(optionGroup.id);
    expect(needs).toEqual([
      { id: coats, status: 'resolved', resolvedGarmentId: coat },
      { id: scarves, status: 'resolved', resolvedGarmentId: scarf },
    ]);
    const [rain] = await t.db
      .select({ reason: garment.dismissedReason })
      .from(garment)
      .where(eq(garment.id, otherCoat));
    expect(rain.reason).toBe('chose_another');
    expect(t.logs.ops('outfit.reacted')).toContainEqual(
      expect.objectContaining({
        outfitId: look,
        event: 'love-and-choose',
        from: 'proposed',
        to: 'loved',
        chosen: [coat, scarf],
      }),
    );
    // Loved already: a second tap is the stale 409, nothing written.
    expect(
      (await a.post(`/outfits/${look}/love-and-choose`, {})).statusCode,
    ).toBe(409);

    // The API twin answers what it chose, by name.
    const boots = await a.need('Boots');
    const boot = await a.pick(boots, 'Chelsea boots', 'footwear');
    const second = await a.outfit([a.tee, a.jeans, boot], 'Booted');
    const { token } = await deviceToken(t, { email: a.email });
    const api = await t.api(token, {
      method: 'POST',
      url: `/api/v1/outfits/${second}/love-and-choose`,
    });
    expect(api.statusCode, api.body).toBe(200);
    expect(api.json()).toEqual({
      from: 'proposed',
      to: 'loved',
      complete: false,
      chosen: [{ garmentId: boot, name: 'Chelsea boots', needId: boots }],
    });

    // Eight, the same for any count of pieces: the session; the owner
    // transaction's begin, lock and commit; the outfit locked with its
    // pieces read; decideMany's read and write; the love.
    const hats = await a.need('A hat');
    const hat = await a.pick(hats, 'Wool hat', 'accessories');
    const belts = await a.need('A belt');
    const belt = await a.pick(belts, 'Woven belt', 'accessories');
    const third = await a.outfit([a.tee, hat, belt], 'Hat and belt');
    const recorded = await recordQueries(() =>
      a.post(`/outfits/${third}/love-and-choose`, { returnTo: pageOf(a) }),
    );
    expect(recorded.statements).toBe(8);
  });

  it('Love and choose refuses an outfit needing a replacement: a 409 naming the piece gone, page and API, nothing written (#1411)', async () => {
    const a = await account();
    const coats = await a.need('A coat');
    const coat = await a.pick(coats, 'Wool coat');
    const scarves = await a.need('A scarf');
    const scarf = await a.pick(scarves, 'Grey scarf', 'accessories');
    const look = await a.outfit([a.tee, coat, scarf], 'Layered');
    expect(
      (await a.post(`/wardrobe/${scarf}/dismiss`, { reason: 'colour' }))
        .statusCode,
    ).toBe(303);
    // Another option of its need chosen sets the piece aside too (chose_another).
    const hats = await a.need('A hat');
    const hat = await a.pick(hats, 'Wool hat', 'accessories');
    const beret = await a.pick(hats, 'Beret', 'accessories');
    const hatted = await a.outfit([a.tee, a.jeans, hat], 'Hatted');
    expect(
      (await decide(t.db, a.userId, { kind: 'choose', garmentId: beret })).ok,
    ).toBe(true);
    expect(
      (await a.post(`/outfits/${hatted}/love-and-choose`, {})).statusCode,
    ).toBe(409);

    const sentence =
      'This outfit needs a replacement for Grey scarf. Edit it in Styling, or say Not for me.';
    const page = await a.post(`/outfits/${look}/love-and-choose`, {
      returnTo: pageOf(a),
    });
    expect(page.statusCode).toBe(409);
    expect(unescapeHtml(page.body)).toContain(sentence);
    const { token } = await deviceToken(t, { email: a.email });
    const api = await t.api(token, {
      method: 'POST',
      url: `/api/v1/outfits/${look}/love-and-choose`,
    });
    expect(api.statusCode, api.body).toBe(409);
    expect(api.json()).toMatchObject({ detail: sentence });
    // Nothing written: still proposed, the coat's need still open.
    expect(await outfitRow(look)).toMatchObject({ reaction: 'proposed' });
    expect(await outfitRow(hatted)).toMatchObject({ reaction: 'proposed' });
    const [coatNeed] = await t.db
      .select({ status: optionGroup.status })
      .from(optionGroup)
      .where(eq(optionGroup.id, coats));
    expect(coatNeed.status).toBe('open');
  });

  it('Love and choose refuses two options of one need as alternatives: the card leads to Styling, page and API 409, nothing written (#1411)', async () => {
    const a = await account();
    const scarves = await a.need('A scarf');
    const scarf = await a.pick(scarves, 'Grey scarf', 'accessories');
    const navyScarf = await a.pick(scarves, 'Navy scarf', 'accessories');
    const look = await a.outfit([a.tee, a.jeans, scarf, navyScarf], 'Scarves');
    const plain = await a.outfit([a.tee, a.jeans, scarf], 'One scarf');

    const html = await a.get(pageOf(a));
    const card = cardOf(html, look)!;
    expect(card).toContain('data-agent-primary="alternatives"');
    expect(card).not.toContain('/love-and-choose');
    expect(cardOf(html, plain)).toContain(
      'data-agent-primary="love-and-choose"',
    );

    const sentence =
      'This outfit holds more than one option for A scarf. Edit it in Styling to keep one, then love it.';
    const page = await a.post(`/outfits/${look}/love-and-choose`, {
      returnTo: pageOf(a),
    });
    expect(page.statusCode).toBe(409);
    expect(unescapeHtml(page.body)).toContain(sentence);
    const { token } = await deviceToken(t, { email: a.email });
    const api = await t.api(token, {
      method: 'POST',
      url: `/api/v1/outfits/${look}/love-and-choose`,
    });
    expect(api.statusCode, api.body).toBe(409);
    expect(api.json()).toMatchObject({ detail: sentence });
    expect(await outfitRow(look)).toMatchObject({ reaction: 'proposed' });
    const [need] = await t.db
      .select({ status: optionGroup.status })
      .from(optionGroup)
      .where(eq(optionGroup.id, scarves));
    expect(need.status).toBe('open');
  });

  it('Change this sends the note back: the agent hears `revise` with it', async () => {
    const a = await account();
    const look = await a.outfit([a.tee, a.jeans, a.shoes], 'Plain');
    expect(
      (await a.post(`/outfits/${look}/change`, { note: '   ' })).statusCode,
    ).toBe(400);
    expect((await a.post(`/outfits/${look}/change`, {})).statusCode).toBe(400);
    const res = await a.post(`/outfits/${look}/change`, {
      note: ' Warmer shoes, please ',
      returnTo: pageOf(a),
    });
    expect(res.headers.location).toBe(`${pageOf(a)}?decided=change`);
    expect(await outfitRow(look)).toMatchObject({
      reaction: 'revise',
      ownerNote: 'Warmer shoes, please',
    });
    expect(cardOf(await a.get(pageOf(a)), look)).toContain(
      'You asked: Warmer shoes, please',
    );
    // Sent back already: the machine takes no second Change this.
    expect(
      (await a.post(`/outfits/${look}/change`, { note: 'Again' })).statusCode,
    ).toBe(409);
    const feedback = await a.call<{
      outfits: { outfitId: number; reaction: string; ownerNote: string }[];
    }>('get_suggestion_feedback');
    expect(feedback.outfits).toContainEqual(
      expect.objectContaining({
        outfitId: look,
        reaction: 'revise',
        ownerNote: 'Warmer shoes, please',
      }),
    );

    // The API twin: `change` with its note, a blank one a 400.
    const other = await a.outfit([a.tee, a.shoes], 'Tee and shoes');
    const { token } = await deviceToken(t, { email: a.email });
    const reacted = (payload: Record<string, unknown>) =>
      t.api(token, {
        method: 'POST',
        url: `/api/v1/outfits/${other}/reactions`,
        payload,
      });
    expect((await reacted({ event: 'change', note: ' ' })).statusCode).toBe(
      400,
    );
    const api = await reacted({ event: 'change', note: 'Brighter' });
    expect(api.json()).toEqual({
      from: 'proposed',
      to: 'revise',
      complete: true,
    });
  });

  /** What a revision may write: the outfit's row and its slots. */
  const stored = async (id: number) => ({
    row: await outfitRow(id),
    garments: (
      await t.db
        .select({ garmentId: outfitSlot.garmentId })
        .from(outfitSlot)
        .where(eq(outfitSlot.outfitId, id))
        .orderBy(outfitSlot.position)
    ).map((slot) => slot.garmentId),
  });

  const feedbackOf = async (a: Account) =>
    (
      await a.call<{ outfits: { outfitId: number; reaction: string }[] }>(
        'get_suggestion_feedback',
      )
    ).outfits;

  it('Change this makes it the agent’s turn; suggest_outfit with outfitId revises it in place', async () => {
    const a = await account();
    const boots = await createGarment(t, {
      name: 'Boots',
      category: 'footwear',
      cookie: a.cookie,
    });
    const look = await a.outfit([a.tee, a.jeans, a.shoes], 'Plain');
    await a.call('finish_round', { sessionId: a.session, summary: 'One' });
    await a.post(`/outfits/${look}/change`, { note: 'Warmer shoes' });
    expect((await a.post(`/outfits/${look}/share`)).statusCode).toBeLessThan(
      400,
    );
    expect((await outfitRow(look)).shareableId).not.toBeNull();

    // Sent back: apart, out of the counts and Today, Love and Not for me kept.
    expect(await counts(a)).toMatchObject({ outfitsWaiting: 0, decided: 0 });
    expect(await a.get('/')).not.toContain(`data-today-session="${a.session}"`);
    expect(await a.get('/outfits')).toContain(
      'Office layers: 1 sent back to your agent',
    );
    const before = await a.get(pageOf(a));
    expect(before.indexOf(`data-agent-outfit="${look}"`)).toBeGreaterThan(
      before.indexOf('data-agent-sent-back='),
    );
    expect(cardOf(before, look)).toContain(`/outfits/${look}/love`);
    expect(cardOf(before, look)).toContain(`/outfits/${look}/dismiss`);

    // The same garments answer nothing.
    const same = await callTool(t, a.token, 'suggest_outfit', {
      outfitId: look,
      garmentIds: [a.tee, a.jeans, a.shoes],
    });
    expect(same.value.error).toContain('has these garments already');

    const revision = {
      outfitId: look,
      garmentIds: [a.tee, a.jeans, boots],
      note: 'With boots',
    };
    const dry = await a.call('suggest_outfit', { ...revision, dryRun: true });
    expect(dry).toMatchObject({ wouldPropose: true, refusal: null });
    expect((await outfitRow(look)).reaction).toBe('revise');
    expect(await a.call('suggest_outfit', revision)).toEqual({ id: look });

    expect(await stored(look)).toMatchObject({
      row: {
        reaction: 'proposed',
        reactedAt: null,
        ownerNote: 'Warmer shoes',
        proposalNote: 'With boots',
        name: 'Plain',
        sessionId: a.session,
        // The link showed the old shoes: it ends with them.
        shareableId: null,
      },
      garments: [a.tee, a.jeans, boots],
    });
    // One outfit, waiting again; no undone decision to report.
    expect(await counts(a)).toMatchObject({ outfitsWaiting: 1 });
    expect(await feedbackOf(a)).toEqual([]);
    const card = cardOf(await a.get(pageOf(a)), look);
    expect(card).toContain('You asked: Warmer shoes');
    expect(await a.get(`/outfits/${look}`)).toContain(
      'You asked: Warmer shoes',
    );

    // Still proposed, the same garments change the words alone.
    await a.call('suggest_outfit', { ...revision, name: 'Booted' });
    expect((await outfitRow(look)).name).toBe('Booted');

    await a.post(`/outfits/${look}/love`, { returnTo: pageOf(a) });
    expect((await outfitRow(look)).reaction).toBe('loved');
    const done = await a.post(`${pageOf(a)}/done`, { returnTo: pageOf(a) });
    expect(done.statusCode, done.body).toBe(303);
  });

  it('revises a loved one with a piece to buy: proposed again', async () => {
    const a = await account();
    const coat = await a.pick(await a.need('A coat'), 'Wool coat');
    const look = await a.outfit([a.tee, a.jeans, coat]);
    await a.post(`/outfits/${look}/love`);
    await a.call('suggest_outfit', {
      outfitId: look,
      garmentIds: [a.tee, a.shoes, coat],
    });
    expect((await stored(look)).row).toMatchObject({
      reaction: 'proposed',
      reactedAt: null,
    });
  });

  it('revises one needing a replacement, never keeping the piece set aside', async () => {
    const a = await account();
    const scarves = await a.need('A scarf');
    const scarf = await a.pick(scarves, 'Grey scarf', 'accessories');
    const look = await a.outfit([a.tee, a.jeans, scarf], 'Cold office');
    await a.post(`/wardrobe/${scarf}/dismiss`, { reason: 'colour' });
    const kept = { outfitId: look, garmentIds: [a.tee, a.shoes, scarf] };
    const before = await stored(look);
    for (const args of [kept, { ...kept, dryRun: true }]) {
      const answer = await callTool(t, a.token, 'suggest_outfit', args);
      expect(JSON.stringify(answer.value)).toContain('Grey scarf');
    }
    expect(await stored(look)).toEqual(before);

    await a.call('suggest_outfit', {
      outfitId: look,
      garmentIds: [a.tee, a.jeans, a.shoes],
    });
    expect((await stored(look)).garments).toEqual([a.tee, a.jeans, a.shoes]);
    expect(await counts(a)).toMatchObject({ outfitsWaiting: 1 });
    expect(await a.get(pageOf(a))).not.toContain('data-agent-replace=');
  });

  it('refuses a revision that is not the agent’s to make, writing nothing', async () => {
    const a = await account();
    const other = await account();
    const theirs = await other.outfit([other.tee, other.jeans]);
    const saved = await a.outfit([a.tee, a.jeans]);
    await a.post(`/outfits/${saved}/love`);
    const declined = await a.outfit([a.tee, a.shoes]);
    await a.post(`/outfits/${declined}/dismiss`, { reason: 'style' });
    const look = await a.outfit([a.jeans, a.shoes]);
    const elsewhere = (
      await a.call<{ id: number }>('start_session', { title: 'Weekend' })
    ).id;

    const refused = async (
      outfitId: number,
      garmentIds: number[],
      message: string,
      sessionId?: number,
    ) => {
      const before = await stored(outfitId);
      for (const dryRun of [false, true]) {
        const answer = await callTool(t, a.token, 'suggest_outfit', {
          outfitId,
          garmentIds,
          sessionId,
          ...(dryRun && { dryRun }),
        });
        expect(JSON.stringify(answer.value)).toContain(message);
      }
      expect(await stored(outfitId)).toEqual(before);
    };
    const all = [a.tee, a.jeans, a.shoes];
    await refused(theirs, all, 'Outfit not found');
    await refused(saved, all, 'owner’s own now');
    await refused(declined, all, 'set aside or withdrawn');
    await refused(look, [a.tee, a.jeans], `are outfit ${saved} already`);
    await refused(look, [a.tee, a.shoes], 'declined these garments');
    await refused(look, [a.tee, other.tee], 'Not saved');
    await refused(look, all, 'another session', elsewhere);

    await a.post(`/outfits/${look}/change`, { note: 'Add a top' });
    const done = await a.post(`${pageOf(a)}/done`, { returnTo: pageOf(a) });
    expect(done.statusCode, done.body).toBe(303);
    await refused(look, all, 'finished this session');
  });

  it('a need page says which of the session’s outfits hold each option', async () => {
    const a = await account();
    const coats = await a.need('A coat');
    const coat = await a.pick(coats, 'Wool coat');
    const rain = await a.pick(coats, 'Rain coat');
    const one = await a.outfit([a.tee, a.jeans, coat], 'One');
    const two = await a.outfit([a.tee, a.shoes, coat], 'Two');
    const html = await a.get(`/wardrobe/wishlist/needs/${coats}`);
    const option = (id: number) => {
      const start = html.indexOf(`data-option="${id}"`);
      const next = html.indexOf('data-option="', start + 1);
      return html.slice(start, next === -1 ? undefined : next);
    };
    expect(option(coat)).toContain('In 2 of this session’s outfits');
    expect(option(coat)).toContain(`href="${pageOf(a)}#agent-outfit-${one}"`);
    expect(option(coat)).toContain(`#agent-outfit-${two}"`);
    expect(option(rain)).not.toContain('data-in-session-outfits');
  });

  it('the session page reads its outfits in its own statement', async () => {
    const a = await account();
    await a.outfit([a.tee, a.jeans], 'One');
    await a.outfit([a.tee, a.shoes], 'Two');
    const recorded = await recordQueries(() =>
      t.inject({
        method: 'GET',
        url: pageOf(a),
        headers: { cookie: a.cookie },
      }),
    );
    // The session (the cookie's read), then the page's one statement.
    expect(recorded.statements).toBe(2);
  });

  describe('maintenance:delete-stale-proposals', () => {
    const run = async (args: string[]) => {
      const output = new PassThrough();
      const errors = new PassThrough();
      let stdout = '';
      let stderr = '';
      output.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
      errors.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
      const status = await runDeleteStaleProposals({
        args,
        db: t.db,
        output,
        errors,
        logger: t.logger,
      });
      return { status, stdout, stderr };
    };

    /** Withdraws `ids` as the agent did before #1387: the pieces alone, no cascade. */
    const withdrawBare = (a: Account, ids: number[]) =>
      asFixture(t.db, (tx) =>
        tx
          .update(garment)
          .set({
            dismissedAt: new Date(),
            dismissedReason: 'withdrawn',
            withdrawnByTokenId: a.tokenId,
          })
          .where(inArray(garment.id, ids)),
      );

    it('lists the stale proposals as a dry run, then deletes exactly them', async () => {
      const a = await account();
      const coats = await a.need('A coat');
      const coat = await a.pick(coats, 'Wool coat');
      const rain = await a.pick(coats, 'Rain coat');
      const scarves = await a.need('A scarf');
      const scarf = await a.pick(scarves, 'Grey scarf', 'accessories');
      const stale = await a.outfit([a.tee, coat, rain], 'Stale');
      const half = await a.outfit([a.tee, coat, scarf], 'Half gone');
      const loved = await a.outfit([a.jeans, rain], 'Loved');
      const own = await a.outfit([a.tee, a.jeans, a.shoes], 'Closet only');
      // Its need withdrawn whole, the pick left as it was (before #1387).
      const belts = await a.need('A belt');
      const belt = await a.pick(belts, 'Woven belt', 'accessories');
      const needGone = await a.outfit([a.jeans, belt], 'Need gone');
      // Its only piece set aside by the owner: it needs a replacement, the
      // agent's to make, so it is not stale.
      const hats = await a.need('A hat');
      const hat = await a.pick(hats, 'Wool hat', 'accessories');
      const ownerAside = await a.outfit([a.shoes, hat], 'Owner set aside');
      await a.post(`/wardrobe/${hat}/dismiss`, { reason: 'colour' });
      await a.post(`/outfits/${loved}/love`, {});
      await withdrawBare(a, [coat, rain]);
      await asFixture(t.db, (tx) =>
        tx
          .update(optionGroup)
          .set({
            status: 'dismissed',
            dismissedReason: 'withdrawn',
            decidedAt: new Date(),
            withdrawnByTokenId: a.tokenId,
          })
          .where(eq(optionGroup.id, belts)),
      );
      // Another owner's stale proposal: never this run's.
      const b = await account();
      const theirs = await b.pick(await b.need('A coat'), 'Their coat');
      const theirStale = await b.outfit([b.tee, theirs], 'Theirs');
      await withdrawBare(b, [theirs]);

      const dry = await run([a.email]);
      expect(dry.status).toBe(0);
      expect(dry.stdout).toBe(
        `${stale}\tStale\tsession ${a.session} (Office layers)\n` +
          `${needGone}\tNeed gone\tsession ${a.session} (Office layers)\n` +
          `2 stale proposals of user ${a.userId}; a dry run, nothing deleted. Run again with --apply to delete them.\n`,
      );
      expect(await outfitRow(stale)).toBeDefined();

      const [before] = await t.db
        .select({ revision: user.revision })
        .from(user)
        .where(eq(user.id, a.userId));
      const applied = await run([a.email, '--apply']);
      expect(applied.stdout).toContain(
        `Deleted 2 of 2 stale proposals of user ${a.userId}.`,
      );
      expect(await outfitRow(stale)).toBeUndefined();
      expect(await outfitRow(needGone)).toBeUndefined();
      for (const kept of [half, loved, own, ownerAside, theirStale]) {
        expect(await outfitRow(kept)).toBeDefined();
      }
      const tombstones = await t.db
        .select({
          resourceId: syncTombstone.resourceId,
          revision: syncTombstone.revision,
        })
        .from(syncTombstone)
        .where(
          and(
            eq(syncTombstone.ownerId, a.userId),
            eq(syncTombstone.resource, 'outfit'),
          ),
        )
        .orderBy(syncTombstone.resourceId);
      const [after] = await t.db
        .select({ revision: user.revision })
        .from(user)
        .where(eq(user.id, a.userId));
      expect(after.revision).toBe(before.revision + 1);
      expect(tombstones).toEqual([
        { resourceId: stale, revision: after.revision },
        { resourceId: needGone, revision: after.revision },
      ]);
      // Its pieces keep their own dismissal: the agent's "never again".
      const [kept] = await t.db
        .select({ reason: garment.dismissedReason })
        .from(garment)
        .where(eq(garment.id, coat));
      expect(kept.reason).toBe('withdrawn');
      expect(t.logs.ops('outfit.stale_proposals.deleted')).toContainEqual(
        expect.objectContaining({
          userId: a.userId,
          surface: 'cli',
          deleted: 2,
          outfitIds: [stale, needGone],
        }),
      );
      // Run again: nothing left to take.
      expect((await run([a.email, '--apply'])).stdout).toContain(
        'Deleted 0 of 0',
      );
    });

    it('refuses an unknown address and a malformed call', async () => {
      expect((await run(['nobody@example.com'])).status).toBe(1);
      expect((await run([])).status).toBe(2);
      expect((await run(['a@example.com', '--force'])).status).toBe(2);
    });
  });
});
