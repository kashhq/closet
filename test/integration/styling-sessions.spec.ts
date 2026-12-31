import { eq, inArray } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  garment,
  optionGroup,
  outfit,
  stylingSession,
} from '../../src/db/schema';
import { MAX_OPEN_SESSIONS } from '../../src/wardrobe/styling-sessions';
import { setGarmentStatus } from '../../src/web/wardrobe/status';
import {
  decide,
  markSuggestion,
  suggestionRoom,
} from '../../src/web/wishlist/decisions';
import { createGarment, createWishlistItem } from './garments';
import {
  asFixture,
  createTestApp,
  recordQueries,
  type TestApp,
  userIdOf,
} from './harness';
import { callTool, mintToken, tool } from './mcp';

/**
 * A styling session's Set aside, Done and Undo (#1359, PR B1; docs/plans/
 * 2026-11-30-styling-sessions.md sections 2.2, 2.5 and 6.3), through the
 * owner's page routes: what each move takes and refuses, the one instant
 * its items share and the Undo that finds exactly them, the statement count
 * that never grows with them, the outfits it restores exactly as they were,
 * the Undo its title or the open-session cap bars, and the readers that hear
 * no "never again" (nor a decision) in a Set aside. Also Returned's reopen and a need of its name since (#1367's
 * carry-over). The agent's withdraw_session and its Undo, and the outfits
 * withdraw_suggestion takes with a piece (#1383). The machine's every edge
 * is styling-sessions.spec.ts'; the API twins' counts
 * api-statements.spec.ts', its refusals the matrix's.
 * Each test has an account of its own.
 */

describe('styling sessions: the owner’s moves', () => {
  let t: TestApp;
  let accounts = 0;

  beforeAll(async () => {
    t = await createTestApp();
  });

  afterAll(() => t?.cleanup());

  /** A new account with an agent token of its own, and its closet tee and jeans. */
  async function agentAccount() {
    const email = `session-moves-${++accounts}@example.com`;
    const cookie = await t.register(email);
    const userId = await userIdOf(t, email);
    const minted = await mintToken(t, userId, 'Stylist');
    if (!minted.created) throw new Error('No token');
    const tee = await createGarment(t, {
      name: 'Tee',
      category: 'tops',
      cookie,
    });
    const jeans = await createGarment(t, {
      name: 'Jeans',
      category: 'bottoms',
      cookie,
    });
    const call = <T>(name: string, args: Record<string, unknown>) =>
      tool<T>(t, minted.token, name, args);
    return {
      userId,
      cookie,
      token: minted.token,
      tokenId: minted.id,
      tee,
      jeans,
      start: async (title: string) =>
        (await call<{ id: number }>('start_session', { title })).id,
      need: async (sessionId: number, name: string) =>
        (await call<{ id: number }>('create_option_group', { name, sessionId }))
          .id,
      outfit: async (sessionId: number, garmentIds: number[]) =>
        (
          await call<{ id: number }>('suggest_outfit', {
            garmentIds,
            sessionId,
          })
        ).id,
      call,
      /** A wishlist pick of the need, by the agent's token, with its link. */
      pick: async (
        groupId: number,
        name: string,
        sourceUrl: string,
        category = 'tops',
      ) => {
        const id = await createWishlistItem(t, {
          name,
          sourceUrl,
          category,
          cookie,
        });
        const marked = await markSuggestion(t.db, userId, id, {
          tokenId: minted.id,
          groupId,
          note: null,
          rank: null,
        });
        expect(marked).toBe('marked');
        return id;
      },
      post: (url: string, payload: Record<string, string> = {}) =>
        t.inject({ method: 'POST', url, payload, headers: { cookie } }),
    };
  }
  type Agent = Awaited<ReturnType<typeof agentAccount>>;

  const move = (agent: Agent, sessionId: number, event: string) =>
    agent.post(`/wardrobe/wishlist/sessions/${sessionId}/${event}`, {
      returnTo: '/wardrobe/wishlist',
    });

  const sessionRow = async (id: number) =>
    (
      await t.db
        .select({
          state: stylingSession.state,
          decidedAt: stylingSession.decidedAt,
        })
        .from(stylingSession)
        .where(eq(stylingSession.id, id))
    )[0];

  const needsOf = (ids: number[]) =>
    t.db
      .select({
        id: optionGroup.id,
        status: optionGroup.status,
        reason: optionGroup.dismissedReason,
        decidedAt: optionGroup.decidedAt,
      })
      .from(optionGroup)
      .where(inArray(optionGroup.id, ids))
      .orderBy(optionGroup.id);

  const outfitOf = async (id: number) =>
    (
      await t.db
        .select({
          reaction: outfit.reaction,
          reason: outfit.dismissedReason,
          ownerNote: outfit.ownerNote,
          setAsideFrom: outfit.setAsideFrom,
          reactedAt: outfit.reactedAt,
          sessionId: outfit.sessionId,
        })
        .from(outfit)
        .where(eq(outfit.id, id))
    )[0];

  const pickReason = async (id: number) =>
    (
      await t.db
        .select({ reason: garment.dismissedReason })
        .from(garment)
        .where(eq(garment.id, id))
    )[0].reason;

  /** The session's counts as list_sessions reports them. */
  const countsOf = async (agent: Agent, id: number) =>
    (
      await agent.call<{
        sessions: { id: number; counts: { decided: number } }[];
      }>('list_sessions', {})
    ).sessions.find((session) => session.id === id)?.counts;

  it('Set aside takes every waiting item at one instant in a constant count of statements; Undo restores exactly those, as they were', async () => {
    const agent = await agentAccount();
    // A session of one need: the count to match.
    const small = await agent.start('One need');
    await agent.need(small, 'A belt');
    const one = await recordQueries(() => move(agent, small, 'set-aside'));

    const work = await agent.start('Autumn office layers');
    const looking = await agent.need(work, 'A navy blazer');
    const picked = await agent.need(work, 'A wool scarf');
    const ownAside = await agent.need(work, 'A rain jacket');
    const withdrawn = await agent.need(work, 'A grey knit');
    const pick = await agent.pick(
      picked,
      'Scarf',
      'https://shop.example/scarf',
    );
    expect(
      (
        await agent.post(`/wardrobe/wishlist/needs/${ownAside}/dismiss`, {
          reason: 'not_now',
        })
      ).statusCode,
    ).toBe(303);
    await agent.call('withdraw_suggestion', { needId: withdrawn });
    const waitingOutfit = await agent.outfit(work, [agent.tee, agent.jeans]);
    const other = await createGarment(t, {
      name: 'Shirt',
      category: 'tops',
      cookie: agent.cookie,
    });
    const declinedOutfit = await agent.outfit(work, [other, agent.jeans]);
    await agent.post(`/outfits/${declinedOutfit}/dismiss`, { reason: 'style' });
    // Sent back with the owner's note, and loved with a piece to buy: both
    // still wait, and the Undo must give back the note and the love.
    const boots = await createGarment(t, {
      name: 'Boots',
      category: 'footwear',
      cookie: agent.cookie,
    });
    const revised = await agent.outfit(work, [agent.tee, boots]);
    const loved = await agent.outfit(work, [other, boots]);
    const reactedAt = new Date('2026-11-29T10:00:00Z');
    await asFixture(t.db, async (tx) => {
      await tx
        .update(outfit)
        .set({ reaction: 'revise', ownerNote: 'Warmer, please', reactedAt })
        .where(eq(outfit.id, revised));
      await tx
        .update(outfit)
        .set({ reaction: 'loved', reactedAt })
        .where(eq(outfit.id, loved));
      await tx
        .update(garment)
        .set({ status: 'wishlist' })
        .where(eq(garment.id, boots));
    });
    const waiting = [waitingOutfit, revised, loved];
    const asProposed = await Promise.all(waiting.map(outfitOf));
    const [before] = await needsOf([ownAside]);

    // Something waits: Done is refused, Set aside answers the toast.
    expect((await move(agent, work, 'done')).statusCode).toBe(409);
    const set = await recordQueries(() => move(agent, work, 'set-aside'));
    const res = await move(agent, work, 'set-aside');
    expect(res.statusCode).toBe(409);
    expect(set.statements).toBe(one.statements);

    const session = await sessionRow(work);
    expect(session.state).toBe('set_aside');
    const at = session.decidedAt;
    expect(await needsOf([looking, picked, ownAside, withdrawn])).toEqual([
      {
        id: looking,
        status: 'dismissed',
        reason: 'session_set_aside',
        decidedAt: at,
      },
      {
        id: picked,
        status: 'dismissed',
        reason: 'session_set_aside',
        decidedAt: at,
      },
      {
        id: ownAside,
        status: 'dismissed',
        reason: 'not_now',
        decidedAt: before.decidedAt,
      },
      {
        id: withdrawn,
        status: 'dismissed',
        reason: 'withdrawn',
        decidedAt: expect.any(Date),
      },
    ]);
    // Declined, each remembering where it was; its note and reacted_at
    // untouched (no owner's word: the feedback's "since" never moves).
    expect(await Promise.all(waiting.map(outfitOf))).toEqual(
      asProposed.map((row) => ({
        ...row,
        reaction: 'declined',
        reason: 'session_set_aside',
        setAsideFrom: row.reaction,
      })),
    );
    expect(await outfitOf(declinedOutfit)).toMatchObject({ reason: 'style' });
    // Decided is the owner's word alone: their not_now and style, never
    // the withdrawal or what the session's Set aside took.
    expect(await countsOf(agent, work)).toMatchObject({ decided: 2 });
    // Its pick is never written: hidden with its need.
    const [pickRow] = await t.db
      .select({ dismissedAt: garment.dismissedAt })
      .from(garment)
      .where(eq(garment.id, pick));
    expect(pickRow.dismissedAt).toBeNull();
    expect(t.logs.ops('session.set_aside')).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          sessionId: work,
          needs: 2,
          outfits: 3,
          surface: 'page',
        }),
      ]),
    );
    // The agent reads them apart from the owner's word.
    const listed = await agent.call<{
      setAside: { needs: { id: number }[] };
      sessionSetAside: { id: number }[];
    }>('list_suggestions', { sessionId: work });
    expect(
      listed.sessionSetAside.map((need) => need.id).sort((a, b) => a - b),
    ).toEqual([looking, picked].sort((a, b) => a - b));
    expect(listed.setAside.needs.map((need) => need.id)).toEqual([ownAside]);
    // A need's or an outfit's own Undo refuses one, and the session's page
    // (where its outfits are, #1395) offers none: it comes back with its session.
    expect(
      (await agent.post(`/wardrobe/wishlist/needs/${picked}/undo`)).statusCode,
    ).toBe(409);
    expect(
      (await agent.post(`/outfits/${waitingOutfit}/undo`)).statusCode,
    ).toBe(409);
    const tab = await t.inject({
      method: 'GET',
      url: `/wardrobe/wishlist/sessions/${work}`,
      headers: { cookie: agent.cookie },
    });
    expect(tab.body).toContain(
      `data-agent-set-aside-outfit="${waitingOutfit}"`,
    );
    expect(tab.body).not.toContain(`/outfits/${waitingOutfit}/undo`);
    expect(tab.body).toContain(`/outfits/${declinedOutfit}/undo`);

    const undo = await move(agent, work, 'undo');
    expect(undo.statusCode).toBe(303);
    expect(undo.headers.location).toBe(
      `/wardrobe/wishlist?decided=session-undo&subject=${work}`,
    );
    expect(await sessionRow(work)).toEqual({ state: 'open', decidedAt: null });
    expect(
      (await needsOf([looking, picked, ownAside, withdrawn])).map((n) => [
        n.status,
        n.reason,
      ]),
    ).toEqual([
      ['open', null],
      ['open', null],
      ['dismissed', 'not_now'],
      ['dismissed', 'withdrawn'],
    ]);
    expect(await Promise.all(waiting.map(outfitOf))).toEqual(asProposed);
    expect(await outfitOf(declinedOutfit)).toMatchObject({ reason: 'style' });
    // Neither move reads as an owner's reaction.
    const feedback = await agent.call<{ outfits: { outfitId: number }[] }>(
      'get_suggestion_feedback',
      { all: true },
    );
    // The owner's own words stand (their Not for me; the fixture's Change
    // this and Love); the proposal restored untouched is not one.
    expect(
      feedback.outfits.map((row) => row.outfitId).sort((a, b) => a - b),
    ).toEqual([declinedOutfit, revised, loved].sort((a, b) => a - b));
  });

  it('Undo refuses with a 409 while another open session has the title, or the open sessions are at the cap', async () => {
    const agent = await agentAccount();
    const office = await agent.start('Office');
    await agent.need(office, 'A belt');
    const shoes = await agent.start('Shoes');
    await agent.need(shoes, 'Loafers');
    for (const id of [office, shoes]) {
      expect((await move(agent, id, 'set-aside')).statusCode).toBe(303);
    }
    // The agent starts the title afresh, as a write's refusal tells it to.
    await agent.need(await agent.start('office'), 'A tie');

    const titled = await move(agent, office, 'undo');
    expect(titled.statusCode).toBe(409);
    expect(titled.body).toContain('Another open session has this title now');
    for (let n = 1; n < MAX_OPEN_SESSIONS; n++) {
      await agent.need(await agent.start(`Work ${n}`), `Need ${n}`);
    }
    const capped = await move(agent, shoes, 'undo');
    expect(capped.statusCode).toBe(409);
    expect(capped.body).toContain(
      `You have ${MAX_OPEN_SESSIONS} sessions open`,
    );
    for (const id of [office, shoes]) {
      expect((await sessionRow(id)).state).toBe('set_aside');
    }
  });

  it('Done only once nothing waits, Set aside only while something does; a choice not bought does not wait', async () => {
    const agent = await agentAccount();
    const work = await agent.start('Shoes');
    const need = await agent.need(work, 'White sneakers');
    const pick = await agent.pick(
      need,
      'Sneakers',
      'https://shop.example/sneakers',
    );
    expect((await agent.post(`/wardrobe/${pick}/choose`)).statusCode).toBe(303);

    expect((await move(agent, work, 'set-aside')).statusCode).toBe(409);
    const done = await move(agent, work, 'done');
    expect(done.headers.location).toBe(
      `/wardrobe/wishlist?decided=session-done&subject=${work}`,
    );
    expect((await sessionRow(work)).state).toBe('done');
    // Done writes nothing but the session: the choice stays to buy.
    expect((await needsOf([need]))[0].status).toBe('resolved');
    expect((await move(agent, work, 'done')).statusCode).toBe(409);
    expect((await move(agent, work, 'undo')).statusCode).toBe(303);
    expect(await sessionRow(work)).toEqual({ state: 'open', decidedAt: null });
    expect((await move(agent, work, 'undo')).statusCode).toBe(409);
  });

  it('a Set aside teaches no never again: its need, link and outfit come round in another session, and are no feedback; its Undo keeps what came round', async () => {
    const agent = await agentAccount();
    const first = await agent.start('Office');
    const blazer = await agent.need(first, 'A navy blazer');
    const url = 'https://shop.example/navy-blazer';
    await agent.pick(blazer, 'Navy blazer', url);
    await agent.need(first, 'A belt');
    const look = await agent.outfit(first, [agent.tee, agent.jeans]);
    expect((await move(agent, first, 'set-aside')).statusCode).toBe(303);

    const feedback = await agent.call<{
      needs: unknown[];
      outfits: unknown[];
    }>('get_suggestion_feedback', { all: true });
    expect(feedback).toMatchObject({ needs: [], outfits: [] });

    const second = await agent.start('Office, again');
    const again = await agent.need(second, 'A navy blazer');
    expect(
      (await suggestionRoom(t.db, agent.userId, again, url, second)).same,
    ).toBeUndefined();
    // One outfit per garment set: the same outfit, proposed afresh here.
    expect(await agent.outfit(second, [agent.tee, agent.jeans])).toBe(look);
    expect(await outfitOf(look)).toEqual({
      reaction: 'proposed',
      reason: null,
      ownerNote: null,
      setAsideFrom: null,
      reactedAt: null,
      sessionId: second,
    });

    // The name stands in the new session now: that need stays set aside.
    expect((await move(agent, first, 'undo')).statusCode).toBe(303);
    expect(t.logs.ops('session.reopened')).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          sessionId: first,
          needs: 1,
          kept: 1,
          outfits: 0,
        }),
      ]),
    );
    expect((await needsOf([blazer]))[0].reason).toBe('session_set_aside');
    // Kept, it is the owner's own to undo now its session is open: refused
    // while the name stands elsewhere, back once it is free.
    const ownUndo = () =>
      agent.post(`/wardrobe/wishlist/needs/${blazer}/undo`, {
        returnTo: '/wardrobe/wishlist',
      });
    expect((await ownUndo()).statusCode).toBe(409);
    await agent.call('withdraw_suggestion', { needId: again });
    expect((await ownUndo()).statusCode).toBe(303);
    expect((await needsOf([blazer]))[0]).toMatchObject({
      status: 'open',
      reason: null,
    });
  });

  it('Returned reopens its need unless the agent has a need of its name since (#1367)', async () => {
    const agent = await agentAccount();
    const work = await agent.start('Coats');
    const coat = await agent.need(work, 'A trench coat');
    const bought = await agent.pick(
      coat,
      'Trench',
      'https://shop.example/trench',
    );
    const buy = await setGarmentStatus(t.db, bought, agent.userId, {
      event: 'buy',
      acquiredOn: null,
      pricePaid: null,
      paidCurrency: null,
    });
    expect(buy.ok).toBe(true);
    expect(
      (await decide(t.db, agent.userId, { kind: 'bought', garmentId: bought }))
        .ok,
    ).toBe(true);
    // A purchase frees the name: the agent asks again.
    const newer = await agent.need(work, 'A trench coat');

    expect(
      await decide(t.db, agent.userId, { kind: 'returned', garmentId: bought }),
    ).toEqual({
      ok: true,
      groupId: coat,
      settled: false,
      dismissed: [bought],
      restored: [],
      outfits: { withdrawn: [], restored: [] },
    });
    expect((await needsOf([coat, newer])).map((n) => n.status)).toEqual([
      'resolved',
      'open',
    ]);
  });

  it('withdraw_session takes what is undecided at one instant, leaves the owner’s decisions, teaches nothing; the owner’s Undo restores exactly (#1383)', async () => {
    const agent = await agentAccount();
    const work = await agent.start('Start fresh');
    const looking = await agent.need(work, 'A navy blazer');
    const picked = await agent.need(work, 'A wool scarf');
    const scarfUrl = 'https://shop.example/scarf';
    const scarf = await agent.pick(picked, 'Scarf', scarfUrl, 'accessories');
    const chosen = await agent.need(work, 'White sneakers');
    const sneakers = await agent.pick(
      chosen,
      'Sneakers',
      'https://shop.example/sneakers',
    );
    expect((await agent.post(`/wardrobe/${sneakers}/choose`)).statusCode).toBe(
      303,
    );
    const ownAside = await agent.need(work, 'A rain jacket');
    await agent.post(`/wardrobe/wishlist/needs/${ownAside}/dismiss`, {
      reason: 'not_now',
    });
    const shirt = await createGarment(t, {
      name: 'Shirt',
      category: 'tops',
      cookie: agent.cookie,
    });
    const proposed = await agent.outfit(work, [agent.tee, agent.jeans]);
    const withScarf = await agent.outfit(work, [agent.tee, scarf]);
    const loved = await agent.outfit(work, [shirt, agent.jeans]);
    expect((await agent.post(`/outfits/${loved}/love`)).statusCode).toBe(303);
    // Another session's proposal holding the scarf goes with the piece.
    const other = await agent.start('Weekend');
    const elsewhere = await agent.outfit(other, [shirt, scarf]);
    const taken = [proposed, withScarf, elsewhere];
    const asProposed = await Promise.all(taken.map(outfitOf));
    const lovedBefore = await outfitOf(loved);
    const decidedBefore = await needsOf([chosen, ownAside]);

    expect(await agent.call('withdraw_session', { sessionId: work })).toEqual({
      id: work,
      state: 'withdrawn',
      needs: 2,
      outfits: 3,
    });
    const session = await sessionRow(work);
    expect(session.state).toBe('withdrawn');
    expect(await needsOf([looking, picked])).toEqual(
      [looking, picked].map((id) => ({
        id,
        status: 'dismissed',
        reason: 'withdrawn',
        decidedAt: session.decidedAt,
      })),
    );
    expect(await needsOf([chosen, ownAside])).toEqual(decidedBefore);
    expect(await pickReason(scarf)).toBe('withdrawn');
    expect(await pickReason(sneakers)).toBeNull();
    expect(await Promise.all(taken.map(outfitOf))).toEqual(
      asProposed.map((row) => ({
        ...row,
        reaction: 'declined',
        reason: 'withdrawn',
        setAsideFrom: 'proposed',
      })),
    );
    expect(await outfitOf(loved)).toEqual(lovedBefore);
    expect(t.logs.ops('session.withdrawn')).toEqual([
      expect.objectContaining({
        sessionId: work,
        needs: 2,
        outfits: 3,
        tokenId: agent.tokenId,
        surface: 'mcp',
      }),
    ]);

    // Refused from any state but open, and for another owner's session.
    expect(
      await callTool(t, agent.token, 'withdraw_session', { sessionId: work }),
    ).toEqual({
      isError: true,
      value: {
        error:
          'Only an open session can be withdrawn: this one is done, set aside or withdrawn already',
      },
    });
    const past = await agent.start('Past');
    const pastNeed = await agent.need(past, 'A belt');
    for (const state of ['done', 'set_aside'] as const) {
      await t.db
        .update(stylingSession)
        .set({ state, decidedAt: new Date() })
        .where(eq(stylingSession.id, past));
      expect(
        (
          await callTool(t, agent.token, 'withdraw_session', {
            sessionId: past,
          })
        ).isError,
      ).toBe(true);
    }
    expect((await needsOf([pastNeed]))[0].status).toBe('open');
    const stranger = await agentAccount();
    expect(
      await callTool(t, stranger.token, 'withdraw_session', {
        sessionId: other,
      }),
    ).toEqual({ isError: true, value: { error: 'Session not found' } });
    expect((await sessionRow(other)).state).toBe('open');

    // Teaches nothing: no feedback, no decision counted, no never again.
    const feedback = await agent.call<{
      needs: { needId: number }[];
      picksSetAside: { garmentId: number }[];
      outfits: { outfitId: number }[];
    }>('get_suggestion_feedback', { all: true });
    expect(
      feedback.needs.map((row) => row.needId).sort((a, b) => a - b),
    ).toEqual([chosen, ownAside]);
    expect(feedback.picksSetAside.map((row) => row.garmentId)).not.toContain(
      scarf,
    );
    expect(feedback.outfits.map((row) => row.outfitId)).toEqual([loved]);
    expect(await countsOf(agent, work)).toMatchObject({ decided: 3 });
    const fresh = await agent.start('Fresh');
    const scarves = await agent.need(fresh, 'A silk scarf');
    expect(
      (await suggestionRoom(t.db, agent.userId, scarves, scarfUrl, fresh)).same,
    ).toBeUndefined();

    // The owner reads "withdrawn by your agent" with the session's Undo;
    // a need's and an outfit's own Undo wait for it.
    const page = await t.inject({
      method: 'GET',
      url: `/wardrobe/wishlist/sessions/${work}`,
      headers: { cookie: agent.cookie },
    });
    expect(page.body).toContain('data-session-verdict="withdrawn"');
    expect(page.body).toContain('Withdrawn by your agent on');
    expect(page.body).toContain('data-session-move="undo"');
    expect(page.body).not.toContain(`/wardrobe/wishlist/needs/${looking}/undo`);
    // A pick of a need still dismissed comes back with its need: no Undo of its own.
    expect(page.body).not.toContain(`/wardrobe/${scarf}/undo`);
    expect((await agent.post(`/wardrobe/${scarf}/undo`)).statusCode).toBe(409);
    const pastList = await t.inject({
      method: 'GET',
      url: '/wardrobe/wishlist/sessions',
      headers: { cookie: agent.cookie },
    });
    expect(pastList.body).toContain('Withdrawn by your agent on');
    expect(
      (await agent.post(`/wardrobe/wishlist/needs/${looking}/undo`)).statusCode,
    ).toBe(409);
    expect((await agent.post(`/outfits/${proposed}/undo`)).statusCode).toBe(
      409,
    );

    expect((await move(agent, work, 'undo')).statusCode).toBe(303);
    expect(await sessionRow(work)).toEqual({ state: 'open', decidedAt: null });
    expect(
      (await needsOf([looking, picked])).map((n) => [n.status, n.reason]),
    ).toEqual([
      ['open', null],
      ['open', null],
    ]);
    expect(await pickReason(scarf)).toBeNull();
    expect(await Promise.all(taken.map(outfitOf))).toEqual(asProposed);
    expect(await outfitOf(loved)).toEqual(lovedBefore);
    expect(t.logs.ops('session.reopened')).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ sessionId: work, needs: 2, outfits: 3 }),
      ]),
    );
  });

  it('withdraw_suggestion takes the proposals holding what it withdraws, and an Undo brings each back once none of its pieces stays withdrawn (#1383)', async () => {
    const agent = await agentAccount();
    const work = await agent.start('Layers');
    const scarves = await agent.need(work, 'A wool scarf');
    const scarf = await agent.pick(
      scarves,
      'Scarf',
      'https://shop.example/scarf-2',
      'accessories',
    );
    const shoes = await agent.need(work, 'Loafers');
    const loafers = await agent.pick(
      shoes,
      'Loafers',
      'https://shop.example/loafers',
      'footwear',
    );
    const withScarf = await agent.outfit(work, [agent.tee, scarf]);
    const both = await agent.outfit(work, [agent.jeans, scarf, loafers]);
    const withLoafers = await agent.outfit(work, [agent.tee, loafers]);
    const lovedWithScarf = await agent.outfit(work, [agent.jeans, scarf]);
    expect(
      (await agent.post(`/outfits/${lovedWithScarf}/love`)).statusCode,
    ).toBe(303);
    const all = [withScarf, both, withLoafers];
    const asProposed = await Promise.all(all.map(outfitOf));
    const lovedBefore = await outfitOf(lovedWithScarf);
    const reactions = async () =>
      (await Promise.all(all.map(outfitOf))).map((row) => [
        row.reaction,
        row.reason,
      ]);
    const withdrawn = ['declined', 'withdrawn'];
    const waiting = ['proposed', null];

    expect(
      await agent.call('withdraw_suggestion', { garmentId: scarf }),
    ).toEqual({
      needId: scarves,
      withdrawn: [scarf],
      outfits: [withScarf, both],
    });
    expect(await agent.call('withdraw_suggestion', { needId: shoes })).toEqual({
      needId: shoes,
      withdrawn: [loafers],
      outfits: [withLoafers],
    });
    expect(await reactions()).toEqual([withdrawn, withdrawn, withdrawn]);
    // What the owner reacted to stays theirs.
    expect(await outfitOf(lovedWithScarf)).toEqual(lovedBefore);

    // The scarf back: its own outfit comes back, the one holding the
    // loafers waits for them.
    expect((await agent.post(`/wardrobe/${scarf}/undo`)).statusCode).toBe(303);
    expect(await reactions()).toEqual([waiting, withdrawn, withdrawn]);
    expect(
      (await agent.post(`/wardrobe/wishlist/needs/${shoes}/undo`)).statusCode,
    ).toBe(303);
    expect(await Promise.all(all.map(outfitOf))).toEqual(asProposed);
    expect(t.logs.ops('suggestion.decided')).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ needId: shoes, outfitsRestored: 2 }),
      ]),
    );
  });

  it('a session’s Undo of its Set aside leaves withdrawn an outfit whose piece was withdrawn meanwhile; the piece’s Undo brings it back (#1383)', async () => {
    const agent = await agentAccount();
    const work = await agent.start('Layers');
    const scarves = await agent.need(work, 'A wool scarf');
    const scarf = await agent.pick(
      scarves,
      'Scarf',
      'https://shop.example/scarf-4',
      'accessories',
    );
    const weekend = await agent.start('Weekend');
    const withScarf = await agent.outfit(weekend, [agent.tee, scarf]);
    const plain = await agent.outfit(weekend, [agent.tee, agent.jeans]);
    const asProposed = await outfitOf(withScarf);
    const plainBefore = await outfitOf(plain);

    expect((await move(agent, weekend, 'set-aside')).statusCode).toBe(303);
    // Set aside, so the scarf's withdrawal does not take it.
    expect(
      await agent.call('withdraw_suggestion', { garmentId: scarf }),
    ).toEqual({ needId: scarves, withdrawn: [scarf], outfits: [] });

    expect((await move(agent, weekend, 'undo')).statusCode).toBe(303);
    expect(await outfitOf(withScarf)).toEqual({
      ...asProposed,
      reaction: 'declined',
      reason: 'withdrawn',
      setAsideFrom: 'proposed',
    });
    expect(await outfitOf(plain)).toEqual(plainBefore);
    expect(t.logs.ops('session.reopened')).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ sessionId: weekend, outfits: 2 }),
      ]),
    );

    expect((await agent.post(`/wardrobe/${scarf}/undo`)).statusCode).toBe(303);
    expect(await outfitOf(withScarf)).toEqual(asProposed);
  });

  it('a piece’s Undo leaves an outfit of a past session withdrawn, and suggest_outfit proposes one again only once none of its pieces stays withdrawn (#1383)', async () => {
    const agent = await agentAccount();
    const work = await agent.start('Layers');
    const scarves = await agent.need(work, 'A wool scarf');
    const scarf = await agent.pick(
      scarves,
      'Scarf',
      'https://shop.example/scarf-3',
      'accessories',
    );
    const asideSession = await agent.start('Weekend');
    const doneSession = await agent.start('Office');
    const aside = await agent.outfit(asideSession, [agent.tee, scarf]);
    const done = await agent.outfit(doneSession, [agent.jeans, scarf]);
    const reactionOf = async (id: number) => {
      const row = await outfitOf(id);
      return [row.reaction, row.reason, row.sessionId];
    };
    expect(
      await agent.call('withdraw_suggestion', { garmentId: scarf }),
    ).toEqual({ needId: scarves, withdrawn: [scarf], outfits: [aside, done] });

    // Proposed again while the scarf stays withdrawn: refused as a new
    // outfit naming it would be, nothing written.
    expect(
      await callTool(t, agent.token, 'suggest_outfit', {
        garmentIds: [agent.tee, scarf],
        sessionId: work,
      }),
    ).toEqual({
      isError: true,
      value: {
        error: expect.stringContaining(
          'Scarf was set aside, so it is not on offer to style',
        ),
      },
    });
    expect(await reactionOf(aside)).toEqual([
      'declined',
      'withdrawn',
      asideSession,
    ]);

    for (const [id, state] of [
      [asideSession, 'set_aside'],
      [doneSession, 'done'],
    ] as const) {
      await t.db
        .update(stylingSession)
        .set({ state, decidedAt: new Date() })
        .where(eq(stylingSession.id, id));
    }
    // The scarf back, in its open session: no proposal wakes in a past one.
    expect((await agent.post(`/wardrobe/${scarf}/undo`)).statusCode).toBe(303);
    expect(await pickReason(scarf)).toBeNull();
    expect(await reactionOf(aside)).toEqual([
      'declined',
      'withdrawn',
      asideSession,
    ]);
    expect(await reactionOf(done)).toEqual([
      'declined',
      'withdrawn',
      doneSession,
    ]);

    // Nothing of it withdrawn now: proposed afresh into the open session.
    expect(
      await agent.call('suggest_outfit', {
        garmentIds: [agent.tee, scarf],
        sessionId: work,
      }),
    ).toMatchObject({ id: aside });
    expect(await reactionOf(aside)).toEqual(['proposed', null, work]);
  });
});
