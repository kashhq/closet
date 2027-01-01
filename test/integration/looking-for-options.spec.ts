import { asc, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  capsule,
  capsuleGarment,
  garment,
  optionGroup,
  outfit,
  outfitSlot,
  user,
} from '../../src/db/schema';
import { ownerTransaction } from '../../src/web/auth/queries';
import { acceptInvite, createInvite } from '../../src/web/sharing/queries';
import { createOptionGroup } from '../../src/web/wishlist/decisions';
import { deviceToken } from './api';
import { createGarment, garmentRow } from './garments';
import { createTestApp, hasText, type TestApp, userIdOf } from './harness';
import { callTool, createAccessToken, startSession, tool } from './mcp';

/**
 * Options for a piece the owner is looking for (#1535, slice 2): the
 * agent's products collect in a need that names the piece, and the one
 * bought takes its place in the owner's saved outfits and capsules, in the
 * purchase's own transaction. Nothing the owner has not bought moves
 * anything.
 */

const BUDGET = '431.27';

/**
 * `amount` standing alone (`431`, `$431`, `431.27`), so a rounded budget is
 * caught but a random id (`-4431-`) or a timestamp's `.431Z` is not.
 */
const wholeNumber = (amount: number) =>
  new RegExp(`(?<![\\w-])${amount}(?![\\w-])`);

describe('options for a piece looked for', () => {
  let t: TestApp;
  let ownerId: number;
  let device: string;
  let agent: string;
  let sessionId: number;
  let viewer: { cookie: string; token: string };
  let manager: { cookie: string; token: string };
  let tee: number;
  let jeans: number;
  let shoes: number;
  /** Each test's own piece, its name unique: needs are guarded by name. */
  let coat: number;
  let coatName: string;
  let count = 0;

  const get = (url: string, cookie?: string) =>
    t.inject({ method: 'GET', url, headers: cookie ? { cookie } : {} });
  const post = (
    url: string,
    payload: Record<string, unknown> = {},
    cookie?: string,
  ) =>
    t.inject({
      method: 'POST',
      url,
      payload,
      headers: cookie ? { cookie } : {},
    });
  const api = (
    method: 'GET' | 'POST',
    url: string,
    payload?: object,
    as = device,
  ) => t.api(as, { method, url: `/api/v1${url}`, payload });

  const lookFor = async (
    name: string,
    fields: Record<string, unknown> = {},
  ) => {
    const res = await post('/wardrobe', {
      name,
      category: 'outerwear',
      to: 'wishlist',
      wishlist: '1',
      looking: '1',
      lookingFor: 'true',
      lookingForBudget: BUDGET,
      ...fields,
    });
    expect(res.statusCode, res.body).toBe(302);
    return Number(/^\/wardrobe\/(\d+)/.exec(String(res.headers.location))![1]);
  };

  /** The need for `piece` as the agent opens it. */
  const needFor = async (piece: number, args: Record<string, unknown> = {}) =>
    (
      await tool<{ id: number }>(t, agent, 'create_option_group', {
        lookingForId: piece,
        sessionId,
        ...args,
      })
    ).id;

  const optionOf = async (
    groupId: number,
    fields: Record<string, unknown> = {},
  ) => {
    const { garment: saved } = await tool<{ garment: { id: number } }>(
      t,
      agent,
      'create_garment',
      {
        destination: 'suggestion',
        name: `Option ${++count}`,
        category: 'outerwear',
        sourceUrl: `https://shop.example/p/${count}`,
        groupId,
        sessionId,
        ...fields,
      },
    );
    return saved.id;
  };

  const buy = (id: number, cookie?: string) =>
    post(
      `/wardrobe/${id}/bought${cookie ? `?ownerId=${ownerId}` : ''}`,
      { acquiredOn: t.today(), price: '199.00' },
      cookie,
    );
  const bought = async (id: number, cookie?: string) => {
    const res = await buy(id, cookie);
    expect(res.statusCode, res.body).toBe(303);
  };
  const returned = async (id: number) => {
    const res = await post(`/wardrobe/${id}/returned`);
    expect(res.statusCode, res.body).toBe(200);
  };
  const deleted = async (id: number) => {
    const res = await t.inject({ method: 'DELETE', url: `/wardrobe/${id}` });
    expect(res.statusCode, res.body).toBeLessThan(400);
    expect(await garmentRow(t, id)).toBeUndefined();
  };

  const outfitWith = async (ids: number[], categories?: string[]) => {
    const res = await post('/outfits', {
      name: `Outfit ${++count}`,
      notes: '',
      category: ids.map((_, i) => categories?.[i] ?? 'tops'),
      garmentId: ids.map(String),
    });
    expect(res.statusCode, res.body).toBe(302);
    return Number(/^\/outfits\/(\d+)/.exec(String(res.headers.location))![1]);
  };
  const slots = (outfitId: number) =>
    t.db
      .select({
        position: outfitSlot.position,
        category: outfitSlot.category,
        garmentId: outfitSlot.garmentId,
      })
      .from(outfitSlot)
      .where(eq(outfitSlot.outfitId, outfitId))
      .orderBy(asc(outfitSlot.position));
  const worn = async (outfitId: number) =>
    (await slots(outfitId)).map((slot) => slot.garmentId);

  const capsuleOf = async (ids: number[]) => {
    const made = await api('POST', '/capsules', { name: `Capsule ${++count}` });
    expect(made.statusCode, made.body).toBe(201);
    const { id } = made.json<{ id: number }>();
    await ownerTransaction(t.db, ownerId, 'spec', (tx) =>
      tx
        .insert(capsuleGarment)
        .values(ids.map((garmentId) => ({ capsuleId: id, garmentId }))),
    );
    return id;
  };
  const members = async (capsuleId: number) =>
    (
      await t.db
        .select({ id: capsuleGarment.garmentId })
        .from(capsuleGarment)
        .where(eq(capsuleGarment.capsuleId, capsuleId))
        .orderBy(asc(capsuleGarment.garmentId))
    ).map(({ id }) => id);

  const need = async (id: number) =>
    (await t.db.select().from(optionGroup).where(eq(optionGroup.id, id)))[0];
  const piece = async (id: number) => {
    const row = (await garmentRow(t, id))!;
    return {
      status: row.status,
      looking: row.lookingForAt !== null,
      reason: row.dismissedReason,
    };
  };
  const WANTED = { status: 'wishlist', looking: true, reason: null };
  const FOUND = { status: 'wishlist', looking: true, reason: 'found' };

  const revisions = async (outfitIds: number[], capsuleIds: number[]) => {
    const [owner] = await t.db
      .select({ revision: user.revision })
      .from(user)
      .where(eq(user.id, ownerId));
    const outfits = await Promise.all(
      outfitIds.map((id) =>
        t.db
          .select({ revision: outfit.revision })
          .from(outfit)
          .where(eq(outfit.id, id)),
      ),
    );
    const capsules = await Promise.all(
      capsuleIds.map((id) =>
        t.db
          .select({ revision: capsule.revision })
          .from(capsule)
          .where(eq(capsule.id, id)),
      ),
    );
    return {
      owner: owner.revision,
      rows: [...outfits, ...capsules].map(([row]) => row.revision),
    };
  };

  const shareWith = async (email: string, permission: 'VIEW' | 'MANAGE') => {
    const cookie = await t.register(email);
    const invite = await createInvite(t.db, ownerId, permission);
    await acceptInvite(t.db, invite.inviteToken, await userIdOf(t, email));
    return { cookie, token: (await deviceToken(t, { email })).token };
  };

  beforeAll(async () => {
    t = await createTestApp();
    ownerId = t.owner.id;
    device = (await deviceToken(t)).token;
    agent = await createAccessToken(t, { name: 'Stylist' });
    sessionId = await startSession(t, agent);
    viewer = await shareWith('options-viewer@example.com', 'VIEW');
    manager = await shareWith('options-manager@example.com', 'MANAGE');
    tee = await createGarment(t, { name: 'White tee', category: 'tops' });
    jeans = await createGarment(t, { name: 'Raw jeans', category: 'bottoms' });
    shoes = await createGarment(t, { name: 'Sneakers', category: 'footwear' });
  });

  beforeEach(async () => {
    coatName = `Wool coat ${++count}`;
    coat = await lookFor(coatName);
  });

  afterAll(async () => {
    await t?.cleanup();
  });

  describe('buying an option', () => {
    it('swaps it into every outfit and capsule, in place, in one revision; the piece is found', async () => {
      const group = await needFor(coat);
      const [first, second] = [await optionOf(group), await optionOf(group)];
      const walk = await outfitWith([coat, tee, jeans]);
      const work = await outfitWith([tee, coat, shoes]);
      const other = await outfitWith([tee, jeans, shoes]);
      const winter = await capsuleOf([coat, tee]);
      const untouched = await capsuleOf([jeans]);

      // Choosing changes nothing in the outfits.
      const chosen = await post(`/wardrobe/${first}/choose`);
      expect(chosen.statusCode, chosen.body).toBe(303);
      expect(await worn(walk)).toEqual([coat, tee, jeans]);
      expect(await piece(coat)).toEqual(WANTED);

      const synced = (await api('GET', '/changes')).json<{ cursor: string }>();
      const before = await revisions([walk, work, other], [winter, untouched]);
      await bought(first);

      expect(await worn(walk)).toEqual([first, tee, jeans]);
      expect(await worn(work)).toEqual([tee, first, shoes]);
      expect(await worn(other)).toEqual([tee, jeans, shoes]);
      expect((await slots(work)).map((slot) => slot.position)).toEqual([
        0, 1, 2,
      ]);
      expect(await members(winter)).toEqual([tee, first].sort((a, b) => a - b));
      expect(await members(untouched)).toEqual([jeans]);
      expect(await piece(coat)).toEqual(FOUND);
      expect(await need(group)).toMatchObject({
        status: 'resolved',
        resolvedGarmentId: first,
      });
      expect((await garmentRow(t, second))!.dismissedReason).toBe(
        'chose_another',
      );

      const after = await revisions([walk, work, other], [winter, untouched]);
      expect(after.owner).toBe(before.owner + 1);
      expect(after.rows).toEqual([
        after.owner,
        after.owner,
        before.rows[2],
        after.owner,
        before.rows[4],
      ]);
      // An offline copy hears of the outfits, the capsule and both garments.
      const feed = (
        await api('GET', `/changes?cursor=${encodeURIComponent(synced.cursor)}`)
      ).body;
      expect(feed).toContain(`"garmentId":${first}`);
      expect(feed).not.toContain(`"garmentId":${coat}`);

      const page = (await get(`/outfits/${walk}`)).body;
      expect(page).not.toContain('data-mark="looking-for"');
      expect((await get('/wardrobe/wishlist')).body).not.toContain(
        `data-looking-for="${coat}"`,
      );
    });

    it('an outfit holding both loses the piece’s slot, never left empty; it still opens, edits and plans', async () => {
      const group = await needFor(coat);
      const option = await optionOf(group);
      const both = await outfitWith([tee, coat, option, jeans]);
      const capsuleBoth = await capsuleOf([coat, option]);
      await bought(option);
      expect(await worn(both)).toEqual([tee, option, jeans]);
      expect(await members(capsuleBoth)).toEqual([option]);

      for (const url of [`/outfits/${both}`, `/styling?outfit=${both}`]) {
        expect((await get(url)).statusCode, url).toBe(200);
      }
      const planned = await api('POST', '/calendar-entries', {
        outfitId: both,
        day: t.today(),
      });
      expect(planned.statusCode, planned.body).toBeLessThan(300);
      const edited = await post(`/outfits/${both}`, {
        name: 'Edited',
        notes: '',
        category: ['tops', 'outerwear', 'bottoms', 'footwear'],
        garmentId: [tee, option, jeans, shoes].map(String),
      });
      expect(edited.statusCode, edited.body).toBe(302);
      expect(await worn(both)).toEqual([tee, option, jeans, shoes]);
    });

    it('two outfits that become the same garments both stay', async () => {
      const group = await needFor(coat);
      const option = await optionOf(group);
      const withPiece = await outfitWith([tee, jeans, coat]);
      const withOption = await outfitWith([tee, jeans, option]);
      expect(withOption).not.toBe(withPiece);
      await bought(option);
      expect(await worn(withPiece)).toEqual([tee, jeans, option]);
      expect(await worn(withOption)).toEqual([tee, jeans, option]);
      // Saving those garments again is one of them, not a third.
      expect([withPiece, withOption]).toContain(
        await outfitWith([tee, jeans, option]),
      );
    });

    it('a slot takes the category of what was bought', async () => {
      const group = await needFor(coat);
      const option = await optionOf(group, { category: 'tops' });
      const look = await outfitWith([tee, coat], ['tops', 'outerwear']);
      await bought(option);
      expect(await slots(look)).toEqual([
        { position: 0, category: 'tops', garmentId: tee },
        { position: 1, category: 'tops', garmentId: option },
      ]);
    });

    it('a failure part-way leaves everything as it was', async () => {
      const group = await needFor(coat);
      const option = await optionOf(group);
      const look = await outfitWith([tee, coat]);
      const both = await outfitWith([tee, coat, option]);
      const winter = await capsuleOf([coat]);
      const before = await revisions([look, both], [winter]);
      // The need is written after the slots moved.
      await t.db.execute(
        sql`create function fail_need() returns trigger language plpgsql as $$ begin raise exception 'part-way'; end $$`,
      );
      await t.db.execute(
        sql`create trigger fail_need before update on option_group for each row execute function fail_need()`,
      );
      try {
        expect((await buy(option)).statusCode).toBe(500);
      } finally {
        await t.db.execute(sql`drop trigger fail_need on option_group`);
        await t.db.execute(sql`drop function fail_need()`);
      }
      expect(await worn(look)).toEqual([tee, coat]);
      expect(await worn(both)).toEqual([tee, coat, option]);
      expect(await members(winter)).toEqual([coat]);
      expect(await piece(coat)).toEqual(WANTED);
      expect((await garmentRow(t, option))!.status).toBe('wishlist');
      expect((await need(group)).status).toBe('open');
      expect(await revisions([look, both], [winter])).toEqual(before);
      await bought(option);
      expect(await worn(look)).toEqual([tee, option]);
    });

    it('two options bought at once: one takes the places, the other is simply owned', async () => {
      for (let round = 0; round < 5; round++) {
        const wanted = await lookFor(`Raced coat ${++count}`);
        const group = await needFor(wanted);
        const pair = [await optionOf(group), await optionOf(group)];
        const look = await outfitWith([tee, wanted, jeans]);
        const answers = await Promise.all(pair.map((id) => buy(id)));
        expect(answers.map((res) => res.statusCode)).toEqual([303, 303]);
        const settledBy = (await need(group)).resolvedGarmentId!;
        expect(pair).toContain(settledBy);
        expect(await worn(look)).toEqual([tee, settledBy, jeans]);
        expect(await piece(wanted)).toEqual(FOUND);
      }
    });

    it('an option and the piece itself bought at once: the outfit holds one owned garment', async () => {
      const outcomes = new Set<string>();
      for (let round = 0; round < 6; round++) {
        const wanted = await lookFor(`Raced piece ${++count}`);
        const group = await needFor(wanted);
        const option = await optionOf(group);
        const look = await outfitWith([tee, wanted, jeans]);
        const order = round % 2 ? [wanted, option] : [option, wanted];
        await Promise.all(order.map((id) => buy(id)));
        const [, held] = await worn(look);
        const settledBy = (await need(group)).resolvedGarmentId;
        expect(held).toBe(settledBy);
        expect((await garmentRow(t, held!))!.status).toBe('closet');
        const { status } = await piece(wanted);
        // The option first: the piece is found, and never bought as well.
        expect(status).toBe(held === wanted ? 'closet' : 'wishlist');
        outcomes.add(held === wanted ? 'piece' : 'option');
      }
      expect(outcomes.size).toBeGreaterThan(0);
    });

    it('a found piece is not bought: its form leads to its page and a post is a 409', async () => {
      const group = await needFor(coat);
      const option = await optionOf(group);
      await bought(option);
      expect((await get(`/wardrobe/${coat}/bought`)).statusCode).toBe(302);
      expect((await buy(coat)).statusCode).toBe(409);
      expect(await piece(coat)).toEqual(FOUND);
      const page = (await get(`/wardrobe/${coat}`)).body;
      expect(page).toContain(`data-piece-found="${option}"`);
      expect(page).not.toContain(`/wardrobe/${coat}/bought`);
      expect(hasText(page, 'Goes with my closet')).toBe(false);
      expect(hasText(page, 'Looking for')).toBe(false);
    });
  });

  describe('every way to buy', () => {
    /** A need with one option, and an outfit holding the piece. */
    const set = async () => {
      const group = await needFor(coat);
      return {
        group,
        option: await optionOf(group),
        look: await outfitWith([tee, coat, jeans]),
      };
    };

    it('the API’s twin', async () => {
      const { option, look } = await set();
      const res = await api('POST', `/garments/${option}/purchases`, {
        acquiredOn: null,
        price: null,
      });
      expect(res.statusCode, res.body).toBeLessThan(300);
      expect(await worn(look)).toEqual([tee, option, jeans]);
      expect(await piece(coat)).toEqual(FOUND);
    });

    it('an agent’s bought proposal, once confirmed', async () => {
      const { option, look } = await set();
      const { id } = await tool<{ id: number }>(
        t,
        agent,
        'propose_housekeeping',
        {
          action: 'bought',
          reason: 'You said you bought it',
          purchase: { garmentId: option },
        },
      );
      expect(await worn(look)).toEqual([tee, coat, jeans]);
      const res = await post(`/wardrobe/${option}/bought?proposal=${id}`, {
        acquiredOn: t.today(),
        price: '',
      });
      expect(res.statusCode, res.body).toBe(303);
      expect(await worn(look)).toEqual([tee, option, jeans]);
      expect(await piece(coat)).toEqual(FOUND);
    });

    it('"Bought a different one", on the page and in the API', async () => {
      const { group, option, look } = await set();
      const res = await post('/wardrobe', {
        name: 'From another shop',
        category: 'outerwear',
        to: 'closet',
        forNeed: String(group),
      });
      expect(res.statusCode, res.body).toBe(302);
      const different = (await need(group)).resolvedGarmentId!;
      expect(different).not.toBe(option);
      expect(await worn(look)).toEqual([tee, different, jeans]);
      expect(await piece(coat)).toEqual(FOUND);

      const second = await lookFor(`Rain coat ${++count}`);
      const secondNeed = await needFor(second);
      const secondLook = await outfitWith([second, shoes]);
      const own = await api('POST', '/garments', {
        category: 'outerwear',
        destination: 'closet',
        boughtForNeedId: secondNeed,
      });
      expect(own.statusCode, own.body).toBe(201);
      expect(await worn(secondLook)).toEqual([
        own.json<{ id: number }>().id,
        shoes,
      ]);
    });

    it('a MANAGE grantee’s purchase swaps in the owner’s outfits; a VIEW grantee’s is a 403', async () => {
      const { option, look } = await set();
      expect((await buy(option, viewer.cookie)).statusCode).toBe(403);
      expect(await worn(look)).toEqual([tee, coat, jeans]);
      await bought(option, manager.cookie);
      expect(await worn(look)).toEqual([tee, option, jeans]);
      expect(await piece(coat)).toEqual(FOUND);
    });

    it('buying the piece itself keeps its id and its outfits, and settles its need', async () => {
      const { group, option, look } = await set();
      await bought(coat);
      expect(await worn(look)).toEqual([tee, coat, jeans]);
      expect(await piece(coat)).toEqual({
        status: 'closet',
        looking: false,
        reason: null,
      });
      expect(await need(group)).toMatchObject({
        status: 'resolved',
        resolvedGarmentId: coat,
      });
      expect((await garmentRow(t, option))!.dismissedReason).toBe(
        'chose_another',
      );
      // An option bought all the same is one more coat, never a swap.
      await bought(option);
      expect(await worn(look)).toEqual([tee, coat, jeans]);
    });
  });

  describe('when it changes in between', () => {
    // MCP_LIMIT is per token, and this file calls more tools than one has a minute.
    beforeAll(async () => {
      agent = await createAccessToken(t, { name: 'Stylist, later' });
    });

    it('returned: the piece is wanted again, the outfit keeps the returned garment; bought anew, another swaps nothing back', async () => {
      const group = await needFor(coat);
      const option = await optionOf(group);
      const look = await outfitWith([tee, coat]);
      await bought(option);
      await returned(option);
      expect(await piece(coat)).toEqual(WANTED);
      expect((await need(group)).status).toBe('open');
      expect(await worn(look)).toEqual([tee, option]);
      expect((await garmentRow(t, option))!.status).toBe('archived');
      // Styled with again, and found again.
      const again = await outfitWith([coat, jeans]);
      const next = await optionOf(group);
      await bought(next);
      expect(await worn(again)).toEqual([next, jeans]);
      expect(await worn(look)).toEqual([tee, option]);
    });

    it('returned, then restored: the piece is found again and its places move; the one bought instead keeps the need', async () => {
      const group = await needFor(coat);
      const option = await optionOf(group);
      const look = await outfitWith([tee, coat]);
      await bought(option);
      await returned(option);
      const again = await outfitWith([coat, jeans]);
      const packed = await capsuleOf([coat]);
      const restored = await post(`/wardrobe/${option}/restore`);
      expect(restored.statusCode, restored.body).toBeLessThan(300);
      expect(await piece(coat)).toEqual(FOUND);
      expect((await need(group)).resolvedGarmentId).toBe(option);
      expect(await worn(look)).toEqual([tee, option]);
      expect(await worn(again)).toEqual([option, jeans]);
      expect(await members(packed)).toEqual([option]);

      // Returned again, another bought meanwhile: Restore moves nothing.
      await returned(option);
      const next = await optionOf(group);
      await bought(next);
      const late = await post(`/wardrobe/${option}/restore`);
      expect(late.statusCode, late.body).toBeLessThan(300);
      expect((await need(group)).resolvedGarmentId).toBe(next);
      expect(await worn(again)).toEqual([option, jeans]);
      expect((await garmentRow(t, option))!.dismissedReason).toBeNull();
    });

    it('the piece bought itself, returned, then restored settles its need', async () => {
      const group = await needFor(coat);
      const option = await optionOf(group);
      await bought(coat);
      await returned(coat);
      const restored = await post(`/wardrobe/${coat}/restore`);
      expect(restored.statusCode, restored.body).toBeLessThan(300);
      expect(await piece(coat)).toEqual({
        status: 'closet',
        looking: false,
        reason: null,
      });
      expect((await need(group)).resolvedGarmentId).toBe(coat);
      expect((await garmentRow(t, option))!.dismissedReason).toBe(
        'chose_another',
      );
    });

    it('returned while another option was bought too: still found', async () => {
      const group = await needFor(coat);
      const [first, second] = [await optionOf(group), await optionOf(group)];
      await bought(first);
      await bought(second);
      await returned(second);
      expect(await piece(coat)).toEqual(FOUND);
      expect((await need(group)).resolvedGarmentId).toBe(first);
    });

    it('returned after the piece was deleted: the need opens again, for no piece', async () => {
      const group = await needFor(coat);
      const option = await optionOf(group);
      await bought(option);
      await deleted(coat);
      await returned(option);
      expect(await need(group)).toMatchObject({
        status: 'open',
        lookingForGarmentId: null,
      });
    });

    it('the piece bought itself, then returned: it goes back like any garment, and its need is open', async () => {
      const group = await needFor(coat);
      await optionOf(group);
      await bought(coat);
      await returned(coat);
      expect(await piece(coat)).toMatchObject({
        status: 'archived',
        looking: false,
      });
      expect((await need(group)).status).toBe('open');
      const option = await optionOf(group);
      const look = await outfitWith([tee, option]);
      await bought(option);
      expect(await worn(look)).toEqual([tee, option]);
    });

    it('deleted while its need is open: the need stays, unlinked, and a purchase swaps nothing', async () => {
      const group = await needFor(coat);
      const option = await optionOf(group);
      const look = await outfitWith([tee, coat]);
      await deleted(coat);
      expect(await need(group)).toMatchObject({
        status: 'open',
        lookingForGarmentId: null,
      });
      expect((await get(`/wardrobe/wishlist/needs/${group}`)).statusCode).toBe(
        200,
      );
      await bought(option);
      expect(await worn(look)).toEqual([tee, null]);
    });

    it('unticked while its need is open: an ordinary wishlist item, left where it is', async () => {
      const group = await needFor(coat);
      const option = await optionOf(group);
      const look = await outfitWith([tee, coat]);
      await tool(t, agent, 'update_garment', { id: coat, lookingFor: false });
      await bought(option);
      expect(await worn(look)).toEqual([tee, coat]);
      expect(await piece(coat)).toEqual({
        status: 'wishlist',
        looking: false,
        reason: null,
      });
    });

    it('its need set aside, withdrawn, or set aside with its session: the piece stays wanted', async () => {
      const look = await outfitWith([tee, coat]);
      const first = await needFor(coat, { name: `Set aside ${++count}` });
      const res = await post(`/wardrobe/wishlist/needs/${first}/dismiss`, {
        reason: 'not_now',
      });
      expect(res.statusCode, res.body).toBe(303);
      expect(await piece(coat)).toEqual(WANTED);

      const second = await needFor(coat, { name: `Withdrawn ${++count}` });
      await tool(t, agent, 'withdraw_suggestion', { needId: second });
      expect(await piece(coat)).toEqual(WANTED);

      const batch = await startSession(t, agent, `Batch ${++count}`);
      const third = await needFor(coat, {
        name: `Batch need ${++count}`,
        sessionId: batch,
      });
      const aside = await post(
        `/wardrobe/wishlist/sessions/${batch}/set-aside`,
      );
      expect(aside.statusCode, aside.body).toBe(303);
      expect((await need(third)).dismissedReason).toBe('session_set_aside');
      expect(await piece(coat)).toEqual(WANTED);
      expect(await worn(look)).toEqual([tee, coat]);
    });

    it('one standing need a piece: an Undo that would bring back a second is refused, never a 500', async () => {
      const first = await needFor(coat, { name: `First ${++count}` });
      await post(`/wardrobe/wishlist/needs/${first}/dismiss`, {
        reason: 'not_now',
      });
      const second = await needFor(coat, { name: `Second ${++count}` });
      const undo = () => post(`/wardrobe/wishlist/needs/${first}/undo`);
      expect((await undo()).statusCode).toBe(409);
      // One chosen and not bought yet stands too.
      const option = await optionOf(second);
      await post(`/wardrobe/${option}/choose`);
      expect((await undo()).statusCode).toBe(409);
      const refused = await callTool(t, agent, 'create_option_group', {
        lookingForId: coat,
        name: `Third ${++count}`,
        sessionId,
      });
      expect(refused.value.error).toContain(`id ${second}`);
      await tool(t, agent, 'update_garment', { id: coat, lookingFor: false });
      await bought(option);
      expect((await undo()).statusCode).toBe(303);
      expect((await need(first)).status).toBe('open');
    });

    it('two needs of one name, both set aside: either comes back, then not the other', async () => {
      const name = `Twice set aside ${++count}`;
      const aside = async (id: number) => {
        const res = await post(`/wardrobe/wishlist/needs/${id}/dismiss`, {
          reason: 'not_now',
        });
        expect(res.statusCode, res.body).toBe(303);
      };
      const { id: old } = await tool<{ id: number }>(
        t,
        agent,
        'create_option_group',
        { name, sessionId },
      );
      await aside(old);
      const wanted = await lookFor(name);
      const newer = await needFor(wanted);
      await aside(newer);
      // Without its piece the newer need has no claim over the older name.
      await deleted(wanted);
      const undo = async (id: number) =>
        (await post(`/wardrobe/wishlist/needs/${id}/undo`)).statusCode;
      expect(await undo(newer)).toBe(303);
      expect(await undo(old)).toBe(409);
    });
  });

  describe('the agent', () => {
    it('opens a need by the piece alone, named and budgeted by it, and finds it again', async () => {
      const group = await needFor(coat);
      expect(await need(group)).toMatchObject({
        name: coatName,
        budget: null,
        lookingForGarmentId: coat,
      });
      const context = await tool<{
        lookingFor: { id: number; openNeedId: number | null }[];
      }>(t, agent, 'get_styling_context', { sections: ['lookingFor'] });
      expect(context.lookingFor.find(({ id }) => id === coat)).toMatchObject({
        openNeedId: group,
      });
      const wishlist = await tool<{ items: { id: number }[] }>(
        t,
        agent,
        'list_wishlist',
      );
      expect(wishlist.items.find(({ id }) => id === coat)).toMatchObject({
        openNeedId: group,
      });
      const listed = await tool<{ stillLooking: { id: number }[] }>(
        t,
        agent,
        'list_suggestions',
      );
      expect(listed.stillLooking.find(({ id }) => id === group)).toMatchObject({
        budget: BUDGET,
        lookingForId: coat,
      });
    });

    it('a budget is the piece’s to give: refused with lookingForId and on its need, naming where it goes', async () => {
      for (const refused of [
        await callTool(t, agent, 'create_option_group', {
          lookingForId: coat,
          budget: 90,
          sessionId,
        }),
        await callTool(t, agent, 'suggest_garment', {
          lookingForId: coat,
          budget: 90,
          sessionId,
          url: 'https://shop.invalid/coat',
        }),
      ]) {
        expect(refused.isError).toBe(true);
        expect(refused.value.error).toContain('update_garment');
      }
      expect(
        await t.db.$count(
          optionGroup,
          eq(optionGroup.lookingForGarmentId, coat),
        ),
      ).toBe(0);
      const group = await needFor(coat);
      const refused = await callTool(t, agent, 'update_need', {
        needId: group,
        budget: 120,
        note: 'For the snow',
      });
      expect(refused.value.error).toContain(`garment ${coat}`);
      expect(await need(group)).toMatchObject({ budget: null, note: null });
      for (const change of [{ note: 'For the snow' }, { budget: null }]) {
        expect(
          await tool(t, agent, 'update_need', { needId: group, ...change }),
        ).toMatchObject({ budget: BUDGET, note: 'For the snow' });
      }
      await tool(t, agent, 'update_garment', {
        id: coat,
        lookingForBudget: 120,
      });
      expect(
        await tool(t, agent, 'update_need', { needId: group, budget: null }),
      ).toMatchObject({ budget: '120.00' });
    });

    it('another user’s piece, an unknown one, and one not looked for are refused', async () => {
      const strangerCookie = await t.register('options-stranger@example.com');
      const strangers = await createGarment(t, {
        name: 'Not yours',
        category: 'tops',
        cookie: strangerCookie,
      });
      for (const [lookingForId, said] of [
        [strangers, 'Garment not found'],
        [999_999, 'Garment not found'],
        [tee, `not looking for garment ${tee}`],
      ] as const) {
        const answer = await callTool(t, agent, 'create_option_group', {
          lookingForId,
          sessionId,
        });
        expect(answer.isError).toBe(true);
        expect(answer.value.error).toContain(said);
        const named = await callTool(t, agent, 'create_option_group', {
          lookingForId,
          name: `Named ${++count}`,
          sessionId,
        });
        expect(named.value.error).toContain(said);
      }
      const neither = await callTool(t, agent, 'create_option_group', {
        sessionId,
      });
      expect(neither.value.error).toContain('Give name or lookingForId');
    });

    it('a need of its name set aside before the owner looked for it no longer refuses; one since does', async () => {
      const name = `Cashmere coat ${++count}`;
      const old = (
        await tool<{ id: number }>(t, agent, 'create_option_group', {
          name,
          sessionId,
        })
      ).id;
      await post(`/wardrobe/wishlist/needs/${old}/dismiss`, {
        reason: 'not_now',
      });
      // Without the piece the refusal stands.
      const plain = await callTool(t, agent, 'create_option_group', {
        name,
        sessionId,
      });
      expect(plain.value.error).toContain('never propose it again');

      const wanted = await lookFor(name);
      const group = await needFor(wanted);
      // Withdrawn and undone, the old refusal still does not speak.
      await tool(t, agent, 'withdraw_suggestion', { needId: group });
      const undone = await post(`/wardrobe/wishlist/needs/${group}/undo`);
      expect(undone.statusCode, undone.body).toBe(303);

      await post(`/wardrobe/wishlist/needs/${group}/dismiss`, {
        reason: 'style',
      });
      const since = await callTool(t, agent, 'create_option_group', {
        lookingForId: wanted,
        sessionId,
      });
      expect(since.value.error).toContain('never propose it again');
    });

    it('hears of the purchase, never of the piece as turned down', async () => {
      const group = await needFor(coat);
      const option = await optionOf(group);
      await bought(option);
      const feedback = await tool<{
        needs: { needId: number; decision: string }[];
        picksSetAside: { garmentId: number }[];
      }>(t, agent, 'get_suggestion_feedback', { all: true });
      expect(feedback.needs).toContainEqual(
        expect.objectContaining({ needId: group, decision: 'bought' }),
      );
      expect(feedback.picksSetAside.map((p) => p.garmentId)).not.toContain(
        coat,
      );
      expect(JSON.stringify(feedback)).not.toContain('"found"');
      const listed = JSON.stringify(await tool(t, agent, 'list_suggestions'));
      expect(listed).not.toContain('"found"');
      // Its name is free for another need.
      await tool(t, agent, 'create_option_group', {
        name: coatName,
        sessionId,
      });
    });
  });

  describe('the budget', () => {
    /** A need whose agent stated a budget beside the piece, at the writer, below the tools' refusal. */
    const statedFor = async () => {
      const id = await lookFor(`Budgeted ${++count}`);
      const made = await createOptionGroup(t.db, ownerId, {
        name: `Stated ${++count}`,
        budget: '377.13',
        note: null,
        tokenId: null,
        sessionId,
        lookingForId: id,
      });
      if (!made.ok) throw new Error(made.reason);
      return { piece: id, group: made.id };
    };

    it('is on the need for the owner and a MANAGE grantee, never for VIEW, and never stays behind', async () => {
      const derived = await needFor(coat);
      await optionOf(derived);
      const { piece: second, group: stated } = await statedFor();
      const chosenPiece = await lookFor(`Chosen ${++count}`);
      const chosen = await needFor(chosenPiece);
      await post(`/wardrobe/${await optionOf(chosen)}/choose`);

      const viewerAgent = await createAccessToken(t, {
        name: 'Theirs',
        cookie: viewer.cookie,
      });
      const query = `?ownerId=${ownerId}`;
      const pages = [
        `/wardrobe/wishlist${query}`,
        `/wardrobe/wishlist/needs/${derived}${query}`,
        `/wardrobe/wishlist/needs/${stated}${query}`,
        `/wardrobe/wishlist/needs/${chosen}${query}`,
        `/wardrobe/wishlist/sessions/${sessionId}${query}`,
        `/wardrobe/${coat}${query}`,
        `/wardrobe/${second}${query}`,
      ];
      const resources = [
        `/wishlist${query}`,
        `/styling-sessions/${sessionId}${query}`,
        `/wishlist/needs/${derived}${query}`,
        `/garments/${coat}${query}`,
        '/changes',
      ];
      for (const url of pages) {
        const seen = await get(url, viewer.cookie);
        expect(seen.statusCode, url).toBe(200);
        expect(seen.body, url).not.toMatch(wholeNumber(431));
        expect(seen.body, url).not.toMatch(wholeNumber(377));
      }
      for (const url of resources) {
        const seen = await api('GET', url, undefined, viewer.token);
        expect(seen.statusCode, url).toBe(200);
        expect(seen.body, url).not.toContain(BUDGET);
        expect(seen.body, url).not.toContain('377.13');
      }
      for (const [name, args] of [
        ['list_wishlist', { ownerId }],
        ['get_styling_context', { ownerId, sections: ['lookingFor'] }],
      ] as const) {
        const seen = JSON.stringify(await tool(t, viewerAgent, name, args));
        expect(seen, name).not.toContain(BUDGET);
      }
      const managed = await get(
        `/wardrobe/wishlist/needs/${derived}${query}`,
        manager.cookie,
      );
      expect(managed.body).toContain(BUDGET);
      // The checks above can fail, and a random id cannot make them.
      expect(managed.body).toMatch(wholeNumber(431));
      expect('shareableId=85b0c604-7767-4431-a6d1-d82209a1dd64').not.toMatch(
        wholeNumber(431),
      );
    });

    /** VIEW's reads of the Wishlist, the need and their API, none showing a budget. */
    const viewSeesNoBudget = async (group: number) => {
      const query = `?ownerId=${ownerId}`;
      const seen = [
        await get(`/wardrobe/wishlist${query}`, viewer.cookie),
        await get(`/wardrobe/wishlist/needs/${group}${query}`, viewer.cookie),
        await api('GET', `/wishlist${query}`, undefined, viewer.token),
      ];
      for (const res of seen) {
        expect(res.statusCode).toBe(200);
        expect(res.body).not.toMatch(wholeNumber(377));
        expect(res.body).not.toMatch(wholeNumber(431));
      }
      return seen;
    };

    it('a budget the agent stated is gone once the need is the piece’s, so deleting the piece shows VIEW nothing', async () => {
      // Stated for a plain need, which the piece's first option then links.
      const linkedName = `Linked ${++count}`;
      const linkedPiece = await lookFor(linkedName);
      const { id: linked } = await tool<{ id: number }>(
        t,
        agent,
        'create_option_group',
        { name: linkedName, budget: 377.13, sessionId },
      );
      // The shop does not answer; the need is placed before the fetch.
      await callTool(t, agent, 'suggest_garment', {
        lookingForId: linkedPiece,
        needName: linkedName,
        sessionId,
        url: 'https://shop.invalid/coat',
      });
      expect(await need(linked)).toMatchObject({
        lookingForGarmentId: linkedPiece,
        budget: null,
      });
      const { piece: statedPiece, group: stated } = await statedFor();
      for (const [group, id] of [
        [linked, linkedPiece],
        [stated, statedPiece],
      ]) {
        await optionOf(group);
        await viewSeesNoBudget(group);
        await deleted(id);
        expect((await need(group)).lookingForGarmentId).toBeNull();
        const [, page] = await viewSeesNoBudget(group);
        expect(page.body).toContain('Option');
      }
    });

    it('nor does the piece bought itself, then merged into another garment', async () => {
      const { piece: bothPiece, group } = await statedFor();
      await optionOf(group);
      await bought(bothPiece);
      const kept = await createGarment(t, {
        name: `Kept coat ${++count}`,
        category: 'outerwear',
      });
      const merged = await post(`/wardrobe/${bothPiece}/merge`, {
        into: String(kept),
      });
      expect(merged.statusCode, merged.body).toBeLessThan(400);
      expect(await garmentRow(t, bothPiece)).toBeUndefined();
      expect(await need(group)).toMatchObject({
        lookingForGarmentId: null,
        resolvedGarmentId: kept,
        budget: null,
      });
      await viewSeesNoBudget(group);
      // Returned, the need is open again, and still says nothing.
      await returned(kept);
      expect((await need(group)).status).toBe('open');
      await viewSeesNoBudget(group);
    });
  });

  describe('looked for again', () => {
    // A token of its own: /mcp's calls a minute are a token's.
    beforeAll(async () => {
      agent = await createAccessToken(t, { name: 'Second stylist' });
    });

    const lookAgain = (id: number, cookie?: string) =>
      post(
        `/wardrobe/${id}/look-again${cookie ? `?ownerId=${ownerId}` : ''}`,
        {},
        cookie,
      );

    it('the wrong garment picked: reached from the Wishlist, it is wanted again and no outfit moves back', async () => {
      const group = await needFor(coat);
      await optionOf(group);
      const look = await outfitWith([tee, coat]);
      const winter = await capsuleOf([coat]);
      const res = await post('/wardrobe', {
        name: 'Not a coat at all',
        category: 'outerwear',
        to: 'closet',
        forNeed: String(group),
      });
      expect(res.statusCode, res.body).toBe(302);
      const wrong = (await need(group)).resolvedGarmentId!;
      expect(await piece(coat)).toEqual(FOUND);

      const list = (await get('/wardrobe/wishlist')).body;
      expect(list).toContain(`data-found-piece="${coat}"`);
      expect(list).toContain(`action="/wardrobe/${coat}/look-again"`);
      const before = await revisions([look], [winter]);
      const again = await lookAgain(coat);
      expect(again.statusCode, again.body).toBe(303);
      expect(again.headers.location).toContain('decided=look-again');
      const landed = (await get(String(again.headers.location))).body;
      expect(landed).toContain('Your outfits stay as they are');
      expect(landed).toContain(`/wardrobe/${coat}/bought`);

      expect(await piece(coat)).toEqual(WANTED);
      expect(await worn(look)).toEqual([tee, wrong]);
      expect(await members(winter)).toEqual([wrong]);
      expect((await revisions([look], [winter])).rows).toEqual(before.rows);
      expect(await need(group)).toMatchObject({
        status: 'resolved',
        resolvedGarmentId: wrong,
      });
      const after = (await get('/wardrobe/wishlist')).body;
      expect(after).toContain(`data-looking-for="${coat}"`);
      expect(after).not.toContain(`data-found-piece="${coat}"`);

      // The agent starts over with a need of its own, and that purchase swaps.
      const next = await needFor(coat);
      expect(next).not.toBe(group);
      const later = await outfitWith([coat, jeans]);
      const right = await optionOf(next);
      await bought(right);
      expect(await worn(later)).toEqual([right, jeans]);
      expect(await worn(look)).toEqual([tee, wrong]);
    });

    it('tapped twice, on a piece never found, on an option and on another’s: 409, 409, 404, 404', async () => {
      const group = await needFor(coat);
      const option = await optionOf(group);
      expect((await lookAgain(coat)).statusCode).toBe(409);
      expect((await lookAgain(option)).statusCode).toBe(404);
      expect((await lookAgain(999_999)).statusCode).toBe(404);
      await bought(option);
      const taps = await Promise.all([lookAgain(coat), lookAgain(coat)]);
      expect(taps.map((res) => res.statusCode).sort()).toEqual([303, 409]);
      expect(await piece(coat)).toEqual(WANTED);
      // Not a way to set the piece aside, or to choose it, either.
      for (const event of ['choose', 'dismiss', 'undo']) {
        const res = await post(`/wardrobe/${coat}/${event}`, {
          reason: 'colour',
        });
        expect(res.statusCode, event).toBe(404);
      }
    });

    it('the bought garment deleted: the piece’s page says so, and the need’s Undo looks for it again too', async () => {
      const make = async () => {
        const wanted = await lookFor(`Lost coat ${++count}`);
        const group = await needFor(wanted);
        const [option, other] = [await optionOf(group), await optionOf(group)];
        const look = await outfitWith([tee, wanted]);
        await bought(option);
        await deleted(option);
        expect(await piece(wanted)).toEqual(FOUND);
        expect(await worn(look)).toEqual([tee, null]);
        return { wanted, group, other, look };
      };
      const first = await make();
      const page = (await get(`/wardrobe/${first.wanted}`)).body;
      expect(page).toContain('data-piece-found=""');
      expect(page).toContain('no longer in your wardrobe');
      expect((await lookAgain(first.wanted)).statusCode).toBe(303);
      expect(await piece(first.wanted)).toEqual(WANTED);

      const second = await make();
      const undone = await post(
        `/wardrobe/wishlist/needs/${second.group}/undo`,
      );
      expect(undone.statusCode, undone.body).toBe(303);
      expect(await piece(second.wanted)).toEqual(WANTED);
      const refill = await outfitWith([second.wanted, jeans]);
      await bought(second.other);
      expect(await worn(refill)).toEqual([second.other, jeans]);
      expect(await worn(second.look)).toEqual([tee, null]);
    });

    it('is the owner’s alone: VIEW and MANAGE see the piece found, with no button, and are a 403', async () => {
      const option = await optionOf(await needFor(coat));
      await bought(option);
      for (const { cookie, token } of [viewer, manager]) {
        for (const url of ['/wardrobe/wishlist', `/wardrobe/${coat}`]) {
          const seen = await get(`${url}?ownerId=${ownerId}`, cookie);
          expect(seen.statusCode, url).toBe(200);
          expect(seen.body, url).not.toContain('look-again');
        }
        expect((await lookAgain(coat, cookie)).statusCode).toBe(403);
        const twin = await api(
          'POST',
          `/garments/${coat}/decisions?ownerId=${ownerId}`,
          { event: 'look-again' },
          token,
        );
        expect(twin.statusCode).toBe(403);
      }
      expect(await piece(coat)).toEqual(FOUND);
    });

    it('with another need open for the piece: both stand on its page, and that need’s purchase swaps again', async () => {
      const older = await needFor(coat, { name: `Older ${++count}` });
      const olderOption = await optionOf(older);
      await post(`/wardrobe/wishlist/needs/${older}/dismiss`, {
        reason: 'not_now',
      });
      await bought(await optionOf(await needFor(coat)));
      const undone = await post(`/wardrobe/wishlist/needs/${older}/undo`);
      expect(undone.statusCode, undone.body).toBe(303);
      const page = (await get(`/wardrobe/${coat}`)).body;
      expect(page).toContain('data-piece-found=');
      expect(page).toContain(`data-piece-need="${older}"`);

      expect((await lookAgain(coat)).statusCode).toBe(303);
      expect(await piece(coat)).toEqual(WANTED);
      const look = await outfitWith([coat, shoes]);
      const refused = await callTool(t, agent, 'create_option_group', {
        lookingForId: coat,
        name: `Second ${++count}`,
        sessionId,
      });
      expect(refused.value.error).toContain(`id ${older}`);
      await bought(olderOption);
      expect(await worn(look)).toEqual([olderOption, shoes]);
    });

    it('the API lists what was found and takes it up again', async () => {
      const option = await optionOf(await needFor(coat));
      await bought(option);
      const found = async () =>
        (await api('GET', '/wishlist'))
          .json<{ found: { id: number }[] }>()
          .found.map(({ id }) => id);
      expect(await found()).toContain(coat);
      const res = await api('POST', `/garments/${coat}/decisions`, {
        event: 'look-again',
      });
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json()).toMatchObject({ setAside: [], restored: [coat] });
      expect(await found()).not.toContain(coat);
      expect(await piece(coat)).toEqual(WANTED);
    });
  });

  describe('the pages', () => {
    it('the piece shows its options and leads to its need, which names it; the API links them', async () => {
      const group = await needFor(coat);
      const empty = (await get(`/wardrobe/${coat}`)).body;
      expect(empty).toContain(`data-piece-need="${group}"`);
      expect(hasText(empty, 'No options yet.')).toBe(true);
      const option = await optionOf(group);
      const page = (await get(`/wardrobe/${coat}`)).body;
      expect(page).toContain(`data-option="${option}"`);
      expect(page).toContain(`/wardrobe/wishlist/needs/${group}`);
      const needPage = (await get(`/wardrobe/wishlist/needs/${group}`)).body;
      expect(needPage).toContain(`href="/wardrobe/${coat}"`);

      const { needs, items } = (await api('GET', '/wishlist')).json<{
        needs: { need: { id: number } }[];
        items: { id: number }[];
      }>();
      expect(
        needs.find(({ need: one }) => one.id === group)?.need,
      ).toMatchObject({ lookingFor: { id: coat }, budget: BUDGET });
      expect(items.find(({ id }) => id === coat)).toMatchObject({
        needId: group,
      });
    });

    it('a public outfit marks it as looked for, with no budget', async () => {
      const look = await outfitWith([tee, coat]);
      const shared = await post(`/outfits/${look}/share`);
      expect(shared.statusCode, shared.body).toBeLessThan(400);
      const [{ shareableId }] = await t.db
        .select({ shareableId: outfit.shareableId })
        .from(outfit)
        .where(eq(outfit.id, look));
      const page = await t.inject({
        method: 'GET',
        url: `/share?type=outfit&shareableId=${shareableId}`,
        headers: { cookie: '' },
      });
      expect(page.statusCode).toBe(200);
      expect(page.body).toContain('data-mark="looking-for"');
      expect(page.body).not.toContain('data-mark="to-buy"');
      expect(page.body).not.toMatch(wholeNumber(431));
    });

    it('a loved agent outfit offers its options once there are any, and nothing to choose before', async () => {
      const proposed = await tool<{ id: number }>(t, agent, 'suggest_outfit', {
        sessionId,
        garmentIds: [tee, jeans, coat],
      });
      const loved = await post(`/outfits/${proposed.id}/love`);
      expect(loved.statusCode, loved.body).toBe(303);
      const card = async () => {
        const page = (await get(`/wardrobe/wishlist/sessions/${sessionId}`))
          .body;
        const start = page.indexOf(`data-agent-outfit="${proposed.id}"`);
        expect(start).toBeGreaterThan(0);
        const next = page.indexOf('data-agent-outfit=', start + 20);
        return page.slice(start, next === -1 ? undefined : next);
      };
      expect(await card()).not.toContain('data-agent-primary');
      const group = await needFor(coat);
      expect(await card()).not.toContain('data-agent-primary');
      await optionOf(group);
      const withOptions = await card();
      expect(withOptions).toContain('data-agent-primary="choose"');
      expect(withOptions).toContain(`href="/wardrobe/wishlist/needs/${group}"`);
    });

    it('a closet garment that kept the mark (bought on an image rolled back) reads as an ordinary one', async () => {
      await ownerTransaction(t.db, ownerId, 'spec', (tx) =>
        tx
          .update(garment)
          .set({ status: 'closet' })
          .where(eq(garment.id, coat)),
      );
      expect((await garmentRow(t, coat))!.lookingForAt).not.toBeNull();
      const read = (await api('GET', `/garments/${coat}`)).json<object>();
      expect(read).toMatchObject({ status: 'closet', lookingFor: false });
      const look = await outfitWith([tee, coat]);
      expect((await get(`/outfits/${look}`)).body).not.toContain(
        'data-mark="looking-for"',
      );
    });
  });
});
