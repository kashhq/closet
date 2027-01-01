import { createECDH, randomBytes, randomUUID } from 'node:crypto';
import { and, desc, eq, sql } from 'drizzle-orm';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import webpush, { type PushSubscription } from 'web-push';
import {
  agentRound,
  personalAccessToken,
  userDevice,
} from '../../src/db/schema';
import { parsePushPayload, type PushPayload } from '../../src/web/push/payload';
import {
  createOptionGroup,
  decide,
  markSuggestion,
} from '../../src/web/wishlist/decisions';
import { createGarment, createWishlistItem } from './garments';
import {
  createTestApp,
  PWA_ENV,
  recordQueries,
  type TestApp,
  unescapeHtml,
} from './harness';
import { callTool, createAccessToken, startSession, tool } from './mcp';

/**
 * The moment a round lands (#337; docs/plans/2026-10-05-muse-suggestions.md
 * section 4 A): finish_round stores the round (agent_round), moves the
 * agent's feedback cursor to the `until` it hands back, and sends one
 * notification, tagged by its styling session, to the devices that turned
 * the agent's rounds on; Today shows a row per session while anything of
 * its latest round waits (#1359's PR C), counted live, in its three
 * statements. web-push's sendNotification is
 * stubbed: nothing leaves the process.
 */

interface Sent {
  endpoint: string;
  payload: PushPayload;
  ttl: number | undefined;
}

interface Finished {
  round: {
    id: number;
    outfits: number;
    pieces: number;
    questions: number;
    repeated: boolean;
  } | null;
  notified?: number;
  feedbackRead: boolean;
}

describe('a round of the agent’s', () => {
  let t: TestApp;
  let token: string;
  /** The styling session every suggestion write names (#1359). */
  let session: number;
  let tokenId: number;
  let tee: number;
  let jeans: number;
  let sent: Sent[];
  let agentDevice: string;
  let morningDevice: string;
  let seq = 0;

  const get = (url: string) => t.inject({ method: 'GET', url });
  const post = (url: string, payload: Record<string, unknown> = {}) =>
    t.inject({ method: 'POST', url, payload });

  const subscribe = async () => {
    const endpoint = `https://fcm.googleapis.com/fcm/send/${randomUUID()}`;
    const res = await post('/push/subscribe', {
      endpoint,
      keys: {
        p256dh: createECDH('prime256v1').generateKeys().toString('base64url'),
        auth: randomBytes(16).toString('base64url'),
      },
    });
    expect(res.statusCode).toBe(204);
    return endpoint;
  };

  /** A need with `count` options, each a wishlist garment marked as the agent's. */
  async function suggest(count: number): Promise<number[]> {
    const need = await createOptionGroup(t.db, t.owner.id, {
      name: `Need ${++seq}`,
      budget: null,
      note: null,
      tokenId,
      sessionId: session,
    });
    if (!need.ok) throw new Error('need exists');
    const picks: number[] = [];
    for (let i = 0; i < count; i++) {
      const id = await createWishlistItem(t, {
        name: `Option ${seq}.${i}`,
        category: 'tops',
      });
      expect(
        await markSuggestion(t.db, t.owner.id, id, {
          tokenId,
          groupId: need.id,
          note: null,
          rank: null,
        }),
      ).toBe('marked');
      picks.push(id);
    }
    return picks;
  }

  const finish = (args: Record<string, unknown> = {}) =>
    tool<Finished>(t, token, 'finish_round', { sessionId: session, ...args });

  const cursor = async () =>
    (
      await t.db
        .select({ at: personalAccessToken.feedbackReadAt })
        .from(personalAccessToken)
        .where(eq(personalAccessToken.id, tokenId))
    )[0].at;

  const todayHtml = async () => unescapeHtml((await get('/')).body);

  beforeAll(async () => {
    t = await createTestApp(PWA_ENV);
    token = await createAccessToken(t, { name: 'Stylist' });
    session = await startSession(t, token);
    const [row] = await t.db
      .select({ id: personalAccessToken.id })
      .from(personalAccessToken)
      .where(eq(personalAccessToken.userId, t.owner.id));
    tokenId = row.id;
    tee = await createGarment(t, { name: 'White tee', category: 'tops' });
    jeans = await createGarment(t, { name: 'Raw jeans', category: 'bottoms' });
    agentDevice = await subscribe();
    morningDevice = await subscribe();
    const save = (fields: Record<string, string>) =>
      t.inject({
        method: 'POST',
        url: '/push/reminders',
        payload: fields,
        headers: { 'hx-request': 'true' },
      });
    expect(
      (await save({ endpoint: agentDevice, agentRoundsOn: '1' })).statusCode,
    ).toBe(200);
    expect(
      (await save({ endpoint: morningDevice, morningOn: '1', morning: '420' }))
        .statusCode,
    ).toBe(200);
  });

  afterAll(() => t?.cleanup());

  beforeEach(() => {
    sent = [];
    vi.spyOn(webpush, 'sendNotification').mockImplementation(
      (target: PushSubscription, payload, options) => {
        sent.push({
          endpoint: target.endpoint,
          payload: parsePushPayload(JSON.parse(String(payload)))!,
          ttl: options?.TTL,
        });
        return Promise.resolve({ statusCode: 201, body: '', headers: {} });
      },
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('with nothing new is no round: no row, no card, no notification', async () => {
    expect(await finish()).toEqual({ round: null, feedbackRead: false });
    expect(await t.db.select().from(agentRound)).toEqual([]);
    expect(sent).toEqual([]);
    expect(await todayHtml()).not.toContain('data-agent-round');
  });

  it('stores the round and notifies the devices that take the agent’s rounds, once, tagged', async () => {
    await suggest(2);
    const outfit = await tool<{ id: number }>(t, token, 'suggest_outfit', {
      sessionId: session,
      garmentIds: [tee, jeans],
    });
    const finished = await finish({
      summary: '  Autumn layers  ',
      questions: [' Wool or cotton? ', 'Any colour to avoid?'],
    });
    expect(finished).toEqual({
      round: {
        id: expect.any(Number),
        outfits: 1,
        pieces: 2,
        questions: 2,
        repeated: false,
      },
      notified: 1,
      feedbackRead: false,
    });
    const [row] = await t.db
      .select()
      .from(agentRound)
      .where(eq(agentRound.id, finished.round!.id));
    expect(row).toMatchObject({
      ownerId: t.owner.id,
      tokenId,
      sessionId: session,
      since: null,
      summary: 'Autumn layers',
      questions: ['Wool or cotton?', 'Any colour to avoid?'],
    });
    expect(sent).toEqual([
      {
        endpoint: agentDevice,
        payload: {
          title: 'Stylist finished a round',
          body: 'Spec session: 1 outfit, 2 pieces',
          url: `/wardrobe/wishlist/sessions/${session}`,
          tag: `agent-round-${session}`,
        },
        ttl: 24 * 60 * 60,
      },
    ]);
    expect(t.logs.ops('round.finished')).toContainEqual(
      expect.objectContaining({
        roundId: finished.round!.id,
        userId: t.owner.id,
        surface: 'mcp',
        tokenId,
        outfits: 1,
        pieces: 2,
        changed: true,
      }),
    );
    await post(`/outfits/${outfit.id}/dismiss`, { reason: 'style' });
  });

  it('counts only what came since the last round', async () => {
    const [previous] = await t.db
      .select()
      .from(agentRound)
      .orderBy(desc(agentRound.id))
      .limit(1);
    await suggest(1);
    const finished = await finish();
    expect(finished.round).toMatchObject({ outfits: 0, pieces: 1 });
    expect(sent.map((s) => s.payload)).toEqual([
      expect.objectContaining({
        body: 'Spec session: 1 piece',
        url: `/wardrobe/wishlist/sessions/${session}`,
      }),
    ]);
    const [row] = await t.db
      .select({ since: agentRound.since })
      .from(agentRound)
      .where(eq(agentRound.id, finished.round!.id));
    expect(row.since).toEqual(previous.finishedAt);
  });

  it('moves the feedback cursor to the until it is handed, never past now, never back', async () => {
    const read = await tool<{ until: string }>(
      t,
      token,
      'get_suggestion_feedback',
    );
    const ended = await finish({ feedbackUntil: read.until });
    expect(ended).toEqual({ round: null, feedbackRead: true });
    expect((await cursor())!.toISOString()).toBe(
      new Date(read.until).toISOString(),
    );
    // An older until keeps the cursor; a future one stops at now.
    await finish({ feedbackUntil: '2020-01-01T00:00:00Z' });
    expect((await cursor())!.toISOString()).toBe(
      new Date(read.until).toISOString(),
    );
    await finish({ feedbackUntil: '2999-01-01T00:00:00Z' });
    // Judged against the database's own clock, in the database (the clamp
    // is its now()): the container's clock may run ahead of Date.now().
    const [notAhead] = await t.db
      .select({
        ok: sql<boolean>`${personalAccessToken.feedbackReadAt} <= now()`,
      })
      .from(personalAccessToken)
      .where(eq(personalAccessToken.id, tokenId));
    expect(notAhead.ok).toBe(true);
    expect((await cursor())!.getTime()).toBeGreaterThan(Date.parse(read.until));
  });

  it('refuses a blank or over-long summary or question, more than three questions, and an until that is no time', async () => {
    for (const args of [
      { summary: '   ' },
      { summary: 'x'.repeat(141) },
      { questions: [] },
      { questions: ['  '] },
      { questions: ['x'.repeat(201)] },
      { questions: ['One?', 'Two?', 'Three?', 'Four?'] },
      { feedbackUntil: 'yesterday' },
    ]) {
      expect(
        (
          await callTool(t, token, 'finish_round', {
            sessionId: session,
            ...args,
          })
        ).isError,
      ).toBe(true);
    }
  });

  describe('Today’s card', () => {
    // The shared session's questions stand until answered, whatever rounds
    // came since; these scenarios watch the items alone.
    beforeAll(async () => {
      const [asked] = await t.db
        .select({ id: agentRound.id })
        .from(agentRound)
        .where(
          and(
            eq(agentRound.sessionId, session),
            sql`cardinality(${agentRound.questions}) > 0`,
          ),
        );
      for (const question of ['1', '2']) {
        const res = await post('/requests', {
          body: 'Wool',
          subjectKind: 'session',
          subjectId: String(session),
          answersRound: String(asked.id),
          answersQuestion: question,
        });
        expect(res.statusCode).toBe(303);
      }
    });

    it('shows the session’s latest round while it waits, in the same three statements, then the needs’ card once it is decided', async () => {
      const picks = await suggest(2);
      const outfit = await tool<{ id: number }>(t, token, 'suggest_outfit', {
        sessionId: session,
        garmentIds: [picks[0], jeans],
      });
      const finished = await finish({ summary: 'Office basics' });
      const roundId = finished.round!.id;

      const record = await recordQueries(() => get('/'));
      expect(record.statements).toBe(3);
      const html = await todayHtml();
      expect(html).toContain(`data-agent-round="${roundId}"`);
      // A row: the title over what waits; who and what it said are the
      // session page's, where Review leads (#1397).
      expect(html).toContain(
        'Spec session</p><p class="truncate text-xs text-muted">1 outfit, 2 pieces to consider',
      );
      expect(html).not.toContain('Office basics');
      expect(html).toContain(
        `href="/wardrobe/wishlist/sessions/${session}" class="btn btn-primary`,
      );
      // One the agent card: the needs' waits behind the round's.
      expect(html).not.toContain('data-agent-needs');

      // The owner decides: the counts shrink, live.
      await post(`/outfits/${outfit.id}/dismiss`, { reason: 'colour' });
      await decide(t.db, t.owner.id, { kind: 'choose', garmentId: picks[0] });
      const shrunk = await todayHtml();
      expect(shrunk).not.toContain(`data-agent-round="${roundId}"`);
      // Nothing of the round waits: the card is gone, and the needs' card
      // (an earlier round's option, still open) takes the slot again.
      expect(shrunk).toContain('data-agent-needs');
    });

    it('lists each session whose latest round waits, newest first, at most three, then how many more', async () => {
      const shirt = await createGarment(t, { name: 'Shirt', category: 'tops' });
      const cardigan = await createGarment(t, {
        name: 'Cardigan',
        category: 'tops',
      });
      const skirt = await createGarment(t, {
        name: 'Skirt',
        category: 'bottoms',
      });
      const rows: { session: number; round: number; outfit: number }[] = [];
      for (const [title, garmentIds] of [
        ['Spec session', [shirt, jeans]],
        ['Weekend', [shirt, skirt]],
        ['Dinner', [cardigan, jeans]],
        ['Travel', [cardigan, skirt]],
      ] as const) {
        const sessionId =
          title === 'Spec session'
            ? session
            : await startSession(t, token, title);
        const outfit = await tool<{ id: number }>(t, token, 'suggest_outfit', {
          sessionId,
          garmentIds,
        });
        const ended = await tool<Finished>(t, token, 'finish_round', {
          sessionId,
          summary: title,
        });
        rows.push({
          session: sessionId,
          round: ended.round!.id,
          outfit: outfit.id,
        });
      }
      const shown = (html: string) =>
        Array.from(html.matchAll(/data-today-session="(\d+)"/g), (m) =>
          Number(m[1]),
        );

      const four = await todayHtml();
      expect(four).toContain('data-today-sessions="4"');
      expect(shown(four)).toEqual(
        rows
          .slice(1)
          .reverse()
          .map((row) => row.session),
      );
      expect(four).toContain(
        'Travel</p><p class="truncate text-xs text-muted">1 outfit to consider',
      );
      expect(four).toMatch(/href="\/wardrobe\/wishlist"[^>]*>1 more session</);

      // Outfits (#1395): a line per session, each leading to its page,
      // where its outfits are; ?session= (a link from before) lands there
      // too; URL state, so an unknown or malformed id shows the tab.
      const outfits = (query: string) => get(`/outfits${query}`);
      const weekend = rows[1];
      const bare = unescapeHtml((await outfits('')).body);
      expect(bare).toContain(
        `href="/wardrobe/wishlist/sessions/${weekend.session}#session-outfits"`,
      );
      expect(bare).toContain('Weekend: 1 outfit to look at');
      expect(bare).not.toContain('data-agent-outfit=');
      const filtered = await outfits(`?session=${weekend.session}`);
      expect(filtered.statusCode).toBe(302);
      expect(filtered.headers.location).toBe(
        `/wardrobe/wishlist/sessions/${weekend.session}#session-outfits`,
      );
      const page = unescapeHtml(
        (await get(`/wardrobe/wishlist/sessions/${weekend.session}`)).body,
      );
      expect(page).toContain(`data-agent-outfit="${weekend.outfit}"`);
      expect(page).toContain(
        `name="returnTo" value="/wardrobe/wishlist/sessions/${weekend.session}"`,
      );
      for (const query of ['?session=999999', '?session=abc']) {
        const all = await outfits(query);
        expect(all.statusCode).toBe(200);
        expect(all.body).toContain('data-agent-sessions');
      }

      // The newest decided: it leaves, and the oldest shows again.
      await post(`/outfits/${rows[3].outfit}/dismiss`, { reason: 'colour' });
      const three = await todayHtml();
      expect(shown(three)).toEqual(
        rows
          .slice(0, 3)
          .reverse()
          .map((row) => row.session),
      );
      expect(three).not.toContain('data-today-sessions-more');

      for (const row of rows.slice(0, 3)) {
        await post(`/outfits/${row.outfit}/dismiss`, { reason: 'colour' });
      }
      expect(await todayHtml()).not.toContain('data-agent-round');
    });

    it('is the owner’s alone', async () => {
      const cookie = await t.register('round-stranger@example.com');
      const res = await t.inject({
        method: 'GET',
        url: '/',
        headers: { cookie },
      });
      expect(res.body).not.toContain('data-agent-round');
    });
  });

  // The token read its feedback above, so each round here hands that read's
  // `until` back without being given it (#1490): feedbackRead is true.
  describe('a round of questions alone (#1424)', () => {
    it('stores nothing with neither questions nor anything new', async () => {
      const quiet = await startSession(t, token, 'Nothing yet');
      expect(await finish({ sessionId: quiet })).toEqual({
        round: null,
        feedbackRead: true,
      });
      expect(
        await t.db
          .select()
          .from(agentRound)
          .where(eq(agentRound.sessionId, quiet)),
      ).toEqual([]);
      expect(sent).toEqual([]);
      const listed = await tool<{ sessions: { id: number }[] }>(
        t,
        token,
        'list_sessions',
        {},
      );
      expect(listed.sessions.map((s) => s.id)).not.toContain(quiet);
      expect(
        (await get(`/wardrobe/wishlist/sessions/${quiet}`)).statusCode,
      ).toBe(404);
    });

    it('is stored, listed, answered on its page, said on Today, the inbox and the push, until each question is answered', async () => {
      const asking = await startSession(t, token, 'Asking first');
      const finished = await finish({
        sessionId: asking,
        summary: 'Before I look',
        questions: ['Wool or cotton?', 'Any colour to avoid?'],
      });
      expect(finished).toEqual({
        round: {
          id: expect.any(Number),
          outfits: 0,
          pieces: 0,
          questions: 2,
          repeated: false,
        },
        notified: 1,
        feedbackRead: true,
      });
      const roundId = finished.round!.id;
      expect(sent.map((s) => s.payload)).toEqual([
        {
          title: 'Stylist finished a round',
          body: 'Asking first: 2 questions for you',
          url: `/wardrobe/wishlist/sessions/${asking}`,
          tag: `agent-round-${asking}`,
        },
      ]);
      expect(t.logs.ops('round.finished')).toContainEqual(
        expect.objectContaining({
          roundId,
          sessionId: asking,
          changed: true,
          questions: 2,
        }),
      );

      // Holding only the round, the session is listed with its questions.
      const listed = await tool<{
        sessions: { id: number; latestRound: { id: number } | null }[];
      }>(t, token, 'list_sessions', {});
      expect(listed.sessions).toContainEqual(
        expect.objectContaining({
          id: asking,
          latestRound: expect.objectContaining({
            id: roundId,
            questions: ['Wool or cotton?', 'Any colour to avoid?'],
          }),
        }),
      );
      // Its page renders, each question with its answer field.
      const page = await get(`/wardrobe/wishlist/sessions/${asking}`);
      expect(page.statusCode).toBe(200);
      expect(unescapeHtml(page.body)).toMatch(
        new RegExp(
          `name="answersRound" value="${roundId}"[\\s\\S]*name="answersQuestion" value="2"`,
        ),
      );
      // The inbox's card counts them.
      expect(unescapeHtml((await get('/wardrobe/wishlist')).body)).toMatch(
        new RegExp(`data-session="${asking}"[\\s\\S]*?data-open-questions="2"`),
      );
      // Today's row of the session: its line says the questions.
      const row = async () =>
        new RegExp(
          `<li[^>]*data-today-session="${asking}"[\\s\\S]*?</li>`,
        ).exec(await todayHtml())?.[0];
      expect(await row()).toContain(
        'Asking first</p><p class="truncate text-xs text-muted">2 questions for you',
      );

      // An answer stands for its question; the last answered, the row goes.
      const answer = async (question: number) =>
        expect(
          (
            await post('/requests', {
              body: 'Merino, please',
              subjectKind: 'session',
              subjectId: String(asking),
              answersRound: String(roundId),
              answersQuestion: String(question),
            })
          ).statusCode,
        ).toBe(303);
      await answer(1);
      expect(await row()).toContain('1 question for you');
      await answer(2);
      expect(await row()).toBeUndefined();

      // A follow-up of questions alone keeps the items its session's
      // last round brought on Today's row, and a retry stores nothing.
      const polo = await createGarment(t, { name: 'Polo', category: 'tops' });
      const chinos = await createGarment(t, {
        name: 'Chinos',
        category: 'bottoms',
      });
      await tool(t, token, 'suggest_outfit', {
        sessionId: asking,
        garmentIds: [polo, chinos],
      });
      expect((await finish({ sessionId: asking })).round).toMatchObject({
        outfits: 1,
      });
      sent = [];
      const followUp = await finish({
        sessionId: asking,
        questions: ['Short or long sleeves?'],
      });
      expect(followUp.round).toMatchObject({
        outfits: 0,
        questions: 1,
        repeated: false,
      });
      expect(sent.map((s) => s.payload.body)).toEqual([
        'Asking first: 1 question for you',
      ]);
      expect(await row()).toContain('1 outfit to consider');
      sent = [];
      expect(
        await finish({
          sessionId: asking,
          questions: ['Short or long sleeves?'],
        }),
      ).toEqual({
        round: { ...followUp.round, repeated: true },
        notified: 0,
        feedbackRead: true,
      });
      expect(sent).toEqual([]);
      expect(
        await t.db
          .select({ id: agentRound.id })
          .from(agentRound)
          .where(eq(agentRound.sessionId, asking)),
      ).toHaveLength(3);
    });
  });

  describe('the device’s toggle', () => {
    const form = async (endpoint: string) =>
      unescapeHtml(
        (
          await t.inject({
            method: 'POST',
            url: '/push/reminders/form',
            payload: { endpoint },
            headers: { 'hx-request': 'true' },
          })
        ).body,
      );

    it('starts off, saves with the form, and goes off when the device moves to another account', async () => {
      const endpoint = await subscribe();
      const blank = await form(endpoint);
      expect(blank).toContain('name="agentRoundsOn"');
      expect(blank).not.toMatch(/name="agentRoundsOn" value="1" checked/);
      expect(blank).toContain('When your agent finishes a round');

      const saved = await t.inject({
        method: 'POST',
        url: '/push/reminders',
        payload: { endpoint, agentRoundsOn: '1' },
        headers: { 'hx-request': 'true' },
      });
      // The toggle alone: no word about a time starting tomorrow.
      expect(saved.body).toContain('Saved.');
      expect(saved.body).not.toContain('starts tomorrow');
      expect(await form(endpoint)).toMatch(
        /name="agentRoundsOn" value="1" checked/,
      );
      const row = async () =>
        (
          await t.db
            .select({ on: userDevice.agentRounds, user: userDevice.userId })
            .from(userDevice)
            .where(eq(userDevice.pushEndpoint, endpoint))
        )[0];
      expect((await row()).on).toBe(true);

      const other = await t.register('round-other@example.com');
      const moved = await t.inject({
        method: 'POST',
        url: '/push/subscribe',
        payload: {
          endpoint,
          keys: {
            p256dh: createECDH('prime256v1')
              .generateKeys()
              .toString('base64url'),
            auth: randomBytes(16).toString('base64url'),
          },
        },
        headers: { cookie: other },
      });
      expect(moved.statusCode).toBe(204);
      expect(await row()).toMatchObject({ on: false });
      expect(
        await t.db
          .select({ id: userDevice.id })
          .from(userDevice)
          .where(
            and(
              eq(userDevice.pushEndpoint, endpoint),
              eq(userDevice.userId, t.owner.id),
            ),
          ),
      ).toEqual([]);
    });
  });
});
