import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { garment, housekeepingProposal } from '../../src/db/schema';
import {
  PENDING_PROPOSALS_MAX,
  PROPOSAL_EXPIRY_DAYS,
  REPROPOSE_BLOCK_DAYS,
} from '../../src/wardrobe/housekeeping';
import { lockOwner } from '../../src/web/auth/queries';
import { HttpError } from '../../src/web/errors';
import {
  mergeProposedPair,
  transitionProposal,
} from '../../src/web/housekeeping/proposal-actions';
import { deleteGarment } from '../../src/web/wardrobe/queries';
import { setGarmentStatus } from '../../src/web/wardrobe/status';
import { deviceToken } from './api';
import { createGarment, createWishlistItem, garmentRow } from './garments';
import {
  asFixture,
  createTestApp,
  type TestApp,
  unescapeHtml,
  userIdOf,
} from './harness';
import { interleave } from './interleave';
import { callTool, createAccessToken, tool } from './mcp';

/**
 * The agent's housekeeping proposals (#1384 PR A, src/web/housekeeping/
 * AGENTS.md): propose_housekeeping's refusals, the owner's confirm (the
 * ticked garments archived as the owner, the rest kept) and dismiss on the
 * API and the pages, expiry by the clock, the re-propose block, the
 * agent's feedback, and races with the owner's own archive and delete on
 * the owner lock (interleave). Another user's proposal on every route is
 * authorization-account.spec.ts's.
 */

let t: TestApp;

beforeAll(async () => {
  t = await createTestApp();
});

afterAll(async () => {
  await t?.cleanup();
});

interface Owner {
  id: number;
  cookie: string;
  device: string;
  /** An agent token's bearer, for the tools. */
  agent: string;
  garment: (name: string) => Promise<number>;
}

async function owner(email: string): Promise<Owner> {
  const cookie = await t.register(email);
  return {
    id: await userIdOf(t, email),
    cookie,
    device: (await deviceToken(t, { email })).token,
    agent: await createAccessToken(t, { cookie, name: `Agent ${email}` }),
    garment: (name) => createGarment(t, { name, cookie }),
  };
}

const propose = (who: Owner, garmentIds: number[], reason = 'Idle a year') =>
  callTool(t, who.agent, 'propose_housekeeping', {
    action: 'archive',
    reason,
    garmentIds,
  });

async function proposed(who: Owner, garmentIds: number[]): Promise<number> {
  const answer = await propose(who, garmentIds);
  expect(answer.isError, JSON.stringify(answer.value)).toBe(false);
  return (answer.value as { id: number }).id;
}

const errorOf = (answer: { value: unknown }) =>
  (answer.value as { error: string }).error;

const statusOf = async (id: number) =>
  (await garmentRow(t, id))?.status ?? 'gone';

const api = (
  who: Owner,
  method: 'GET' | 'POST',
  url: string,
  payload?: object,
) =>
  t.api(who.device, {
    method,
    url: `/api/v1/housekeeping-proposals${url}`,
    ...(payload && { payload }),
  });

const form = (who: Owner, url: string, fields: [string, string][]) =>
  t.inject({
    method: 'POST',
    url,
    payload: new URLSearchParams(fields).toString(),
    headers: {
      cookie: who.cookie,
      'content-type': 'application/x-www-form-urlencoded',
    },
  });

const feedbackOf = async (who: Owner) =>
  (
    await tool<{
      housekeeping: {
        proposalId: number;
        status: string;
        dismissReason: string | null;
        items: { garmentId: number; outcome: string }[];
      }[];
    }>(t, who.agent, 'get_suggestion_feedback', { all: true })
  ).housekeeping;

/** Moves a proposal's age back `days`, as the clock would. */
const age = (id: number, days: number) =>
  asFixture(t.db, (tx) =>
    tx
      .update(housekeepingProposal)
      .set({
        createdAt: sql`${housekeepingProposal.createdAt} - make_interval(days => ${days}::int)`,
      })
      .where(eq(housekeepingProposal.id, id)),
  );

/** Moves a decision back `days`. */
const decidedAgo = (id: number, days: number) =>
  asFixture(t.db, (tx) =>
    tx
      .update(housekeepingProposal)
      .set({
        decidedAt: sql`${housekeepingProposal.decidedAt} - make_interval(days => ${days}::int)`,
      })
      .where(eq(housekeepingProposal.id, id)),
  );

describe('the agent proposes', () => {
  it('writes a pending proposal and never changes a garment', async () => {
    const o = await owner('hk-propose@example.com');
    const [coat, tee] = [await o.garment('Old coat'), await o.garment('Tee')];
    const id = await proposed(o, [coat, tee]);
    expect(await statusOf(coat)).toBe('closet');
    expect(await statusOf(tee)).toBe('closet');
    const read = await api(o, 'GET', `/${id}`);
    expect(read.statusCode, read.body).toBe(200);
    expect(read.json()).toMatchObject({
      id,
      action: 'archive',
      reason: 'Idle a year',
      status: 'pending',
      agent: { name: 'Agent hk-propose@example.com' },
      items: [
        { garmentId: coat, garmentStatus: 'closet' },
        { garmentId: tee, garmentStatus: 'closet' },
      ],
    });
    const list = await api(o, 'GET', '');
    expect(
      list.json<{ data: { id: number }[] }>().data.map((p) => p.id),
    ).toEqual([id]);
  });

  it('refuses another’s garment as unknown, the archived and the wishlist, repeats, a bought and an empty reason, writing nothing', async () => {
    const o = await owner('hk-refuse@example.com');
    const stranger = await owner('hk-refuse-other@example.com');
    const theirs = await stranger.garment('Their coat');
    const mine = await o.garment('My coat');
    const archived = await o.garment('Archived coat');
    await setGarmentStatus(t.db, archived, o.id, { event: 'archive' });
    const wish = await createWishlistItem(t, {
      name: 'Wished',
      cookie: o.cookie,
    });

    expect(errorOf(await propose(o, [mine, theirs]))).toBe('Garment not found');
    expect(errorOf(await propose(o, [9_999_999]))).toBe('Garment not found');
    expect(errorOf(await propose(o, [archived]))).toBe(
      `Archived coat (${archived}) is not in the closet`,
    );
    expect(errorOf(await propose(o, [wish]))).toContain('is not in the closet');
    expect(errorOf(await propose(o, [mine, mine]))).toBe(
      'A garment is named twice',
    );
    expect(errorOf(await propose(o, [mine], '   '))).toBeDefined();
    const bought = await callTool(t, o.agent, 'propose_housekeeping', {
      action: 'bought',
      reason: 'Bought it',
    });
    expect(errorOf(bought)).toBe(
      'Bought proposals are not available yet: propose archives or merges',
    );
    expect((await api(o, 'GET', '')).json<{ data: [] }>().data).toEqual([]);
  });

  it('refuses a garment waiting in a pending proposal, and more than the cap', async () => {
    const o = await owner('hk-cap@example.com');
    const first = await o.garment('First');
    await proposed(o, [first]);
    expect(errorOf(await propose(o, [first]))).toBe(
      `First (${first}) is already in a proposal waiting for the owner`,
    );
    for (let i = 1; i < PENDING_PROPOSALS_MAX; i += 1) {
      await proposed(o, [await o.garment(`More ${i}`)]);
    }
    expect(errorOf(await propose(o, [await o.garment('One too many')]))).toBe(
      `${PENDING_PROPOSALS_MAX} proposals are waiting for the owner: wait for their decisions`,
    );
  });

  it('is never offered to a read-only token', async () => {
    const o = await owner('hk-readonly@example.com');
    const readOnly = await createAccessToken(t, {
      cookie: o.cookie,
      name: 'Read only',
      scope: { readOnly: true, ownWardrobeOnly: false },
    });
    const answer = await callTool(t, readOnly, 'propose_housekeeping', {
      action: 'archive',
      reason: 'Idle',
      garmentIds: [await o.garment('Kept')],
    });
    expect(answer.isError).toBe(true);
    expect(errorOf(answer)).toContain('propose_housekeeping not found');
  });
});

describe('the owner decides', () => {
  it('confirms on the page: the ticked archived as the owner, the unticked kept, once', async () => {
    const o = await owner('hk-confirm@example.com');
    const [a, b, c] = [
      await o.garment('Archive me'),
      await o.garment('Keep me'),
      await o.garment('Archive me too'),
    ];
    const id = await proposed(o, [a, b, c]);

    const page = await t.inject({
      method: 'GET',
      url: `/housekeeping/${id}`,
      headers: { cookie: o.cookie },
    });
    expect(page.statusCode).toBe(200);
    const markup = unescapeHtml(page.body);
    expect(markup).toContain('Idle a year');
    expect(markup.match(/name="garmentIds"/g)).toHaveLength(3);
    expect(markup).toContain('data-needs-network');

    const confirmed = await form(o, `/housekeeping/${id}/confirm`, [
      ['garmentIds', String(a)],
      ['garmentIds', String(c)],
    ]);
    expect(confirmed.statusCode, confirmed.body).toBe(303);
    expect(confirmed.headers.location).toBe('/?archived=2');
    expect([await statusOf(a), await statusOf(b), await statusOf(c)]).toEqual([
      'archived',
      'closet',
      'archived',
    ]);
    const today = await t.inject({
      method: 'GET',
      url: '/?archived=2',
      headers: { cookie: o.cookie },
    });
    expect(today.body).toContain('2 garments archived');

    // A double tap: nothing more, back on the proposal.
    const again = await form(o, `/housekeeping/${id}/confirm`, [
      ['garmentIds', String(b)],
    ]);
    expect(again.headers.location).toBe(`/housekeeping/${id}`);
    expect(await statusOf(b)).toBe('closet');
    expect((await api(o, 'GET', `/${id}`)).json()).toMatchObject({
      status: 'confirmed',
      outcome: { archived: 2, unticked: 1, notInCloset: 0 },
      items: [
        { garmentId: a, decision: 'done' },
        { garmentId: b, decision: 'unticked' },
        { garmentId: c, decision: 'done' },
      ],
    });
    // Dismissing what was confirmed is refused.
    const dismiss = await api(o, 'POST', `/${id}/dismiss`, {});
    expect(dismiss.statusCode).toBe(409);
  });

  it('confirms over the API, set-state; no garment ticked is a 400', async () => {
    const o = await owner('hk-confirm-api@example.com');
    const g = await o.garment('Api coat');
    const id = await proposed(o, [g]);
    const none = await form(o, `/housekeeping/${id}/confirm`, []);
    expect(none.statusCode).toBe(400);
    const first = await api(o, 'POST', `/${id}/confirm`, { garmentIds: [g] });
    expect(first.json()).toEqual({
      id,
      status: 'confirmed',
      changed: true,
      archived: 1,
    });
    const second = await api(o, 'POST', `/${id}/confirm`, { garmentIds: [g] });
    expect(second.json()).toEqual({ id, status: 'confirmed', changed: false });
  });

  it('dismisses with an optional word; the agent may not propose those garments again for the block’s days', async () => {
    const o = await owner('hk-dismiss@example.com');
    const g = await o.garment('Loved coat');
    const id = await proposed(o, [g]);
    const dismissed = await form(o, `/housekeeping/${id}/dismiss`, [
      ['reason', '  I wear it to weddings  '],
    ]);
    expect(dismissed.statusCode).toBe(303);
    expect(dismissed.headers.location).toBe('/?dismissed=1');
    expect(await statusOf(g)).toBe('closet');
    expect((await api(o, 'GET', `/${id}`)).json()).toMatchObject({
      status: 'dismissed',
      dismissReason: 'I wear it to weddings',
    });
    expect(errorOf(await propose(o, [g]))).toBe(
      `The owner kept Loved coat (${g}) in the last ${REPROPOSE_BLOCK_DAYS} days: do not propose it again yet`,
    );
    await decidedAgo(id, REPROPOSE_BLOCK_DAYS + 1);
    await proposed(o, [g]);
  });

  it('blocks a garment the owner unticked on a confirm too', async () => {
    const o = await owner('hk-unticked@example.com');
    const [go, stay] = [await o.garment('Go'), await o.garment('Stay')];
    const id = await proposed(o, [go, stay]);
    await api(o, 'POST', `/${id}/confirm`, { garmentIds: [go] });
    expect(errorOf(await propose(o, [stay]))).toContain('The owner kept Stay');
  });

  it('reads a proposal past its days as expired, which neither move takes, and frees its garments', async () => {
    const o = await owner('hk-expire@example.com');
    const g = await o.garment('Forgotten');
    const id = await proposed(o, [g]);
    await age(id, PROPOSAL_EXPIRY_DAYS);
    expect((await api(o, 'GET', `/${id}`)).json()).toMatchObject({
      status: 'expired',
    });
    const confirm = await api(o, 'POST', `/${id}/confirm`, { garmentIds: [g] });
    expect(confirm.statusCode).toBe(409);
    expect(confirm.json()).toMatchObject({ detail: 'This proposal expired' });
    expect((await api(o, 'POST', `/${id}/dismiss`, {})).statusCode).toBe(409);
    expect(await statusOf(g)).toBe('closet');
    // Not pending any more, nor declined: proposable again.
    await proposed(o, [g]);
  });
});

describe('the agent’s feedback', () => {
  it('tells each decided or expired proposal once past the cursor, with each garment’s outcome and the owner’s word', async () => {
    const o = await owner('hk-feedback@example.com');
    const [a, b, c, d] = [
      await o.garment('Fa'),
      await o.garment('Fb'),
      await o.garment('Fc'),
      await o.garment('Fd'),
    ];
    const confirmed = await proposed(o, [a, b]);
    const dismissed = await proposed(o, [c]);
    const expired = await proposed(o, [d]);
    const pending = await proposed(o, [await o.garment('Fe')]);
    await api(o, 'POST', `/${confirmed}/confirm`, { garmentIds: [a] });
    await api(o, 'POST', `/${dismissed}/dismiss`, { reason: 'Mine' });
    await age(expired, PROPOSAL_EXPIRY_DAYS);

    const told = await feedbackOf(o);
    expect(told.map((p) => p.proposalId)).not.toContain(pending);
    expect(told).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          proposalId: confirmed,
          status: 'confirmed',
          items: [
            expect.objectContaining({ garmentId: a, outcome: 'done' }),
            expect.objectContaining({ garmentId: b, outcome: 'unticked' }),
          ],
        }),
        expect.objectContaining({
          proposalId: dismissed,
          status: 'dismissed',
          dismissReason: 'Mine',
          items: [
            expect.objectContaining({ garmentId: c, outcome: 'dismissed' }),
          ],
        }),
        expect.objectContaining({
          proposalId: expired,
          status: 'expired',
          items: [
            expect.objectContaining({ garmentId: d, outcome: 'expired' }),
          ],
        }),
      ]),
    );
    expect(told).toHaveLength(3);
  });
});

describe('races with the owner’s own writes', () => {
  it('a confirm waiting on the owner’s archive finds the garment archived already: not in the closet, the rest archived', async () => {
    const o = await owner('hk-race-archive@example.com');
    const [raced, other] = [await o.garment('Raced'), await o.garment('Other')];
    const id = await proposed(o, [raced, other]);
    const [, confirmed] = await interleave(
      t.db,
      (tx) => setGarmentStatus(tx, raced, o.id, { event: 'archive' }),
      () =>
        transitionProposal(
          { db: t.db, logger: t.logger },
          { userId: o.id, surface: 'page' },
          { kind: 'confirm', id, garmentIds: [raced, other] },
        ),
    );
    expect(confirmed).toMatchObject({ changed: true, archived: 1 });
    expect((await api(o, 'GET', `/${id}`)).json()).toMatchObject({
      outcome: { archived: 1, unticked: 0, notInCloset: 1 },
      items: [
        { garmentId: raced, decision: 'not_in_closet' },
        { garmentId: other, decision: 'done' },
      ],
    });
  });

  it('a confirm waiting on the owner’s delete passes the deleted garment over', async () => {
    const o = await owner('hk-race-delete@example.com');
    const [gone, other] = [await o.garment('Gone'), await o.garment('Stays')];
    const id = await proposed(o, [gone, other]);
    const [, confirmed] = await interleave(
      t.db,
      (tx) => deleteGarment(tx, gone, o.id),
      () =>
        transitionProposal(
          { db: t.db, logger: t.logger },
          { userId: o.id, surface: 'page' },
          { kind: 'confirm', id, garmentIds: [gone, other] },
        ),
    );
    expect(confirmed).toMatchObject({ changed: true, archived: 1 });
    expect(await statusOf(gone)).toBe('gone');
    expect((await api(o, 'GET', `/${id}`)).json()).toMatchObject({
      outcome: { archived: 1, unticked: 0, notInCloset: 0 },
      items: [{ garmentId: other, decision: 'done' }],
    });
  });

  it('two confirms of one proposal archive once; a dismiss after them is refused', async () => {
    const o = await owner('hk-race-twice@example.com');
    const g = await o.garment('Twice');
    const id = await proposed(o, [g]);
    const confirm = (db: Parameters<typeof transitionProposal>[0]['db']) =>
      transitionProposal(
        { db, logger: t.logger },
        { userId: o.id, surface: 'page' },
        { kind: 'confirm', id, garmentIds: [g] },
      );
    const [first, second] = await interleave(t.db, confirm, () =>
      confirm(t.db),
    );
    expect(first).toMatchObject({ changed: true, archived: 1 });
    expect(second).toEqual({ id, status: 'confirmed', changed: false });
    const refused = await transitionProposal(
      { db: t.db, logger: t.logger },
      { userId: o.id, surface: 'page' },
      { kind: 'dismiss', id, reason: null },
    ).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(refused).toBeInstanceOf(HttpError);
    expect((refused as HttpError).message).toBe('Already confirmed');
    const rows = await t.db
      .select({ status: garment.status })
      .from(garment)
      .where(eq(garment.id, g));
    expect(rows).toEqual([{ status: 'archived' }]);
  });
});

/**
 * Merge proposals (#1384 C1): the agent proposes pairs, the owner reviews
 * each on the merge's own confirm step, which merges it as the owner
 * (mergeProposedPair over mergeGarments) and records it in the merge's
 * transaction; the last pair decided confirms the proposal.
 */
describe('merge proposals', () => {
  type Pair = { garmentId: number; intoId: number };

  const proposeMerges = (who: Owner, merges: Pair[]) =>
    callTool(t, who.agent, 'propose_housekeeping', {
      action: 'merge',
      reason: 'Catalogued twice',
      merges,
    });

  async function proposedMerges(who: Owner, merges: Pair[]): Promise<number> {
    const answer = await proposeMerges(who, merges);
    expect(answer.isError, JSON.stringify(answer.value)).toBe(false);
    return (answer.value as { id: number }).id;
  }

  const review = (who: Owner, id: number, item: number) =>
    form(who, `/housekeeping/${id}/merges/${item}`, []);

  const pairFor = async (who: Owner, name: string) => ({
    keep: await who.garment(`${name} kept`),
    drop: await who.garment(`${name} dup`),
  });

  const page = (who: Owner, url: string) =>
    t.inject({ url, headers: { cookie: who.cookie } });

  it('refuses another’s garment as unknown, the archived, a pair across categories, itself, repeats, chains, and a garment waiting on either side', async () => {
    const o = await owner('hk-merge-refuse@example.com');
    const stranger = await owner('hk-merge-refuse-other@example.com');
    const theirs = await stranger.garment('Their tee');
    const a = await pairFor(o, 'Tee');
    const coat = await createGarment(t, {
      name: 'Coat',
      category: 'coat',
      cookie: o.cookie,
    });
    const archived = await o.garment('Archived');
    await setGarmentStatus(t.db, archived, o.id, { event: 'archive' });
    const third = await o.garment('Third tee');
    const refusal = async (merges: Pair[]) =>
      errorOf(await proposeMerges(o, merges));

    expect(await refusal([{ garmentId: a.drop, intoId: theirs }])).toBe(
      'Garment not found',
    );
    expect(await refusal([{ garmentId: a.drop, intoId: archived }])).toBe(
      `Archived (${archived}) is not in the closet`,
    );
    expect(await refusal([{ garmentId: a.drop, intoId: coat }])).toBe(
      `Tee dup (${a.drop}) cannot merge into Coat (${coat}): Only garments of one category merge: change one's category first`,
    );
    expect(await refusal([{ garmentId: a.drop, intoId: a.drop }])).toBe(
      'A garment cannot merge into itself',
    );
    expect(
      await refusal([
        { garmentId: a.drop, intoId: a.keep },
        { garmentId: a.drop, intoId: third },
      ]),
    ).toBe('A garment is named twice');
    expect(
      await refusal([
        { garmentId: a.drop, intoId: a.keep },
        { garmentId: a.keep, intoId: third },
      ]),
    ).toBe(
      'A garment is both merged away and kept: merge each duplicate into the garment kept',
    );
    const without = await callTool(t, o.agent, 'propose_housekeeping', {
      action: 'merge',
      reason: 'Twice',
    });
    expect(without.isError).toBe(true);
    expect((await api(o, 'GET', '')).json<{ data: [] }>().data).toEqual([]);

    // A garment kept by a pending merge is waiting too, for any proposal.
    await proposedMerges(o, [{ garmentId: a.drop, intoId: a.keep }]);
    expect(errorOf(await propose(o, [a.keep]))).toBe(
      `Tee kept (${a.keep}) is already in a proposal waiting for the owner`,
    );
  });

  it('merges each pair the owner reviews, records a pair refused since, and confirms with the last; the feedback tells both', async () => {
    const o = await owner('hk-merge-review@example.com');
    const first = await pairFor(o, 'Navy tee');
    const second = await pairFor(o, 'Grey tee');
    const id = await proposedMerges(o, [
      { garmentId: first.drop, intoId: first.keep },
      { garmentId: second.drop, intoId: second.keep },
    ]);
    expect(await statusOf(first.drop)).toBe('closet');

    const shown = await page(o, `/housekeeping/${id}`);
    expect(shown.statusCode).toBe(200);
    const reviewUrl = `/wardrobe/${first.drop}/merge?into=${first.keep}&proposal=${id}&item=0`;
    expect(unescapeHtml(shown.body)).toContain(reviewUrl);
    const step = await page(o, reviewUrl);
    expect(step.statusCode, step.body).toBe(200);
    expect(step.body).toContain(`action="/housekeeping/${id}/merges/0"`);
    expect(step.body).not.toContain('name="into"');
    // A pair the proposal does not name at that place is no review of it.
    const wrong = await page(
      o,
      `/wardrobe/${second.drop}/merge?into=${second.keep}&proposal=${id}&item=0`,
    );
    expect(wrong.statusCode).toBe(404);

    const merged = await review(o, id, 0);
    expect(merged.statusCode, merged.body).toBe(303);
    expect(merged.headers.location).toBe(`/housekeeping/${id}`);
    expect(await statusOf(first.drop)).toBe('gone');
    expect(await statusOf(first.keep)).toBe('closet');
    // Submitted again: nothing more merged.
    expect((await api(o, 'POST', `/${id}/merges/0`, {})).json()).toEqual({
      id,
      status: 'pending',
      changed: false,
    });
    // The merged pair's step goes back to the proposal.
    const after = await page(o, reviewUrl);
    expect(after.statusCode).toBe(303);
    expect(after.headers.location).toBe(`/housekeeping/${id}`);

    // The second pair's categories changed after the agent proposed it.
    await asFixture(t.db, (tx) =>
      tx
        .update(garment)
        .set({ category: 'coat' })
        .where(eq(garment.id, second.keep)),
    );
    const refused = await api(o, 'POST', `/${id}/merges/1`, {});
    expect(refused.statusCode).toBe(409);
    expect(refused.json<{ detail: string }>().detail).toBe(
      "Only garments of one category merge: change one's category first",
    );
    expect(await statusOf(second.drop)).toBe('closet');
    expect((await api(o, 'GET', `/${id}`)).json()).toMatchObject({
      status: 'confirmed',
      outcome: {
        merged: [
          {
            position: 0,
            garmentId: first.drop,
            intoGarmentId: first.keep,
            name: 'Navy tee dup',
          },
        ],
      },
      items: [
        { position: 1, garmentId: second.drop, decision: 'refused_category' },
      ],
    });
    expect((await api(o, 'POST', `/${id}/merges/1`, {})).json()).toEqual({
      id,
      status: 'confirmed',
      changed: false,
    });
    const told = (await feedbackOf(o)).find((p) => p.proposalId === id);
    expect(told).toMatchObject({
      status: 'confirmed',
      items: [
        { garmentId: first.drop, outcome: 'done' },
        { garmentId: second.drop, outcome: 'refused_category' },
      ],
    });
  });

  it('refuses the archive confirm on a merge; a garment deleted meanwhile is its 404; Dismiss sets aside the rest, keeping what merged', async () => {
    const o = await owner('hk-merge-dismiss@example.com');
    const first = await pairFor(o, 'Cap');
    const second = await pairFor(o, 'Scarf');
    const third = await pairFor(o, 'Belt');
    const id = await proposedMerges(o, [
      { garmentId: first.drop, intoId: first.keep },
      { garmentId: second.drop, intoId: second.keep },
      { garmentId: third.drop, intoId: third.keep },
    ]);
    const confirm = await api(o, 'POST', `/${id}/confirm`, {
      garmentIds: [first.drop],
    });
    expect(confirm.statusCode).toBe(409);
    expect((await review(o, id, 0)).statusCode).toBe(303);
    await asFixture(t.db, (tx) => deleteGarment(tx, second.keep, o.id));
    const gone = await review(o, id, 1);
    expect(gone.statusCode).toBe(404);
    expect(gone.body).toContain('Garment not found');
    const dismissed = await form(o, `/housekeeping/${id}/dismiss`, [
      ['reason', 'Not twins'],
    ]);
    expect(dismissed.statusCode).toBe(303);
    const late = await api(o, 'POST', `/${id}/merges/2`, {});
    expect(late.statusCode).toBe(409);
    expect(late.json<{ detail: string }>().detail).toBe('Already dismissed');
    expect(await statusOf(third.drop)).toBe('closet');
    const told = (await feedbackOf(o)).find((p) => p.proposalId === id);
    expect(told).toMatchObject({
      status: 'dismissed',
      dismissReason: 'Not twins',
      items: [
        { garmentId: first.drop, outcome: 'done' },
        { garmentId: third.drop, outcome: 'dismissed' },
      ],
    });
  });

  it('two submits of one pair merge it once', async () => {
    const o = await owner('hk-merge-twice@example.com');
    const p = await pairFor(o, 'Sock');
    const id = await proposedMerges(o, [{ garmentId: p.drop, intoId: p.keep }]);
    const submit = () =>
      mergeProposedPair(
        { db: t.db, logger: t.logger, photos: t.photos, cutouts: t.cutouts },
        { userId: o.id, surface: 'page' },
        { id, position: 0, photo: 'keep' },
      );
    // Both submits read the pair waiting, then queue on the owner lock: the
    // second to take it finds the duplicate gone, the pair merged.
    const [, both] = await interleave(
      t.db,
      (tx) => lockOwner(tx, o.id),
      () => Promise.all([submit(), submit()]),
    );
    expect(both).toContainEqual({ id, status: 'confirmed', changed: true });
    expect(both).toContainEqual({ id, status: 'confirmed', changed: false });
    expect(await statusOf(p.drop)).toBe('gone');
  });

  it('is another user’s proposal’s 404 on the page, its review step and the API, merging nothing', async () => {
    const o = await owner('hk-merge-theirs@example.com');
    const stranger = await owner('hk-merge-theirs-other@example.com');
    const p = await pairFor(o, 'Mine');
    const id = await proposedMerges(o, [{ garmentId: p.drop, intoId: p.keep }]);
    expect((await review(stranger, id, 0)).statusCode).toBe(404);
    expect(
      (await api(stranger, 'POST', `/${id}/merges/0`, {})).statusCode,
    ).toBe(404);
    const step = await page(
      stranger,
      `/wardrobe/${p.drop}/merge?into=${p.keep}&proposal=${id}&item=0`,
    );
    expect(step.statusCode).toBe(404);
    expect(await statusOf(p.drop)).toBe('closet');
  });
});
