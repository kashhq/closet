import { eq, inArray } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  garment,
  optionGroup,
  outfit,
  stylingSession,
} from '../../src/db/schema';
import { setGarmentStatus } from '../../src/web/wardrobe/status';
import {
  decide,
  markSuggestion,
  suggestionRoom,
} from '../../src/web/wishlist/decisions';
import { createGarment, createWishlistItem } from './garments';
import {
  createTestApp,
  recordQueries,
  type TestApp,
  userIdOf,
} from './harness';
import { mintToken, tool } from './mcp';

/**
 * A styling session's Set aside, Done and Undo (#1359, PR B1; docs/plans/
 * 2026-11-30-styling-sessions.md sections 2.2, 2.5 and 6.3), through the
 * owner's page routes: what each move takes and refuses, the one instant
 * its items share and the Undo that finds exactly them, the statement count
 * that never grows with them, and the readers that hear no "never again" in
 * a Set aside. Also Returned's reopen and a need of its name since (#1367's
 * carry-over). The machine's every edge is styling-sessions.spec.ts'; the
 * API twins' counts api-statements.spec.ts', its refusals the matrix's.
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
      pick: async (groupId: number, name: string, sourceUrl: string) => {
        const id = await createWishlistItem(t, { name, sourceUrl, cookie });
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
          reactedAt: outfit.reactedAt,
          sessionId: outfit.sessionId,
        })
        .from(outfit)
        .where(eq(outfit.id, id))
    )[0];

  it('Set aside takes every waiting item at one instant in a constant count of statements; Undo restores exactly those', async () => {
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
    expect(await outfitOf(waitingOutfit)).toMatchObject({
      reaction: 'declined',
      reason: 'session_set_aside',
      reactedAt: at,
    });
    expect(await outfitOf(declinedOutfit)).toMatchObject({ reason: 'style' });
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
          outfits: 1,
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
    // A need's own Undo refuses one: it comes back with its session.
    expect(
      (await agent.post(`/wardrobe/wishlist/needs/${picked}/undo`)).statusCode,
    ).toBe(409);

    const undo = await move(agent, work, 'undo');
    expect(undo.statusCode).toBe(303);
    expect(undo.headers.location).toBe(
      `/wardrobe/wishlist?decided=session-undo&session=${work}`,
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
    expect(await outfitOf(waitingOutfit)).toMatchObject({
      reaction: 'proposed',
      reason: null,
    });
    expect(await outfitOf(declinedOutfit)).toMatchObject({ reason: 'style' });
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
      `/wardrobe/wishlist?decided=session-done&session=${work}`,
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
      price: null,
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
    ).toEqual({ ok: true, groupId: coat, dismissed: [bought], restored: [] });
    expect((await needsOf([coat, newer])).map((n) => n.status)).toEqual([
      'resolved',
      'open',
    ]);
  });
});
