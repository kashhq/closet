import { and, eq, isNotNull, sql } from 'drizzle-orm';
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
  EMPTY_SESSION_TTL_MS,
  MAX_OPEN_SESSIONS,
  SESSIONS_PAGE_SIZE,
} from '../../src/wardrobe/styling-sessions';
import { transitionRequest } from '../../src/web/requests/request-actions';
import { markSuggestedProduct } from '../../src/web/wishlist/decisions';
import { insertSession } from '../../src/web/wishlist/sessions';
import { createGarment, createWishlistItem } from './garments';
import { t as text } from '../../src/web/i18n';
import {
  asFixture,
  createTestApp,
  TEST_PASSWORD,
  type TestApp,
  userIdOf,
} from './harness';
import { interleave } from './interleave';
import {
  html,
  jpeg,
  type LinkSites,
  productShot,
  startLinkSites,
} from './link-sites';
import { callTool, mcpRequest, mintToken, tool } from './mcp';

/**
 * Styling sessions over MCP (#1359; docs/plans/2026-11-30-styling-
 * sessions.md sections 4 and 11, PRs A1 and A2): start_session (one open
 * session per title, the cap that counts only sessions holding something,
 * the request it answers, abandoned empty sessions pruned), list_sessions
 * (what holds something, open first, then past by verdict, with the latest
 * round and the counts, a page at a time), the session every suggestion
 * write names (or the only open one, #1490: refused with none or several,
 * when it is not the owner's, not open, or an empty one past the cap),
 * finish_round per session, and
 * the reads scoped to one. A Set aside during suggest_garment's fetch is
 * mcp-agent-races.spec.ts' (it has the link sites).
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
      id: number;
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
  let sites: LinkSites;
  let accounts = 0;

  beforeAll(async () => {
    sites = await startLinkSites();
    t = await createTestApp({}, { outboundFetch: sites.outboundFetch });
  });

  afterAll(async () => {
    await t?.cleanup();
    await sites?.close();
  });

  /** A new account with an agent token of its own, named Stylist. */
  async function agentAccount() {
    const email = `sessions-${++accounts}@example.com`;
    const cookie = await t.register(email);
    const userId = await userIdOf(t, email);
    const minted = await mintToken(t, userId, 'Stylist');
    if (!minted.created) throw new Error('No token');
    return { email, userId, cookie, token: minted.token, tokenId: minted.id };
  }

  const start = (token: string, args: Record<string, unknown>) =>
    tool<{
      id: number;
      capsuleId: number | null;
      requestId: number | null;
      alreadyOpen?: true;
    }>(t, token, 'start_session', args);

  /** A request of the account's, asked or since withdrawn. */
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

  const need = (token: string, sessionId: number, name: string) =>
    tool<{ id: number }>(t, token, 'create_option_group', { name, sessionId });

  /** A closet garment of the account's, for its outfits. */
  const closetGarment = (
    agent: { cookie: string },
    name: string,
    category: string,
  ) => createGarment(t, { name, category, cookie: agent.cookie });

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

  /** The owner leaves a session: done, or set aside (PR B1's writer; here by hand). */
  const leave = (id: number, state: 'done' | 'set_aside') =>
    t.db
      .update(stylingSession)
      .set({ state, decidedAt: new Date() })
      .where(eq(stylingSession.id, id));

  describe('start_session', () => {
    it('opens a session for the token, and answers the open one of the same title, any case, without a second', async () => {
      const agent = await agentAccount();
      const opened = await start(agent.token, {
        title: '  Autumn office layers ',
        brief: 'Layers for a cold office',
      });
      expect(opened).toEqual({
        id: expect.any(Number),
        capsuleId: null,
        requestId: null,
      });
      const again = await start(agent.token, {
        title: 'autumn OFFICE layers',
      });
      expect(again).toEqual({
        id: opened.id,
        requestId: null,
        capsuleId: null,
        alreadyOpen: true,
      });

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

    it('links a request to the open session of its title that has none, on both pages', async () => {
      const agent = await agentAccount();
      const requestId = await ask(agent.userId);
      const { id } = await start(agent.token, { title: 'Office' });
      await need(agent.token, id, 'A navy blazer');

      expect(await start(agent.token, { title: 'office', requestId })).toEqual({
        id,
        capsuleId: null,
        requestId,
        alreadyOpen: true,
      });
      expect(t.logs.ops('session.started')).toContainEqual(
        expect.objectContaining({ sessionId: id, requestId, changed: true }),
      );
      const page = async (url: string) =>
        (
          await t.inject({
            method: 'GET',
            url,
            headers: { cookie: agent.cookie },
          })
        ).body;
      expect(await page(`/requests/${requestId}`)).toContain(
        `data-request-session="${id}"`,
      );
      expect(await page(`/wardrobe/wishlist/sessions/${id}`)).toContain(
        `data-session-request="${requestId}"`,
      );
    });

    it('keeps the request an open session answers already, and says which', async () => {
      const agent = await agentAccount();
      const first = await ask(agent.userId);
      const second = await ask(agent.userId);
      const { id } = await start(agent.token, {
        title: 'Office',
        requestId: first,
      });
      await need(agent.token, id, 'A navy blazer');

      for (const requestId of [second, undefined]) {
        expect(
          await start(agent.token, { title: 'Office', requestId }),
        ).toEqual({
          id,
          capsuleId: null,
          requestId: first,
          alreadyOpen: true,
        });
      }
      expect(t.logs.ops('session.started')).toContainEqual(
        expect.objectContaining({
          sessionId: id,
          requestId: first,
          changed: false,
        }),
      );
      expect(
        (await sessionsOf(agent.userId)).map((session) => session.requestId),
      ).toEqual([first]);
    });

    it('refuses a request not the owner’s, withdrawn or unknown before an open twin is touched, its capsule too', async () => {
      const agent = await agentAccount();
      const stranger = await agentAccount();
      const { capsuleId } = await tool<{ capsuleId: number }>(
        t,
        agent.token,
        'set_capsule_membership',
        { capsuleName: 'Autumn office' },
      );
      // Empty: a start that answered it would restart its clock too.
      await start(agent.token, { title: 'Empty twin' });
      const before = await sessionsOf(agent.userId);

      for (const requestId of [
        await ask(stranger.userId),
        await ask(agent.userId, true),
        2_000_000,
      ]) {
        expect(
          await callTool(t, agent.token, 'start_session', {
            title: 'empty TWIN',
            requestId,
            capsuleId,
          }),
        ).toEqual({ isError: true, value: { error: 'Request not found' } });
      }
      expect(await sessionsOf(agent.userId)).toEqual(before);
    });

    it(`refuses a start past ${MAX_OPEN_SESSIONS} open sessions that hold something, and an empty session's first row past them (#1372); an open title is still answered`, async () => {
      const agent = await agentAccount();
      const tee = await closetGarment(agent, 'Tee', 'tops');
      const jeans = await closetGarment(agent, 'Jeans', 'bottoms');
      // Four holding a need each, then three left empty: seven open, four
      // counted.
      const held: number[] = [];
      for (let index = 1; index < MAX_OPEN_SESSIONS; index += 1) {
        const { id } = await start(agent.token, { title: `Held ${index}` });
        await need(agent.token, id, `Need ${index}`);
        held.push(id);
      }
      const empty: number[] = [];
      for (let index = 1; index <= 3; index += 1) {
        empty.push((await start(agent.token, { title: `Empty ${index}` })).id);
      }
      // An empty one fills: five hold something.
      await need(agent.token, empty[0], 'Need 5');

      const tooMany = `The owner has ${MAX_OPEN_SESSIONS} sessions open. Add to one of them (list_sessions) or ask them to finish one.`;
      const refused = await callTool(t, agent.token, 'start_session', {
        title: 'One too many',
      });
      expect(refused).toEqual({ isError: true, value: { error: tooMany } });
      // Filling a sixth is refused alike, a need or an outfit, writing nothing.
      expect(
        await callTool(t, agent.token, 'create_option_group', {
          name: 'Need 6',
          sessionId: empty[1],
        }),
      ).toEqual({ isError: true, value: { error: tooMany } });
      expect(
        await callTool(t, agent.token, 'suggest_outfit', {
          garmentIds: [tee, jeans],
          sessionId: empty[2],
        }),
      ).toEqual({ isError: true, value: { error: tooMany } });
      // So are questions alone, a round's first row (#1424).
      expect(
        await callTool(t, agent.token, 'finish_round', {
          sessionId: empty[1],
          questions: ['Wool or cotton?'],
        }),
      ).toEqual({ isError: true, value: { error: tooMany } });
      expect(
        await t.db
          .select({ id: agentRound.id })
          .from(agentRound)
          .where(eq(agentRound.sessionId, empty[1])),
      ).toEqual([]);
      expect(
        await t.db
          .select({ id: optionGroup.id })
          .from(optionGroup)
          .where(eq(optionGroup.sessionId, empty[1])),
      ).toEqual([]);
      // A session that holds something takes more, cap or not.
      await need(agent.token, held[0], 'Another for a held one');
      await tool(t, agent.token, 'suggest_outfit', {
        garmentIds: [tee, jeans],
        sessionId: held[1],
      });
      expect(await sessionsOf(agent.userId)).toHaveLength(
        MAX_OPEN_SESSIONS + 2,
      );
      // An open title is the answer, cap or not.
      expect(await start(agent.token, { title: 'held 1' })).toMatchObject({
        alreadyOpen: true,
      });

      // The owner leaving one makes room for an empty one's first row.
      await leave(held[3], 'done');
      expect(
        await sessionOf((await need(agent.token, empty[1], 'Need 6')).id),
      ).toBe(empty[1]);
    });

    it(`deletes the owner's sessions still empty ${EMPTY_SESSION_TTL_MS / 60_000} minutes after they started, at the next start (#1374), but a twin it answers, whose clock restarts`, async () => {
      const agent = await agentAccount();
      const stranger = await agentAccount();
      // Started long ago (a pinned instant: the database's clock is real).
      const long = new Date('2026-11-01T10:00:00.000Z');
      const old = async (ownerId: number, title: string) =>
        (
          await t.db
            .insert(stylingSession)
            .values({ ownerId, title, createdAt: long })
            .returning({ id: stylingSession.id })
        )[0].id;
      const abandoned = await old(agent.userId, 'Abandoned');
      const filled = await old(agent.userId, 'Filled long ago');
      await need(agent.token, filled, 'Still here');
      const twin = await old(agent.userId, 'Taken up again');
      const theirs = await old(stranger.userId, 'Theirs');
      const left = await old(agent.userId, 'Left');
      await leave(left, 'set_aside');
      // A session the owner left takes no questions alone (#1424).
      expect(
        await callTool(t, agent.token, 'finish_round', {
          sessionId: left,
          questions: ['Still interested?'],
        }),
      ).toEqual({
        isError: true,
        value: {
          error:
            'The owner set this session aside: start a new session for new work',
        },
      });
      // Empty, but a request to the agent is about it (#1359's PR C): kept.
      const askedAbout = await old(agent.userId, 'Asked about');
      // Its only content a round that asked questions (#1424): kept.
      const questioned = await old(agent.userId, 'Questions only');
      expect(
        (
          await tool<{ round: { questions: number } | null }>(
            t,
            agent.token,
            'finish_round',
            { sessionId: questioned, questions: ['Wool or cotton?'] },
          )
        ).round,
      ).toMatchObject({ questions: 1 });
      await transitionRequest(
        { db: t.db, logger: t.logger },
        { userId: agent.userId, surface: 'page' },
        {
          kind: 'ask',
          body: 'Wool, not cotton',
          subject: { kind: 'session', id: askedAbout },
          clientId: null,
        },
      );

      expect(await start(agent.token, { title: 'taken up again' })).toEqual({
        id: twin,
        requestId: null,
        capsuleId: null,
        alreadyOpen: true,
      });
      expect(t.logs.ops('session.started')).toContainEqual(
        expect.objectContaining({
          userId: agent.userId,
          sessionId: twin,
          pruned: 1,
        }),
      );
      // Taken up again, its clock restarted: the next start keeps it.
      const fresh = (await start(agent.token, { title: 'Fresh' })).id;
      expect(
        (await sessionsOf(agent.userId)).map((session) => session.id),
      ).toEqual([filled, twin, left, askedAbout, questioned, fresh]);
      expect(
        (await sessionsOf(stranger.userId)).map((session) => session.id),
      ).toEqual([theirs]);
      // The pruned session's id is unknown now, as any other.
      expect(
        await callTool(t, agent.token, 'create_option_group', {
          name: 'Too late',
          sessionId: abandoned,
        }),
      ).toEqual({ isError: true, value: { error: 'Session not found' } });
    });

    it('opens one session when two starts of one title race on the owner lock: the second answers the first’s', async () => {
      const agent = await agentAccount();
      const input = {
        title: 'Raced',
        brief: null,
        requestId: null,
        capsuleId: null,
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
        capsuleId: null,
        requestId: null,
        linked: false,
        pruned: 0,
      });
      expect(second).toEqual({
        ok: true,
        id: first.ok && first.id,
        alreadyOpen: true,
        capsuleId: null,
        requestId: null,
        linked: false,
        pruned: 0,
      });
      expect(await sessionsOf(agent.userId)).toHaveLength(1);
    });

    it('answers a twin raced in while it waited inside the caller’s transaction, which stays usable', async () => {
      const agent = await agentAccount();
      const input = {
        title: 'Raced in a transaction',
        brief: null,
        requestId: null,
        capsuleId: null,
        tokenId: agent.tokenId,
      };
      const [first, second] = await interleave(
        t.db,
        (tx) => insertSession(tx, agent.userId, input),
        () =>
          t.db.transaction(async (tx) => {
            const started = await insertSession(tx, agent.userId, input);
            // A unique violation would have aborted the transaction here.
            await tx.execute(sql`select 1`);
            return started;
          }),
      );
      expect(second).toEqual({
        ok: true,
        id: first.ok && first.id,
        alreadyOpen: true,
        capsuleId: null,
        requestId: null,
        linked: false,
        pruned: 0,
      });
      expect(await sessionsOf(agent.userId)).toHaveLength(1);
    });
  });

  describe('the capsule a session builds', () => {
    const capsuleOf = async (token: string, capsuleName: string) =>
      (
        await tool<{ capsuleId: number }>(t, token, 'set_capsule_membership', {
          capsuleName,
        })
      ).capsuleId;

    const listed = async (token: string) =>
      (
        await tool<{ sessions: { id: number; capsule: unknown }[] }>(
          t,
          token,
          'list_sessions',
        )
      ).sessions;

    const page = (url: string, cookie: string) =>
      t.inject({ method: 'GET', url, headers: { cookie } });

    it('refuses another’s capsule and an unknown id alike, creating nothing and leaving an open twin as it was', async () => {
      const agent = await agentAccount();
      const stranger = await agentAccount();
      const theirs = await capsuleOf(stranger.token, 'Theirs');
      const twin = await start(agent.token, { title: 'Empty twin' });
      const before = await sessionsOf(agent.userId);
      for (const capsuleId of [theirs, 999_999]) {
        for (const title of ['Office', 'empty TWIN']) {
          expect(
            await callTool(t, agent.token, 'start_session', {
              title,
              capsuleId,
            }),
          ).toEqual({ isError: true, value: { error: 'Capsule not found' } });
        }
      }
      expect(await sessionsOf(agent.userId)).toEqual(before);
      expect(before.map((session) => session.id)).toEqual([twin.id]);
    });

    it('links on the first start, or a later one of the same title, and keeps its capsule against another', async () => {
      const agent = await agentAccount();
      const autumn = await capsuleOf(agent.token, 'Autumn office');
      const other = await capsuleOf(agent.token, 'Weekend');

      const made = await start(agent.token, {
        title: 'Linked at once',
        capsuleId: autumn,
      });
      expect(made).toEqual({
        id: made.id,
        capsuleId: autumn,
        requestId: null,
      });
      expect(
        await start(agent.token, {
          title: 'Linked at once',
          capsuleId: autumn,
        }),
      ).toEqual({
        id: made.id,
        requestId: null,
        capsuleId: autumn,
        alreadyOpen: true,
      });

      const plain = await start(agent.token, { title: 'Linked later' });
      expect(
        await start(agent.token, { title: 'linked later', capsuleId: autumn }),
      ).toEqual({
        id: plain.id,
        requestId: null,
        capsuleId: autumn,
        alreadyOpen: true,
      });
      expect(t.logs.ops('session.started')).toContainEqual(
        expect.objectContaining({
          sessionId: plain.id,
          capsuleId: autumn,
          changed: true,
        }),
      );
      for (const capsuleId of [other, undefined]) {
        expect(
          await start(agent.token, { title: 'Linked later', capsuleId }),
        ).toEqual({
          id: plain.id,
          requestId: null,
          capsuleId: autumn,
          alreadyOpen: true,
        });
      }
      expect(
        (await sessionsOf(agent.userId)).map((session) => session.capsuleId),
      ).toEqual([autumn, autumn]);
    });

    it('lists on the capsule the sessions that hold something, keeps the link through Set aside and Undo, and loses it with the capsule', async () => {
      const agent = await agentAccount();
      const capsuleId = await capsuleOf(agent.token, 'Autumn office');
      const link = { id: capsuleId, name: 'Autumn office' };
      const done = await start(agent.token, { title: 'Finished', capsuleId });
      await need(agent.token, done.id, 'A belt');
      await leave(done.id, 'done');
      const { id } = await start(agent.token, { title: 'Layers', capsuleId });
      await start(agent.token, { title: 'Still empty', capsuleId });
      await need(agent.token, id, 'A blazer');
      await need(agent.token, id, 'A shirt');

      const read = await tool<{ sessions: unknown[] }>(
        t,
        agent.token,
        'get_capsule',
        { id: capsuleId },
      );
      expect(read.sessions).toEqual([
        {
          id,
          title: 'Layers',
          state: 'open',
          decidedAt: null,
          needsOpen: 2,
        },
        {
          id: done.id,
          title: 'Finished',
          state: 'done',
          decidedAt: expect.any(String),
          needsOpen: 1,
        },
      ]);
      const capsulePage = (await page(`/capsules/${capsuleId}`, agent.cookie))
        .body;
      expect(capsulePage).toContain(`data-capsule-session="${id}"`);
      expect(capsulePage).toContain('2 needs open');
      expect(capsulePage).toContain('Done on ');
      expect(capsulePage).not.toContain('Still empty');

      const url = `/wardrobe/wishlist/sessions/${id}`;
      expect((await page(url, agent.cookie)).body).toContain(
        `data-session-capsule="${capsuleId}"`,
      );
      // Set aside leaves no need open; Undo opens both again.
      for (const [move, openNeeds] of [
        ['set-aside', 0],
        ['undo', 2],
      ] as const) {
        const moved = await t.inject({
          method: 'POST',
          url: `${url}/${move}`,
          headers: { cookie: agent.cookie },
        });
        expect(moved.statusCode, moved.body).toBe(303);
        expect(await listed(agent.token)).toContainEqual(
          expect.objectContaining({
            id,
            capsule: { ...link, owned: 0, toBuy: 0, openNeeds },
          }),
        );
      }

      const deleted = await t.inject({
        method: 'DELETE',
        url: `/capsules/${capsuleId}`,
        headers: { cookie: agent.cookie, 'hx-request': 'true' },
      });
      expect(deleted.statusCode, deleted.body).toBeLessThan(400);
      const after = await page(url, agent.cookie);
      expect(after.statusCode).toBe(200);
      expect(after.body).not.toContain('data-session-capsule');
      expect(await listed(agent.token)).toContainEqual(
        expect.objectContaining({ id, capsule: null }),
      );
    });

    it('lets the account go with a linked session and capsule', async () => {
      const agent = await agentAccount();
      const capsuleId = await capsuleOf(agent.token, 'Autumn office');
      const { id } = await start(agent.token, { title: 'Layers', capsuleId });
      await need(agent.token, id, 'A blazer');
      const gone = await t.inject({
        method: 'POST',
        url: '/auth/delete-account',
        payload: { email: agent.email, password: TEST_PASSWORD },
        headers: { cookie: agent.cookie },
      });
      expect(gone.statusCode, gone.body).toBeLessThan(400);
      expect(await sessionsOf(agent.userId)).toEqual([]);
    });
  });

  describe('the session a suggestion write names', () => {
    it('files a write without one into the only open session its token started, naming it, and refuses it naming them with none or several, writing nothing', async () => {
      const agent = await agentAccount();
      // Another agent's open session is never the default.
      const other = await mintToken(t, agent.userId, 'Other agent');
      if (!other.created) throw new Error('No token');
      await start(other.token, { title: 'Theirs' });
      const none = await callTool(t, agent.token, 'create_option_group', {
        name: 'A trench',
      });
      expect(none).toEqual({
        isError: true,
        value: { error: text('refusal.session.noneOpen') },
      });

      const work = (await start(agent.token, { title: 'Work' })).id;
      const defaulted = await tool<{ id: number }>(
        t,
        agent.token,
        'create_option_group',
        { name: 'A navy blazer' },
      );
      expect(defaulted).toEqual({
        id: expect.any(Number),
        defaultedSession: { id: work, title: 'Work' },
      });
      const needId = defaulted.id;
      expect(await sessionOf(needId)).toBe(work);
      // Named, the answer names no default.
      expect(
        await tool(t, agent.token, 'create_option_group', {
          name: 'A grey scarf',
          sessionId: work,
        }),
      ).toEqual({ id: expect.any(Number) });

      // An empty session just started counts: it is not abandoned yet.
      const weekend = (await start(agent.token, { title: 'Weekend' })).id;
      const tee = await closetGarment(agent, 'Tee', 'tops');
      const jeans = await closetGarment(agent, 'Jeans', 'bottoms');
      const calls: [string, Record<string, unknown>][] = [
        ['create_option_group', { name: 'A trench' }],
        [
          'suggest_garment',
          { url: 'https://shop.example/products/coat', groupId: needId },
        ],
        ['suggest_outfit', { garmentIds: [tee, jeans] }],
        ['finish_round', { summary: 'Layers' }],
      ];
      const several = text('refusal.session.severalOpen', {
        sessions: `${work} "Work", ${weekend} "Weekend"`,
      });
      for (const [name, args] of calls) {
        expect(await callTool(t, agent.token, name, args), name).toEqual({
          isError: true,
          value: { error: several },
        });
      }
      expect(
        await t.db
          .select({ id: optionGroup.id })
          .from(optionGroup)
          .where(
            and(
              eq(optionGroup.ownerId, agent.userId),
              eq(optionGroup.name, 'A trench'),
            ),
          ),
      ).toEqual([]);
      expect(
        await t.db
          .select({ id: agentRound.id })
          .from(agentRound)
          .where(eq(agentRound.ownerId, agent.userId)),
      ).toEqual([]);
    });

    it('files a need and a proposal into the session named', async () => {
      const agent = await agentAccount();
      const named = await start(agent.token, { title: 'Named' });
      await start(agent.token, { title: 'Newest' });
      const needId = (await need(agent.token, named.id, 'A navy blazer')).id;
      expect(await sessionOf(needId)).toBe(named.id);

      const tee = await closetGarment(agent, 'Tee', 'tops');
      const jeans = await closetGarment(agent, 'Jeans', 'bottoms');
      const proposed = await tool<{ id: number }>(
        t,
        agent.token,
        'suggest_outfit',
        { garmentIds: [tee, jeans], sessionId: named.id },
      );
      const [row] = await t.db
        .select({ sessionId: outfit.sessionId })
        .from(outfit)
        .where(eq(outfit.id, proposed.id));
      expect(row.sessionId).toBe(named.id);
      expect(t.logs.ops('need.created')).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ needId, sessionId: named.id }),
        ]),
      );
      expect(t.logs.ops('outfit.proposed')).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            outfitId: proposed.id,
            sessionId: named.id,
          }),
        ]),
      );
    });

    it('refuses a session unknown or another owner’s (404) and one the owner left (409), writing nothing', async () => {
      const agent = await agentAccount();
      const stranger = await agentAccount();
      const theirs = await start(stranger.token, { title: 'Theirs' });
      const finished = await start(agent.token, { title: 'Finished' });
      const setAside = await start(agent.token, { title: 'Set aside' });
      await leave(finished.id, 'done');
      await leave(setAside.id, 'set_aside');
      const tee = await closetGarment(agent, 'Tee', 'tops');
      const jeans = await closetGarment(agent, 'Jeans', 'bottoms');

      const refusals: [number, string][] = [
        [999_999, 'Session not found'],
        [theirs.id, 'Session not found'],
        [
          finished.id,
          'The owner finished this session: start a new session for new work',
        ],
        [
          setAside.id,
          'The owner set this session aside: start a new session for new work',
        ],
      ];
      for (const [sessionId, error] of refusals) {
        expect(
          await callTool(t, agent.token, 'create_option_group', {
            name: 'A navy blazer',
            sessionId,
          }),
        ).toEqual({ isError: true, value: { error } });
        expect(
          await callTool(t, agent.token, 'suggest_outfit', {
            garmentIds: [tee, jeans],
            sessionId,
          }),
        ).toEqual({ isError: true, value: { error } });
      }
      // finish_round takes the owner's word on the session: only another
      // owner's or an unknown one is refused.
      for (const sessionId of [999_999, theirs.id]) {
        expect(
          await callTool(t, agent.token, 'finish_round', { sessionId }),
        ).toEqual({ isError: true, value: { error: 'Session not found' } });
      }
      expect(
        await tool(t, agent.token, 'finish_round', { sessionId: finished.id }),
      ).toEqual({ round: null, feedbackRead: false });

      expect(
        await t.db
          .select({ id: optionGroup.id })
          .from(optionGroup)
          .where(eq(optionGroup.ownerId, agent.userId)),
      ).toEqual([]);
      expect(
        await t.db
          .select({ id: outfit.id })
          .from(outfit)
          .where(
            and(eq(outfit.ownerId, agent.userId), isNotNull(outfit.proposedAt)),
          ),
      ).toEqual([]);
      expect(await sessionsOf(agent.userId)).toHaveLength(2);
    });

    it('suggest_garment refuses before the fetch a session not open and a need in another; the lock judges again', async () => {
      const agent = await agentAccount();
      const first = await start(agent.token, { title: 'First' });
      const second = await start(agent.token, { title: 'Second' });
      const needId = (await need(agent.token, first.id, 'A wool coat')).id;
      const url = 'https://shop.example/products/coat';
      const suggest = (sessionId: number) =>
        callTool(t, agent.token, 'suggest_garment', {
          url,
          groupId: needId,
          sessionId,
        });
      expect(await suggest(999_999)).toEqual({
        isError: true,
        value: { error: 'Session not found' },
      });
      expect(await suggest(second.id)).toEqual({
        isError: true,
        value: {
          error: `Need ${needId} is in the session "First" (id ${first.id}): pass that sessionId, or create the need in this session.`,
        },
      });

      // Under the owner lock, as the garment's transaction marks it.
      const provenance = {
        tokenId: agent.tokenId,
        groupId: needId,
        note: null,
        rank: null,
      };
      const mark = async (link: string, sessionId: number) =>
        markSuggestedProduct(
          t.db,
          agent.userId,
          await createWishlistItem(t, { name: 'Coat', cookie: agent.cookie }),
          provenance,
          link,
          sessionId,
        );
      expect(await mark(url, first.id)).toBe('marked');
      expect(
        await mark('https://shop.example/products/other', second.id),
      ).toEqual({
        ok: false,
        reason: 'other-need',
        needId,
        session: { id: first.id, title: 'First' },
      });
      // The owner's Set aside decides the need with its session: the past
      // session takes no pick.
      const aside = await t.inject({
        method: 'POST',
        url: `/wardrobe/wishlist/sessions/${first.id}/set-aside`,
        headers: { cookie: agent.cookie },
      });
      expect(aside.statusCode).toBe(303);
      expect(
        await mark('https://shop.example/products/third', first.id),
      ).toEqual({ ok: false, reason: 'session', bar: 'set_aside' });
      expect(await suggest(first.id)).toEqual({
        isError: true,
        value: {
          error:
            'The owner set this session aside: start a new session for new work',
        },
      });
    });

    it('suggest_outfit refuses the garments of a proposal in another session, naming it, writing nothing; its own session answers alreadyProposed (#1364)', async () => {
      const agent = await agentAccount();
      const first = await start(agent.token, { title: 'First' });
      const second = await start(agent.token, { title: 'Second' });
      const tee = await closetGarment(agent, 'Tee', 'tops');
      const jeans = await closetGarment(agent, 'Jeans', 'bottoms');
      const propose = (sessionId: number) =>
        callTool(t, agent.token, 'suggest_outfit', {
          garmentIds: [jeans, tee],
          sessionId,
        });
      const proposed = await propose(first.id);
      expect(proposed.isError).toBe(false);
      const { id } = proposed.value as { id: number };
      const rowsBefore = await t.db
        .select()
        .from(outfit)
        .where(eq(outfit.ownerId, agent.userId));
      const opsBefore = t.logs.ops('outfit.proposed').length;

      expect(await propose(second.id)).toEqual({
        isError: true,
        value: {
          error: `These garments are outfit ${id}, proposed already in the session "First" (id ${first.id}): it stays there. Propose other garments in this session.`,
        },
      });
      expect(
        await t.db
          .select()
          .from(outfit)
          .where(eq(outfit.ownerId, agent.userId)),
      ).toEqual(rowsBefore);
      expect(t.logs.ops('outfit.proposed')).toHaveLength(opsBefore);

      // In its own session a retry is the answer, logged with that session.
      expect(await propose(first.id)).toEqual({
        isError: false,
        value: { id, alreadyProposed: 'proposed' },
      });
      expect(t.logs.ops('outfit.proposed').at(-1)).toMatchObject({
        outfitId: id,
        changed: false,
        sessionId: first.id,
      });
    });
  });

  describe('a need reopened in a past session', () => {
    type Agent = Awaited<ReturnType<typeof agentAccount>>;

    /** The owner's page post, which must take: a 303, or htmx's 200. */
    async function ownerPost(
      agent: Agent,
      url: string,
      payload: Record<string, string> = {},
    ) {
      const answer = await t.inject({
        method: 'POST',
        url,
        payload,
        headers: { cookie: agent.cookie },
      });
      expect([200, 303], url).toContain(answer.statusCode);
    }

    const suggestion = (
      agent: Agent,
      groupId: number,
      sessionId: number,
      name: string,
    ) =>
      callTool(t, agent.token, 'create_garment', {
        destination: 'suggestion',
        groupId,
        sessionId,
        name,
        category: 'outerwear',
        sourceUrl: `https://shop.example/${encodeURIComponent(name)}`,
      });

    async function productPage(name: string): Promise<string> {
      const slug = name.replaceAll(' ', '-');
      sites.serve(`/img/${slug}.jpg`, jpeg(await productShot('#334455')));
      sites.serve(
        `/products/${slug}`,
        html(
          `<html><head><script type="application/ld+json">${JSON.stringify({
            '@type': 'Product',
            name,
            image: [sites.url(`/img/${slug}.jpg`)],
          })}</script></head></html>`,
        ),
      );
      return sites.url(`/products/${slug}`);
    }

    it.each([
      {
        event: 'done',
        refusal:
          'The owner finished this session: start a new session for new work',
      },
      {
        event: 'set-aside',
        refusal:
          'The owner set this session aside: start a new session for new work',
      },
    ])(
      'takes options after $event and Returned, and nothing else new does',
      async ({ event, refusal }) => {
        const agent = await agentAccount();
        const session = (await start(agent.token, { title: 'Winter' })).id;
        const coat = (await need(agent.token, session, 'Wool coat')).id;
        const first = await suggestion(agent, coat, session, `${event} first`);
        const bought = (first.value as { garment: { id: number } }).garment.id;
        await ownerPost(agent, `/wardrobe/${bought}/bought`);
        // Set aside takes a session with something still waiting.
        let waiting: number | undefined;
        if (event === 'set-aside') {
          waiting = (await need(agent.token, session, 'Scarf')).id;
        }
        await ownerPost(
          agent,
          `/wardrobe/wishlist/sessions/${session}/${event}`,
        );
        await ownerPost(agent, `/wardrobe/${bought}/returned`);

        const refused = { isError: true, value: { error: refusal } };
        const created = await suggestion(
          agent,
          coat,
          session,
          `${event} second`,
        );
        expect(created.isError, JSON.stringify(created.value)).toBe(false);
        const imported = await callTool(t, agent.token, 'suggest_garment', {
          url: await productPage(`${event} third`),
          needName: 'wool coat',
          sessionId: session,
          category: 'outerwear',
        });
        expect(imported.isError, JSON.stringify(imported.value)).toBe(false);

        // A piece looked for is never linked to a need in a past session.
        const piece = await tool<{ garment: { id: number } }>(
          t,
          agent.token,
          'create_garment',
          {
            destination: 'wishlist',
            lookingFor: true,
            name: 'Wool coat',
            category: 'outerwear',
          },
        );
        expect(
          await callTool(t, agent.token, 'suggest_garment', {
            url: 'https://shop.example/linked',
            lookingForId: piece.garment.id,
            needName: 'Wool coat',
            sessionId: session,
          }),
        ).toEqual({
          isError: true,
          value: {
            error: `A need of that name is open already (id ${coat}): add options to it`,
          },
        });
        const [{ lookingFor }] = await t.db
          .select({ lookingFor: optionGroup.lookingForGarmentId })
          .from(optionGroup)
          .where(eq(optionGroup.id, coat));
        expect(lookingFor).toBeNull();

        // A new session is sent to the need's own.
        const other = (await start(agent.token, { title: 'Spring' })).id;
        expect(await suggestion(agent, coat, other, `${event} else`)).toEqual({
          isError: true,
          value: {
            error: `Need ${coat} is in the session "Winter" (id ${session}): pass that sessionId, or create the need in this session.`,
          },
        });

        expect(
          await callTool(t, agent.token, 'create_option_group', {
            name: 'Boots',
            sessionId: session,
          }),
        ).toEqual(refused);
        expect(
          await callTool(t, agent.token, 'suggest_garment', {
            url: 'https://shop.example/boots',
            needName: 'Boots',
            sessionId: session,
          }),
        ).toEqual(refused);
        expect(
          await callTool(t, agent.token, 'suggest_outfit', {
            garmentIds: [
              await closetGarment(agent, 'Tee', 'tops'),
              await closetGarment(agent, 'Jeans', 'bottoms'),
            ],
            sessionId: session,
          }),
        ).toEqual(refused);
        if (waiting !== undefined) {
          expect(
            await suggestion(agent, waiting, session, `${event} scarf`),
          ).toEqual(refused);
        }

        expect(
          await tool(t, agent.token, 'finish_round', { sessionId: session }),
        ).toMatchObject({ round: { pieces: 2 } });
        const today = await t.inject({
          method: 'GET',
          url: '/',
          headers: { cookie: agent.cookie },
        });
        expect(today.body).toContain('2 pieces to consider');

        const choice = (created.value as { garment: { id: number } }).garment
          .id;
        await ownerPost(agent, `/wardrobe/${choice}/choose`);
        // Decided again: the past session takes nothing more.
        expect(await suggestion(agent, coat, session, `${event} late`)).toEqual(
          refused,
        );
      },
    );
  });

  describe('finish_round per session', () => {
    it('ends each session’s round apart, each counting only its own rows, its questions stored', async () => {
      const agent = await agentAccount();
      const office = (await start(agent.token, { title: 'Office' })).id;
      const weekend = (await start(agent.token, { title: 'Weekend' })).id;
      const tee = await closetGarment(agent, 'Tee', 'tops');
      const jeans = await closetGarment(agent, 'Jeans', 'bottoms');
      const shoes = await closetGarment(agent, 'Shoes', 'footwear');
      const coat = await closetGarment(agent, 'Coat', 'outerwear');
      const propose = (sessionId: number, garmentIds: number[]) =>
        tool(t, agent.token, 'suggest_outfit', { garmentIds, sessionId });
      await propose(office, [tee, jeans]);
      await propose(office, [tee, shoes]);
      await propose(weekend, [coat, jeans]);

      type Finished = {
        round: { id: number; outfits: number; pieces: number } | null;
      };
      const ended = await tool<Finished>(t, agent.token, 'finish_round', {
        sessionId: office,
        summary: 'Office layers',
        questions: ['Wool or cotton?'],
      });
      expect(ended.round).toMatchObject({ outfits: 2, pieces: 0 });
      // The other session's round is still its own to end.
      const weekendEnded = await tool<Finished>(
        t,
        agent.token,
        'finish_round',
        { sessionId: weekend },
      );
      expect(weekendEnded.round).toMatchObject({ outfits: 1, pieces: 0 });
      expect(
        (
          await tool<Finished>(t, agent.token, 'finish_round', {
            sessionId: office,
          })
        ).round,
      ).toBeNull();

      const stored = await t.db
        .select()
        .from(agentRound)
        .where(eq(agentRound.ownerId, agent.userId))
        .orderBy(agentRound.id);
      expect(stored).toEqual([
        expect.objectContaining({
          id: ended.round!.id,
          sessionId: office,
          summary: 'Office layers',
          questions: ['Wool or cotton?'],
        }),
        expect.objectContaining({
          id: weekendEnded.round!.id,
          sessionId: weekend,
          summary: null,
          questions: null,
        }),
      ]);
      expect(t.logs.ops('round.finished')).toContainEqual(
        expect.objectContaining({
          roundId: ended.round!.id,
          sessionId: office,
          questions: 1,
        }),
      );
      // The agent's questions are never logged.
      expect(JSON.stringify(t.logs.ops('round.finished'))).not.toContain(
        'Wool',
      );
      // list_sessions reads each session's latest round.
      const listed = await tool<Listed>(t, agent.token, 'list_sessions');
      expect(
        Object.fromEntries(
          listed.sessions.map((session) => [
            session.id,
            session.latestRound?.questions ?? null,
          ]),
        ),
      ).toEqual({ [office]: ['Wool or cotton?'], [weekend]: null });
    });
  });

  describe('reads scoped to a session', () => {
    it('list_suggestions and get_suggestion_feedback name every item’s session, and answer only one’s when asked; a scoped feedback has no until', async () => {
      const agent = await agentAccount();
      const office = (await start(agent.token, { title: 'Office' })).id;
      const weekend = (await start(agent.token, { title: 'Weekend' })).id;
      const officeNeed = (await need(agent.token, office, 'A blazer')).id;
      const weekendNeed = (await need(agent.token, weekend, 'A parka')).id;
      const tee = await closetGarment(agent, 'Tee', 'tops');
      const jeans = await closetGarment(agent, 'Jeans', 'bottoms');
      const outfitId = (
        await tool<{ id: number }>(t, agent.token, 'suggest_outfit', {
          garmentIds: [tee, jeans],
          sessionId: weekend,
        })
      ).id;

      type Suggestions = {
        stillLooking: { id: number; sessionId: number }[];
        setAside: { needs: { id: number; sessionId: number }[] };
        outfits: { id: number; sessionId: number }[];
      };
      const suggestions = (args: Record<string, unknown> = {}) =>
        tool<Suggestions>(t, agent.token, 'list_suggestions', args);
      const all = await suggestions();
      expect(all.stillLooking).toEqual([
        expect.objectContaining({ id: officeNeed, sessionId: office }),
        expect.objectContaining({ id: weekendNeed, sessionId: weekend }),
      ]);
      expect(all.outfits).toEqual([
        expect.objectContaining({ id: outfitId, sessionId: weekend }),
      ]);
      const officeOnly = await suggestions({ sessionId: office });
      expect(officeOnly.stillLooking.map((n) => n.id)).toEqual([officeNeed]);
      expect(officeOnly.outfits).toEqual([]);
      expect(
        (await suggestions({ sessionId: weekend })).outfits.map((o) => o.id),
      ).toEqual([outfitId]);

      // The owner sets both needs aside and declines the outfit.
      const asOwner = (url: string, payload: Record<string, unknown>) =>
        t.inject({
          method: 'POST',
          url,
          payload,
          headers: { cookie: agent.cookie },
        });
      for (const id of [officeNeed, weekendNeed]) {
        await asOwner(`/wardrobe/wishlist/needs/${id}/dismiss`, {
          reason: 'not_now',
        });
      }
      await asOwner(`/outfits/${outfitId}/dismiss`, { reason: 'style' });
      expect((await suggestions({ sessionId: office })).setAside.needs).toEqual(
        [expect.objectContaining({ id: officeNeed, sessionId: office })],
      );

      type Feedback = {
        until: string | null;
        needs: { needId: number; sessionId: number }[];
        outfits: { outfitId: number; sessionId: number }[];
      };
      const feedback = (args: Record<string, unknown> = {}) =>
        tool<Feedback>(t, agent.token, 'get_suggestion_feedback', args);
      const told = await feedback();
      expect(told.until).toEqual(expect.any(String));
      expect(told.needs).toEqual([
        expect.objectContaining({ needId: officeNeed, sessionId: office }),
        expect.objectContaining({ needId: weekendNeed, sessionId: weekend }),
      ]);
      expect(told.outfits).toEqual([
        expect.objectContaining({ outfitId, sessionId: weekend }),
      ]);
      const scoped = await feedback({ sessionId: office });
      expect(scoped.until).toBeNull();
      expect(scoped.needs.map((n) => n.needId)).toEqual([officeNeed]);
      expect(scoped.outfits).toEqual([]);
      // Another owner's session answers nothing of this owner's.
      const stranger = await agentAccount();
      const theirs = (await start(stranger.token, { title: 'Theirs' })).id;
      const leaked = await feedback({ sessionId: theirs });
      expect([leaked.needs, leaked.outfits]).toEqual([[], []]);
    });
  });

  it('lists none of the session writes to a read-only token, and list_sessions and the scoped reads among its reads', async () => {
    const agent = await agentAccount();
    const minted = await mintToken(t, agent.userId, 'Reader', 'mcp', {
      readOnly: true,
      ownWardrobeOnly: false,
    });
    if (!minted.created) throw new Error('No token');
    const res = await mcpRequest(t, minted.token, 'tools/list');
    const listed = new Set(
      res
        .json<{ result: { tools: { name: string }[] } }>()
        .result.tools.map((listedTool) => listedTool.name),
    );
    for (const write of [
      'start_session',
      'create_option_group',
      'suggest_garment',
      'suggest_outfit',
      'finish_round',
    ]) {
      expect(listed.has(write), write).toBe(false);
    }
    for (const read of [
      'list_sessions',
      'list_suggestions',
      'get_suggestion_feedback',
    ]) {
      expect(listed.has(read), read).toBe(true);
    }
    const refused = await callTool(t, minted.token, 'start_session', {
      title: 'Not mine to start',
    });
    expect(refused.isError).toBe(true);
    expect(refused.value.error).toContain('Tool start_session not found');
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
      const open = (await need(agent.token, work.id, 'Open need')).id;
      await wishlistPick(open);
      const looking = (await need(agent.token, work.id, 'Still looking')).id;
      await wishlistPick(looking, {
        dismissedAt: new Date('2026-11-03T10:00:00.000Z'),
        dismissedReason: 'colour',
      });
      const ready = (await need(agent.token, work.id, 'Ready')).id;
      const chosen = await wishlistPick(ready);
      await t.db
        .update(optionGroup)
        .set({
          status: 'resolved',
          resolvedGarmentId: chosen,
          decidedAt: new Date('2026-11-04T10:00:00.000Z'),
        })
        .where(eq(optionGroup.id, ready));
      const withdrawn = (await need(agent.token, work.id, 'Withdrawn')).id;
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
        sessionId: work.id,
      });
      const declined = await tool<{ id: number }>(
        t,
        agent.token,
        'suggest_outfit',
        { garmentIds: [shirt, shoes], sessionId: work.id },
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
      const [, latest] = await t.db
        .insert(agentRound)
        .values([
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
        ])
        .returning({ id: agentRound.id });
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
              // What an answer to its questions names (#1396).
              id: latest.id,
              finishedAt: '2026-11-06T11:00:00.000Z',
              summary: 'Latest round',
              questions: ['Wool or cotton?'],
            },
            capsule: null,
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
            capsule: null,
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
      await need(agent.token, open.id, 'Holds it');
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
    const mine = await start(agent.token, { title: 'Mine' });
    await need(agent.token, mine.id, 'Mine too');
    const stranger = await agentAccount();
    expect(
      (await tool<Listed>(t, agent.token, 'list_sessions')).sessions,
    ).toHaveLength(1);
    expect(
      (await tool<Listed>(t, stranger.token, 'list_sessions')).sessions,
    ).toEqual([]);
  });
});
