import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  agentRequest,
  agentRound,
  outfit,
  personalAccessToken,
  trip,
} from '../../src/db/schema';
import {
  CLAIM_LEASE_MINUTES,
  REQUEST_ANSWER_MAX,
  REQUEST_BODY_MAX,
} from '../../src/wardrobe/agent-requests';
import { HttpError } from '../../src/web/errors';
import {
  type RequestTransition,
  transitionRequest,
} from '../../src/web/requests/request-actions';
import {
  hashToken,
  OAUTH_IDLE_DAYS,
  revokeToken,
} from '../../src/web/auth/personal-tokens';
import { createInvite } from '../../src/web/sharing/queries';
import type { Actor } from '../../src/web/sharing/access';
import { deviceToken, expectProblem } from './api';
import { createGarment } from './garments';
import {
  asFixture,
  createTestApp,
  TEST_PASSWORD,
  type TestApp,
  unescapeHtml,
  userIdOf,
} from './harness';
import { interleave } from './interleave';
import { callTool, mintToken } from './mcp';
import { createOptionGroup } from '../../src/web/wishlist/decisions';
import { lockOwner } from '../../src/web/auth/queries';
import { insertSession } from '../../src/web/wishlist/sessions';

/**
 * "Ask your agent" requests (#681 B1, src/web/requests/AGENTS.md): the
 * asker's API and pages (#1286: Today's card, the list and a request), and the machine's moves as the agent's tools (#1287) will
 * call them, through transitionRequest. Races are sequenced on the owner
 * lock (interleave), never slept. Another user's request on every API
 * route is authorization-account.spec.ts's.
 */

let t: TestApp;
const DAY_MS = 24 * 60 * 60 * 1000;

beforeAll(async () => {
  t = await createTestApp();
});

afterAll(async () => {
  await t?.cleanup();
});

interface Asker {
  id: number;
  cookie: string;
  device: string;
  agent: (name: string) => Promise<number>;
}

async function asker(email: string): Promise<Asker> {
  const cookie = await t.register(email);
  const id = await userIdOf(t, email);
  return {
    id,
    cookie,
    device: (await deviceToken(t, { email })).token,
    agent: async (name) => {
      const minted = await mintToken(t, id, name);
      if (!minted.created) throw new Error(`no token: ${minted.reason}`);
      return minted.id;
    },
  };
}

const deps = () => ({ db: t.db, logger: t.logger });
const agentOf = (userId: number): Actor => ({ userId, surface: 'mcp' });

const ask = async (who: Asker, payload: object) =>
  t.api(who.device, {
    method: 'POST',
    url: '/api/v1/agent-requests',
    payload,
  });

async function asked(who: Asker, body: string): Promise<number> {
  const res = await ask(who, { body });
  expect(res.statusCode, res.body).toBe(201);
  return res.json<{ id: number }>().id;
}

/** transitionRequest's refusal, as the tool will answer it: its status and words. */
async function refusalOf(
  userId: number,
  transition: RequestTransition,
): Promise<{ status: number; message: string }> {
  const error: unknown = await transitionRequest(
    deps(),
    agentOf(userId),
    transition,
  ).then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  if (!(error instanceof HttpError)) throw new Error('not refused');
  return { status: error.statusCode, message: error.message };
}

const rowOf = async (id: number) =>
  (await t.db.select().from(agentRequest).where(eq(agentRequest.id, id)))[0];

async function sessionWithRound(who: Asker, questions: string[]) {
  const tokenId = await who.agent(`Stylist ${questions.length}`);
  const started = await insertSession(t.db, who.id, {
    title: `Office layers ${questions.length}`,
    brief: null,
    requestId: null,
    capsuleId: null,
    tokenId,
  });
  if (!started.ok) throw new Error('no session');
  await createOptionGroup(t.db, who.id, {
    name: 'A navy blazer',
    budget: null,
    note: null,
    tokenId,
    sessionId: started.id,
  });
  const [round] = await t.db
    .insert(agentRound)
    .values({ ownerId: who.id, sessionId: started.id, tokenId, questions })
    .returning({ id: agentRound.id });
  return { sessionId: started.id, roundId: round.id, tokenId };
}

describe('the asker', () => {
  it('asks, reads it back, withdraws once; an agent answering after is refused', async () => {
    const a = await asker('requests-ask@example.com');
    const body = 'What should I wear to the dinner tonight?';
    const created = await ask(a, { body: `  ${body} ` });
    expect(created.statusCode, created.body).toBe(201);
    const { id } = created.json<{ id: number }>();
    expect(created.headers.location).toBe(`/api/v1/agent-requests/${id}`);

    const read = await t.api(a.device, {
      method: 'GET',
      url: `/api/v1/agent-requests/${id}`,
    });
    expect(read.json()).toEqual({
      id,
      body,
      status: 'open',
      createdAt: expect.any(String),
    });
    const list = await t.api(a.device, {
      method: 'GET',
      url: '/api/v1/agent-requests',
    });
    expect(list.json()).toMatchObject({
      data: [{ id, status: 'open' }],
      pagination: { limit: 20 },
    });

    const withdraw = () =>
      t.api(a.device, {
        method: 'POST',
        url: `/api/v1/agent-requests/${id}/withdraw`,
      });
    expect((await withdraw()).json()).toEqual({
      id,
      status: 'withdrawn',
      changed: true,
    });
    expect((await withdraw()).json()).toEqual({
      id,
      status: 'withdrawn',
      changed: false,
    });

    const tokenId = await a.agent('Laptop');
    expect(
      await refusalOf(a.id, { kind: 'answer', id, tokenId, answer: 'Navy' }),
    ).toEqual({ status: 409, message: 'The owner withdrew this request' });
    expect(await refusalOf(a.id, { kind: 'claim', id, tokenId })).toMatchObject(
      { message: 'The owner withdrew this request' },
    );
    expect(await rowOf(id)).toMatchObject({
      status: 'withdrawn',
      answer: null,
      claimedByTokenId: null,
    });
    // Got it before an answer is a 409; a blank body never asks.
    expectProblem(
      await t.api(a.device, {
        method: 'POST',
        url: `/api/v1/agent-requests/${id}/seen`,
      }),
      409,
      'conflict',
    );
    expectProblem(await ask(a, { body: '   ' }), 400, 'validation');
  });

  // The asker's pages (#1286): Today's card lists what is open, claimed or
  // answered and not seen yet, the no-agent line until a token is minted;
  // Got it takes one off Today; the request's page links its subject.
  it('shows Today and the pages where each request stands', async () => {
    const a = await asker('requests-pages@example.com');
    const page = async (url: string) => {
      const res = await t.inject({
        method: 'GET',
        url,
        headers: { cookie: a.cookie },
      });
      expect(res.statusCode, url).toBe(200);
      return unescapeHtml(res.body);
    };
    const cardOf = (html: string) =>
      /<section[^>]*data-today-requests="(\d+)"[\s\S]*?<\/section>/.exec(html);
    // Nothing asked yet: the empty state holds the list's Ask (#1399).
    expect(await page('/requests')).toMatch(
      /Nothing asked yet[\s\S]*?data-ask-agent="today"/,
    );
    const tee = await createGarment(t, { name: 'Pages tee', cookie: a.cookie });
    const asks = await t.inject({
      method: 'POST',
      url: '/requests',
      payload: {
        body: 'What goes with this?',
        subjectKind: 'garment',
        subjectId: String(tee),
      },
      headers: { cookie: a.cookie },
    });
    expect(asks.statusCode).toBe(303);
    const open = Number(/^\/requests\/(\d+)$/.exec(asks.headers.location!)![1]);
    const waiting = cardOf(await page('/'))!;
    expect(waiting[1]).toBe('1');
    expect(waiting[0]).toContain('Sent');
    expect(waiting[0]).toContain('data-no-agent');
    const detail = await page(`/requests/${open}`);
    expect(detail).toContain(`href="/wardrobe/${tee}" class="link">Pages tee`);
    expect(detail).toContain(`action="/requests/${open}/withdraw"`);

    const tokenId = await a.agent('Pages agent');
    const claimed = await asked(a, 'Pack me for this');
    const answered = await asked(a, 'Find me three cheaper options');
    const gone = await asked(a, 'Never mind');
    for (const move of [
      { kind: 'claim', id: claimed, tokenId },
      { kind: 'answer', id: answered, tokenId, answer: 'Three under $40.' },
    ] as const) {
      await transitionRequest(deps(), agentOf(a.id), move);
    }
    await transitionRequest(deps(), agentOf(a.id), {
      kind: 'withdraw',
      id: gone,
    });
    // A row a line (#1397): the question leading to its page, where the
    // answer is read and Got it takes it off Today, and a word on where it
    // stands.
    const card = cardOf(await page('/'))!;
    expect(card[1]).toBe('3');
    expect(card[0]).toMatch(
      new RegExp(
        `data-request="${claimed}" data-request-status="claimed"[\\s\\S]*?In progress`,
      ),
    );
    expect(card[0]).toMatch(
      new RegExp(
        `href="/requests/${answered}"[\\s\\S]*?Find me three cheaper options[\\s\\S]*?Answered`,
      ),
    );
    expect(card[0]).not.toContain('Three under $40.');
    expect(card[0]).not.toContain('Never mind');
    expect(card[0]).not.toContain('data-no-agent');

    const seen = await t.inject({
      method: 'POST',
      url: `/requests/${answered}/seen`,
      payload: { returnTo: '/' },
      headers: { cookie: a.cookie },
    });
    expect([seen.statusCode, seen.headers.location]).toEqual([303, '/']);
    expect(cardOf(await page('/'))![0]).not.toContain(
      `data-request="${answered}"`,
    );
    const list = await page('/requests');
    expect(
      Array.from(list.matchAll(/data-request="(\d+)"/g), (m) => Number(m[1])),
    ).toEqual([gone, answered, claimed, open]);
    // Each state its own look and an answer's first line (#1399), with an
    // Ask on the list.
    const rowOf = (id: number) =>
      new RegExp(`data-request="${id}"[\\s\\S]*?</a>`).exec(list)![0];
    expect(rowOf(answered)).toContain('badge-success');
    expect(rowOf(answered)).toMatch(
      /data-request-preview="">Three under \$40\.</,
    );
    expect(rowOf(gone)).toContain('data-request-status="withdrawn"');
    expect(rowOf(claimed)).toContain('data-agent="Pages agent"');
    for (const id of [gone, claimed, open]) {
      expect(rowOf(id)).not.toContain('data-request-preview');
    }
    expect(list).toContain('data-ask-agent="today"');
  });

  // #1359's PR C: a session the agent opened for a request is listed on the
  // request's page and links back; asking about a session is how the owner
  // answers its questions, the owner's alone.
  it('links a request and the sessions opened for it both ways, and asks about a session from its page', async () => {
    const a = await asker('requests-sessions@example.com');
    const b = await asker('requests-sessions-other@example.com');
    const page = async (url: string) => {
      const res = await t.inject({
        method: 'GET',
        url,
        headers: { cookie: a.cookie },
      });
      expect(res.statusCode, url).toBe(200);
      return unescapeHtml(res.body);
    };
    const tokenId = await a.agent('Stylist');
    const requestId = await asked(a, 'Autumn office layers, please');
    const started = await insertSession(t.db, a.id, {
      title: 'Autumn office layers',
      brief: null,
      requestId,
      capsuleId: null,
      tokenId,
    });
    if (!started.ok) throw new Error('no session');
    const need = await createOptionGroup(t.db, a.id, {
      name: 'A navy blazer',
      budget: null,
      note: null,
      tokenId,
      sessionId: started.id,
    });
    expect(need.ok).toBe(true);
    const sessionHref = `/wardrobe/wishlist/sessions/${started.id}`;

    const detail = await page(`/requests/${requestId}`);
    expect(detail).toMatch(
      new RegExp(
        `href="${sessionHref}"[^>]*data-request-session="${started.id}">Autumn office layers`,
      ),
    );
    const session = await page(sessionHref);
    expect(session).toContain(`href="/requests/${requestId}"`);
    expect(session).toContain('data-ask-agent="session"');

    const asks = await t.inject({
      method: 'POST',
      url: '/requests',
      payload: {
        body: 'Wool, not cotton',
        subjectKind: 'session',
        subjectId: String(started.id),
      },
      headers: { cookie: a.cookie },
    });
    expect(asks.statusCode, asks.body).toBe(303);
    expect(await page(asks.headers.location!)).toContain(
      `<a href="${sessionHref}" class="link">Autumn office layers</a>`,
    );
    // Another's session is not theirs to name: the session's 404.
    const refused = await ask(b, {
      body: 'Wool?',
      subject: { kind: 'session', id: started.id },
    });
    expect(expectProblem(refused, 404, 'not_found').detail).toBe(
      'Session not found',
    );
  });

  it('names a subject it sees (a shared garment), never one it does not; a replayed client id answers the first', async () => {
    const owner = await asker('requests-owner@example.com');
    const partner = await asker('requests-partner@example.com');
    const garmentId = await createGarment(t, {
      name: 'Shared coat',
      cookie: owner.cookie,
    });
    const invite = await createInvite(t.db, owner.id, 'VIEW');
    const accepted = await t.inject({
      method: 'POST',
      url: `/wardrobe-share/invite/${invite.inviteToken}/accept`,
      headers: { cookie: partner.cookie },
    });
    expect(accepted.statusCode).toBe(302);

    const clientId = randomUUID();
    const first = await ask(partner, {
      body: 'What goes with this?',
      subject: { kind: 'garment', id: garmentId },
      clientId,
    });
    expect(first.statusCode, first.body).toBe(201);
    const { id } = first.json<{ id: number }>();
    const replay = await ask(partner, { body: 'Changed', clientId });
    expect(replay.statusCode).toBe(200);
    expect(replay.json()).toEqual({ id });
    expect((await rowOf(id)).body).toBe('What goes with this?');

    // The owner's trip is not the partner's to name: its 404.
    const ownerTrip = await t.api(owner.device, {
      method: 'POST',
      url: '/api/v1/trips',
      payload: { name: 'Lisbon', startsOn: t.today(), endsOn: t.today() },
    });
    expect(ownerTrip.statusCode, ownerTrip.body).toBe(201);
    const tripId = ownerTrip.json<{ id: number }>().id;
    const refused = await ask(partner, {
      body: 'Pack me for this',
      subject: { kind: 'trip', id: tripId },
    });
    expect(expectProblem(refused, 404, 'not_found').detail).toBe(
      'Trip not found',
    );
    // A trip page is the owner's alone (a partner's visit, with or without
    // ?ownerId=, is a 404 page), so the trip's ask entry never reaches a
    // partner: #1320.
    const tripPage = (who: Asker, query = '') =>
      t.inject({
        method: 'GET',
        url: `/trips/${tripId}${query}`,
        headers: { cookie: who.cookie },
      });
    const ownerView = await tripPage(owner);
    expect(ownerView.statusCode).toBe(200);
    expect(ownerView.body).toContain('data-ask-agent="trip"');
    for (const query of ['', `?ownerId=${owner.id}`]) {
      const partnerView = await tripPage(partner, query);
      expect(partnerView.statusCode, query).toBe(404);
      expect(partnerView.body, query).not.toContain('data-ask-agent');
    }
    // The share ended: the request stays, its subject no longer shown.
    const removed = await t.inject({
      method: 'POST',
      url: `/wardrobe-share/${invite.id}/remove`,
      headers: { cookie: owner.cookie },
    });
    expect(removed.statusCode, removed.body).toBeLessThan(400);
    const read = await t.api(partner.device, {
      method: 'GET',
      url: `/api/v1/agent-requests/${id}`,
    });
    expect(read.json()).not.toHaveProperty('subject');
    // The garment's owner deletes it: no write reaches the partner's row.
    const deleted = await t.inject({
      method: 'DELETE',
      url: `/wardrobe/${garmentId}`,
      headers: { cookie: owner.cookie, 'hx-request': 'true' },
    });
    expect(deleted.statusCode, deleted.body).toBeLessThan(400);
    expect((await rowOf(id)).garmentId).toBe(garmentId);
  });
  it('Today says no agent is connected while an older request waits beyond the shown few', async () => {
    const a = await asker('requests-beyond@example.com');
    await asked(a, 'Still waiting');
    const tokenId = await a.agent('Gone soon');
    for (const body of ['One', 'Two', 'Three']) {
      const id = await asked(a, body);
      await transitionRequest(deps(), agentOf(a.id), {
        kind: 'answer',
        id,
        tokenId,
        answer: `Done: ${body}`,
      });
    }
    await revokeToken(deps(), agentOf(a.id), 'mcp', tokenId);
    const today = await t.inject({
      method: 'GET',
      url: '/',
      headers: { cookie: a.cookie },
    });
    const card = /<section[^>]*data-today-requests="4"[\s\S]*?<\/section>/.exec(
      unescapeHtml(today.body),
    )![0];
    expect(card).not.toContain('Still waiting');
    expect(card).toContain('data-no-agent');
  });

  it('Today says no agent is connected when its only agent token is an OAuth grant idle past its days', async () => {
    const a = await asker('requests-idle-grant@example.com');
    await asked(a, 'Anyone there?');
    const [grant] = await t.db
      .insert(personalAccessToken)
      .values({
        userId: a.id,
        kind: 'mcp',
        name: 'Claude',
        tokenHash: hashToken(randomUUID()),
        tokenPrefix: 'closet_Idle',
        oauthClientId: 'https://claude.ai/oauth/client.json',
        refreshTokenHash: hashToken(randomUUID()),
        accessExpiresAt: new Date(),
        lastUsedAt: new Date(Date.now() - (OAUTH_IDLE_DAYS + 1) * DAY_MS),
      })
      .returning({ id: personalAccessToken.id });
    const card = async () => {
      const today = await t.inject({
        method: 'GET',
        url: '/',
        headers: { cookie: a.cookie },
      });
      return /<section[^>]*data-today-requests="1"[\s\S]*?<\/section>/.exec(
        unescapeHtml(today.body),
      )![0];
    };
    expect(await card()).toContain('data-no-agent');
    // Control: the same grant used a day ago is a connected agent.
    await t.db
      .update(personalAccessToken)
      .set({ lastUsedAt: new Date(Date.now() - DAY_MS) })
      .where(eq(personalAccessToken.id, grant.id));
    expect(await card()).not.toContain('data-no-agent');
  });

  it('measures a multi-line ask as the sheet did: CRLF is one line break, at the limit accepted', async () => {
    const a = await asker('requests-crlf@example.com');
    // A form sends each line break as CRLF; the textarea's maxlength counted
    // it as one, so 100 lines of 4 and one more character are the limit.
    const lines = Array.from({ length: 100 }, () => 'abcd').join('\r\n');
    const atLimit = `${lines}e`;
    expect(atLimit.replaceAll('\r\n', '\n')).toHaveLength(REQUEST_BODY_MAX);
    const send = (body: string) =>
      t.inject({
        method: 'POST',
        url: '/requests',
        payload: new URLSearchParams({ body }).toString(),
        headers: {
          cookie: a.cookie,
          'content-type': 'application/x-www-form-urlencoded',
        },
      });
    const sent = await send(` ${atLimit}\r\n`);
    expect(sent.statusCode, sent.body).toBe(303);
    const id = Number(/^\/requests\/(\d+)$/.exec(sent.headers.location!)![1]);
    expect((await rowOf(id))?.body).toBe(atLimit.replaceAll('\r\n', '\n'));
    expect((await send(`${atLimit}f`)).statusCode).toBe(400);
  });
});

// #1396 (session review R5): a session's questions are answered in place,
// each answer a request about the session naming its round and question.
describe('an answer to a session question', () => {
  /** An asker's session holding a need, with a round of `questions`. */
  it('is stored with its round and question, shown under it, and read by the agent and the API', async () => {
    const a = await asker('requests-answers@example.com');
    const questions = ['Do you wear wool?', 'Any colour to avoid?'];
    const { sessionId, roundId, tokenId } = await sessionWithRound(
      a,
      questions,
    );
    const sessionHref = `/wardrobe/wishlist/sessions/${sessionId}`;
    const page = async () =>
      unescapeHtml(
        (
          await t.inject({
            method: 'GET',
            url: sessionHref,
            headers: { cookie: a.cookie },
          })
        ).body,
      );
    const questionOf = (html: string, position: number) =>
      new RegExp(
        `<li id="question-${roundId}-${position}"[\\s\\S]*?(?=<li id="question-|</ol>)`,
      ).exec(html)![0];
    const before = await page();
    expect(questionOf(before, 1)).toContain('Do you wear wool?');
    expect(questionOf(before, 2)).toMatch(
      new RegExp(
        `name="answersRound" value="${roundId}"[\\s\\S]*name="answersQuestion" value="2"`,
      ),
    );

    const sent = await t.inject({
      method: 'POST',
      url: '/requests',
      payload: {
        body: 'Yes, merino',
        subjectKind: 'session',
        subjectId: String(sessionId),
        answersRound: String(roundId),
        answersQuestion: '1',
      },
      headers: { cookie: a.cookie },
    });
    expect([sent.statusCode, sent.headers.location]).toEqual([
      303,
      `${sessionHref}#question-${roundId}-1`,
    ]);
    const [row] = await t.db
      .select()
      .from(agentRequest)
      .where(eq(agentRequest.sessionId, sessionId));
    expect(row).toMatchObject({
      body: 'Yes, merino',
      answersRoundId: roundId,
      answersQuestion: 1,
    });
    expect(t.logs.ops('agent.request.asked')).toContainEqual(
      expect.objectContaining({
        requestId: row.id,
        answersRoundId: roundId,
        answersQuestion: 1,
      }),
    );
    // The field gives way to the answer; the other question keeps its own.
    const after = await page();
    expect(questionOf(after, 1)).toMatch(
      new RegExp(
        `data-answer="${row.id}" data-answer-status="open"[\\s\\S]*Yes, merino[\\s\\S]*Sent, waiting for your agent[\\s\\S]*href="/requests/${row.id}"`,
      ),
    );
    expect(questionOf(after, 1)).not.toContain('data-answer-form');
    expect(questionOf(after, 2)).toContain('data-answer-form="2"');

    // The agent reads what it answers; its reply shows under the question.
    const reader = await mintToken(t, a.id, 'Reader');
    if (!reader.created) throw new Error('no token');
    const listed = await callTool(t, reader.token, 'list_agent_requests');
    expect(listed.value).toMatchObject({
      requests: [
        {
          id: row.id,
          subject: { kind: 'session', id: sessionId },
          answers: { roundId, question: 1, text: 'Do you wear wool?' },
        },
      ],
    });
    await transitionRequest(deps(), agentOf(a.id), {
      kind: 'answer',
      id: row.id,
      tokenId,
      answer: 'Noted: merino only.',
    });
    expect(questionOf(await page(), 1)).toMatch(
      /Your agent replied[\s\S]*Noted: merino only\./,
    );
    // The request's page names the question; the API resource the pair.
    const detail = unescapeHtml(
      (
        await t.inject({
          method: 'GET',
          url: `/requests/${row.id}`,
          headers: { cookie: a.cookie },
        })
      ).body,
    );
    expect(detail).toContain(
      `Your agent asked: <a href="${sessionHref}#question-${roundId}-1" class="link">Do you wear wool?</a>`,
    );
    const resource = await t.api(a.device, {
      method: 'GET',
      url: `/api/v1/agent-requests/${row.id}`,
    });
    expect(resource.json()).toMatchObject({
      subject: { kind: 'session', id: sessionId },
      answers: { roundId, question: 1 },
    });

    // #1419: a newer round takes the top; the answered one moves to the
    // history, its questions still at their anchors (the request page's
    // link lands there), the answer read-only.
    const [newer] = await t.db
      .insert(agentRound)
      .values({
        ownerId: a.id,
        sessionId,
        tokenId,
        questions: ['Long or cropped?'],
      })
      .returning({ id: agentRound.id });
    const later = await page();
    expect(later.match(/id="question-\d+-\d+"/g)).toEqual([
      `id="question-${newer.id}-1"`,
      `id="question-${roundId}-1"`,
      `id="question-${roundId}-2"`,
    ]);
    const history = new RegExp(
      `<ol[^>]*data-round-questions="${roundId}"[\\s\\S]*?</ol>\\s*</li>`,
    ).exec(later)![0];
    expect(history).toMatch(
      new RegExp(
        `<li id="question-${roundId}-1"[\\s\\S]*Do you wear wool\\?[\\s\\S]*Yes, merino[\\s\\S]*Noted: merino only\\.`,
      ),
    );
    expect(history).toContain('Any colour to avoid?');
    expect(history).not.toContain('data-answer-form');
  });

  it('refuses an answer without its session, to another round or past its questions; the database holds the pair', async () => {
    const a = await asker('requests-answers-refused@example.com');
    const mine = await sessionWithRound(a, ['Do you wear wool?']);
    const other = await sessionWithRound(a, ['Heels?', 'Flats?']);
    const answer = (
      subject: object | undefined,
      answers: { roundId: number; question: number },
    ) => ask(a, { body: 'Yes', subject, answers });
    const session = { kind: 'session', id: mine.sessionId };
    // Not about a session: the caller's 400, never the check's 500.
    expect(
      expectProblem(
        await answer(undefined, { roundId: mine.roundId, question: 1 }),
        400,
        'validation',
      ).detail,
    ).toBe('An answer to a question is about its styling session');
    // Another session's round, a position past the round's questions: the
    // unknown question's 404; past the most a round holds, a 400.
    for (const answers of [
      { roundId: other.roundId, question: 1 },
      { roundId: mine.roundId, question: 2 },
    ]) {
      expect(
        expectProblem(await answer(session, answers), 404, 'not_found').detail,
      ).toBe('Question not found');
    }
    expectProblem(
      await answer(session, { roundId: mine.roundId, question: 4 }),
      400,
      'validation',
    );
    // Another's session (a grantee's included: a session is its owner's
    // alone) is the session's 404, whatever round it names.
    const b = await asker('requests-answers-stranger@example.com');
    expect(
      expectProblem(
        await ask(b, {
          body: 'Yes',
          subject: session,
          answers: { roundId: mine.roundId, question: 1 },
        }),
        404,
        'not_found',
      ).detail,
    ).toBe('Session not found');
    // The page's form: a round without its question is a 400.
    const half = await t.inject({
      method: 'POST',
      url: '/requests',
      payload: {
        body: 'Yes',
        subjectKind: 'session',
        subjectId: String(mine.sessionId),
        answersRound: String(mine.roundId),
      },
      headers: { cookie: a.cookie },
    });
    expect(half.statusCode).toBe(400);
    expect(
      await t.db
        .select({ id: agentRequest.id })
        .from(agentRequest)
        .where(eq(agentRequest.ownerId, a.id)),
    ).toEqual([]);

    // The database's own rule, whatever a writer sends: both or neither,
    // and the round the request's session's.
    const insert = (values: Partial<typeof agentRequest.$inferInsert>) =>
      asFixture(t.db, (tx) =>
        tx.insert(agentRequest).values({ ownerId: a.id, body: 'x', ...values }),
      );
    await expect(
      insert({ sessionId: mine.sessionId, answersRoundId: mine.roundId }),
    ).rejects.toMatchObject({
      cause: { code: '23514', constraint: 'agent_request_answers_check' },
    });
    await expect(
      insert({ answersRoundId: mine.roundId, answersQuestion: 1 }),
    ).rejects.toMatchObject({
      cause: { code: '23514', constraint: 'agent_request_answers_check' },
    });
    await expect(
      insert({
        sessionId: mine.sessionId,
        answersRoundId: other.roundId,
        answersQuestion: 1,
      }),
    ).rejects.toMatchObject({
      cause: {
        code: '23503',
        constraint: 'agent_request_answers_round_foreign',
      },
    });
  });

  it('is replayed once on its client id', async () => {
    const a = await asker('requests-answers-replay@example.com');
    const { sessionId, roundId } = await sessionWithRound(a, ['Wool?']);
    const payload = {
      body: 'Yes',
      subject: { kind: 'session', id: sessionId },
      answers: { roundId, question: 1 },
      clientId: randomUUID(),
    };
    const first = await ask(a, payload);
    expect(first.statusCode, first.body).toBe(201);
    const again = await ask(a, payload);
    expect([again.statusCode, again.json()]).toEqual([200, first.json()]);
  });
});

describe('an ask about an outfit', () => {
  const outfitOf = async (who: Asker) => {
    const garmentId = await createGarment(t, {
      name: 'Outfit tee',
      cookie: who.cookie,
    });
    const saved = await t.api(who.device, {
      method: 'POST',
      url: '/api/v1/outfits',
      payload: { slots: [{ category: 'tops', garmentId }] },
    });
    expect(saved.statusCode, saved.body).toBe(201);
    return saved.json<{ id: number }>().id;
  };
  const page = async (who: Asker, url: string) => {
    const res = await t.inject({
      method: 'GET',
      url,
      headers: { cookie: who.cookie },
    });
    expect(res.statusCode, url).toBe(200);
    return unescapeHtml(res.body);
  };

  it('is asked from its page, linked to it, kept by a reply, and loses the subject with the outfit', async () => {
    const a = await asker('requests-outfit@example.com');
    const outfitId = await outfitOf(a);
    expect(await page(a, `/outfits/${outfitId}`)).toContain(
      'data-ask-agent="outfit"',
    );
    const subject = { kind: 'outfit', id: outfitId };
    const created = await ask(a, { body: 'Warmer?', subject });
    expect(created.statusCode, created.body).toBe(201);
    const { id } = created.json<{ id: number }>();
    const read = (requestId: number) =>
      t.api(a.device, {
        method: 'GET',
        url: `/api/v1/agent-requests/${requestId}`,
      });
    expect((await read(id)).json()).toMatchObject({ subject });
    const about = await page(a, `/requests/${id}`);
    expect(about).toContain('data-request-subject="outfit"');
    expect(about).toContain(`href="/outfits/${outfitId}"`);
    expect(about).toContain('Untitled outfit');

    await transitionRequest(deps(), agentOf(a.id), {
      kind: 'answer',
      id,
      tokenId: await a.agent('Laptop'),
      answer: 'Add a knit',
    });
    const replied = await ask(a, { body: 'Which one?', followsId: id });
    expect(replied.statusCode, replied.body).toBe(201);
    const replyId = replied.json<{ id: number }>().id;
    expect((await read(replyId)).json()).toMatchObject({ subject });

    const deleted = await t.api(a.device, {
      method: 'DELETE',
      url: `/api/v1/outfits/${outfitId}`,
    });
    expect(deleted.statusCode, deleted.body).toBeLessThan(300);
    expect((await read(id)).json()).not.toHaveProperty('subject');
    expect(await page(a, `/requests/${id}`)).not.toContain(
      'data-request-subject',
    );
    expect((await rowOf(id)).outfitId).toBe(outfitId);
  });

  it('refuses another account’s outfit, writing nothing', async () => {
    const a = await asker('requests-outfit-owner@example.com');
    const other = await asker('requests-outfit-other@example.com');
    const outfitId = await outfitOf(a);
    const before = await t.db.$count(agentRequest);
    const refused = await ask(other, {
      body: 'What shoes instead?',
      subject: { kind: 'outfit', id: outfitId },
    });
    expect(expectProblem(refused, 404, 'not_found').detail).toBe(
      'Outfit not found',
    );
    expect(await t.db.$count(agentRequest)).toBe(before);
  });

  // A waiting proposal has its own "Change this" note to the agent.
  it('offers no sheet on a proposal until it is loved', async () => {
    const a = await asker('requests-outfit-proposal@example.com');
    const outfitId = await outfitOf(a);
    const react = (reaction: 'proposed' | 'declined' | 'loved') =>
      asFixture(t.db, (tx) =>
        tx
          .update(outfit)
          .set({ proposedAt: new Date(), reaction })
          .where(eq(outfit.id, outfitId)),
      );
    for (const reaction of ['proposed', 'declined'] as const) {
      await react(reaction);
      expect(await page(a, `/outfits/${outfitId}`)).not.toContain(
        'data-ask-agent',
      );
    }
    await react('loved');
    expect(await page(a, `/outfits/${outfitId}`)).toContain(
      'data-ask-agent="outfit"',
    );
  });
});

describe('a replayed ask', () => {
  it('answers the first request with where it is now, not open (#1311)', async () => {
    const a = await asker('requests-replay@example.com');
    const clientId = randomUUID();
    const body = 'Which shoes?';
    const first = await transitionRequest(deps(), agentOf(a.id), {
      kind: 'ask',
      body,
      subject: null,
      clientId,
    });
    expect(first).toEqual({ id: first.id, status: 'open', changed: true });
    await transitionRequest(deps(), agentOf(a.id), {
      kind: 'withdraw',
      id: first.id,
    });
    expect(
      await transitionRequest(deps(), agentOf(a.id), {
        kind: 'ask',
        body,
        subject: null,
        clientId,
      }),
    ).toEqual({ id: first.id, status: 'withdrawn', changed: false });
  });
});

describe('a follow-up', () => {
  const answer = async (who: Asker, id: number, tokenId: number) =>
    transitionRequest(deps(), agentOf(who.id), {
      kind: 'answer',
      id,
      tokenId,
      answer: 'Which colour?',
    });

  const newTrip = async (who: Asker) => {
    const res = await t.api(who.device, {
      method: 'POST',
      url: '/api/v1/trips',
      payload: { name: 'Porto', startsOn: t.today(), endsOn: t.today() },
    });
    expect(res.statusCode, res.body).toBe(201);
    return res.json<{ id: number }>().id;
  };

  const reply = async (who: Asker, followsId: number) => {
    const res = await ask(who, { body: 'The second one', followsId });
    expect(res.statusCode, res.body).toBe(201);
    return res.json<{ id: number }>().id;
  };

  it('takes the answered request’s subject and marks its answer seen once, never on a replay', async () => {
    const a = await asker('requests-follow@example.com');
    const tokenId = await a.agent('Laptop');
    const tripId = await newTrip(a);
    const garmentId = await createGarment(t, {
      name: 'Follow coat',
      cookie: a.cookie,
    });
    for (const subject of [
      { kind: 'trip', id: tripId },
      { kind: 'garment', id: garmentId },
    ]) {
      const first = await ask(a, { body: 'Help me', subject });
      const { id } = first.json<{ id: number }>();
      await answer(a, id, tokenId);
      expect((await rowOf(id)).answerSeenAt).toBeNull();
      const clientId = randomUUID();
      const payload = { body: 'The second one', followsId: id, clientId };
      const created = await ask(a, payload);
      expect(created.statusCode, created.body).toBe(201);
      const followUp = created.json<{ id: number }>().id;
      const read = await t.api(a.device, {
        method: 'GET',
        url: `/api/v1/agent-requests/${followUp}`,
      });
      expect(read.json()).toMatchObject({
        followsId: id,
        subject,
        status: 'open',
      });
      const seenAt = (await rowOf(id)).answerSeenAt;
      expect(seenAt).not.toBeNull();

      const replay = await ask(a, payload);
      expect([replay.statusCode, replay.json()]).toEqual([
        200,
        { id: followUp },
      ]);
      // Several follow-ups to one request; the answer stays seen when it was.
      await reply(a, id);
      expect((await rowOf(id)).answerSeenAt).toEqual(seenAt);
    }
  });

  it('refuses another’s request, one not answered, and a subject of its own, writing nothing', async () => {
    const a = await asker('requests-follow-refused@example.com');
    const other = await asker('requests-follow-other@example.com');
    const tokenId = await a.agent('Laptop');
    const answered = await asked(a, 'Answered');
    await answer(a, answered, tokenId);
    const open = await asked(a, 'Open');
    const withdrawn = await asked(a, 'Withdrawn');
    await transitionRequest(deps(), agentOf(a.id), {
      kind: 'withdraw',
      id: withdrawn,
    });
    const count = () => t.db.$count(agentRequest);
    const before = await count();

    const theirs = await ask(other, { body: 'Mine now', followsId: answered });
    expect(expectProblem(theirs, 404, 'not_found').detail).toBe(
      'Request not found',
    );
    for (const followsId of [open, withdrawn]) {
      const res = await ask(a, { body: 'Too soon', followsId });
      expect(expectProblem(res, 409, 'conflict').detail).toBe(
        'Not answered yet',
      );
    }
    const about = await ask(a, {
      body: 'About this',
      followsId: answered,
      subject: { kind: 'trip', id: await newTrip(a) },
    });
    expectProblem(about, 400, 'validation');
    const answering = await ask(a, {
      body: 'Yes',
      followsId: answered,
      answers: { roundId: 1, question: 1 },
    });
    expectProblem(answering, 400, 'validation');
    expect(await count()).toBe(before);
    expect((await rowOf(answered)).answerSeenAt).toBeNull();
  });

  it('takes a session as its subject, never the question the followed request answered', async () => {
    const a = await asker('requests-follow-session@example.com');
    const { sessionId, roundId, tokenId } = await sessionWithRound(a, [
      'Wool?',
    ]);
    const first = await ask(a, {
      body: 'Yes',
      subject: { kind: 'session', id: sessionId },
      answers: { roundId, question: 1 },
    });
    const { id } = first.json<{ id: number }>();
    await answer(a, id, tokenId);
    expect(await rowOf(await reply(a, id))).toMatchObject({
      sessionId,
      answersRoundId: null,
      answersQuestion: null,
    });
  });

  it('replies while its trip is being deleted: the reply waits, then has no subject', async () => {
    const a = await asker('requests-follow-race@example.com');
    const tripId = await newTrip(a);
    const first = await ask(a, {
      body: 'Pack me',
      subject: { kind: 'trip', id: tripId },
    });
    const { id } = first.json<{ id: number }>();
    await answer(a, id, await a.agent('Laptop'));
    const [, followUp] = await interleave(
      t.db,
      async (tx) => {
        await lockOwner(tx, a.id);
        await tx.delete(trip).where(eq(trip.id, tripId));
      },
      () =>
        transitionRequest(deps(), agentOf(a.id), {
          kind: 'ask',
          body: 'And shoes?',
          subject: null,
          followsId: id,
          clientId: null,
        }),
    );
    expect(await rowOf(followUp.id)).toMatchObject({
      followsId: id,
      tripId: null,
    });
  });

  it('goes with its account, a chain of requests and all', async () => {
    const email = 'requests-follow-delete@example.com';
    const a = await asker(email);
    const tokenId = await a.agent('Laptop');
    let id = await asked(a, 'Start');
    for (let i = 0; i < 2; i += 1) {
      await answer(a, id, tokenId);
      id = await reply(a, id);
    }
    const res = await t.inject({
      method: 'POST',
      url: '/auth/delete-account',
      headers: { cookie: a.cookie },
      payload: { email, password: TEST_PASSWORD },
    });
    expect(res.statusCode, res.body).toBe(302);
    expect(
      await t.db.$count(agentRequest, eq(agentRequest.ownerId, a.id)),
    ).toBe(0);
  });
});

describe('a reply on the request’s page', () => {
  const page = async (who: Asker, url: string) => {
    const res = await t.inject({
      method: 'GET',
      url,
      headers: { cookie: who.cookie },
    });
    expect(res.statusCode, res.body).toBe(200);
    return unescapeHtml(res.body);
  };
  const post = (who: Asker, payload: Record<string, string>) =>
    t.inject({
      method: 'POST',
      url: '/requests',
      headers: { cookie: who.cookie },
      payload,
    });

  it('is offered under an answer alone, lands on what it follows, and takes the field’s place', async () => {
    const who = await asker('reply-page@example.com');
    const tokenId = await who.agent('Replier');
    const first = await asked(who, 'Boots for <Friday>?');
    expect(await page(who, `/requests/${first}`)).not.toContain(
      'data-reply-form',
    );
    await transitionRequest(deps(), agentOf(who.id), {
      kind: 'answer',
      id: first,
      tokenId,
      answer: 'Suede <or> leather?',
    });
    const before = await page(who, `/requests/${first}`);
    expect(before).toContain(`data-outbox-key="request:reply:${first}"`);
    expect(before).toContain(`name="followsId" value="${first}"`);
    expect(before).not.toContain('data-request-earlier');
    expect(await page(who, '/')).toContain(`data-request="${first}"`);

    const sent = await post(who, {
      body: 'Leather\nplease',
      followsId: String(first),
      clientId: '',
    });
    expect(sent.statusCode, sent.body).toBe(303);
    const next = Number(
      /^\/requests\/(\d+)$/.exec(sent.headers.location!)?.[1],
    );

    const reply = await page(who, `/requests/${next}`);
    expect(reply).toContain(`data-exchange="${first}"`);
    expect(reply).toContain(`href="/requests/${first}"`);
    expect(reply.indexOf('Boots for <Friday>?')).toBeLessThan(
      reply.indexOf('Suede <or> leather?'),
    );
    expect(reply.indexOf('Suede <or> leather?')).toBeLessThan(
      reply.indexOf('Leather\nplease'),
    );

    const after = await page(who, `/requests/${first}`);
    expect(after).not.toContain('data-reply-form');
    expect(after).toContain(`data-request-reply="${next}"`);
    expect(after).toMatch(/You replied: <a[^>]*>Leather<\/a>/);
    // Replying read the answer: no Got it, and it left Today.
    expect(after).not.toContain(`/requests/${first}/seen`);
    expect(await page(who, '/')).not.toContain(`data-request="${first}"`);

    // A withdrawn reply was never read: the field comes back.
    await transitionRequest(deps(), agentOf(who.id), {
      kind: 'withdraw',
      id: next,
    });
    expect(await page(who, `/requests/${first}`)).toContain('data-reply-form');

    // A subject beside it is the domain's 400; another's id the unknown 404.
    const about = await post(who, {
      body: 'And this?',
      followsId: String(first),
      subjectKind: 'trip',
      subjectId: '1',
    });
    expect(about.statusCode).toBe(400);
    const other = await asker('reply-page-other@example.com');
    expect(
      (await post(other, { body: 'Mine now', followsId: String(first) }))
        .statusCode,
    ).toBe(404);
  });

  it('shows at most five exchanges back, oldest first', async () => {
    const who = await asker('reply-chain@example.com');
    const tokenId = await who.agent('Chain');
    const ids = [await asked(who, 'Step 0')];
    for (let step = 1; step <= 7; step++) {
      await transitionRequest(deps(), agentOf(who.id), {
        kind: 'answer',
        id: ids.at(-1)!,
        tokenId,
        answer: `Answer ${step - 1}`,
      });
      const sent = await post(who, {
        body: `Step ${step}`,
        followsId: String(ids.at(-1)),
      });
      ids.push(Number(sent.headers.location!.split('/').at(-1)));
    }
    const html = await page(who, `/requests/${ids.at(-1)}`);
    expect(
      [...html.matchAll(/data-exchange="(\d+)"/g)].map((m) => Number(m[1])),
    ).toEqual(ids.slice(2, 7));
  });
});

describe('the agent', () => {
  it('two claim at once: the first holds it, the second is refused', async () => {
    const a = await asker('requests-race@example.com');
    const id = await asked(a, 'Find me three cheaper options');
    const [laptop, phone] = [await a.agent('Laptop'), await a.agent('Phone')];
    const [first, second] = await interleave(
      t.db,
      (tx) =>
        transitionRequest({ db: tx, logger: t.logger }, agentOf(a.id), {
          kind: 'claim',
          id,
          tokenId: laptop,
        }),
      () =>
        transitionRequest(deps(), agentOf(a.id), {
          kind: 'claim',
          id,
          tokenId: phone,
        }).then(
          () => undefined,
          (error: unknown) => error,
        ),
    );
    expect(first).toEqual({ id, status: 'claimed', changed: true });
    expect(second).toBeInstanceOf(HttpError);
    expect((second as HttpError).message).toBe(
      'Another agent is working on this request',
    );
    expect(await rowOf(id)).toMatchObject({
      status: 'claimed',
      claimedByTokenId: laptop,
    });
    // Its own second claim renews the lease.
    await expect(
      transitionRequest(deps(), agentOf(a.id), {
        kind: 'claim',
        id,
        tokenId: laptop,
      }),
    ).resolves.toEqual({ id, status: 'claimed', changed: true });
  });

  it('a revoked token frees its claim at once: another agent claims it', async () => {
    const a = await asker('requests-revoked@example.com');
    const id = await asked(a, 'Pack me for Porto');
    const [laptop, phone] = [await a.agent('Laptop'), await a.agent('Phone')];
    const claim = (tokenId: number) =>
      transitionRequest(deps(), agentOf(a.id), { kind: 'claim', id, tokenId });
    await claim(laptop);
    expect(await revokeToken(deps(), agentOf(a.id), 'mcp', laptop)).toBe(true);
    await expect(claim(phone)).resolves.toEqual({
      id,
      status: 'claimed',
      changed: true,
    });
    expect((await rowOf(id))?.claimedByTokenId).toBe(phone);
  });

  it('a blank or over-long answer is a 400, never the constraint’s 500', async () => {
    const a = await asker('requests-answer@example.com');
    const id = await asked(a, 'What should I wear?');
    const tokenId = await a.agent('Laptop');
    const answer = (text: string) =>
      refusalOf(a.id, { kind: 'answer', id, tokenId, answer: text });
    expect(await answer('  \n ')).toMatchObject({ status: 400 });
    expect(await answer('x'.repeat(REQUEST_ANSWER_MAX + 1))).toMatchObject({
      status: 400,
    });
    expect((await rowOf(id))?.status).toBe('open');
    await expect(
      transitionRequest(deps(), agentOf(a.id), {
        kind: 'answer',
        id,
        tokenId,
        answer: `  ${'x'.repeat(REQUEST_ANSWER_MAX)}  `,
      }),
    ).resolves.toMatchObject({ status: 'answered' });
    expect((await rowOf(id))?.answer).toBe('x'.repeat(REQUEST_ANSWER_MAX));
  });

  it('an expired lease is taken over; the first agent’s answer is refused, the new one’s is the asker’s to see once', async () => {
    const a = await asker('requests-lease@example.com');
    const id = await asked(a, 'Pack me for Lisbon');
    const [laptop, phone] = [await a.agent('Laptop'), await a.agent('Phone')];
    const claim = (tokenId: number) =>
      transitionRequest(deps(), agentOf(a.id), { kind: 'claim', id, tokenId });
    await claim(laptop);
    await asFixture(t.db, (tx) =>
      tx
        .update(agentRequest)
        .set({
          claimedAt: sql`now() - make_interval(mins => ${CLAIM_LEASE_MINUTES + 1})`,
        })
        .where(eq(agentRequest.id, id)),
    );
    await expect(claim(phone)).resolves.toEqual({
      id,
      status: 'claimed',
      changed: true,
    });
    expect(
      await refusalOf(a.id, {
        kind: 'answer',
        id,
        tokenId: laptop,
        answer: 'Done',
      }),
    ).toEqual({ status: 409, message: 'Another agent took this request' });

    const answer = 'I packed three outfits on the trip.';
    await expect(
      transitionRequest(deps(), agentOf(a.id), {
        kind: 'answer',
        id,
        tokenId: phone,
        answer,
      }),
    ).resolves.toEqual({ id, status: 'answered', changed: true });
    expect(
      await refusalOf(a.id, { kind: 'answer', id, tokenId: phone, answer }),
    ).toMatchObject({ message: 'Already answered' });

    const read = await t.api(a.device, {
      method: 'GET',
      url: `/api/v1/agent-requests/${id}`,
    });
    expect(read.json()).toMatchObject({
      status: 'answered',
      answer,
      answeredBy: { name: 'Phone' },
    });
    expect(read.json()).not.toHaveProperty('claimedBy');
    const seen = () =>
      t.api(a.device, {
        method: 'POST',
        url: `/api/v1/agent-requests/${id}/seen`,
      });
    expect((await seen()).json()).toMatchObject({ changed: true });
    expect((await seen()).json()).toMatchObject({ changed: false });

    // One line per change, from the action, naming the request and the
    // token; never what was asked or answered.
    const lines = t.logs.records.filter(
      (record) => record.requestId === id && typeof record.op === 'string',
    );
    expect(lines.map((line) => line.op)).toEqual([
      'agent.request.asked',
      'agent.request.claimed',
      'agent.request.claimed',
      'agent.request.answered',
      'agent.request.seen',
    ]);
    expect(lines[2]).toMatchObject({ tokenId: phone, claim: 'takeover' });
    const logged = JSON.stringify(t.logs.records);
    expect(logged).not.toContain(answer);
    expect(logged).not.toContain('Pack me for Lisbon');
  });
});
