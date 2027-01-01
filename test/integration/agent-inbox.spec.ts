import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  agentRequest,
  agentRound,
  garment,
  optionGroup,
  personalAccessToken,
  stylingSession,
  user,
  wardrobeShare,
} from '../../src/db/schema';
import { postedDestination } from '../../src/web/wardrobe/destination';
import { decide, markSuggestion } from '../../src/web/wishlist/decisions';
import { readInbox } from '../../src/web/wishlist/inbox';
import { transitionSession } from '../../src/web/wishlist/session-transitions';
import {
  createGarment,
  createWishlistItem,
  garmentRow,
  jpegPhoto,
} from './garments';
import {
  asFixture,
  createTestApp,
  hxLocationPath,
  recordQueries,
  type TestApp,
  unescapeHtml,
  userIdOf,
  multipart,
} from './harness';
import { createAccessToken } from './mcp';
import { openSession } from './styling-session';
import { undoFromToast } from './toast-undo';

/**
 * The agent phase 1B (#333; docs/plans/2026-10-05-muse-suggestions.md, section
 * 4 C, D, F): the Wishlist tab as the agent's inbox, a need's decision screen,
 * a suggestion's page, and every decision over HTTP, each through decide()
 * with its rows asserted. Also "New from the agent" (never in the bare page,
 * doc section 9), the statements each page sends, Today's card, the
 * offline warm list and the export.
 */

describe('the agent inbox', () => {
  let t: TestApp;
  let ownerId: number;

  const get = (url: string, cookie?: string) =>
    t.inject({ method: 'GET', url, headers: cookie ? { cookie } : {} });
  const post = (url: string, payload: Record<string, unknown> = {}) =>
    t.inject({ method: 'POST', url, payload });

  /** A need, in `sessionId` or a session of its own. */
  async function need(
    name: string,
    budget: string | null = '100',
    sessionId?: number,
  ) {
    const [row] = await t.db
      .insert(optionGroup)
      .values({
        ownerId,
        name,
        budget,
        sessionId: sessionId ?? (await openSession(t.db, ownerId)),
      })
      .returning({ id: optionGroup.id });
    return row.id;
  }

  async function pick(
    name: string,
    groupId: number,
    {
      category = 'tops',
      price = '90',
      brand,
      rank = null,
    }: {
      category?: string;
      price?: string;
      brand?: string;
      rank?: number | null;
    } = {},
  ) {
    const id = await createWishlistItem(t, {
      name,
      category,
      listedPrice: price,
      brand,
      sourceUrl: `https://shop.example/${encodeURIComponent(name)}`,
    });
    const marked = await markSuggestion(t.db, ownerId, id, {
      tokenId: null,
      groupId,
      note: `Stylist: ${name} goes with your jeans`,
      rank,
    });
    expect(marked).toBe('marked');
    return id;
  }

  const groupRow = async (id: number) =>
    (await t.db.select().from(optionGroup).where(eq(optionGroup.id, id)))[0];

  /** The order the inbox's sections come in, by their markers. */
  function sectionOrder(html: string): string[] {
    return [...html.matchAll(/data-inbox-section="([a-z-]+)"/g)].map(
      (m) => m[1],
    );
  }

  beforeAll(async () => {
    t = await createTestApp();
    ownerId = t.owner.id;
    await createGarment(t, { name: 'Raw jeans', category: 'bottoms' });
    await createGarment(t, { name: 'Chinos', category: 'bottoms' });
    await createGarment(t, { name: 'White sneakers', category: 'footwear' });
    await createGarment(t, { name: 'Loafers', category: 'footwear' });
    await createGarment(t, { name: 'White tee', category: 'tops' });
  });

  afterAll(() => t?.cleanup());

  describe('the inbox (D)', () => {
    let blazers: number;
    let navy: number;
    let chosenNeed: number;
    let chosen: number;
    let looking: number;
    let asideNeed: number;
    let asidePick: number;
    let own: number;

    beforeAll(async () => {
      blazers = await need('A navy blazer', '300');
      navy = await pick('Navy blazer', blazers, { category: 'tops' });
      await pick('Navy cap', blazers, { category: 'accessories' });
      asidePick = await pick('Grey blazer', blazers);
      await decide(t.db, ownerId, {
        kind: 'dismiss-pick',
        garmentId: asidePick,
        reason: 'colour',
        note: 'Too grey',
      });
      chosenNeed = await need('Boots');
      chosen = await pick('Chelsea boots', chosenNeed, {
        category: 'footwear',
        brand: 'Blundstone',
      });
      await pick('Desert boots', chosenNeed, { category: 'footwear' });
      await decide(t.db, ownerId, { kind: 'choose', garmentId: chosen });
      looking = await need('A rain jacket');
      asideNeed = await need('A tie');
      await pick('Silk tie', asideNeed, { category: 'accessories' });
      await decide(t.db, ownerId, {
        kind: 'dismiss-group',
        groupId: asideNeed,
        reason: 'not_now',
        note: null,
      });
      own = await createWishlistItem(t, { name: 'My own scarf' });
    });

    it('shows Ready to buy, a card per session, your wishlist and set aside, in that order', async () => {
      const res = await get('/wardrobe/wishlist');
      expect(res.statusCode).toBe(200);
      const html = unescapeHtml(res.body);
      expect(sectionOrder(html)).toEqual([
        'ready',
        'sessions',
        'own',
        'set-aside',
      ]);
      // Ready to buy: the chosen pick, its need, and Bought it.
      expect(html).toMatch(
        new RegExp(
          `data-ready="${chosen}"[\\s\\S]*Chelsea boots[\\s\\S]*/wardrobe/${chosen}/bought`,
        ),
      );
      // The open need's session is a card leading to its page; the need,
      // its options and what the agent is still looking for are reviewed
      // there (#1397), so none of them is on the inbox.
      const { sessionId } = await groupRow(blazers);
      expect(html).toContain(`data-session="${sessionId}"`);
      expect(html).toContain(
        `href="/wardrobe/wishlist/sessions/${sessionId}" class="btn btn-primary btn-sm"`,
      );
      expect(html).not.toContain('data-need=');
      expect(html).not.toContain(`data-option="${navy}"`);
      expect(html).not.toContain('data-looking=');
      expect(html).not.toContain('data-unlocks');
      const lookingPage = unescapeHtml(
        (
          await get(
            `/wardrobe/wishlist/sessions/${(await groupRow(looking)).sessionId}`,
          )
        ).body,
      );
      expect(lookingPage).toContain(
        `data-need="${looking}" data-standing="looking"`,
      );
      expect(lookingPage).toContain(
        `action="/wardrobe/wishlist/needs/${looking}/dismiss"`,
      );
      // The own item.
      expect(html).toContain(`data-own="${own}"`);
      // Set aside: the need and the pick, each with Undo.
      expect(html).toContain('2 set aside');
      expect(html).toContain(`data-set-aside="need:${asideNeed}"`);
      expect(html).toContain(`data-set-aside="pick:${asidePick}"`);
      expect(html).toContain(`action="/wardrobe/${asidePick}/undo"`);
      expect(html).toContain(
        `action="/wardrobe/wishlist/needs/${asideNeed}/undo"`,
      );
    });

    it('sorts the needs of readInbox (the API’s list) by what their options unlock over the agent’s rank', async () => {
      // The closet's two bottoms and two pairs of shoes go with a top; a
      // pair of shoes has one top and two bottoms to go with.
      const fridays = await openSession(t.db, ownerId);
      const mixed = await need('Something for Fridays', '100', fridays);
      const shoes = await pick('Desert boots', mixed, {
        category: 'footwear',
        rank: 1,
      });
      const top = await pick('Linen shirt', mixed, { rank: 2 });
      // Two needs of one option each, the one with fewer made first.
      const fewer = await need('Weekend shoes', '100', fridays);
      await pick('Canvas sneakers', fewer, { category: 'footwear' });
      const more = await need('A summer top', '100', fridays);
      await pick('Striped tee', more);

      const inbox = await readInbox(t.db, {
        ownerId,
        viewerId: ownerId,
        role: 'OWN',
      });
      const group = (id: number) =>
        inbox.groups.find((one) => one.need.id === id)!;
      const unlocks = (needId: number, pickId: number) =>
        group(needId).unlocks!.get(pickId)!.outfits;
      // The top first, though the agent ranks the shoes first.
      expect(unlocks(mixed, top)).toBeGreaterThan(unlocks(mixed, shoes));
      expect(group(mixed).options.map((option) => option.id)).toEqual([
        top,
        shoes,
      ]);
      // The need whose option unlocks more first, though made after.
      const order = inbox.groups.map((one) => one.need.id);
      expect(order.indexOf(more)).toBeLessThan(order.indexOf(fewer));
      for (const id of [mixed, fewer, more]) {
        await decide(t.db, ownerId, {
          kind: 'dismiss-group',
          groupId: id,
          reason: 'not_now',
          note: null,
        });
      }
    });

    it('is two statements: the session, and one for every section, with no unlocks counted', async () => {
      const record = await recordQueries(() => get('/wardrobe/wishlist'));
      expect(record.statements).toBe(2);
    });

    it('gives a session one card with its progress and Review, and its page lists every need as a row', async () => {
      const session = await openSession(t.db, ownerId);
      const extra: number[] = [];
      for (let index = 0; index < 11; index += 1) {
        const id = await need(`Extra need ${index}`, '100', session);
        extra.push(id);
        await pick(`Extra pick ${index}`, id);
      }
      await decide(t.db, ownerId, {
        kind: 'dismiss-group',
        groupId: extra[0],
        reason: 'not_now',
        note: null,
      });
      const html = unescapeHtml((await get('/wardrobe/wishlist')).body);
      const start = html.indexOf(`data-session="${session}"`);
      const card = html.slice(start, html.indexOf('</li>', start));
      // Where it stands, as its page says it, and the one way in.
      expect(card).toContain('data-decided="1/11"');
      expect(card).toContain('1 of 11 needs decided');
      expect(card).toContain('data-session-review');
      expect(card).not.toContain('data-session-move');
      expect(card).not.toContain('data-need=');

      // A row is a line, not a card: the whole session on one page (#1393).
      const page = await get(`/wardrobe/wishlist/sessions/${session}`);
      expect(page.statusCode).toBe(200);
      expect(page.body.match(/data-need="/g)).toHaveLength(11);
      expect(page.body).toContain('data-decided="1/11"');
      for (const id of extra.slice(1)) {
        await decide(t.db, ownerId, {
          kind: 'dismiss-group',
          groupId: id,
          reason: 'not_now',
          note: null,
        });
      }
    });

    it('shows a grantee the agent’s needs, without unlocks or decisions', async () => {
      await t.register('viewer-inbox@example.com');
      const viewerId = await userIdOf(t, 'viewer-inbox@example.com');
      const cookie = await t.login('viewer-inbox@example.com');
      await t.db.insert(wardrobeShare).values({
        grantorId: ownerId,
        granteeId: viewerId,
        permission: 'VIEW',
        acceptedAt: new Date(),
        createdAt: new Date(),
      });
      const html = (await get(`/wardrobe/wishlist?ownerId=${ownerId}`, cookie))
        .body;
      const { sessionId: blazersSession } = await groupRow(blazers);
      expect(html).not.toContain('data-unlocks');
      expect(html).not.toContain('/undo"');
      expect(html).not.toContain('/wardrobe/wishlist/seen');
      // The sessions read as the owner's: Review, never a move, no Outfits
      // link and no count of questions (an answer is the owner's).
      expect(html).toContain(`data-session="${blazersSession}"`);
      expect(html).toContain(
        `href="/wardrobe/wishlist/sessions/${blazersSession}?ownerId=${ownerId}"`,
      );
      expect(html).not.toContain('data-session-move');
      expect(html).not.toContain('data-session-outfits');
      expect(html).not.toContain('data-open-questions');
      const sessionPage = (
        await get(
          `/wardrobe/wishlist/sessions/${blazersSession}?ownerId=${ownerId}`,
          cookie,
        )
      ).body;
      expect(sessionPage).toContain(`data-need="${blazers}"`);
      expect(sessionPage).not.toContain('method="post"');
      expect(sessionPage).not.toContain('data-unlocks');
      const page = (
        await get(
          `/wardrobe/wishlist/needs/${blazers}?ownerId=${ownerId}`,
          cookie,
        )
      ).body;
      expect(page).toContain('Navy blazer');
      expect(page).not.toContain('/choose"');
      expect(page).not.toContain('data-unlocks');
      // The review list and its place read the same, with no form (#1393).
      expect(page).toContain('data-review-needs');
      expect(page).toContain('data-review-position');
      expect(page).not.toContain('method="post"');
      expect(sessionPage).toContain('data-review-progress');
    });
  });

  describe('an inbox with only what was set aside', () => {
    it('still lists it under the empty state, to be undone', async () => {
      const cookie = await t.register('aside-only@example.com');
      const asideOwner = await userIdOf(t, 'aside-only@example.com');
      const sessionId = await openSession(t.db, asideOwner);
      const [row] = await t.db
        .insert(optionGroup)
        .values({ ownerId: asideOwner, name: 'A trench coat', sessionId })
        .returning({ id: optionGroup.id });
      expect(
        (
          await decide(t.db, asideOwner, {
            kind: 'dismiss-group',
            groupId: row.id,
            reason: 'not_now',
            note: null,
          })
        ).ok,
      ).toBe(true);
      // Its session finished: no section of its own.
      await transitionSession(t.db, asideOwner, sessionId, { event: 'done' });
      const html = unescapeHtml((await get('/wardrobe/wishlist', cookie)).body);
      expect(html).toContain('Nothing on the wishlist yet');
      expect(html).toContain(`data-set-aside="need:${row.id}"`);
      expect(html).toContain(
        `action="/wardrobe/wishlist/needs/${row.id}/undo"`,
      );
    });
  });

  describe('New from the agent (doc section 9)', () => {
    const seenAt = async () =>
      (
        await t.db
          .select({ seen: user.suggestionsSeenAt })
          .from(user)
          .where(eq(user.id, ownerId))
      )[0].seen;

    it('leaves the bare page byte for byte the same when the seen POST moves suggestions_seen_at', async () => {
      await t.db
        .update(user)
        .set({ suggestionsSeenAt: null })
        .where(eq(user.id, ownerId));
      const before = (await get('/wardrobe/wishlist')).body;
      expect(before).toContain(
        'hx-post="/wardrobe/wishlist/seen" hx-trigger="load" hx-swap="none"',
      );
      expect(before).not.toContain('data-new-from-agent');

      const seen = await post('/wardrobe/wishlist/seen');
      expect(seen.statusCode).toBe(200);
      expect(seen.body).toContain('data-new-from-agent');
      // The visit did move the marker: from never to the newest pick.
      expect(await seenAt()).not.toBeNull();

      expect((await get('/wardrobe/wishlist')).body).toBe(before);
    });

    it('names in the seen POST’s answer, out of band, only the needs with picks since the last look', async () => {
      // Seen everything: an empty slot.
      await post('/wardrobe/wishlist/seen');
      const none = await post('/wardrobe/wishlist/seen');
      expect(none.body).toContain('id="agent-new"');
      expect(none.body).toContain('hx-swap-oob="true"');
      expect(none.body).not.toContain('data-new-from-agent');

      const jackets = await need('A field jacket');
      const jacket = await pick('Waxed field jacket', jackets);
      const fresh = unescapeHtml((await post('/wardrobe/wishlist/seen')).body);
      expect(fresh).toContain(`/wardrobe/wishlist/needs/${jackets}`);
      expect(fresh).toContain('A field jacket');
      expect(fresh).not.toContain('A navy blazer');
      expect((await seenAt())?.getTime()).toBe(
        (await garmentRow(t, jacket))?.suggestedAt?.getTime(),
      );
    });

    it('is two statements: the session, and the marker’s read and move', async () => {
      const record = await recordQueries(() => post('/wardrobe/wishlist/seen'));
      expect(record.statements).toBe(2);
    });
  });

  describe('decisions over HTTP', () => {
    it('This one resolves the need and sets its other options aside, then Undo restores them', async () => {
      const id = await need('A belt');
      const brown = await pick('Brown belt', id, { category: 'accessories' });
      const black = await pick('Black belt', id, { category: 'accessories' });
      const back = `/wardrobe/wishlist/needs/${id}?option=${brown}`;
      const res = await post(`/wardrobe/${brown}/choose`, { returnTo: back });
      expect(res.statusCode).toBe(303);
      expect(res.headers.location).toBe(`${back}&decided=choose&subject=${id}`);
      const resolved = await groupRow(id);
      expect(resolved.status).toBe('resolved');
      expect(resolved.resolvedGarmentId).toBe(brown);
      expect((await garmentRow(t, black))?.dismissedReason).toBe(
        'chose_another',
      );
      expect((await garmentRow(t, brown))?.dismissedAt).toBeNull();

      // A second tap is a stale page: 409, nothing written.
      expect((await post(`/wardrobe/${black}/choose`)).statusCode).toBe(409);

      const undo = await post(`/wardrobe/wishlist/needs/${id}/undo`, {
        returnTo: `/wardrobe/wishlist/needs/${id}`,
      });
      expect(undo.statusCode).toBe(303);
      expect(undo.headers.location).toBe(
        `/wardrobe/wishlist/needs/${id}?decided=undo`,
      );
      expect((await groupRow(id)).status).toBe('open');
      expect((await garmentRow(t, black))?.dismissedAt).toBeNull();
    });

    it('carries the Undo in every decision’s toast, which restores what it took (#1394)', async () => {
      // This one: its toast's Undo is the need's, and brings back the
      // option the choice set aside.
      const id = await need('A scarf for the toast');
      const wool = await pick('Wool scarf', id, { category: 'accessories' });
      const silk = await pick('Silk scarf', id, { category: 'accessories' });
      const page = `/wardrobe/wishlist/needs/${id}`;
      const chose = await post(`/wardrobe/${wool}/choose`, { returnTo: page });
      const choice = await undoFromToast(t, chose.headers.location!);
      expect(choice.action).toBe(`/wardrobe/wishlist/needs/${id}/undo`);
      expect(choice.returnTo).toBe(page);
      expect(choice.path).toBe(page);
      expect(choice.said).toContain('Back on your list');
      expect((await groupRow(id)).status).toBe('open');
      expect((await garmentRow(t, silk))?.dismissedAt).toBeNull();

      // Not for me on an option: the pick's Undo.
      const aside = await post(`/wardrobe/${silk}/dismiss`, {
        reason: 'colour',
        returnTo: page,
      });
      const option = await undoFromToast(t, aside.headers.location!);
      expect(option.action).toBe(`/wardrobe/${silk}/undo`);
      expect((await garmentRow(t, silk))?.dismissedAt).toBeNull();

      // Not this need: the need's Undo.
      const needAside = await post(`${page}/dismiss`, {
        reason: 'not_now',
        returnTo: page,
      });
      expect(needAside.headers.location).toBe(
        `${page}?decided=dismiss-need&subject=${id}`,
      );
      const landed = unescapeHtml(
        (await get(needAside.headers.location!)).body,
      );
      expect(landed).toContain('Need set aside. Your agent learns from it.');
      const needUndo = await undoFromToast(t, needAside.headers.location!);
      expect(needUndo.action).toBe(`${page}/undo`);
      expect((await groupRow(id)).status).toBe('open');

      // Undo itself, and a malformed subject, carry none: never a 400.
      for (const flags of [
        'decided=undo&subject=1',
        `decided=dismiss&subject=0${silk}`,
        'decided=dismiss&subject=x',
        `decided=dismiss&subject=${'9'.repeat(40)}`,
      ]) {
        const res = await get(`${page}?${flags}`);
        expect(res.statusCode).toBe(200);
        expect(res.body).toContain('id="decision-toast"');
        expect(res.body).not.toContain('data-undo-action');
      }
    });

    it('Not for me records the reason and the note, and Undo clears them', async () => {
      const id = await need('A cardigan');
      const cardigan = await pick('Shawl cardigan', id);
      const res = await post(`/wardrobe/${cardigan}/dismiss`, {
        reason: 'too_pricey',
        note: '  Wait for a sale  ',
        returnTo: '/wardrobe/wishlist',
      });
      expect(res.statusCode).toBe(303);
      expect(res.headers.location).toBe(
        `/wardrobe/wishlist?decided=dismiss&subject=${cardigan}`,
      );
      const row = await garmentRow(t, cardigan);
      expect(row?.status).toBe('wishlist');
      expect(row?.dismissedReason).toBe('too_pricey');
      expect(row?.dismissedNote).toBe('Wait for a sale');
      expect(row?.dismissedAt).not.toBeNull();

      expect((await post(`/wardrobe/${cardigan}/undo`)).statusCode).toBe(303);
      const undone = await garmentRow(t, cardigan);
      expect(undone?.dismissedAt).toBeNull();
      expect(undone?.dismissedReason).toBeNull();
      expect(undone?.dismissedNote).toBeNull();
    });

    it('refuses a dismissal without one of the owner’s reasons (400)', async () => {
      const id = await need('A hat');
      const hat = await pick('Felt hat', id, { category: 'accessories' });
      expect((await post(`/wardrobe/${hat}/dismiss`)).statusCode).toBe(400);
      expect(
        (await post(`/wardrobe/${hat}/dismiss`, { reason: 'chose_another' }))
          .statusCode,
      ).toBe(400);
      expect((await garmentRow(t, hat))?.dismissedAt).toBeNull();
    });

    it('Not this need right now sets the need aside with its note, and Undo reopens it', async () => {
      const id = await need('A suit');
      await pick('Grey suit', id);
      const res = await post(`/wardrobe/wishlist/needs/${id}/dismiss`, {
        reason: 'not_now',
        note: 'After the move',
      });
      expect(res.statusCode).toBe(303);
      // Nothing else in its session waits: the session's page (#1393).
      const row = await groupRow(id);
      expect(res.headers.location).toBe(
        `/wardrobe/wishlist/sessions/${row.sessionId}?decided=dismiss-need&subject=${id}`,
      );
      expect(row.status).toBe('dismissed');
      expect(row.dismissedReason).toBe('not_now');
      expect(row.ownerNote).toBe('After the move');
      await post(`/wardrobe/wishlist/needs/${id}/undo`);
      expect((await groupRow(id)).status).toBe('open');
    });

    it('comes back only to a page of this site', async () => {
      const id = await need('Gloves');
      const gloves = await pick('Leather gloves', id, {
        category: 'accessories',
      });
      const res = await post(`/wardrobe/${gloves}/choose`, {
        returnTo: '//evil.example/x',
      });
      expect(res.headers.location).toBe(
        `/wardrobe/${gloves}?decided=choose&subject=${id}`,
      );
    });

    it('is a 404 for another owner’s pick or need, writing nothing', async () => {
      const id = await need('A watch');
      const watch = await pick('Field watch', id, { category: 'accessories' });
      await t.register('other-agent@example.com');
      const cookie = await t.login('other-agent@example.com');
      const as = (url: string, payload: Record<string, string> = {}) =>
        t.inject({ method: 'POST', url, payload, headers: { cookie } });
      expect((await as(`/wardrobe/${watch}/choose`)).statusCode).toBe(404);
      expect(
        (
          await as(`/wardrobe/wishlist/needs/${id}/dismiss`, {
            reason: 'style',
          })
        ).statusCode,
      ).toBe(404);
      expect((await groupRow(id)).status).toBe('open');
    });

    it('Bought it on the chosen pick settles the need', async () => {
      const id = await need('A coat');
      const coat = await pick('Camel coat', id, { category: 'outerwear' });
      const other = await pick('Navy coat', id, { category: 'outerwear' });
      await post(`/wardrobe/${coat}/choose`);
      expect((await get(`/wardrobe/${coat}/bought`)).statusCode).toBe(200);
      const res = await post(`/wardrobe/${coat}/bought`, {
        acquiredOn: t.today(),
        price: '250',
      });
      expect(res.statusCode).toBe(303);
      expect((await garmentRow(t, coat))?.status).toBe('closet');
      expect((await groupRow(id)).resolvedGarmentId).toBe(coat);
      expect((await garmentRow(t, other))?.dismissedReason).toBe(
        'chose_another',
      );

      // Returned it: archived, set aside `returned`, the need open again.
      const returned = await post(`/wardrobe/${coat}/returned`);
      expect(returned.statusCode).toBe(200);
      expect(hxLocationPath(returned)).toBe(
        `/wardrobe/${coat}?decided=returned`,
      );
      const row = await garmentRow(t, coat);
      expect(row?.status).toBe('archived');
      expect(row?.dismissedReason).toBe('returned');
      expect((await groupRow(id)).status).toBe('open');
      // A second Returned is a stale page.
      expect((await post(`/wardrobe/${coat}/returned`)).statusCode).toBe(409);
    });

    it('Bought a different one prefills the closet form from the best pick and settles the need with the new garment', async () => {
      const id = await need('White sneakers');
      const sneaker = await pick('Court sneaker', id, {
        category: 'footwear',
        brand: 'Veja',
      });
      const form = await get(`/wardrobe/new?forNeed=${id}`);
      expect(form.statusCode).toBe(200);
      const html = unescapeHtml(form.body);
      expect(html).toContain('id="garment-bought-for"');
      // The title names the need and the banner comes first (#1399).
      expect(html).toContain('Bought for “White sneakers”');
      expect(html.indexOf('id="garment-bought-for"')).toBeLessThan(
        html.indexOf('name="name"'),
      );
      expect(html).toContain('name="forNeed" value="' + id + '"');
      expect(html).toContain('value="Veja"');

      const res = await post('/wardrobe', {
        name: 'Common Projects',
        category: 'footwear',
        forNeed: String(id),
      });
      expect(res.statusCode).toBe(302);
      expect(res.headers.location).toMatch(/\?decided=boughtFor$/);
      const newId = Number(
        /\/wardrobe\/(\d+)/.exec(String(res.headers.location))![1],
      );
      expect((await garmentRow(t, newId))?.status).toBe('closet');
      const row = await groupRow(id);
      expect(row.status).toBe('resolved');
      expect(row.resolvedGarmentId).toBe(newId);
      expect((await garmentRow(t, sneaker))?.dismissedReason).toBe(
        'chose_another',
      );

      // The need is settled: its form and its post are a 404, nothing stored.
      expect((await get(`/wardrobe/new?forNeed=${id}`)).statusCode).toBe(404);
      const count = await t.db.$count(garment);
      expect(
        (
          await post('/wardrobe', {
            name: 'Again',
            category: 'footwear',
            forNeed: String(id),
          })
        ).statusCode,
      ).toBe(404);
      expect(await t.db.$count(garment)).toBe(count);
    });
  });

  // Production pays a round trip a statement (#156). A decision is the
  // session, then decide's transaction: begin, the owner lock, its one
  // read, its one write, commit. Returned adds the archive's status change
  // (setGarmentStatus: a savepoint, the row locked, the update, released);
  // Bought a different one adds the need's check before anything is
  // stored, the garment's insert, and decide in a savepoint inside it.
  describe('statements per decision', () => {
    const counted = async (work: () => Promise<{ statusCode: number }>) => {
      const record = await recordQueries(async () => {
        const res = await work();
        expect(res.statusCode).toBeLessThan(400);
      });
      return record.statements;
    };

    it('pins This one, Not for me, Undo, a need’s Not for me and Undo, Returned and Bought a different one', async () => {
      const id = await need('A cap');
      const first = await pick('Wool cap', id, { category: 'accessories' });
      const second = await pick('Cotton cap', id, { category: 'accessories' });
      const statements: Record<string, number> = {
        dismiss: await counted(() =>
          post(`/wardrobe/${second}/dismiss`, { reason: 'colour' }),
        ),
        undo: await counted(() => post(`/wardrobe/${second}/undo`)),
        choose: await counted(() => post(`/wardrobe/${first}/choose`)),
        undoNeed: await counted(() =>
          post(`/wardrobe/wishlist/needs/${id}/undo`),
        ),
        dismissNeed: await counted(() =>
          post(`/wardrobe/wishlist/needs/${id}/dismiss`, { reason: 'not_now' }),
        ),
      };
      await post(`/wardrobe/wishlist/needs/${id}/undo`);
      statements.boughtDifferent = await counted(() =>
        post('/wardrobe', {
          name: 'Tweed cap',
          category: 'accessories',
          forNeed: String(id),
        }),
      );
      const returnable = await need('A beanie');
      const beanie = await pick('Ribbed beanie', returnable, {
        category: 'accessories',
      });
      await post(`/wardrobe/${beanie}/bought`, { acquiredOn: t.today() });
      statements.returned = await counted(() =>
        post(`/wardrobe/${beanie}/returned`),
      );
      expect(statements).toEqual({
        dismiss: 6,
        undo: 6,
        choose: 6,
        undoNeed: 6,
        dismissNeed: 6,
        boughtDifferent: 10,
        returned: 10,
      });
    });
  });

  describe('Bought a different one on a chosen need', () => {
    it('is offered beside Bought it, and settles the need, setting the chosen pick aside', async () => {
      const id = await need('A weekend bag');
      const chosen = await pick('Canvas holdall', id, { category: 'bags' });
      await post(`/wardrobe/${chosen}/choose`);
      const page = unescapeHtml(
        (await get(`/wardrobe/wishlist/needs/${id}`)).body,
      );
      const card = page.slice(page.indexOf(`data-option="${chosen}"`));
      expect(card).toMatch(
        new RegExp(
          `/wardrobe/${chosen}/bought"[\\s\\S]*?/wardrobe/new\\?forNeed=${id}"`,
        ),
      );
      // Offline (#1398): Bought it is a guarded link with its reason.
      expect(card).toContain(
        `href="/wardrobe/${chosen}/bought" class="btn btn-primary btn-block" data-needs-network="">Bought it</a><p data-offline-note="" role="note" class="text-xs text-muted">Recording a purchase needs a connection.</p>`,
      );
      // Prefilled from the chosen pick.
      const form = await get(`/wardrobe/new?forNeed=${id}`);
      expect(form.statusCode).toBe(200);
      expect(unescapeHtml(form.body)).toContain('value="bags"');

      const res = await post('/wardrobe', {
        name: 'Leather holdall',
        category: 'bags',
        forNeed: String(id),
      });
      expect(res.statusCode).toBe(302);
      const bought = Number(
        /\/wardrobe\/(\d+)/.exec(String(res.headers.location))![1],
      );
      expect((await groupRow(id)).resolvedGarmentId).toBe(bought);
      expect((await garmentRow(t, chosen))?.dismissedReason).toBe(
        'chose_another',
      );
    });

    it('leads a repeated save of a different one to the garment it made', async () => {
      const id = await need('A sun hat');
      await pick('Straw hat', id, { category: 'accessories' });
      const body = await multipart(
        {},
        {
          photo: {
            data: await jpegPhoto(),
            filename: 'hat.jpg',
            contentType: 'image/jpeg',
          },
        },
      );
      const uploaded = await t.inject({
        method: 'POST',
        url: '/wardrobe/new/photo',
        payload: body.payload,
        headers: body.headers,
      });
      const linkPhoto = new URL(
        String(uploaded.headers.location),
        'http://localhost',
      ).searchParams.get('photo')!;
      const fields = {
        category: 'accessories',
        forNeed: String(id),
        linkPhoto,
      };

      const first = await post('/wardrobe', fields);
      const bought = /\/wardrobe\/(\d+)/.exec(
        String(first.headers.location),
      )![1];
      const again = await post('/wardrobe', fields);
      expect(again.statusCode).toBe(302);
      expect(again.headers.location).toBe(`/wardrobe/${bought}?alreadySaved=1`);
    });

    it('keeps the different one as the answer when a set-aside sibling is bought after it', async () => {
      const id = await need('A rain hat');
      const sibling = await pick('Waxed rain hat', id, {
        category: 'accessories',
      });
      const res = await post('/wardrobe', {
        name: 'Bucket hat',
        category: 'accessories',
        forNeed: String(id),
      });
      const different = Number(
        /\/wardrobe\/(\d+)/.exec(String(res.headers.location))![1],
      );
      expect((await garmentRow(t, sibling))?.dismissedReason).toBe(
        'chose_another',
      );
      const bought = await post(`/wardrobe/${sibling}/bought`, {
        acquiredOn: t.today(),
        price: '60',
      });
      expect(bought.statusCode).toBe(303);
      const row = await garmentRow(t, sibling);
      expect(row?.status).toBe('closet');
      expect(row?.dismissedAt).toBeNull();
      const group = await groupRow(id);
      expect(group.status).toBe('resolved');
      expect(group.resolvedGarmentId).toBe(different);
    });

    it('settles a need once when two phones post a different one together: one garment, the other a 409', async () => {
      const id = await need('A belt bag');
      await pick('Nylon belt bag', id, { category: 'bags' });
      const before = await t.db.$count(garment);
      const [a, b] = await Promise.all(
        ['Sling bag', 'Waist pack'].map((name) =>
          post('/wardrobe', { name, category: 'bags', forNeed: String(id) }),
        ),
      );
      // The loser is refused before anything is stored (404: settled by
      // the time it looked) or by decide under the owner lock (409).
      const [won, lost] = [a.statusCode, b.statusCode].sort();
      expect(won).toBe(302);
      expect([404, 409]).toContain(lost);
      // The refused one rolled back with its garment.
      expect(await t.db.$count(garment)).toBe(before + 1);
      const settled = await groupRow(id);
      const [winner] = [a, b].filter((res) => res.statusCode === 302);
      expect(String(winner.headers.location)).toContain(
        `/wardrobe/${settled.resolvedGarmentId}?`,
      );
    });

    // The race above lands on either refusal; this is its 409 every run,
    // so the branch's coverage does not ride on the scheduler.
    it('refuses a need settled between its check and the save with a 409, the winner kept', async () => {
      const id = await need('A card holder');
      await pick('Slim card holder', id, { category: 'bags' });
      const [first, second] = await Promise.all(
        ['Leather card holder', 'Canvas card holder'].map((name) =>
          createGarment(t, { name, category: 'bags' }),
        ),
      );
      const { withGarment } = await postedDestination(
        t.db,
        { to: 'closet', forNeed: id },
        { ownerId, role: 'OWN', isOwner: true, canView: true, canManage: true },
      );
      // Settled on another phone after the check.
      expect(
        await decide(t.db, ownerId, {
          kind: 'bought',
          garmentId: first,
          groupId: id,
        }),
      ).toMatchObject({ ok: true });
      await expect(
        t.db.transaction((tx) => withGarment!(tx, second)),
      ).rejects.toMatchObject({ statusCode: 409 });
      expect((await groupRow(id)).resolvedGarmentId).toBe(first);
    });

    it('takes one of two different ones decided at once, under the owner lock', async () => {
      const id = await need('A tote');
      await pick('Canvas tote', id, { category: 'bags' });
      const [first, second] = await Promise.all(
        ['Leather tote', 'Nylon tote'].map((name) =>
          createGarment(t, { name, category: 'bags' }),
        ),
      );
      const outcomes = await Promise.all(
        [first, second].map((garmentId) =>
          decide(t.db, ownerId, { kind: 'bought', garmentId, groupId: id }),
        ),
      );
      expect(outcomes.map((o) => o.ok).sort()).toEqual([false, true]);
      expect(outcomes.find((o) => !o.ok)).toEqual({
        ok: false,
        reason: 'not-allowed',
      });
      const settled = await groupRow(id);
      expect([first, second]).toContain(settled.resolvedGarmentId);
    });
  });

  describe('the decision screen (C)', () => {
    let id: number;
    let first: number;
    let second: number;

    beforeAll(async () => {
      id = await need('A navy jumper', '120');
      first = await pick('Merino jumper', id, {
        price: '110',
        brand: 'Uniqlo',
      });
      second = await pick('Cashmere jumper', id, { price: '180' });
    });

    it('shows each option with its price against the budget, unlocks, This one and Not for me in place', async () => {
      const res = await get(`/wardrobe/wishlist/needs/${id}?option=${second}`);
      expect(res.statusCode).toBe(200);
      const html = unescapeHtml(res.body);
      expect(html).toContain('data-need-options');
      expect(html).toContain(`data-option="${first}"`);
      expect(html).toContain(`data-option="${second}"`);
      expect(html).toContain('data-budget="within"');
      expect(html).toContain('data-budget="over"');
      // Unlocks on each option only where they differ: a count every option
      // shares decides nothing and is not said at all (#1393).
      expect(html).not.toContain('data-unlocks-each');
      expect([0, 2]).toContain(html.match(/data-unlocks="/g)?.length ?? 0);
      expect(html).toContain(`action="/wardrobe/${first}/choose"`);
      expect(html).toContain(`action="/wardrobe/${second}/dismiss"`);
      expect(html).toContain('value="too_pricey"');
      // The tapped option is the one centred.
      expect(html).toMatch(
        new RegExp(`data-snap-value="${second}"[^>]*data-selected=""`),
      );
      expect(html).toContain(`action="/wardrobe/wishlist/needs/${id}/dismiss"`);
      expect(html).toContain(`/wardrobe/new?forNeed=${id}`);
    });

    it('is two statements: the session, and the need with its options judged', async () => {
      const record = await recordQueries(() =>
        get(`/wardrobe/wishlist/needs/${id}`),
      );
      expect(record.statements).toBe(2);
    });

    it('a chosen need shows its pick with Bought it and Undo choice', async () => {
      await post(`/wardrobe/${first}/choose`);
      const html = (await get(`/wardrobe/wishlist/needs/${id}`)).body;
      expect(html).toContain('data-need-state="chosen"');
      expect(html).toContain(`/wardrobe/${first}/bought`);
      expect(html).toContain(`action="/wardrobe/wishlist/needs/${id}/undo"`);
      expect(html).not.toContain(`action="/wardrobe/${second}/choose"`);
      await post(`/wardrobe/wishlist/needs/${id}/undo`);
    });

    it('is a 404 for an unknown need', async () => {
      expect((await get('/wardrobe/wishlist/needs/999999')).statusCode).toBe(
        404,
      );
    });
  });

  describe('a suggestion’s page (F)', () => {
    let id: number;
    let first: number;
    let second: number;

    beforeAll(async () => {
      id = await need('A rain coat', '200');
      first = await pick('Mac coat', id, {
        category: 'outerwear',
        price: '180',
      });
      second = await pick('Parka', id, { category: 'outerwear', price: '220' });
    });

    it('says it is the agent’s, links its need, and offers This one as the primary, never Remove', async () => {
      const html = unescapeHtml((await get(`/wardrobe/${first}`)).body);
      expect(html).toContain('data-suggestion-state="open"');
      expect(html).toContain('From your agent');
      expect(html).toContain(`href="/wardrobe/wishlist/needs/${id}"`);
      expect(html).toContain('Stylist: Mac coat goes with your jeans');
      expect(html).toContain(`action="/wardrobe/${first}/choose"`);
      expect(html).toContain('data-other-options');
      expect(html).toContain(`href="/wardrobe/${second}"`);
      expect(html).not.toContain('hx-delete=');
      // Offline (#1398): This one, Not for me and Bought it are disabled
      // with their reason beside them, shown only offline (main.css).
      expect(
        html.match(
          /data-offline-note="" role="note"[^>]*>Deciding needs a connection\./g,
        ),
      ).toHaveLength(2);
      expect(html).toMatch(
        new RegExp(
          `href="/wardrobe/${first}/bought" class="btn btn-ghost btn-sm" data-needs-network=""`,
        ),
      );
      expect(html).toContain('Recording a purchase needs a connection.');
      // Back goes to the need's screen.
      expect(html).toContain(
        `href="/wardrobe/wishlist/needs/${id}" class="btn btn-ghost btn-sm btn-circle"`,
      );
    });

    it('is still three statements: the suggestion joins the context', async () => {
      const record = await recordQueries(() => get(`/wardrobe/${first}`));
      expect(record.statements).toBe(3);
    });

    it('set aside, its primary is Undo; once bought, ⋯ offers Returned it', async () => {
      await post(`/wardrobe/${second}/dismiss`, { reason: 'style' });
      const aside = (await get(`/wardrobe/${second}?decided=dismiss`)).body;
      expect(aside).toContain('data-suggestion-state="set-aside"');
      expect(aside).toContain(`action="/wardrobe/${second}/undo"`);
      expect(aside).toContain('id="decision-toast"');

      await post(`/wardrobe/${first}/bought`, {
        acquiredOn: t.today(),
        price: '',
      });
      const bought = (await get(`/wardrobe/${first}`)).body;
      expect(bought).toContain('data-suggestion-state="bought"');
      expect(bought).toContain(`hx-post="/wardrobe/${first}/returned"`);
    });
  });

  describe('Today’s card, the warm list and the export', () => {
    it('Today’s needs line counts the needs to decide and leads to the inbox', async () => {
      const html = unescapeHtml((await get('/')).body);
      const [, count] = /data-agent-needs="(\d+)"/.exec(html) ?? [];
      expect(Number(count)).toBeGreaterThan(0);
      expect(html).toContain(
        `Your agent has ${count} needs for you to decide on`,
      );
      expect(html).toMatch(
        /href="\/wardrobe\/wishlist" class="btn btn-primary/,
      );
    });
  });

  describe('offline and export', () => {
    it('warms the inbox, its needs’ screens and what is still wanted', async () => {
      const res = await t.inject({ method: 'GET', url: '/offline/warm' });
      const list = res.json<{ pages: string[]; keep: string[] }>();
      expect(list.pages).toContain('/wardrobe/wishlist');
      const needs = list.pages.filter((p) =>
        p.startsWith('/wardrobe/wishlist/needs/'),
      );
      expect(needs.length).toBeGreaterThan(0);
      const [aside] = await t.db
        .select({ id: garment.id })
        .from(garment)
        .where(eq(garment.dismissedReason, 'colour'));
      expect(list.pages).not.toContain(`/wardrobe/${aside.id}`);
      expect(list.keep).toContain(`/wardrobe/${aside.id}`);
    });

    it('exports the needs: their names in the CSV, the groups in the JSON', async () => {
      const csv = await t.inject({
        method: 'GET',
        url: '/wardrobe/export.csv',
      });
      expect(csv.statusCode).toBe(200);
      const header = csv.body.split('\r\n')[0];
      expect(header).toContain('suggestion_group_id');
      expect(header).toContain('option_group');
      expect(csv.body).toContain('A navy blazer');
      const json = await t.inject({
        method: 'GET',
        url: '/wardrobe/export.json',
      });
      const bundle = json.json<{ optionGroups: Record<string, unknown>[] }>();
      const blazer = bundle.optionGroups.find(
        (g) => g.name === 'A navy blazer',
      );
      expect(blazer).toMatchObject({ status: 'open', budget: '300.00' });
      expect(blazer).not.toHaveProperty('owner_id');
    });
  });

  describe('withdrawn by the agent (#1358)', () => {
    let withdrawnNeed: number;
    let withdrawnPick: number;
    let lonePick: number;

    beforeAll(async () => {
      await createAccessToken(t, { name: 'Planner' });
      const [token] = await t.db
        .select({ id: personalAccessToken.id })
        .from(personalAccessToken)
        .where(eq(personalAccessToken.name, 'Planner'));
      withdrawnNeed = await need('A superseded coat');
      withdrawnPick = await pick('Superseded coat', withdrawnNeed);
      lonePick = await createWishlistItem(t, { name: 'Superseded lone pick' });
      await markSuggestion(t.db, ownerId, lonePick, {
        tokenId: token.id,
        groupId: null,
        note: null,
        rank: null,
      });
      for (const decision of [
        { kind: 'withdraw-group', groupId: withdrawnNeed, tokenId: token.id },
        { kind: 'withdraw-pick', garmentId: lonePick, tokenId: token.id },
      ] as const) {
        expect((await decide(t.db, ownerId, decision)).ok).toBe(true);
      }
    });

    it('lists it last, apart from what was set aside, by the token’s name with Undo', async () => {
      const html = unescapeHtml((await get('/wardrobe/wishlist')).body);
      expect(sectionOrder(html).at(-1)).toBe('withdrawn');
      const withdrawn = html.slice(
        html.indexOf('data-inbox-section="withdrawn"'),
      );
      expect(withdrawn).toContain(`data-set-aside="need:${withdrawnNeed}"`);
      expect(withdrawn).toContain(`data-set-aside="pick:${lonePick}"`);
      // A withdrawn need's options come back with it: no row of their own.
      expect(withdrawn).not.toContain(`data-set-aside="pick:${withdrawnPick}"`);
      expect(withdrawn).toContain('Withdrawn by Planner');
      expect(
        html.slice(0, html.indexOf('data-inbox-section="withdrawn"')),
      ).not.toContain('Superseded');
      // The pick's own page: the need's Undo, said as the agent's.
      const page = unescapeHtml((await get(`/wardrobe/${withdrawnPick}`)).body);
      expect(page).toContain('Withdrawn by Planner');
      expect(page).toContain(`/wardrobe/wishlist/needs/${withdrawnNeed}/undo`);
    });

    it('is not warmed (only kept), and exports its reason without the token', async () => {
      const res = await t.inject({ method: 'GET', url: '/offline/warm' });
      const list = res.json<{ pages: string[]; keep: string[] }>();
      expect(list.pages).not.toContain(
        `/wardrobe/wishlist/needs/${withdrawnNeed}`,
      );
      expect(list.pages).not.toContain(`/wardrobe/${withdrawnPick}`);
      expect(list.keep).toContain(`/wardrobe/${withdrawnPick}`);
      const json = await t.inject({
        method: 'GET',
        url: '/wardrobe/export.json',
      });
      const bundle = json.json<{
        optionGroups: Record<string, unknown>[];
        garments: Record<string, unknown>[];
      }>();
      const exported = bundle.optionGroups.find((g) => g.id === withdrawnNeed);
      expect(exported).toMatchObject({
        status: 'dismissed',
        dismissed_reason: 'withdrawn',
      });
      expect(exported).not.toHaveProperty('withdrawn_by_token_id');
      const coat = bundle.garments.find((g) => g.id === withdrawnPick);
      expect(coat).toMatchObject({ dismissed_reason: 'withdrawn' });
      expect(coat).not.toHaveProperty('withdrawn_by_token_id');
    });
  });

  // Styling sessions (#1359 PR B2; docs/plans/2026-11-30-styling-sessions.md,
  // sections 6.1 to 6.5): the inbox's card per session (#1397), a session's
  // page, the past list, the moves' toast and its Undo, the warm list. The
  // moves' rows are styling-sessions.spec.ts's.
  // The review queue (#1393; docs/plans/2026-12-15-session-review.md,
  // sections 4.1 to 4.3): the session page as the list, the need page as
  // the detail, and a decision leading on to the next need that waits.
  describe('reviewing a session (#1393)', () => {
    let session: number;
    let coat: number;
    let coatPick: number;
    let coatOther: number;
    let knit: number;
    let knitPick: number;
    let gloves: number;
    let scarf: number;
    let scarfPick: number;
    const sessionPath = () => `/wardrobe/wishlist/sessions/${session}`;
    const needPath = (id: number) => `/wardrobe/wishlist/needs/${id}`;

    beforeAll(async () => {
      session = await openSession(t.db, ownerId, 'Winter review');
      // Created in this order: the agent's order, whatever they unlock.
      coat = await need('A camel overcoat', '400', session);
      coatOther = await pick('Raglan coat', coat, { rank: 2 });
      coatPick = await pick('Camel wool overcoat', coat, { rank: 1 });
      // The size and a two-line note, as suggest_garment would store them.
      await asFixture(t.db, (tx) =>
        tx
          .update(garment)
          .set({
            size: 'M',
            suggestionNote:
              'Wool and cashmere, true to size.\nGoes with the grey flannels.',
          })
          .where(eq(garment.id, coatPick)),
      );
      knit = await need('A charcoal knit', '120', session);
      knitPick = await pick('Zip-neck knit', knit, { rank: 1 });
      gloves = await need('Leather gloves', '90', session);
      scarf = await need('A navy scarf', '70', session);
      scarfPick = await pick('Wool scarf', scarf, {
        rank: 1,
        category: 'accessories',
      });
    });

    it('lists every need in the agent’s order, with its pick, the first line of its note and the progress', async () => {
      const html = unescapeHtml((await get(sessionPath())).body);
      const rows = [
        ...html.matchAll(/data-need="(\d+)" data-standing="([a-z-]+)"/g),
      ];
      expect(rows.map((m) => [Number(m[1]), m[2]])).toEqual([
        [coat, 'to-decide'],
        [knit, 'to-decide'],
        [gloves, 'looking'],
        [scarf, 'to-decide'],
      ]);
      expect(html).toContain('0 of 4 needs decided');
      const coatRow = html.slice(
        html.indexOf(`data-need="${coat}"`),
        html.indexOf(`data-need="${knit}"`),
      );
      expect(coatRow).toContain(`data-row-pick="${coatPick}"`);
      expect(coatRow).toContain('Camel wool overcoat');
      expect(coatRow).toContain('Wool and cashmere, true to size.');
      expect(coatRow).not.toContain('grey flannels');
      expect(coatRow).toContain('Up to $400.00');
      // Still looking: a labelled one-tap Not now, back to this page.
      const glovesRow = html.slice(
        html.indexOf(`data-need="${gloves}"`),
        html.indexOf(`data-need="${scarf}"`),
      );
      expect(glovesRow).toContain(`action="${needPath(gloves)}/dismiss"`);
      expect(glovesRow).toContain(`value="${sessionPath()}"`);
      // The session's move comes last, named for what it takes.
      expect(html.indexOf('data-session-foot')).toBeGreaterThan(
        html.indexOf(`data-need="${scarf}"`),
      );
      expect(html).toContain('Set aside the whole session');
    });

    it('marks the agent’s pick, shows the size to buy and the whole note, and says where the need sits', async () => {
      const html = unescapeHtml((await get(needPath(coat))).body);
      // The agent's order: its pick first, marked.
      expect(html.indexOf(`data-option="${coatPick}"`)).toBeLessThan(
        html.indexOf(`data-option="${coatOther}"`),
      );
      const card = html.slice(
        html.indexOf(`data-option="${coatPick}"`),
        html.indexOf(`data-option="${coatOther}"`),
      );
      expect(card).toContain('data-agent-pick');
      expect(card).toContain('Size to buy: M');
      expect(card).toContain('Goes with the grey flannels.');
      expect(html).toContain('1 of 4');
      expect(html).toContain(
        `href="${needPath(knit)}" class="btn btn-ghost btn-sm" rel="next"`,
      );
      // The list beside it from lg: the session page's rows, this one current.
      expect(html).toContain('data-layout="review"');
      expect(html).toMatch(
        new RegExp(`href="${needPath(coat)}"[^>]*aria-current="page"`),
      );
      // Not for me (#1394): the reasons first, one required choice, then
      // the optional note, then one Send; a reason alone submits nothing.
      const notForMe = card.slice(
        card.indexOf(`/wardrobe/${coatPick}/dismiss`),
      );
      const form = notForMe.slice(0, notForMe.indexOf('</form>'));
      expect(
        form.match(/type="radio" name="reason"[^>]*required/g),
      ).toHaveLength(6);
      expect(form.indexOf('name="reason"')).toBeLessThan(
        form.indexOf('name="note"'),
      );
      expect(form.match(/type="submit"/g)).toHaveLength(1);
      // This one and Not for me send no returnTo: the route leads on.
      const choose = card.slice(card.indexOf(`/wardrobe/${coatPick}/choose`));
      expect(choose.slice(0, choose.indexOf('</form>'))).not.toContain(
        'name="returnTo"',
      );
    });

    it('leads each decision on to the next need that waits, and lands on the session once none does', async () => {
      // One option of two set aside: the need still waits, so it stays.
      const other = await post(`/wardrobe/${coatOther}/dismiss`, {
        reason: 'style',
      });
      expect(other.headers.location).toBe(
        `${needPath(coat)}?decided=dismiss&subject=${coatOther}`,
      );
      // Chosen: on to the next.
      const chose = await post(`/wardrobe/${coatPick}/choose`);
      expect(chose.statusCode).toBe(303);
      expect(chose.headers.location).toBe(
        `${needPath(knit)}?decided=choose&subject=${coat}`,
      );
      // Its only option set aside: past the one still looking, to the last.
      const knitAside = await post(`/wardrobe/${knitPick}/dismiss`, {
        reason: 'too_pricey',
      });
      expect(knitAside.headers.location).toBe(
        `${needPath(scarf)}?decided=dismiss&subject=${knitPick}`,
      );
      // A page that sends returnTo still gets it back.
      const sent = await post(`/wardrobe/${scarfPick}/dismiss`, {
        reason: 'colour',
        returnTo: sessionPath(),
      });
      expect(sent.headers.location).toBe(
        `${sessionPath()}?decided=dismiss&subject=${scarfPick}`,
      );
      await post(`/wardrobe/${scarfPick}/undo`);
      // The last need set aside: nothing waits, the session's page.
      const last = await post(`${needPath(scarf)}/dismiss`, {
        reason: 'not_now',
      });
      expect(last.headers.location).toBe(
        `${sessionPath()}?decided=dismiss-need&subject=${scarf}`,
      );

      const html = unescapeHtml((await get(sessionPath())).body);
      // Chosen and set aside are decided; the knit (its option gone) and
      // the gloves still wait on the agent.
      expect(html).toContain('2 of 4 needs decided');
      expect(html).toContain(`data-need="${coat}" data-standing="chosen"`);
      expect(html).toContain('You chose Camel wool overcoat');
      expect(html).toContain(`data-need="${knit}" data-standing="looking"`);
      expect(html).toContain(`data-need="${scarf}" data-standing="set-aside"`);
    });

    it('is two statements each, the list folded into the page’s one read', async () => {
      for (const url of [sessionPath(), needPath(coat)]) {
        const record = await recordQueries(() => get(url));
        expect(record.statements, url).toBe(2);
      }
    });
  });

  describe('styling sessions (#1359)', () => {
    let busy: number;
    let fresh: number;
    let idle: number;
    let busyNeed: number;
    let freshNeed: number;

    beforeAll(async () => {
      // The specs above leave a session per need open: the owner settles
      // them, so an Undo here stays under MAX_OPEN_SESSIONS.
      const open = await t.db
        .select({ id: stylingSession.id })
        .from(stylingSession)
        .where(
          and(
            eq(stylingSession.ownerId, ownerId),
            eq(stylingSession.state, 'open'),
          ),
        );
      for (const { id } of open) {
        const aside = await transitionSession(t.db, ownerId, id, {
          event: 'set-aside',
        });
        if (!aside.ok)
          await transitionSession(t.db, ownerId, id, { event: 'done' });
      }
      busy = await openSession(t.db, ownerId, 'Autumn office layers');
      busyNeed = await need('An office blazer', '300', busy);
      await pick('Charcoal blazer', busyNeed);
      fresh = await openSession(t.db, ownerId, 'A weekend away');
      freshNeed = await need('A travel duffel', '200', fresh);
      await pick('Waxed duffel', freshNeed, { category: 'accessories' });
      // Nothing of it waits: its need is chosen, in Ready to buy.
      idle = await openSession(t.db, ownerId, 'Running kit');
      const shoes = await need('Running shoes', '150', idle);
      const shoe = await pick('Trail runners', shoes, {
        category: 'footwear',
      });
      await decide(t.db, ownerId, { kind: 'choose', garmentId: shoe });
      // The busy session reported last: its round is its newest activity.
      await t.db.insert(agentRound).values({
        ownerId,
        sessionId: busy,
        summary: 'Three layers for the office',
        questions: ['Do you wear wool?'],
      });
    });

    const sectionOf = (html: string, id: number) => {
      const start = html.indexOf(`data-session="${id}"`);
      return html.slice(start, html.indexOf('</li>', start));
    };

    it('gives each session a card, newest activity first, with its progress, summary, open questions and one move', async () => {
      const html = unescapeHtml((await get('/wardrobe/wishlist')).body);
      const order = [busy, fresh, idle].sort(
        (a, b) =>
          html.indexOf(`data-session="${a}"`) -
          html.indexOf(`data-session="${b}"`),
      );
      expect(order).toEqual([busy, idle, fresh]);
      const busyCard = sectionOf(html, busy);
      expect(busyCard).toContain('Autumn office layers');
      expect(busyCard).toContain('0 of 1 need decided');
      expect(busyCard).toContain('Three layers for the office');
      expect(busyCard).toContain('data-open-questions="1"');
      expect(busyCard).toContain('1 question for you');
      // Its needs and questions are its page's; Review leads there, and
      // setting the whole session aside is its page's too.
      expect(busyCard).not.toContain(`data-need="${busyNeed}"`);
      expect(busyCard).not.toContain('Do you wear wool?');
      expect(busyCard).toContain(
        `href="/wardrobe/wishlist/sessions/${busy}" class="btn btn-primary btn-sm"`,
      );
      expect(busyCard).not.toContain('data-session-move');
      // Nothing waits: Done, never Review; its need is in Ready to buy,
      // badged with the session.
      const idleCard = sectionOf(html, idle);
      expect(idleCard).toContain('data-session-move="done"');
      expect(idleCard).not.toContain('data-session-review');
      expect(html.slice(html.indexOf('data-inbox-section="ready"'))).toContain(
        `data-session-link="${idle}"`,
      );
    });

    it('stops counting a question once the owner answers it, and again once that answer is withdrawn', async () => {
      const [round] = await t.db
        .select({ id: agentRound.id })
        .from(agentRound)
        .where(eq(agentRound.sessionId, busy));
      const count = async () =>
        sectionOf(
          unescapeHtml((await get('/wardrobe/wishlist')).body),
          busy,
        ).match(/data-open-questions="(\d+)"/)?.[1] ?? '0';
      expect(await count()).toBe('1');
      const asked = await post('/requests', {
        body: 'Yes, merino',
        subjectKind: 'session',
        subjectId: String(busy),
        answersRound: String(round.id),
        answersQuestion: '1',
      });
      expect(asked.statusCode).toBe(303);
      expect(await count()).toBe('0');
      const [answer] = await t.db
        .select({ id: agentRequest.id })
        .from(agentRequest)
        .where(eq(agentRequest.answersRoundId, round.id));
      expect((await post(`/requests/${answer.id}/withdraw`)).statusCode).toBe(
        303,
      );
      expect(await count()).toBe('1');
    });

    it('Set aside lands with a toast whose Undo, an htmx post, opens the session again', async () => {
      const res = await post(`/wardrobe/wishlist/sessions/${fresh}/set-aside`, {
        returnTo: '/wardrobe/wishlist',
      });
      expect(res.statusCode).toBe(303);
      expect(res.headers.location).toBe(
        `/wardrobe/wishlist?decided=session-set-aside&subject=${fresh}`,
      );
      const landed = unescapeHtml((await get(res.headers.location!)).body);
      expect(landed).toContain('Session set aside');
      expect(landed).toContain(
        `data-undo-action="/wardrobe/wishlist/sessions/${fresh}/undo"`,
      );
      expect(landed).toContain(
        'data-undo-fields="{"returnTo":"/wardrobe/wishlist"}"',
      );
      // Set aside: gone from the inbox, counted among the past.
      expect(landed).not.toContain(`data-session="${fresh}"`);
      expect(landed).toMatch(/data-past-sessions="\d+"/);
      // A malformed ?subject= is no Undo, never a 400.
      const odd = await get(
        '/wardrobe/wishlist?decided=session-set-aside&subject=x',
      );
      expect(odd.statusCode).toBe(200);
      expect(odd.body).not.toContain('data-undo-action');

      const undo = await t.inject({
        method: 'POST',
        url: `/wardrobe/wishlist/sessions/${fresh}/undo`,
        headers: { 'hx-request': 'true' },
        payload: { returnTo: '/wardrobe/wishlist' },
      });
      expect(undo.statusCode).toBe(200);
      expect(hxLocationPath(undo)).toBe('/wardrobe/wishlist');
      expect(String(undo.headers['hx-trigger'])).toContain(
        'Session open again',
      );
      const [row] = await t.db
        .select({ state: stylingSession.state })
        .from(stylingSession)
        .where(eq(stylingSession.id, fresh));
      expect(row.state).toBe('open');
      expect((await groupRow(freshNeed)).status).toBe('open');
    });

    it('a session’s page: its rounds, needs and move; once past, the verdict and Undo, and no need’s own Undo for what went with it', async () => {
      const open = unescapeHtml(
        (await get(`/wardrobe/wishlist/sessions/${busy}`)).body,
      );
      expect(open).toContain('<title>Autumn office layers');
      expect(open).toContain('data-session-rounds');
      expect(open).toContain('Three layers for the office');
      expect(open).toContain(`data-need="${busyNeed}"`);
      expect(open).toContain('data-session-move="set-aside"');

      await post(`/wardrobe/wishlist/sessions/${busy}/set-aside`);
      const past = unescapeHtml(
        (await get(`/wardrobe/wishlist/sessions/${busy}`)).body,
      );
      expect(past).toContain('data-session-verdict="set_aside"');
      expect(past).toContain('Set aside on ');
      expect(past).toContain(
        `action="/wardrobe/wishlist/sessions/${busy}/undo"`,
      );
      // Its row says it went with the session, which counts as undecided.
      expect(past).toContain(
        `data-need="${busyNeed}" data-standing="set-aside"`,
      );
      expect(past).toContain('Set aside with its session');
      expect(past).toContain('data-decided="0/1"');
      // Only the session's Undo brings it back while the session is past.
      expect(past).not.toContain(`/wardrobe/wishlist/needs/${busyNeed}/undo`);
      await post(`/wardrobe/wishlist/sessions/${busy}/undo`);
    });

    it('lists past sessions, newest verdict first, with what became of their needs; a bad cursor is the first page', async () => {
      await post(`/wardrobe/wishlist/sessions/${idle}/done`);
      const html = unescapeHtml(
        (await get('/wardrobe/wishlist/sessions')).body,
      );
      expect(html).toContain(`data-session-row="${idle}"`);
      expect(html).toContain('Running kit');
      expect(html).toContain('Done on ');
      expect(html).toContain('1 chosen');
      expect(html).not.toContain(`data-session-row="${busy}"`);
      expect(
        (await get('/wardrobe/wishlist/sessions?before=nope')).body,
      ).toContain(`data-session-row="${idle}"`);
      await post(`/wardrobe/wishlist/sessions/${idle}/undo`);
    });

    it('is two statements each: the session page and the past list', async () => {
      for (const url of [
        `/wardrobe/wishlist/sessions/${busy}`,
        '/wardrobe/wishlist/sessions',
      ]) {
        const record = await recordQueries(() => get(url));
        expect(record.statements, url).toBe(2);
      }
    });

    it('warms the open sessions’ pages and only keeps a past one’s', async () => {
      await post(`/wardrobe/wishlist/sessions/${idle}/done`);
      const list = (
        await t.inject({ method: 'GET', url: '/offline/warm' })
      ).json<{ pages: string[]; keep: string[] }>();
      expect(list.pages).toContain(`/wardrobe/wishlist/sessions/${busy}`);
      expect(list.pages).not.toContain(`/wardrobe/wishlist/sessions/${idle}`);
      expect(list.keep).toContain(`/wardrobe/wishlist/sessions/${idle}`);
      await post(`/wardrobe/wishlist/sessions/${idle}/undo`);
    });
  });
});
