import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { agentRequest, capsule, capsuleGarment } from '../../src/db/schema';
import { selectScalars } from '../../src/db/select-scalars';
import { lockOwner, ownerTransaction } from '../../src/web/auth/queries';
import { TO_BUY_SHOWN } from '../../src/web/capsules/capsule-page';
import { changeMembership } from '../../src/web/capsules/queries';
import { ideaPoolSql } from '../../src/web/gallery/queries';
import { decide } from '../../src/web/wishlist/decisions';
import { purchaseIn } from '../../src/web/wishlist/purchase';
import { deviceToken } from './api';
import { createGarment, createWishlistItem, garmentRow } from './garments';
import {
  asFixture,
  createTestApp,
  TEST_PASSWORD,
  type TestApp,
  unescapeHtml,
} from './harness';
import { backendPid, interleave, waitForBlockedOn } from './interleave';
import {
  callTool,
  createAccessToken,
  mcpRequest,
  startSession,
  tool,
} from './mcp';

/**
 * Capsules hold pieces to buy (#1454, plan check on #1457): a wishlist item
 * the owner still wants may be a member, shown apart as to buy and never as
 * owned; a decision that turns it down takes it out of every capsule in
 * the decision's statement; "Bought it" keeps it; set_capsule_membership
 * creates a capsule by name. The closet-only readers are pinned here.
 */

interface ToBuy {
  id: number;
  name?: string;
  listedPrice?: string;
  currency?: string;
}
interface CapsuleAnswer {
  garments: { id: number }[];
  toBuy: ToBuy[];
  toSpend?: {
    totals: { currency: string; amount: string }[];
    unpriced: number;
  };
  agent?: string | null;
}

describe('capsules: pieces to buy', () => {
  let t: TestApp;
  let token: string;
  let session: number;
  let tee: number;
  let jeans: number;
  let links = 0;
  /** One device for the later groups: sign-ins are rate limited. */
  let device: string;

  const get = (url: string, cookie?: string) =>
    t.inject({ method: 'GET', url, headers: cookie ? { cookie } : {} });
  const post = (url: string, payload: object = {}, cookie?: string) =>
    t.inject({
      method: 'POST',
      url,
      payload,
      headers: cookie ? { cookie } : {},
    });

  const need = async (name: string, sessionId = session) =>
    (
      await tool<{ id: number }>(t, token, 'create_option_group', {
        sessionId,
        name,
      })
    ).id;

  /** One of the agent's options for `groupId`, priced. */
  const option = async (
    groupId: number,
    name: string,
    extra: Record<string, unknown> = {},
    sessionId = session,
  ) =>
    (
      await tool<{ garment: { id: number } }>(t, token, 'create_garment', {
        destination: 'suggestion',
        groupId,
        sessionId,
        name,
        category: 'tops',
        listedPrice: 40,
        sourceUrl: `https://shop.example/p/${++links}`,
        ...extra,
      })
    ).garment.id;

  const setMembers = (args: Record<string, unknown>, as = token) =>
    tool<{
      capsuleId: number;
      created: boolean;
      added: number;
      removed: number;
    }>(t, as, 'set_capsule_membership', args);

  const members = async (capsuleId: number) =>
    (
      await t.db
        .select({ id: capsuleGarment.garmentId })
        .from(capsuleGarment)
        .where(eq(capsuleGarment.capsuleId, capsuleId))
        .orderBy(capsuleGarment.garmentId)
    ).map((row) => row.id);

  const readCapsule = (id: number, as = token, ownerId?: number) =>
    tool<CapsuleAnswer>(t, as, 'get_capsule', { id, ownerId });

  const share = async (permission: 'VIEW' | 'MANAGE', cookie: string) => {
    const invite = await t.inject({
      method: 'POST',
      url: '/wardrobe-share/create-invite-link',
      payload: { permission, currentPassword: TEST_PASSWORD },
      headers: { 'hx-request': 'true' },
    });
    const invited = /\/wardrobe-share\/invite\/([0-9a-f-]{36})/.exec(
      invite.body,
    )![1];
    await post(`/wardrobe-share/invite/${invited}/accept`, {}, cookie);
  };

  beforeAll(async () => {
    t = await createTestApp();
    token = await createAccessToken(t, { name: 'Stylist' });
    session = await startSession(t, token, 'Capsule plan');
    tee = await createGarment(t, { name: 'Owned tee', category: 'tops' });
    jeans = await createGarment(t, {
      name: 'Owned jeans',
      category: 'bottoms',
    });
  });

  afterAll(() => t?.cleanup());

  describe('set_capsule_membership by name', () => {
    it('creates a capsule made by the agent, then reuses it in any case', async () => {
      const item = await option(await need('A linen shirt'), 'Linen shirt');
      const made = await setMembers({
        capsuleName: '  Summer   office ',
        add: [tee, item],
      });
      expect(made).toMatchObject({ created: true, added: 2, removed: 0 });
      const [row] = await t.db
        .select()
        .from(capsule)
        .where(eq(capsule.id, made.capsuleId));
      // Trimmed at the ends only: inner spaces are kept as given.
      expect(row.name).toBe('Summer   office');
      expect(row.addedByTokenId).not.toBeNull();
      expect((await readCapsule(made.capsuleId)).agent).toBe('Stylist');

      const again = await setMembers({
        capsuleName: 'SUMMER   OFFICE',
        add: [jeans],
      });
      expect(again).toMatchObject({
        capsuleId: made.capsuleId,
        created: false,
        added: 1,
      });
      expect(await t.db.$count(capsule, eq(capsule.ownerId, t.owner.id))).toBe(
        1,
      );
    });

    it('refuses an id and a name together, a blank or long name, and a read-only token', async () => {
      const [{ id }] = await t.db
        .select({ id: capsule.id })
        .from(capsule)
        .where(eq(capsule.ownerId, t.owner.id));
      for (const args of [
        { id, capsuleName: 'Office' },
        {},
        { capsuleName: '   ' },
        { capsuleName: 'x'.repeat(81) },
      ]) {
        const answer = await callTool(t, token, 'set_capsule_membership', {
          ...args,
          add: [tee],
        });
        expect(answer.isError, JSON.stringify(args)).toBe(true);
      }
      const readOnly = await createAccessToken(t, {
        name: 'Reader',
        scope: { readOnly: true, ownWardrobeOnly: false },
      });
      const res = await mcpRequest(t, readOnly, 'tools/call', {
        name: 'set_capsule_membership',
        arguments: { capsuleName: 'Read only', add: [tee] },
      });
      expect(res.json()).toMatchObject({
        result: {
          content: [
            {
              text: 'MCP error -32602: Tool set_capsule_membership not found',
            },
          ],
          isError: true,
        },
      });
      expect(
        await t.db.$count(
          capsule,
          and(eq(capsule.ownerId, t.owner.id), eq(capsule.name, 'Read only')),
        ),
      ).toBe(0);
    });

    it('makes one capsule of two creates at once, "Office" and "office", both answered its id', async () => {
      // A holder of the owner lock queues both calls behind it.
      let release!: () => void;
      const released = new Promise<void>((resolve) => (release = resolve));
      let held!: () => void;
      const holding = new Promise<void>((resolve) => (held = resolve));
      let holder!: number;
      const hold = t.db.transaction(async (tx) => {
        await lockOwner(tx, t.owner.id);
        holder = await backendPid(tx);
        held();
        await released;
      });
      await holding;
      const both = Promise.all([
        setMembers({ capsuleName: 'Office', add: [tee] }),
        setMembers({ capsuleName: 'office', add: [jeans] }),
      ]);
      await waitForBlockedOn(t.db, holder, 2);
      release();
      await hold;
      const [a, b] = await both;
      expect(a.capsuleId).toBe(b.capsuleId);
      expect([a.created, b.created].sort()).toEqual([false, true]);
      expect(await members(a.capsuleId)).toEqual(
        [tee, jeans].sort((x, y) => x - y),
      );
    });
  });

  describe('a turned-down piece leaves every capsule, in its decision', () => {
    /** A need with one option in two capsules; the option's id. */
    async function planned(
      name: string,
      capsules: string[],
      sessionId = session,
    ): Promise<{ needId: number; item: number; capsuleIds: number[] }> {
      const needId = await need(name, sessionId);
      const item = await option(needId, name, {}, sessionId);
      const capsuleIds: number[] = [];
      for (const capsuleName of capsules) {
        capsuleIds.push(
          (await setMembers({ capsuleName, add: [item, tee] })).capsuleId,
        );
      }
      for (const id of capsuleIds) expect(await members(id)).toContain(item);
      return { needId, item, capsuleIds };
    }
    const outOfAll = async (item: number, capsuleIds: number[]) => {
      for (const id of capsuleIds) {
        expect(await members(id)).not.toContain(item);
        expect(await members(id)).toContain(tee);
      }
    };

    it('Not for me on the option (dismiss-pick)', async () => {
      const { item, capsuleIds } = await planned('A knit polo', [
        'Knit A',
        'Knit B',
      ]);
      expect(
        (await post(`/wardrobe/${item}/dismiss`, { reason: 'colour' }))
          .statusCode,
      ).toBe(303);
      await outOfAll(item, capsuleIds);
    });

    it('Not this need right now (dismiss-group), and its Undo leaves it out', async () => {
      const { needId, item, capsuleIds } = await planned('A rain hat', [
        'Rain',
      ]);
      expect(
        (
          await post(`/wardrobe/wishlist/needs/${needId}/dismiss`, {
            reason: 'not_now',
          })
        ).statusCode,
      ).toBe(303);
      await outOfAll(item, capsuleIds);
      expect(
        (await post(`/wardrobe/wishlist/needs/${needId}/undo`)).statusCode,
      ).toBe(303);
      expect((await garmentRow(t, item))?.dismissedAt).toBeNull();
      await outOfAll(item, capsuleIds);
    });

    it('a session set aside, its Undo leaving it out, and the feed dropping it', async () => {
      const own = await startSession(t, token, 'Set aside session');
      const { item, capsuleIds } = await planned('A trench', ['Trench'], own);
      const device = await deviceToken(t);
      expect(
        (await post(`/wardrobe/wishlist/sessions/${own}/set-aside`)).statusCode,
      ).toBe(303);
      await outOfAll(item, capsuleIds);
      const synced = await feedCapsule(device.token, capsuleIds[0]);
      expect(synced?.garmentIds).toEqual([tee]);
      expect(
        (await post(`/wardrobe/wishlist/sessions/${own}/undo`)).statusCode,
      ).toBe(303);
      await outOfAll(item, capsuleIds);
    });

    it('withdraw_session and withdraw_suggestion (a need)', async () => {
      const own = await startSession(t, token, 'Withdrawn session');
      const first = await planned('A gilet', ['Gilet'], own);
      await tool(t, token, 'withdraw_session', { sessionId: own });
      await outOfAll(first.item, first.capsuleIds);

      const second = await planned('A bucket hat', ['Hats']);
      await tool(t, token, 'withdraw_suggestion', { needId: second.needId });
      await outOfAll(second.item, second.capsuleIds);
    });

    it('a piece set aside is never added again, and a hidden member can still leave', async () => {
      const { item, capsuleIds } = await planned('A cardigan', ['Cardigans']);
      await post(`/wardrobe/${item}/dismiss`, { reason: 'style' });
      const [capsuleId] = capsuleIds;
      expect(await setMembers({ id: capsuleId, add: [item] })).toMatchObject({
        added: 0,
      });
      // A remove takes any of the wardrobe's garments: a set-aside piece's
      // membership (a fixture, which no writer leaves) still goes.
      await asFixture(t.db, (tx) =>
        tx.insert(capsuleGarment).values({ capsuleId, garmentId: item }),
      );
      expect(await setMembers({ id: capsuleId, remove: [item] })).toMatchObject(
        {
          removed: 1,
        },
      );
    });

    it('never pairs a piece whose need was dismissed while the add waited, nor brings it back with Undo', async () => {
      const needId = await need('A belt bag');
      const item = await option(needId, 'Belt bag');
      const { capsuleId } = await setMembers({
        capsuleName: 'Belt',
        add: [tee],
      });
      const [, added] = await interleave(
        t.db,
        async (tx) => {
          const outcome = await decide(tx, t.owner.id, {
            kind: 'dismiss-group',
            groupId: needId,
            reason: 'not_now',
            note: null,
          });
          expect(outcome.ok).toBe(true);
        },
        () =>
          changeMembership(t.db, t.owner.id, {
            add: { capsuleIds: [capsuleId], garmentIds: [item] },
          }),
      );
      // The add waited on the owner lock while the need was dismissed; its
      // insert judges the piece after the wait, as a piece set aside: skipped.
      expect(added).toMatchObject({ added: 0 });
      expect(await members(capsuleId)).not.toContain(item);
      expect(
        (await post(`/wardrobe/wishlist/needs/${needId}/undo`)).statusCode,
      ).toBe(303);
      expect(await members(capsuleId)).not.toContain(item);
      expect((await readCapsule(capsuleId)).toBuy).toEqual([]);
    });
  });

  it('keeps a bought piece in its capsule, the options it beat out leaving (end to end)', async () => {
    const needId = await need('A navy blazer');
    const chosen = await option(needId, 'Navy blazer', { listedPrice: 180 });
    const beaten = await option(needId, 'Navy blazer, wool', {
      listedPrice: 220,
    });
    const { capsuleId } = await setMembers({
      capsuleName: 'Office plan',
      add: [tee, chosen, beaten],
    });
    expect(
      (await readCapsule(capsuleId)).toBuy.map((m) => m.id).sort(),
    ).toEqual([chosen, beaten].sort((a, b) => a - b));

    const bought = await post(`/wardrobe/${chosen}/bought`, {
      acquiredOn: t.today(),
      pricePaid: '175',
    });
    expect(bought.statusCode).toBe(303);
    expect((await garmentRow(t, chosen))?.status).toBe('closet');
    expect((await garmentRow(t, beaten))?.dismissedReason).toBe(
      'chose_another',
    );

    expect(await members(capsuleId)).toEqual(
      [tee, chosen].sort((a, b) => a - b),
    );
    const read = await readCapsule(capsuleId);
    expect(read.garments.map((g) => g.id)).toContain(chosen);
    expect(read.toBuy).toEqual([]);
    const wardrobe = await tool<{ garments: { id: number }[] }>(
      t,
      token,
      'get_wardrobe',
    );
    expect(wardrobe.garments.map((g) => g.id)).toContain(chosen);
  });

  describe('a purchase joins the capsule its styling session builds (#1386)', () => {
    let building: number;
    let capsuleId: number;

    beforeAll(async () => {
      capsuleId = (await setMembers({ capsuleName: 'Being built' })).capsuleId;
      building = (
        await tool<{ id: number }>(t, token, 'start_session', {
          title: 'Build a capsule',
          capsuleId,
        })
      ).id;
      device = (await deviceToken(t)).token;
    });

    /** A need of the building session with one option. */
    async function planned(name: string, sessionId = building) {
      const needId = await need(name, sessionId);
      const item = await option(needId, name, {}, sessionId);
      return { needId, item };
    }

    /** "Bought it" through the API, whose answer names what joined. */
    const buy = async (item: number) => {
      const res = await t.api(device, {
        method: 'POST',
        url: `/api/v1/garments/${item}/purchases`,
        payload: {},
      });
      expect(res.statusCode, res.body).toBe(200);
      return res.json<{ capsuleJoined?: { id: number; name: string } }>();
    };
    const joined = () => ({
      capsuleJoined: { id: capsuleId, name: 'Being built' },
    });
    /** How many of the capsule's memberships are this garment's. */
    const held = async (item: number, id = capsuleId) =>
      (await members(id)).filter((member) => member === item).length;
    const capsulesOf = async (item: number) =>
      (
        await t.db
          .select({ id: capsuleGarment.capsuleId })
          .from(capsuleGarment)
          .where(eq(capsuleGarment.garmentId, item))
      ).map((row) => row.id);

    it('a bought option joins, not a chosen one, and the feed resends the capsule', async () => {
      const { item } = await planned('An oxford shirt');
      expect((await post(`/wardrobe/${item}/choose`)).statusCode).toBe(303);
      expect(await held(item)).toBe(0);

      expect(await buy(item)).toEqual(joined());
      expect(await held(item)).toBe(1);
      expect((await feedCapsule(device, capsuleId))?.garmentIds).toContain(
        item,
      );
    });

    it('a piece to buy already there stays once, nothing said to have joined', async () => {
      const { item } = await planned('A merino crew');
      await setMembers({ id: capsuleId, add: [item] });
      expect(await buy(item)).toEqual({});
      expect(await held(item)).toBe(1);
    });

    it('a bought option takes its looked-for piece’s place, once', async () => {
      const made = await post('/wardrobe', {
        name: 'Rain shell, any',
        category: 'outerwear',
        to: 'wishlist',
        wishlist: '1',
        looking: '1',
        lookingFor: 'true',
      });
      const piece = Number(
        /^\/wardrobe\/(\d+)/.exec(String(made.headers.location))![1],
      );
      await setMembers({ id: capsuleId, add: [piece] });
      const needId = (
        await tool<{ id: number }>(t, token, 'create_option_group', {
          sessionId: building,
          lookingForId: piece,
        })
      ).id;
      const item = await option(needId, 'Rain shell', {}, building);

      expect(await buy(item)).toEqual({});
      expect(await held(item)).toBe(1);
      expect(await held(piece)).toBe(0);
    });

    it('a different one bought for the need joins', async () => {
      const { needId } = await planned('A chore jacket');
      const res = await post('/wardrobe', {
        name: 'Another jacket',
        category: 'outerwear',
        forNeed: String(needId),
      });
      expect(res.statusCode, res.body).toBe(302);
      const item = Number(
        /\/wardrobe\/(\d+)/.exec(String(res.headers.location))![1],
      );
      expect(await held(item)).toBe(1);
    });

    it('Returned keeps it, Restore adds nothing back, and a need reopened in a done session still joins', async () => {
      const sessionId = (
        await tool<{ id: number }>(t, token, 'start_session', {
          title: 'Build, then done',
          capsuleId,
        })
      ).id;
      const { needId, item } = await planned('A loafer', sessionId);
      const second = await option(needId, 'A loafer, suede', {}, sessionId);
      await buy(item);
      expect(
        (await post(`/wardrobe/wishlist/sessions/${sessionId}/done`))
          .statusCode,
      ).toBe(303);

      expect((await post(`/wardrobe/${item}/returned`)).statusCode).toBe(200);
      expect(await held(item)).toBe(1);
      expect(
        (await readCapsule(capsuleId)).garments.map((g) => g.id),
      ).not.toContain(item);
      // Restore is the `kept` decision: it must not add a removed one back.
      await setMembers({ id: capsuleId, remove: [item] });
      expect((await post(`/wardrobe/${item}/restore`)).statusCode).toBe(200);
      expect(await held(item)).toBe(0);
      expect((await post(`/wardrobe/${item}/returned`)).statusCode).toBe(200);

      // Returned set the sibling free to be bought for the reopened need.
      expect((await post(`/wardrobe/${second}/undo`)).statusCode).toBe(303);
      expect(await buy(second)).toEqual(joined());
    });

    it('joins nothing for a session without a capsule, a deleted capsule or an item without a need', async () => {
      const plain = await planned('A beanie', session);
      expect(await buy(plain.item)).toEqual({});
      expect(await capsulesOf(plain.item)).toEqual([]);

      const own = await createWishlistItem(t, {
        name: 'My own find',
        category: 'tops',
      });
      expect(await buy(own)).toEqual({});
      expect(await capsulesOf(own)).toEqual([]);

      const gone = (await setMembers({ capsuleName: 'Short lived' })).capsuleId;
      const sessionId = (
        await tool<{ id: number }>(t, token, 'start_session', {
          title: 'Capsule deleted',
          capsuleId: gone,
        })
      ).id;
      const { item } = await planned('A linen scarf', sessionId);
      expect(
        (
          await t.inject({
            method: 'DELETE',
            url: `/capsules/${gone}`,
            headers: { 'hx-request': 'true' },
          })
        ).statusCode,
      ).toBe(200);
      expect(await buy(item)).toEqual({});
      expect(await capsulesOf(item)).toEqual([]);
    });

    it('a purchase rolled back leaves no membership', async () => {
      const { item } = await planned('A field watch');
      await expect(
        ownerTransaction(t.db, t.owner.id, 'spec', async (tx) => {
          const bought = await purchaseIn(tx, t.owner.id, item, {
            acquiredOn: null,
            pricePaid: null,
            paidCurrency: null,
            archiveReplaced: false,
          });
          expect(bought).toMatchObject({
            ok: true,
            settled: joined(),
          });
          throw new Error('undone');
        }),
      ).rejects.toThrow('undone');
      expect(await held(item)).toBe(0);
    });
  });

  describe('readers', () => {
    let capsuleId: number;
    let item: number;

    beforeAll(async () => {
      item = await option(await need('A striped tee'), 'Striped tee', {
        listedPrice: 30,
      });
      ({ capsuleId } = await setMembers({
        capsuleName: 'Weekend',
        add: [tee, jeans, item],
      }));
    });

    it('the closet-only reads never count a piece to buy as owned', async () => {
      const wardrobe = await tool<{ garments: { id: number }[] }>(
        t,
        token,
        'get_wardrobe',
      );
      expect(wardrobe.garments.map((g) => g.id)).not.toContain(item);

      const coverage = await tool<{
        targets: { status: string; fulfilledBy: { id: number }[] }[];
      }>(t, token, 'get_closet_coverage', {
        targets: [{ category: 'tops', quantity: 30 }],
      });
      expect(coverage.targets[0].fulfilledBy.map((g) => g.id)).not.toContain(
        item,
      );

      const { pool } = await selectScalars(t.db, {
        pool: ideaPoolSql(t.owner.id, { today: t.today(), capsuleId }),
      });
      expect(pool.map((g) => g.id).sort()).toEqual(
        [tee, jeans].sort((a, b) => a - b),
      );

      const search = await tool<{ garments: { id: number }[] }>(
        t,
        token,
        'search_garments',
        { capsuleId },
      );
      expect(search.garments.map((g) => g.id)).not.toContain(item);

      const list = await tool<{ capsules: { id: number; count: number }[] }>(
        t,
        token,
        'list_capsules',
      );
      expect(list.capsules.find((c) => c.id === capsuleId)?.count).toBe(2);

      const device = await deviceToken(t);
      const garments = await t.api(device.token, {
        method: 'GET',
        url: `/api/v1/garments?capsuleId=${capsuleId}`,
      });
      expect(
        garments.json<{ data: { id: number }[] }>().data.map((g) => g.id),
      ).not.toContain(item);
    });

    it('the capsule page, get_capsule and the API show it as to buy', async () => {
      const page = await get(`/capsules/${capsuleId}`);
      expect(page.statusCode).toBe(200);
      const html = unescapeHtml(page.body);
      expect(html).toContain('To buy (1)');
      expect(html).toContain(`data-to-buy="${item}"`);
      expect(html).toContain('Still to spend: $30.00');
      expect(html).toContain('2 garments');

      expect(await readCapsule(capsuleId)).toMatchObject({
        toBuy: [
          {
            id: item,
            name: 'Striped tee',
            listedPrice: '30.00',
            currency: 'USD',
          },
        ],
        toSpend: {
          totals: [{ currency: 'USD', amount: '30.00' }],
          unpriced: 0,
        },
      });

      const device = await deviceToken(t);
      const api = await t.api(device.token, {
        method: 'GET',
        url: `/api/v1/capsules/${capsuleId}`,
      });
      expect(api.statusCode, api.body).toBe(200);
      expect(api.json()).toMatchObject({
        toBuy: [{ id: item, listedPrice: '30.00' }],
        toSpend: { totals: [{ currency: 'USD', amount: '30.00' }] },
      });

      // A piece to buy stays on the Wishlist tab (an own item there, by
      // name; an option under its need), and its page offers the row.
      const own = await createWishlistItem(t, { name: 'Weekend sandals' });
      await setMembers({ id: capsuleId, add: [own] });
      expect((await get('/wardrobe/wishlist')).body).toContain(
        'Weekend sandals',
      );
      await setMembers({ id: capsuleId, remove: [own] });
      expect((await get(`/wardrobe/${item}`)).body).toContain(
        'id="garment-capsules"',
      );
    });

    it('sums per currency, never across, and counts a piece without a price apart', async () => {
      const eur = await tool<{ garment: { id: number } }>(
        t,
        token,
        'create_garment',
        {
          destination: 'wishlist',
          name: 'Euro scarf',
          category: 'accessories',
          listedPrice: 25,
          currency: 'EUR',
        },
      );
      const unpriced = await createWishlistItem(t, { name: 'Unpriced cap' });
      const { capsuleId: mixed } = await setMembers({
        capsuleName: 'Mixed',
        add: [item, eur.garment.id, unpriced],
      });
      expect((await readCapsule(mixed)).toSpend).toEqual({
        totals: [
          { currency: 'USD', amount: '30.00' },
          { currency: 'EUR', amount: '25.00' },
        ],
        unpriced: 1,
      });
      const html = unescapeHtml((await get(`/capsules/${mixed}`)).body);
      expect(html).toContain(
        'Still to spend: $30.00 · €25.00 · 1 without a price',
      );
    });

    it('counts a listed price once per copy, a quantity left out as one', async () => {
      const wish = {
        destination: 'wishlist',
        category: 'tops',
        listedPrice: 20,
      };
      const ids = await Promise.all(
        [
          { name: 'Three white tees', quantity: 3 },
          { name: 'One grey tee' },
        ].map(
          async (args) =>
            (
              await tool<{ garment: { id: number } }>(
                t,
                token,
                'create_garment',
                {
                  ...wish,
                  ...args,
                },
              )
            ).garment.id,
        ),
      );
      // The form's rule: no quantity is one copy, and zero is refused.
      expect(
        (
          await callTool(t, token, 'create_garment', {
            ...wish,
            name: 'No tee',
            quantity: 0,
          })
        ).isError,
      ).toBe(true);
      const { capsuleId: tees } = await setMembers({
        capsuleName: 'Tees',
        add: ids,
      });
      const spend = { totals: [{ currency: 'USD', amount: '80.00' }] };
      expect((await readCapsule(tees)).toSpend).toEqual({
        ...spend,
        unpriced: 0,
      });
      const device = await deviceToken(t);
      const api = await t.api(device.token, {
        method: 'GET',
        url: `/api/v1/capsules/${tees}`,
      });
      expect(api.json()).toMatchObject({ toSpend: spend });
      expect(unescapeHtml((await get(`/capsules/${tees}`)).body)).toContain(
        'Still to spend: $80.00',
      );
    });

    it(`draws ${TO_BUY_SHOWN} tiles, the total covering every piece`, async () => {
      const many: number[] = [];
      for (let i = 0; i < TO_BUY_SHOWN + 2; i++) {
        many.push(
          await createWishlistItem(t, {
            name: `Bulk ${i}`,
            listedPrice: '10',
          }),
        );
      }
      const { capsuleId: big } = await setMembers({
        capsuleName: 'Big',
        add: many,
      });
      const html = unescapeHtml((await get(`/capsules/${big}`)).body);
      expect(html.match(/data-to-buy="/g)).toHaveLength(TO_BUY_SHOWN);
      expect(html).toContain('Still to spend: $500.00');
      expect(html).toContain('2 more to buy not shown');
    });

    describe('shared', () => {
      let viewer: string;
      let manager: string;

      beforeAll(async () => {
        viewer = await t.register('viewer-tobuy@example.com');
        manager = await t.register('manager-tobuy@example.com');
        await share('VIEW', viewer);
        await share('MANAGE', manager);
      });

      it('a VIEW grantee sees the names, never a price or what is left to spend', async () => {
        const ownerId = t.owner.id;
        const html = unescapeHtml(
          (await get(`/capsules/${capsuleId}?ownerId=${ownerId}`, viewer)).body,
        );
        expect(html).toContain(`data-to-buy="${item}"`);
        expect(html).not.toContain('data-to-spend');
        expect(html).not.toContain('data-price');

        const viewerToken = await createAccessToken(t, { cookie: viewer });
        const read = await readCapsule(capsuleId, viewerToken, ownerId);
        expect(read.toBuy).toEqual([
          expect.objectContaining({ id: item, name: 'Striped tee' }),
        ]);
        expect(read.toBuy[0]).not.toHaveProperty('listedPrice');
        expect(read).not.toHaveProperty('toSpend');
      });

      it('a VIEW grantee follows the capsule and its session both ways, without the request; a stranger gets 404s', async () => {
        const ownerId = t.owner.id;
        const [request] = await asFixture(t.db, (tx) =>
          tx
            .insert(agentRequest)
            .values({ ownerId, body: 'An office capsule' })
            .returning({ id: agentRequest.id }),
        );
        const { id } = await tool<{ id: number }>(t, token, 'start_session', {
          title: 'Builds the capsule',
          capsuleId,
          requestId: request.id,
        });
        await need('A scarf', id);

        const capsulePage = await get(
          `/capsules/${capsuleId}?ownerId=${ownerId}`,
          viewer,
        );
        const sessionPath = `/wardrobe/wishlist/sessions/${id}?ownerId=${ownerId}`;
        expect(capsulePage.body).toContain(`href="${sessionPath}"`);
        expect(capsulePage.body).toContain('1 need open');
        const sessionPage = await get(sessionPath, viewer);
        expect(sessionPage.body).toContain(
          `href="/capsules/${capsuleId}?ownerId=${ownerId}"`,
        );
        expect(sessionPage.body).not.toContain('data-session-request');

        const stranger = await t.register('stranger-tobuy@example.com');
        for (const url of [
          `/capsules/${capsuleId}?ownerId=${ownerId}`,
          sessionPath,
        ]) {
          expect((await get(url, stranger)).statusCode, url).toBe(404);
        }
      });

      it('a MANAGE grantee adds a piece to buy; a VIEW grantee is refused', async () => {
        const ownerId = t.owner.id;
        const extra = await createWishlistItem(t, { name: 'Shared want' });
        const body = {
          capsuleIds: [String(capsuleId)],
          shown: [String(capsuleId)],
        };
        const refused = await post(
          `/wardrobe/${extra}/capsules?ownerId=${ownerId}`,
          body,
          viewer,
        );
        expect(refused.statusCode).toBe(403);
        expect(await members(capsuleId)).not.toContain(extra);
        const added = await post(
          `/wardrobe/${extra}/capsules?ownerId=${ownerId}`,
          body,
          manager,
        );
        expect(added.statusCode).toBe(200);
        expect(await members(capsuleId)).toContain(extra);
      });

      it('a MANAGE grantee reuses a capsule by name, and creates none', async () => {
        const ownerId = t.owner.id;
        const managerToken = await createAccessToken(t, { cookie: manager });
        const before = await t.db.$count(capsule, eq(capsule.ownerId, ownerId));
        const refused = await callTool(
          t,
          managerToken,
          'set_capsule_membership',
          {
            capsuleName: 'Not yet made',
            ownerId,
            add: [tee],
          },
        );
        expect(refused).toMatchObject({
          isError: true,
          value: { error: 'Forbidden' },
        });
        expect(await t.db.$count(capsule, eq(capsule.ownerId, ownerId))).toBe(
          before,
        );
        expect(
          await setMembers(
            { capsuleName: 'weekend', ownerId, add: [tee] },
            managerToken,
          ),
        ).toMatchObject({ capsuleId, created: false });
      });
    });
  });

  /** The capsule's latest row in the owner's changes feed. */
  async function feedCapsule(device: string, id: number) {
    let cursor: string | undefined;
    let found: { garmentIds: number[] } | undefined;
    for (;;) {
      const res = await t.api(device, {
        method: 'GET',
        url: `/api/v1/changes?limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
      });
      expect(res.statusCode, res.body).toBe(200);
      const page = res.json<{
        changes: {
          resource: string;
          data: { id: number; garmentIds: number[] };
        }[];
        cursor: string;
        more: boolean;
      }>();
      for (const change of page.changes) {
        if (change.resource === 'capsule' && change.data.id === id) {
          found = change.data;
        }
      }
      if (!page.more) return found;
      cursor = page.cursor;
    }
  }

  describe('a capsule being built (#1386)', () => {
    // Its own token: the MCP budget is per token.
    beforeAll(async () => {
      token = await createAccessToken(t, { name: 'Builder' });
    });

    interface Coverage {
      targets: {
        status: string;
        fulfilledBy: { id: number }[];
        toBuy?: { id: number }[];
      }[];
      overRepresented: { garments: { id: number }[] }[];
      uncoveredSituations: unknown[];
    }
    const coverage = (targets: object[], capsuleId?: number) =>
      tool<Coverage>(t, token, 'get_closet_coverage', { targets, capsuleId });

    it('judges targets, extras and situations on the capsule alone', async () => {
      // The closet dresses the day: tee, jeans and these shoes. A capsule
      // of the tee alone does not.
      const shoes = await createGarment(t, {
        name: 'Owned shoes',
        category: 'footwear',
      });
      const { capsuleId: empty } = await setMembers({ capsuleName: 'Empty' });
      const shoe = { category: 'footwear' };
      expect((await coverage([shoe])).uncoveredSituations).toEqual([]);
      const none = await coverage([shoe], empty);
      expect(none.targets).toMatchObject([
        { status: 'missing', fulfilledBy: [] },
      ]);
      expect(none.targets[0]).not.toHaveProperty('toBuy');
      expect(none.uncoveredSituations).toHaveLength(1);

      const boots = await option(await need('Boots'), 'Boots', {
        category: 'footwear',
      });
      const { capsuleId } = await setMembers({
        capsuleName: 'Half built',
        add: [tee, boots],
      });
      const half = await coverage([shoe, { category: 'tops' }], capsuleId);
      expect(half.targets).toMatchObject([
        { status: 'missing', fulfilledBy: [], toBuy: [{ id: boots }] },
        { status: 'owned', fulfilledBy: [{ id: tee }] },
      ]);
      expect(half.uncoveredSituations).toHaveLength(1);

      await setMembers({ id: capsuleId, add: [jeans, shoes] });
      const whole = await coverage([shoe], capsuleId);
      expect(whole.targets).toMatchObject([{ status: 'owned' }]);
      expect(whole.uncoveredSituations).toEqual([]);

      // Partly owned: the piece to buy answers the copy still lacking.
      expect(
        (await coverage([{ ...shoe, quantity: 2 }], capsuleId)).targets,
      ).toMatchObject([{ status: 'partly', toBuy: [{ id: boots }] }]);

      // Extras are the capsule's own copies, not the closet's.
      const tees = [tee];
      for (const name of ['Tee 2', 'Tee 3']) {
        tees.push(await createGarment(t, { name, category: 'tops' }));
      }
      const one = [{ category: 'tops' }];
      expect((await coverage(one)).overRepresented).toHaveLength(1);
      expect((await coverage(one, capsuleId)).overRepresented).toEqual([]);
      await setMembers({ id: capsuleId, add: tees });
      expect(
        (await coverage(one, capsuleId)).overRepresented[0].garments
          .map((g) => g.id)
          .sort((a, b) => a - b),
      ).toEqual(tees);
    });

    it("refuses another person's capsule, as an unknown one", async () => {
      const cookie = await t.register('coverage-other@example.com');
      const theirToken = await createAccessToken(t, { cookie });
      const { capsuleId: theirs } = await setMembers(
        { capsuleName: 'Theirs' },
        theirToken,
      );
      for (const capsuleId of [theirs, 999_999]) {
        const answer = await callTool(t, token, 'get_closet_coverage', {
          targets: [{ category: 'tops' }],
          capsuleId,
        });
        expect(answer.isError).toBe(true);
        expect(JSON.stringify(answer)).not.toContain('Theirs');
      }
    });

    it('says on the session what is owned, to buy and still open', async () => {
      const archived = await createGarment(t, {
        name: 'Archived member',
        category: 'tops',
      });
      const { capsuleId } = await setMembers({
        capsuleName: 'Counted',
        add: [tee, archived],
      });
      expect(
        (await post(`/wardrobe/${archived}/archive`)).statusCode,
      ).toBeLessThan(400);
      // Room under the open-session cap.
      const open = await tool<{ sessions: { id: number }[] }>(
        t,
        token,
        'list_sessions',
        { state: 'open' },
      );
      for (const { id } of open.sessions) {
        await tool(t, token, 'withdraw_session', { sessionId: id });
      }
      const sessionId = (
        await tool<{ id: number }>(t, token, 'start_session', {
          title: 'Counted build',
          capsuleId,
        })
      ).id;
      const needId = await need('A counted coat', sessionId);
      const chosen = await option(needId, 'Coat A', {}, sessionId);
      const aside = await option(needId, 'Coat B', {}, sessionId);
      await setMembers({ id: capsuleId, add: [chosen, aside] });
      await post(`/wardrobe/${aside}/dismiss`, { reason: 'colour' });
      await need('A counted hat', sessionId);

      const line = async () =>
        /data-session-capsule-progress="">([^<]*)</.exec(
          unescapeHtml(
            (await get(`/wardrobe/wishlist/sessions/${sessionId}`)).body,
          ),
        )?.[1];
      const answered = async () =>
        (
          await tool<{
            sessions: { id: number; capsule: Record<string, unknown> }[];
          }>(t, token, 'list_sessions')
        ).sessions.find((s) => s.id === sessionId)?.capsule;

      expect(await line()).toBe('1 owned · 1 to buy · 2 needs open');
      expect(await answered()).toMatchObject({
        owned: 1,
        toBuy: 1,
        openNeeds: 2,
      });
      await post(`/wardrobe/${chosen}/bought`);
      expect(await line()).toBe('2 owned · 1 need open');

      // A grantee reads the same line.
      const viewer = await t.register('coverage-viewer@example.com');
      await share('VIEW', viewer);
      const shared = await get(
        `/wardrobe/wishlist/sessions/${sessionId}?ownerId=${t.owner.id}`,
        viewer,
      );
      expect(unescapeHtml(shared.body)).toContain('2 owned · 1 need open');

      const api = await t.api(device, {
        method: 'GET',
        url: `/api/v1/styling-sessions/${sessionId}`,
      });
      expect(api.statusCode, api.body).toBe(200);
      expect(api.json()).toMatchObject({
        session: { capsule: { owned: 2, toBuy: 0, openNeeds: 1 } },
      });
    });
  });
});
