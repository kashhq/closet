import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  brandSize,
  garment,
  housekeepingProposal,
  styleProfile,
} from '../../src/db/schema';
import {
  PENDING_PROPOSALS_MAX,
  PROPOSAL_EXPIRY_DAYS,
  REPROPOSE_BLOCK_DAYS,
} from '../../src/wardrobe/housekeeping';
import { PROFILE_PROPOSAL_MAX } from '../../src/wardrobe/profile-lines';
import {
  AVOIDABLE_MATERIALS,
  BUDGETED_CATEGORIES,
  STYLE_NOTES_MAX,
} from '../../src/wardrobe/style';
import { addDays } from '../../src/calendar-date';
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

  it('refuses another’s garment as unknown, the archived and the wishlist, repeats, a bought without its purchase and an empty reason, writing nothing', async () => {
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
    expect(errorOf(bought)).toContain('Give purchase');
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
    // The proposal again, its message above it, never a bare error page.
    expect(unescapeHtml(none.body)).toContain(
      'Tick at least one garment, or dismiss the proposal',
    );
    expect(none.body).toContain('name="garmentIds"');
    // A profile's lines tick no garment: the same page again.
    const linesOnly = await form(o, `/housekeeping/${id}/confirm`, [
      ['lines', '0'],
    ]);
    expect(linesOnly.statusCode).toBe(400);
    expect(unescapeHtml(linesOnly.body)).toContain(
      'Tick at least one garment, or dismiss the proposal',
    );
    expect((await api(o, 'POST', `/${id}/confirm`, {})).statusCode).toBe(400);
    const first = await api(o, 'POST', `/${id}/confirm`, { garmentIds: [g] });
    expect(first.json()).toEqual({
      id,
      status: 'confirmed',
      changed: true,
      archived: 1,
    });
    const second = await api(o, 'POST', `/${id}/confirm`, { garmentIds: [g] });
    expect(second.json()).toEqual({ id, status: 'confirmed', changed: false });
    // A repeat with nothing ticked is a repeat, back on the proposal.
    const emptyRepeat = await form(o, `/housekeeping/${id}/confirm`, []);
    expect(emptyRepeat.statusCode).toBe(303);
    expect(emptyRepeat.headers.location).toBe(`/housekeeping/${id}`);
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
          { kind: 'confirm', id, garmentIds: [raced, other], lines: [] },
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
          { kind: 'confirm', id, garmentIds: [gone, other], lines: [] },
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
        { kind: 'confirm', id, garmentIds: [g], lines: [] },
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
    // Nothing ticked is the same refusal: a merge takes no ticks.
    const empty = await form(o, `/housekeeping/${id}/confirm`, []);
    expect(empty.statusCode).toBe(409);
    expect(unescapeHtml(empty.body)).toContain(
      'Review each pair of a merge proposal on its own',
    );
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

/**
 * Bought proposals (#1384 C2): the agent proposes a wishlist item bought
 * with the purchase it heard of; the owner confirms on "Bought it"'s own
 * form, prefilled from it, which runs the purchase as the owner inside the
 * proposal's transaction (confirmPurchase over purchaseIn).
 */
describe('bought proposals', () => {
  interface Bought {
    garmentId: number;
    pricePaid?: number;
    paidCurrency?: string;
    boughtOn?: string;
    archiveReplaced?: boolean;
  }

  const proposeBought = (who: Owner, purchase: Bought) =>
    callTool(t, who.agent, 'propose_housekeeping', {
      action: 'bought',
      reason: 'You said you bought it',
      purchase,
    });

  async function proposedBought(who: Owner, purchase: Bought): Promise<number> {
    const answer = await proposeBought(who, purchase);
    expect(answer.isError, JSON.stringify(answer.value)).toBe(false);
    return (answer.value as { id: number }).id;
  }

  const wish = (
    who: Owner,
    name: string,
    extra: { replaces?: number; listedPrice?: string } = {},
  ) => createWishlistItem(t, { name, cookie: who.cookie, ...extra });

  const page = (who: Owner, url: string) =>
    t.inject({ url, headers: { cookie: who.cookie } });

  const buy =
    (who: Owner, id: number) =>
    (db: Parameters<typeof transitionProposal>[0]['db']) =>
      transitionProposal(
        { db, logger: t.logger },
        { userId: who.id, surface: 'page' },
        { kind: 'buy', id, purchase: {}, today: t.today() },
      );

  it('refuses another’s item as unknown, a closet garment, an archive of nothing replaced, other fields beside it, and an item waiting or kept', async () => {
    const o = await owner('hk-bought-refuse@example.com');
    const stranger = await owner('hk-bought-refuse-other@example.com');
    const theirs = await wish(stranger, 'Their scarf');
    const closet = await o.garment('Closet tee');
    const item = await wish(o, 'Navy blazer');

    expect(errorOf(await proposeBought(o, { garmentId: theirs }))).toBe(
      'Garment not found',
    );
    expect(errorOf(await proposeBought(o, { garmentId: closet }))).toBe(
      `Closet tee (${closet}) is not on the wishlist`,
    );
    expect(
      errorOf(
        await proposeBought(o, { garmentId: item, archiveReplaced: true }),
      ),
    ).toBe(
      `Navy blazer (${item}) replaces no garment in the closet: leave archiveReplaced out`,
    );
    const mixed = await callTool(t, o.agent, 'propose_housekeeping', {
      action: 'bought',
      reason: 'Mixed',
      garmentIds: [item],
      purchase: { garmentId: item },
    });
    expect(errorOf(mixed)).toContain('bought takes purchase, not garmentIds');

    const id = await proposedBought(o, { garmentId: item });
    expect(errorOf(await proposeBought(o, { garmentId: item }))).toBe(
      `Navy blazer (${item}) is already in a proposal waiting for the owner`,
    );
    expect((await form(o, `/housekeeping/${id}/dismiss`, [])).statusCode).toBe(
      303,
    );
    expect(errorOf(await proposeBought(o, { garmentId: item }))).toBe(
      `The owner kept Navy blazer (${item}) in the last ${REPROPOSE_BLOCK_DAYS} days: do not propose it again yet`,
    );
    expect(await statusOf(item)).toBe('wishlist');
  });

  it('refuses a currency Bought it’s form refuses, so the form never carries one back', async () => {
    const o = await owner('hk-bought-currency@example.com');
    const item = await wish(o, 'Odd money');
    expect(
      errorOf(
        await proposeBought(o, {
          garmentId: item,
          pricePaid: 10,
          paidCurrency: 'ABC',
        }),
      ),
    ).toBe('Enter a currency as its three-letter ISO code, such as USD or EUR');
    expect((await api(o, 'GET', '')).json<{ data: [] }>().data).toEqual([]);
  });

  it('confirms on Bought it’s form, prefilled, with the price the owner corrected; archives what it replaces; once; the feedback tells it', async () => {
    const o = await owner('hk-bought-page@example.com');
    const old = await o.garment('Old blazer');
    const item = await wish(o, 'New blazer', {
      replaces: old,
      listedPrice: '120',
    });
    const day = addDays(t.today(), -2);
    const id = await proposedBought(o, {
      garmentId: item,
      pricePaid: 99.5,
      paidCurrency: 'EUR',
      boughtOn: day,
      archiveReplaced: true,
    });

    const proposal = unescapeHtml((await page(o, `/housekeeping/${id}`)).body);
    expect(proposal).toContain('€99.50');
    expect(proposal).toContain('Archives Old blazer, which it replaces');
    expect(proposal).toContain(
      `href="/wardrobe/${item}/bought?proposal=${id}"`,
    );

    const step = await page(o, `/wardrobe/${item}/bought?proposal=${id}`);
    expect(step.statusCode).toBe(200);
    expect(step.body).toContain(
      `action="/wardrobe/${item}/bought?proposal=${id}"`,
    );
    expect(step.body).toContain('value="99.50"');
    expect(step.body).toContain('value="EUR"');
    expect(step.body).toContain(`value="${day}"`);
    expect(step.body).toMatch(/name="archiveReplaced"[^>]*checked/);

    const confirmed = await form(o, `/wardrobe/${item}/bought?proposal=${id}`, [
      ['acquiredOn', day],
      ['pricePaid', '89'],
      ['paidCurrency', 'EUR'],
      ['archiveReplaced', '1'],
    ]);
    expect(confirmed.statusCode, confirmed.body).toBe(303);
    expect(confirmed.headers.location).toBe(`/wardrobe/${item}?bought=1`);
    expect(await garmentRow(t, item)).toMatchObject({
      status: 'closet',
      pricePaid: '89.00',
      paidCurrency: 'EUR',
      acquiredOn: day,
    });
    expect(await statusOf(old)).toBe('archived');

    // A double tap: nothing more, back on the proposal; the form too.
    const again = await form(o, `/wardrobe/${item}/bought?proposal=${id}`, [
      ['pricePaid', '1'],
    ]);
    expect(again.headers.location).toBe(`/housekeeping/${id}`);
    expect((await garmentRow(t, item))?.pricePaid).toBe('89.00');
    const late = await page(o, `/wardrobe/${item}/bought?proposal=${id}`);
    expect(late.headers.location).toBe(`/housekeeping/${id}`);
    expect((await api(o, 'GET', `/${id}`)).json()).toMatchObject({
      action: 'bought',
      status: 'confirmed',
      items: [
        {
          garmentId: item,
          decision: 'done',
          purchase: { pricePaid: '99.50', paidCurrency: 'EUR', boughtOn: day },
        },
      ],
    });
    const told = (await feedbackOf(o)).find((p) => p.proposalId === id);
    expect(told).toMatchObject({
      status: 'confirmed',
      items: [{ garmentId: item, outcome: 'done' }],
    });
  });

  it('draws the proposal’s form again on a bad day or price, with its messages and the owner’s values, buying nothing', async () => {
    const o = await owner('hk-bought-bad-price@example.com');
    const item = await wish(o, 'Typo coat');
    const id = await proposedBought(o, { garmentId: item, pricePaid: 80 });
    const refused = await form(o, `/wardrobe/${item}/bought?proposal=${id}`, [
      ['acquiredOn', '2026-02-30'],
      ['pricePaid', '8o'],
      ['paidCurrency', 'USD'],
    ]);
    expect(refused.statusCode).toBe(400);
    const body = unescapeHtml(refused.body);
    expect(body).toContain('Enter a real date, or leave it empty');
    expect(body).toContain('Enter a price such as 49.90, or leave it empty');
    expect(body).toContain('value="2026-02-30"');
    expect(body).toContain('value="8o"');
    expect(body).toContain(`action="/wardrobe/${item}/bought?proposal=${id}"`);
    expect(body).toContain(`href="/housekeeping/${id}"`);
    expect(await statusOf(item)).toBe('wishlist');
    expect((await api(o, 'GET', `/${id}`)).json()).toMatchObject({
      status: 'pending',
    });
  });

  it('confirms over the API with the proposal’s purchase, today without a day; refuses the archive confirm on it and a buy of an archive', async () => {
    const o = await owner('hk-bought-api@example.com');
    const item = await wish(o, 'Api boots', { listedPrice: '60' });
    const id = await proposedBought(o, { garmentId: item, pricePaid: 55 });
    const confirm = await api(o, 'POST', `/${id}/confirm`, {
      garmentIds: [item],
    });
    expect(confirm.statusCode).toBe(409);
    expect(confirm.json<{ detail: string }>().detail).toBe(
      'Confirm a purchase with its day and price',
    );
    // Nothing ticked is the same refusal: a bought takes no ticks.
    const empty = await form(o, `/housekeeping/${id}/confirm`, []);
    expect(empty.statusCode).toBe(409);
    expect(unescapeHtml(empty.body)).toContain(
      'Confirm a purchase with its day and price',
    );
    const archiveId = await proposed(o, [await o.garment('Archive me')]);
    const wrong = await api(o, 'POST', `/${archiveId}/bought`, {});
    expect(wrong.statusCode).toBe(409);
    expect(wrong.json<{ detail: string }>().detail).toBe(
      'This proposal marks nothing bought',
    );

    const bought = await api(o, 'POST', `/${id}/bought`, {});
    expect(bought.json()).toEqual({
      id,
      status: 'confirmed',
      changed: true,
      bought: item,
    });
    expect(await garmentRow(t, item)).toMatchObject({
      status: 'closet',
      pricePaid: '55.00',
      paidCurrency: 'USD',
      acquiredOn: t.today(),
    });
    const second = await api(o, 'POST', `/${id}/bought`, {});
    expect(second.json()).toEqual({ id, status: 'confirmed', changed: false });
  });

  it('records an item bought meanwhile as off the wishlist (409); one deleted meanwhile is the garment’s 404, the proposal left waiting', async () => {
    const o = await owner('hk-bought-meanwhile@example.com');
    const item = await wish(o, 'Bought elsewhere');
    const id = await proposedBought(o, { garmentId: item, pricePaid: 30 });
    const own = await form(o, `/wardrobe/${item}/bought`, [
      ['acquiredOn', t.today()],
      ['pricePaid', '10'],
    ]);
    expect(own.statusCode).toBe(303);
    const proposal = unescapeHtml((await page(o, `/housekeeping/${id}`)).body);
    expect(proposal).toContain('No longer on the wishlist');
    expect(proposal).not.toContain('Review and buy');

    const late = await api(o, 'POST', `/${id}/bought`, {});
    expect(late.statusCode).toBe(409);
    expect(late.json<{ detail: string }>().detail).toBe(
      'This is no longer on the wishlist.',
    );
    expect((await api(o, 'GET', `/${id}`)).json()).toMatchObject({
      status: 'confirmed',
      items: [{ garmentId: item, decision: 'not_on_wishlist' }],
    });
    expect((await garmentRow(t, item))?.pricePaid).toBe('10.00');
    const told = (await feedbackOf(o)).find((p) => p.proposalId === id);
    expect(told?.items).toEqual([
      expect.objectContaining({ garmentId: item, outcome: 'not_on_wishlist' }),
    ]);

    const gone = await wish(o, 'Deleted meanwhile');
    const goneId = await proposedBought(o, { garmentId: gone });
    await asFixture(t.db, (tx) => deleteGarment(tx, gone, o.id));
    const missing = await api(o, 'POST', `/${goneId}/bought`, {});
    expect(missing.statusCode).toBe(404);
    expect(missing.json<{ detail: string }>().detail).toBe('Garment not found');
    expect((await api(o, 'GET', `/${goneId}`)).json()).toMatchObject({
      status: 'pending',
      items: [],
    });
  });

  it('two confirms of one proposal buy once', async () => {
    const o = await owner('hk-bought-twice@example.com');
    const item = await wish(o, 'Twice bought');
    const id = await proposedBought(o, { garmentId: item, pricePaid: 12 });
    const [first, second] = await interleave(t.db, buy(o, id), () =>
      buy(o, id)(t.db),
    );
    expect(first).toEqual({
      id,
      status: 'confirmed',
      changed: true,
      bought: item,
    });
    expect(second).toEqual({ id, status: 'confirmed', changed: false });
    expect(await statusOf(item)).toBe('closet');
  });

  it('is another user’s proposal’s 404 on the page, the form and the API, buying nothing; another item’s form is its 404', async () => {
    const o = await owner('hk-bought-theirs@example.com');
    const stranger = await owner('hk-bought-theirs-other@example.com');
    const item = await wish(o, 'Mine to buy');
    const other = await wish(o, 'Not proposed');
    const id = await proposedBought(o, { garmentId: item });
    expect((await page(stranger, `/housekeeping/${id}`)).statusCode).toBe(404);
    expect(
      (await page(stranger, `/wardrobe/${item}/bought?proposal=${id}`))
        .statusCode,
    ).toBe(404);
    expect(
      (await form(stranger, `/wardrobe/${item}/bought?proposal=${id}`, []))
        .statusCode,
    ).toBe(404);
    expect((await api(stranger, 'POST', `/${id}/bought`, {})).statusCode).toBe(
      404,
    );
    expect(
      (await page(o, `/wardrobe/${other}/bought?proposal=${id}`)).statusCode,
    ).toBe(404);
    expect(
      (await form(o, `/wardrobe/${other}/bought?proposal=${id}`, []))
        .statusCode,
    ).toBe(404);
    expect(await statusOf(item)).toBe('wishlist');
    expect(await statusOf(other)).toBe('wishlist');
  });
});

describe('profile proposals (#1492)', () => {
  const page = (who: Owner, url: string) =>
    t.inject({ method: 'GET', url, headers: { cookie: who.cookie } });

  const proposeProfile = (
    who: Owner,
    changes: object,
    reason = 'You told me',
  ) =>
    callTool(t, who.agent, 'propose_housekeeping', {
      action: 'profile',
      reason,
      changes,
    });

  async function profiled(
    who: Owner,
    changes: object,
  ): Promise<{ id: number; alreadySet: unknown[] }> {
    const answer = await proposeProfile(who, changes);
    expect(answer.isError, JSON.stringify(answer.value)).toBe(false);
    return answer.value as { id: number; alreadySet: unknown[] };
  }

  /** The owner's profile as the PUT replaces it whole: everything else none. */
  const saveProfile = async (who: Owner, fields: object) => {
    const saved = await t.api(who.device, {
      method: 'PUT',
      url: '/api/v1/style-profile',
      payload: {
        styles: [],
        palette: [],
        avoidedMaterials: null,
        warmthTendency: null,
        categoryBudgets: null,
        ...fields,
      },
    });
    expect(saved.statusCode, saved.body).toBe(200);
  };

  const profileOf = async (who: Owner) => {
    const [row] = await t.db
      .select({
        styles: styleProfile.styles,
        budget: styleProfile.budget,
        palette: styleProfile.palette,
        notes: styleProfile.notes,
        avoidedMaterials: styleProfile.avoidedMaterials,
        warmthTendency: styleProfile.warmthTendency,
        categoryBudgets: styleProfile.categoryBudgets,
      })
      .from(styleProfile)
      .where(eq(styleProfile.userId, who.id));
    return row;
  };

  const brandsOf = (who: Owner) =>
    t.db
      .select({
        id: brandSize.id,
        brand: brandSize.brand,
        size: brandSize.size,
        note: brandSize.note,
      })
      .from(brandSize)
      .where(eq(brandSize.userId, who.id))
      .orderBy(brandSize.brandKey);

  const addBrand = async (who: Owner, brand: object) => {
    const added = await t.api(who.device, {
      method: 'POST',
      url: '/api/v1/sizes/brands',
      payload: brand,
    });
    expect(added.statusCode, added.body).toBe(201);
    return added.json<{ id: number }>().id;
  };

  const lineFeedbackOf = async (who: Owner, id: number) =>
    (
      await tool<{
        housekeeping: {
          proposalId: number;
          status: string;
          lines: { field: string; outcome: string }[];
        }[];
      }>(t, who.agent, 'get_suggestion_feedback', { all: true })
    ).housekeeping.find((told) => told.proposalId === id);

  it('confirms the ticked lines on the page through the pages’ writers, keeping every untouched field and the unticked lines’ values', async () => {
    const o = await owner('hk-profile-confirm@example.com');
    await saveProfile(o, {
      styles: ['classic'],
      palette: ['blue'],
      budget: 'mid',
      notes: 'Owner words',
      categoryBudgets: { tops: '80.00' },
    });
    const kept = await addBrand(o, { brand: 'Levi’s', size: '31' });
    const { id, alreadySet } = await profiled(o, {
      styles: { add: ['minimal'] },
      avoidedMaterials: { add: ['leather', 'wool'] },
      budget: 'premium',
      warmthTendency: 'runs-hot',
      categoryBudgets: [
        { category: 'tops', ceiling: 120 },
        { category: 'footwear', ceiling: 200.5 },
      ],
      brandSizes: [
        { brand: 'LEVI’S', size: '32' },
        { brand: 'Arket', size: 'm', note: 'Runs small' },
      ],
    });
    expect(alreadySet).toEqual([]);

    const shown = unescapeHtml((await page(o, `/housekeeping/${id}`)).body);
    expect(shown).toContain('Avoid Leather');
    expect(shown).toContain('Now: Mid');
    expect(shown).toContain('Most for Tops: $120.00');
    expect(shown).toContain('Now: $80.00');
    expect(shown).toContain('Now: size 31');
    expect(shown.match(/name="lines"/g)).toHaveLength(9);

    // Lines in the agent's order: style, two materials, budget, warmth,
    // two ceilings, two brands. Untick the budget and Arket.
    const ticked = [0, 1, 2, 4, 5, 6, 7];
    const confirmed = await form(
      o,
      `/housekeeping/${id}/confirm`,
      ticked.map((position) => ['lines', String(position)]),
    );
    expect(confirmed.statusCode, confirmed.body).toBe(303);
    expect(confirmed.headers.location).toBe('/?profile=7');
    expect(
      (await page(o, '/?profile=7')).body.includes('7 profile changes saved'),
    ).toBe(true);
    expect(await profileOf(o)).toEqual({
      styles: ['minimal', 'classic'],
      budget: 'mid',
      palette: ['blue'],
      notes: 'Owner words',
      avoidedMaterials: ['wool', 'leather'],
      warmthTendency: 'runs-hot',
      categoryBudgets: { tops: '120.00', footwear: '200.50' },
    });
    // Levi’s changed in place, spelled as stored; Arket not added.
    expect(await brandsOf(o)).toEqual([
      { id: kept, brand: 'LEVI’S', size: '32', note: null },
    ]);
    expect((await api(o, 'GET', `/${id}`)).json()).toMatchObject({
      action: 'profile',
      status: 'confirmed',
      items: [],
      lines: [
        {
          position: 0,
          field: 'styles',
          op: 'add',
          value: 'minimal',
          decision: 'done',
        },
        {
          position: 1,
          field: 'avoidedMaterials',
          value: 'leather',
          decision: 'done',
        },
        {
          position: 2,
          field: 'avoidedMaterials',
          value: 'wool',
          decision: 'done',
        },
        {
          position: 3,
          field: 'budget',
          value: 'premium',
          decision: 'unticked',
        },
        { position: 4, field: 'warmthTendency', decision: 'done' },
        { position: 5, category: 'tops', ceiling: '120.00', decision: 'done' },
        { position: 6, category: 'footwear', decision: 'done' },
        { position: 7, field: 'brandSize', brand: 'LEVI’S', decision: 'done' },
        {
          position: 8,
          brand: 'Arket',
          size: 'Medium',
          note: 'Runs small',
          decision: 'unticked',
        },
      ],
    });
    // A double tap: nothing more, back on the proposal.
    const again = await form(o, `/housekeeping/${id}/confirm`, [
      ['lines', '3'],
    ]);
    expect(again.headers.location).toBe(`/housekeeping/${id}`);
    expect((await profileOf(o))?.budget).toBe('mid');

    expect(await lineFeedbackOf(o, id)).toMatchObject({
      status: 'confirmed',
      lines: [
        { field: 'styles', outcome: 'done' },
        { field: 'avoidedMaterials', outcome: 'done' },
        { field: 'avoidedMaterials', outcome: 'done' },
        { field: 'budget', outcome: 'unticked' },
        { field: 'warmthTendency', outcome: 'done' },
        { field: 'categoryBudget', outcome: 'done' },
        { field: 'categoryBudget', outcome: 'done' },
        { field: 'brandSize', outcome: 'done' },
        { field: 'brandSize', outcome: 'unticked' },
      ],
    });
  });

  it('leaves out a line that changes nothing and names it back; refuses a proposal of nothing else', async () => {
    const o = await owner('hk-profile-noop@example.com');
    await saveProfile(o, { budget: 'mid', avoidedMaterials: ['leather'] });
    await addBrand(o, { brand: 'Cos', size: 'M' });
    const { id, alreadySet } = await profiled(o, {
      avoidedMaterials: { add: ['leather'], remove: ['wool'] },
      budget: 'mid',
      brandSizes: [{ brand: 'cos', size: 'medium' }],
      warmthTendency: 'runs-cold',
    });
    expect(alreadySet).toEqual([
      { field: 'avoidedMaterials', op: 'add', value: 'leather' },
      { field: 'avoidedMaterials', op: 'remove', value: 'wool' },
      { field: 'budget', value: 'mid' },
      { field: 'brandSize', brand: 'cos', size: 'Medium', note: null },
    ]);
    expect((await api(o, 'GET', `/${id}`)).json()).toMatchObject({
      lines: [{ position: 0, field: 'warmthTendency', value: 'runs-cold' }],
    });
    const nothing = await proposeProfile(o, {
      budget: 'mid',
      avoidedMaterials: { add: ['leather'] },
    });
    expect(nothing.isError).toBe(true);
    expect(errorOf(nothing)).toBe(
      "The owner's profile says all of this already: nothing to propose",
    );
  });

  it('refuses `other`, a ceiling of 0, a key twice, too many lines, a key waiting in a pending proposal, and more than the cap; a read-only token never sees the tool', async () => {
    const o = await owner('hk-profile-refused@example.com');
    const refused = async (changes: object) => {
      const answer = await proposeProfile(o, changes);
      expect(answer.isError, JSON.stringify(answer.value)).toBe(true);
      return errorOf(answer);
    };
    // The tool's schema: `other` is no avoidable material nor budgeted
    // category, and a ceiling is above 0.
    await refused({ avoidedMaterials: { add: ['other'] } });
    await refused({ categoryBudgets: [{ category: 'other', ceiling: 10 }] });
    await refused({ categoryBudgets: [{ category: 'tops', ceiling: 0 }] });
    expect(
      await refused({ styles: { add: ['minimal'], remove: ['minimal'] } }),
    ).toBe('A change is named twice');
    expect(
      await refused({
        brandSizes: [
          { brand: 'Uniqlo', size: 'M' },
          { brand: ' UNIQLO ', size: 'L' },
        ],
      }),
    ).toBe('A change is named twice');
    expect(await refused({})).toBe('Propose 1 to 12 changes');
    expect(
      await refused({
        palette: {
          add: ['red', 'pink', 'orange', 'yellow', 'green', 'blue', 'purple'],
          remove: ['black', 'white', 'grey', 'beige', 'brown'],
        },
        budget: 'mid',
      }),
    ).toBe('Propose 1 to 12 changes');
    expect(await refused({ brandSizes: [{ brand: 'Nosize' }] })).toBe(
      'Add the size you wear there, a note, or both.',
    );

    await profiled(o, { avoidedMaterials: { add: ['leather'] } });
    expect(
      await refused({ avoidedMaterials: { add: ['wool', 'leather'] } }),
    ).toBe('“Avoid Leather” is already in a proposal waiting for the owner');
    // Another value of the set is its own key.
    await profiled(o, { avoidedMaterials: { add: ['wool'] } });
    for (const style of ['minimal', 'classic', 'workwear']) {
      await profiled(o, { styles: { add: [style] } });
    }
    expect(await refused({ budget: 'mid' })).toBe(
      `${PENDING_PROPOSALS_MAX} proposals are waiting for the owner: wait for their decisions`,
    );

    const readOnly = await createAccessToken(t, {
      cookie: o.cookie,
      name: 'Read only profile',
      scope: { readOnly: true, ownWardrobeOnly: false },
    });
    const hidden = await callTool(t, readOnly, 'propose_housekeeping', {
      action: 'profile',
      reason: 'Hidden',
      changes: { budget: 'luxury' },
    });
    expect(errorOf(hidden)).toContain('propose_housekeeping not found');
  });

  it('blocks a key the owner said no to (dismissed, or unticked) for the block’s days, never one written or so already; another value is free', async () => {
    const o = await owner('hk-profile-block@example.com');
    const dismissed = await profiled(o, {
      avoidedMaterials: { add: ['leather'] },
      brandSizes: [{ brand: 'Levi’s', size: '32' }],
    });
    const dismiss = await form(o, `/housekeeping/${dismissed.id}/dismiss`, [
      ['reason', 'I wear leather'],
    ]);
    expect(dismiss.headers.location).toBe('/?dismissed=1');
    expect(
      errorOf(
        await proposeProfile(o, { avoidedMaterials: { add: ['leather'] } }),
      ),
    ).toBe(
      `The owner said no to “Avoid Leather” in the last ${REPROPOSE_BLOCK_DAYS} days: do not propose it again yet`,
    );
    expect(
      errorOf(
        await proposeProfile(o, {
          brandSizes: [{ brand: 'LEVI’S', size: '33' }],
        }),
      ),
    ).toContain('in the last');
    expect((await lineFeedbackOf(o, dismissed.id))?.lines).toEqual([
      expect.objectContaining({ value: 'leather', outcome: 'dismissed' }),
      expect.objectContaining({ brand: 'Levi’s', outcome: 'dismissed' }),
    ]);

    // Another value of the set is free. Lines: wool, the budget, the
    // tendency; the budget left unticked.
    const confirmed = await profiled(o, {
      avoidedMaterials: { add: ['wool'] },
      warmthTendency: 'runs-hot',
      budget: 'premium',
    });
    await api(o, 'POST', `/${confirmed.id}/confirm`, { lines: [0, 2] });
    // Unticked blocks; done does not (the tendency proposed back is so
    // already, but no block refuses it first).
    expect(errorOf(await proposeProfile(o, { budget: 'luxury' }))).toContain(
      'in the last',
    );
    expect(
      errorOf(await proposeProfile(o, { warmthTendency: 'runs-hot' })),
    ).toBe("The owner's profile says all of this already: nothing to propose");
    await profiled(o, { warmthTendency: 'runs-cold' });

    await decidedAgo(dismissed.id, REPROPOSE_BLOCK_DAYS + 1);
    await decidedAgo(confirmed.id, REPROPOSE_BLOCK_DAYS + 1);
    await profiled(o, {
      avoidedMaterials: { add: ['leather'] },
      budget: 'luxury',
    });
  });

  it('adds back a brand the owner deleted meanwhile; an expired proposal is refused and frees its keys; nothing ticked draws the page again', async () => {
    const o = await owner('hk-profile-edges@example.com');
    const brand = await addBrand(o, { brand: 'Arket', size: 'S' });
    const { id } = await profiled(o, {
      brandSizes: [{ brand: 'arket', size: 'M' }],
      notes: '  Hates itchy wool  ',
    });
    expect(
      (
        await t.api(o.device, {
          method: 'DELETE',
          url: `/api/v1/sizes/brands/${brand}`,
        })
      ).statusCode,
    ).toBe(204);
    const shown = unescapeHtml((await page(o, `/housekeeping/${id}`)).body);
    expect(shown).toContain('Now: none');
    expect(shown).toContain('Hates itchy wool');

    const none = await form(o, `/housekeeping/${id}/confirm`, []);
    expect(none.statusCode).toBe(400);
    const redrawn = unescapeHtml(none.body);
    expect(redrawn).toContain(
      'Tick at least one change, or dismiss the proposal',
    );
    expect(redrawn).toContain('name="lines"');
    expect(redrawn).not.toMatch(/name="lines"[^>]*checked/);
    // A garment ticks no line: the same page again, and the API's 400.
    const garmentsOnly = await form(o, `/housekeeping/${id}/confirm`, [
      ['garmentIds', '1'],
    ]);
    expect(garmentsOnly.statusCode).toBe(400);
    expect(unescapeHtml(garmentsOnly.body)).toContain(
      'Tick at least one change, or dismiss the proposal',
    );
    expect(
      (await api(o, 'POST', `/${id}/confirm`, { garmentIds: [1] })).statusCode,
    ).toBe(400);

    const confirmed = await api(o, 'POST', `/${id}/confirm`, { lines: [0, 1] });
    expect(confirmed.json()).toEqual({
      id,
      status: 'confirmed',
      changed: true,
      applied: 2,
    });
    expect(await brandsOf(o)).toEqual([
      expect.objectContaining({ brand: 'arket', size: 'Medium', note: null }),
    ]);
    expect((await profileOf(o))?.notes).toBe('Hates itchy wool');

    const late = await profiled(o, { warmthTendency: 'runs-cold' });
    await age(late.id, PROPOSAL_EXPIRY_DAYS);
    const expired = await api(o, 'POST', `/${late.id}/confirm`, { lines: [0] });
    expect(expired.statusCode).toBe(409);
    expect((await profileOf(o))?.warmthTendency).toBeNull();
    // Not pending any more, nor declined: proposable again.
    await profiled(o, { warmthTendency: 'runs-cold' });
  });

  it('marks a line the owner set meanwhile already so, writing nothing for it', async () => {
    const o = await owner('hk-profile-already@example.com');
    const { id } = await profiled(o, {
      budget: 'luxury',
      palette: { add: ['green'] },
    });
    await saveProfile(o, { budget: 'luxury', palette: ['black'] });
    const confirmed = await api(o, 'POST', `/${id}/confirm`, { lines: [0, 1] });
    expect(confirmed.json()).toMatchObject({ applied: 1 });
    expect(await profileOf(o)).toMatchObject({
      budget: 'luxury',
      palette: ['green', 'black'],
    });
    expect((await api(o, 'GET', `/${id}`)).json()).toMatchObject({
      lines: [{ decision: 'done' }, { decision: 'already_set' }],
    });
  });

  // The line's checks and the writers' columns take the same values
  // (STYLE_NOTES_MAX, the ceiling's bounds, every category and avoidable
  // material): each extreme proposed is stored, then confirmed through the
  // profile's own writer.
  it('stores and confirms the extremes the profile itself takes', async () => {
    const o = await owner('hk-profile-extremes@example.com');
    const [first, ...rest] = AVOIDABLE_MATERIALS;
    const notes = 'n'.repeat(STYLE_NOTES_MAX);
    const a = await profiled(o, {
      avoidedMaterials: { add: rest.slice(0, PROFILE_PROPOSAL_MAX - 1) },
      notes,
    });
    await api(o, 'POST', `/${a.id}/confirm`, {
      lines: [...Array(PROFILE_PROPOSAL_MAX).keys()],
    });
    const b = await profiled(o, {
      avoidedMaterials: {
        add: [first, ...rest.slice(PROFILE_PROPOSAL_MAX - 1)],
      },
      categoryBudgets: BUDGETED_CATEGORIES.map((category) => ({
        category,
        ceiling: 99_999_999,
      })),
    });
    expect(
      (
        await api(o, 'POST', `/${b.id}/confirm`, {
          lines: [...Array(PROFILE_PROPOSAL_MAX).keys()],
        })
      ).json(),
    ).toMatchObject({
      applied:
        AVOIDABLE_MATERIALS.length -
        (PROFILE_PROPOSAL_MAX - 1) +
        BUDGETED_CATEGORIES.length,
    });
    const saved = await profileOf(o);
    expect(saved?.notes).toBe(notes);
    expect(saved?.avoidedMaterials).toEqual([...AVOIDABLE_MATERIALS]);
    expect(saved?.categoryBudgets).toEqual(
      Object.fromEntries(
        BUDGETED_CATEGORIES.map((category) => [category, '99999999.00']),
      ),
    );
  });
});
