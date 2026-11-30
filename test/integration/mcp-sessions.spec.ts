import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  agentRequest,
  agentRound,
  garment,
  optionGroup,
  outfit,
  stylingSession,
} from '../../src/db/schema';
import {
  EARLIER_SESSION_TITLE,
  MAX_OPEN_SESSIONS,
  SESSIONS_PAGE_SIZE,
} from '../../src/wardrobe/styling-sessions';
import { insertSession } from '../../src/web/wishlist/sessions';
import { createGarment, createWishlistItem } from './garments';
import { asFixture, createTestApp, type TestApp, userIdOf } from './harness';
import { interleave } from './interleave';
import { callTool, mintToken, tool } from './mcp';

/**
 * Styling sessions over MCP (#1359, PR A1; docs/plans/2026-11-30-styling-
 * sessions.md section 4): start_session (one open session per title, the
 * cap that counts only sessions holding something, the request it answers),
 * list_sessions (what holds something, open first, then past by verdict,
 * with the latest round and the counts, a page at a time), and the A1
 * bridge: until the agent names a session (PR A2), a need, a proposal and a
 * round land in the owner's newest open session, else a new Earlier one.
 * Each describe has an account of its own, so its sessions are its own.
 */

interface Listed {
  sessions: {
    id: number;
    title: string;
    brief: string | null;
    state: string;
    agent: string | null;
    createdAt: string;
    decidedAt: string | null;
    requestId: number | null;
    latestRound: {
      finishedAt: string;
      summary: string | null;
      questions: string[] | null;
    } | null;
    counts: Record<string, number>;
  }[];
  next: number | null;
}

describe('MCP: styling sessions', () => {
  let t: TestApp;
  let accounts = 0;

  beforeAll(async () => {
    t = await createTestApp();
  });

  afterAll(() => t?.cleanup());

  /** A new account with an agent token of its own, named Stylist. */
  async function agentAccount() {
    const email = `sessions-${++accounts}@example.com`;
    const cookie = await t.register(email);
    const userId = await userIdOf(t, email);
    const minted = await mintToken(t, userId, 'Stylist');
    if (!minted.created) throw new Error('No token');
    return { userId, cookie, token: minted.token, tokenId: minted.id };
  }

  const start = (token: string, args: Record<string, unknown>) =>
    tool<{ id: number; alreadyOpen?: true }>(t, token, 'start_session', args);

  const need = (token: string, name: string) =>
    tool<{ id: number }>(t, token, 'create_option_group', { name });

  const sessionOf = async (needId: number) =>
    (
      await t.db
        .select({ sessionId: optionGroup.sessionId })
        .from(optionGroup)
        .where(eq(optionGroup.id, needId))
    )[0].sessionId;

  const sessionsOf = (ownerId: number) =>
    t.db
      .select()
      .from(stylingSession)
      .where(eq(stylingSession.ownerId, ownerId))
      .orderBy(stylingSession.id);

  describe('start_session', () => {
    it('opens a session for the token, and answers the open one of the same title, any case, without a second', async () => {
      const agent = await agentAccount();
      const opened = await start(agent.token, {
        title: '  Autumn office layers ',
        brief: 'Layers for a cold office',
      });
      expect(opened).toEqual({ id: expect.any(Number) });
      const again = await start(agent.token, {
        title: 'autumn OFFICE layers',
      });
      expect(again).toEqual({ id: opened.id, alreadyOpen: true });

      expect(await sessionsOf(agent.userId)).toEqual([
        expect.objectContaining({
          id: opened.id,
          tokenId: agent.tokenId,
          title: 'Autumn office layers',
          brief: 'Layers for a cold office',
          requestId: null,
          state: 'open',
          decidedAt: null,
        }),
      ]);
      expect(t.logs.ops('session.started')).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            userId: agent.userId,
            surface: 'mcp',
            sessionId: opened.id,
            tokenId: agent.tokenId,
            changed: true,
          }),
          expect.objectContaining({ sessionId: opened.id, changed: false }),
        ]),
      );
      // The agent's text is never logged.
      expect(JSON.stringify(t.logs.ops('session.started'))).not.toContain(
        'office',
      );
    });

    it('links a request of the owner’s; another’s, a withdrawn one and an unknown id are the request’s 404, writing nothing', async () => {
      const agent = await agentAccount();
      const stranger = await agentAccount();
      const ask = (ownerId: number, withdrawn = false) =>
        asFixture(t.db, (tx) =>
          tx
            .insert(agentRequest)
            .values({
              ownerId,
              body: 'Something for the office',
              ...(withdrawn && {
                status: 'withdrawn',
                withdrawnAt: new Date('2026-11-01T12:00:00.000Z'),
              }),
            })
            .returning({ id: agentRequest.id }),
        ).then(([row]) => row.id);
      const own = await ask(agent.userId);
      const linked = await start(agent.token, {
        title: 'For the request',
        requestId: own,
      });
      const [row] = await t.db
        .select({ requestId: stylingSession.requestId })
        .from(stylingSession)
        .where(eq(stylingSession.id, linked.id));
      expect(row.requestId).toBe(own);

      for (const requestId of [
        await ask(stranger.userId),
        await ask(agent.userId, true),
        2_000_000,
      ]) {
        const refused = await callTool(t, agent.token, 'start_session', {
          title: `Refused ${requestId}`,
          requestId,
        });
        expect(refused.isError).toBe(true);
        expect(refused.value.error).toBe('Request not found');
      }
      expect(await sessionsOf(agent.userId)).toHaveLength(1);
    });

    it(`refuses a start past ${MAX_OPEN_SESSIONS} open sessions that hold something; empty ones are not counted, and an open title is still answered`, async () => {
      const agent = await agentAccount();
      // Four holding a need each (the bridge files a need into the newest
      // open session), then three left empty: seven open, four counted.
      for (let index = 1; index < MAX_OPEN_SESSIONS; index += 1) {
        const { id } = await start(agent.token, { title: `Held ${index}` });
        expect(
          await sessionOf((await need(agent.token, `Need ${index}`)).id),
        ).toBe(id);
      }
      for (let index = 1; index <= 3; index += 1) {
        await start(agent.token, { title: `Empty ${index}` });
      }
      // The newest empty one fills: five hold something.
      await need(agent.token, 'Need 5');

      const refused = await callTool(t, agent.token, 'start_session', {
        title: 'One too many',
      });
      expect(refused.isError).toBe(true);
      expect(refused.value.error).toBe(
        `The owner has ${MAX_OPEN_SESSIONS} sessions open. Add to one of them (list_sessions) or ask them to finish one.`,
      );
      expect(await sessionsOf(agent.userId)).toHaveLength(
        MAX_OPEN_SESSIONS + 2,
      );
      // An open title is the answer, cap or not.
      expect(await start(agent.token, { title: 'held 1' })).toMatchObject({
        alreadyOpen: true,
      });
    });

    it('opens one session when two starts of one title race on the owner lock: the second answers the first’s', async () => {
      const agent = await agentAccount();
      const input = {
        title: 'Raced',
        brief: null,
        requestId: null,
        tokenId: agent.tokenId,
      };
      const [first, second] = await interleave(
        t.db,
        (tx) => insertSession(tx, agent.userId, input),
        () => insertSession(t.db, agent.userId, input),
      );
      expect(first).toEqual({
        ok: true,
        id: expect.any(Number),
        alreadyOpen: false,
      });
      expect(second).toEqual({
        ok: true,
        id: first.ok && first.id,
        alreadyOpen: true,
      });
      expect(await sessionsOf(agent.userId)).toHaveLength(1);
    });
  });

  describe('the A1 bridge', () => {
    it('files a need, a proposal and a round into the newest open session', async () => {
      const agent = await agentAccount();
      await start(agent.token, { title: 'Older' });
      const newest = await start(agent.token, { title: 'Newest' });
      const needId = (await need(agent.token, 'A navy blazer')).id;
      expect(await sessionOf(needId)).toBe(newest.id);

      const tee = await createGarment(t, {
        name: 'Tee',
        category: 'tops',
        cookie: agent.cookie,
      });
      const jeans = await createGarment(t, {
        name: 'Jeans',
        category: 'bottoms',
        cookie: agent.cookie,
      });
      const proposed = await tool<{ id: number }>(
        t,
        agent.token,
        'suggest_outfit',
        { garmentIds: [tee, jeans] },
      );
      const [row] = await t.db
        .select({ sessionId: outfit.sessionId })
        .from(outfit)
        .where(eq(outfit.id, proposed.id));
      expect(row.sessionId).toBe(newest.id);

      await tool(t, agent.token, 'finish_round', { summary: 'Layers' });
      const [round] = await t.db
        .select({ sessionId: agentRound.sessionId })
        .from(agentRound)
        .where(eq(agentRound.ownerId, agent.userId));
      expect(round.sessionId).toBe(newest.id);
    });

    it('opens an Earlier session for a write with none open, and none for a refused one', async () => {
      const agent = await agentAccount();
      const first = (await need(agent.token, 'Chelsea boots')).id;
      const sessions = await sessionsOf(agent.userId);
      expect(sessions).toEqual([
        expect.objectContaining({
          title: EARLIER_SESSION_TITLE,
          tokenId: agent.tokenId,
          state: 'open',
        }),
      ]);
      expect(await sessionOf(first)).toBe(sessions[0].id);
      // Into it the next time, not a second one.
      expect(await sessionOf((await need(agent.token, 'A trench')).id)).toBe(
        sessions[0].id,
      );

      // A refused write (the name guard) opens nothing.
      const other = await agentAccount();
      await t.db.insert(optionGroup).values({
        ownerId: other.userId,
        name: 'Chelsea boots',
      });
      const refused = await callTool(t, other.token, 'create_option_group', {
        name: 'Chelsea boots',
      });
      expect(refused.isError).toBe(true);
      expect(await sessionsOf(other.userId)).toEqual([]);
    });
  });

  describe('list_sessions', () => {
    it('lists what holds something, open newest first, then past by verdict, with the latest round and the counts', async () => {
      const agent = await agentAccount();
      const list = (args: Record<string, unknown> = {}) =>
        tool<Listed>(t, agent.token, 'list_sessions', args);
      const work = await start(agent.token, {
        title: 'Office',
        brief: 'Layers',
      });
      // Every count: an open need with a wanted option, one still looking
      // (its one option set aside), one ready to buy, one chosen and bought,
      // one withdrawn (not the owner's word: uncounted), an outfit waiting
      // and one declined.
      const wishlistPick = async (groupId: number, extra = {}) => {
        const id = await createWishlistItem(t, {
          name: `Pick ${groupId}`,
          cookie: agent.cookie,
        });
        await asFixture(t.db, (tx) =>
          tx
            .update(garment)
            .set({
              suggestedAt: new Date('2026-11-02T10:00:00.000Z'),
              suggestionGroupId: groupId,
              ...extra,
            })
            .where(eq(garment.id, id)),
        );
        return id;
      };
      const open = (await need(agent.token, 'Open need')).id;
      await wishlistPick(open);
      const looking = (await need(agent.token, 'Still looking')).id;
      await wishlistPick(looking, {
        dismissedAt: new Date('2026-11-03T10:00:00.000Z'),
        dismissedReason: 'colour',
      });
      const ready = (await need(agent.token, 'Ready')).id;
      const chosen = await wishlistPick(ready);
      await t.db
        .update(optionGroup)
        .set({
          status: 'resolved',
          resolvedGarmentId: chosen,
          decidedAt: new Date('2026-11-04T10:00:00.000Z'),
        })
        .where(eq(optionGroup.id, ready));
      const withdrawn = (await need(agent.token, 'Withdrawn')).id;
      await t.db
        .update(optionGroup)
        .set({
          status: 'dismissed',
          dismissedReason: 'withdrawn',
          decidedAt: new Date('2026-11-04T10:00:00.000Z'),
        })
        .where(eq(optionGroup.id, withdrawn));
      const shirt = await createGarment(t, {
        name: 'Shirt',
        category: 'tops',
        cookie: agent.cookie,
      });
      const trousers = await createGarment(t, {
        name: 'Trousers',
        category: 'bottoms',
        cookie: agent.cookie,
      });
      const shoes = await createGarment(t, {
        name: 'Shoes',
        category: 'footwear',
        cookie: agent.cookie,
      });
      await tool(t, agent.token, 'suggest_outfit', {
        garmentIds: [shirt, trousers],
      });
      const declined = await tool<{ id: number }>(
        t,
        agent.token,
        'suggest_outfit',
        { garmentIds: [shirt, shoes] },
      );
      await asFixture(t.db, (tx) =>
        tx
          .update(outfit)
          .set({
            reaction: 'declined',
            dismissedReason: 'style',
            reactedAt: new Date('2026-11-05T10:00:00.000Z'),
          })
          .where(eq(outfit.id, declined.id)),
      );
      await t.db.insert(agentRound).values([
        {
          ownerId: agent.userId,
          tokenId: agent.tokenId,
          sessionId: work.id,
          finishedAt: new Date('2026-11-05T11:00:00.000Z'),
          summary: 'Older round',
        },
        {
          ownerId: agent.userId,
          tokenId: agent.tokenId,
          sessionId: work.id,
          finishedAt: new Date('2026-11-06T11:00:00.000Z'),
          summary: 'Latest round',
          questions: ['Wool or cotton?'],
        },
      ]);
      // A past session holding a need, and an open one holding nothing,
      // which is not listed.
      const [past] = await t.db
        .insert(stylingSession)
        .values({
          ownerId: agent.userId,
          title: 'Summer',
          state: 'done',
          decidedAt: new Date('2026-10-01T10:00:00.000Z'),
          createdAt: new Date('2026-09-01T10:00:00.000Z'),
        })
        .returning({ id: stylingSession.id });
      await t.db.insert(optionGroup).values({
        ownerId: agent.userId,
        name: 'Linen shirt',
        status: 'dismissed',
        dismissedReason: 'not_now',
        decidedAt: new Date('2026-10-01T10:00:00.000Z'),
        sessionId: past.id,
      });
      await start(agent.token, { title: 'Empty' });

      const listed = await list();
      expect(listed).toEqual({
        sessions: [
          {
            id: work.id,
            title: 'Office',
            brief: 'Layers',
            state: 'open',
            agent: 'Stylist',
            createdAt: expect.stringMatching(/Z$/),
            decidedAt: null,
            requestId: null,
            latestRound: {
              finishedAt: '2026-11-06T11:00:00.000Z',
              summary: 'Latest round',
              questions: ['Wool or cotton?'],
            },
            counts: {
              needsOpen: 1,
              stillLooking: 1,
              readyToBuy: 1,
              outfitsWaiting: 1,
              decided: 2,
            },
          },
          {
            id: past.id,
            title: 'Summer',
            brief: null,
            state: 'done',
            agent: null,
            createdAt: '2026-09-01T10:00:00.000Z',
            decidedAt: '2026-10-01T10:00:00.000Z',
            requestId: null,
            latestRound: null,
            counts: {
              needsOpen: 0,
              stillLooking: 0,
              readyToBuy: 0,
              outfitsWaiting: 0,
              decided: 1,
            },
          },
        ],
        next: null,
      });
      expect(
        (await list({ state: 'done' })).sessions.map((session) => session.id),
      ).toEqual([past.id]);
      expect((await list({ state: 'set_aside' })).sessions).toEqual([]);
    });

    it(`pages past ${SESSIONS_PAGE_SIZE}, by the verdict's time then the id, open first`, async () => {
      const agent = await agentAccount();
      const open = await start(agent.token, { title: 'Open now' });
      await need(agent.token, 'Holds it');
      // Past sessions, two decided at one instant (the id breaks the tie).
      const decided = (day: number) =>
        new Date(Date.UTC(2026, 9, Math.ceil(day / 2), 10));
      const past = await t.db
        .insert(stylingSession)
        .values(
          Array.from({ length: SESSIONS_PAGE_SIZE + 1 }, (_, index) => ({
            ownerId: agent.userId,
            title: `Past ${index}`,
            state: 'done' as const,
            decidedAt: decided(index + 1),
          })),
        )
        .returning({
          id: stylingSession.id,
          decidedAt: stylingSession.decidedAt,
        });
      await t.db.insert(optionGroup).values(
        past.map((session) => ({
          ownerId: agent.userId,
          name: `Need of ${session.id}`,
          status: 'dismissed' as const,
          dismissedReason: 'not_now' as const,
          decidedAt: session.decidedAt,
          sessionId: session.id,
        })),
      );
      const expected = [
        open.id,
        ...[...past]
          .sort(
            (a, b) =>
              b.decidedAt!.getTime() - a.decidedAt!.getTime() || b.id - a.id,
          )
          .map((session) => session.id),
      ];

      const first = await tool<Listed>(t, agent.token, 'list_sessions');
      expect(first.sessions.map((session) => session.id)).toEqual(
        expected.slice(0, SESSIONS_PAGE_SIZE),
      );
      expect(first.next).toBe(expected[SESSIONS_PAGE_SIZE - 1]);
      const second = await tool<Listed>(t, agent.token, 'list_sessions', {
        before: first.next,
      });
      expect(second).toEqual({
        sessions: expected
          .slice(SESSIONS_PAGE_SIZE)
          .map((id) => expect.objectContaining({ id })),
        next: null,
      });
      // Another owner's session as the cursor ends the list.
      const stranger = await agentAccount();
      expect(
        (
          await tool<Listed>(t, stranger.token, 'list_sessions', {
            before: open.id,
          })
        ).sessions,
      ).toEqual([]);
    });
  });

  it('never lists another owner’s sessions', async () => {
    const agent = await agentAccount();
    await start(agent.token, { title: 'Mine' });
    await need(agent.token, 'Mine too');
    const stranger = await agentAccount();
    expect(
      (await tool<Listed>(t, agent.token, 'list_sessions')).sessions,
    ).toHaveLength(1);
    expect(
      (await tool<Listed>(t, stranger.token, 'list_sessions')).sessions,
    ).toEqual([]);
  });
});
