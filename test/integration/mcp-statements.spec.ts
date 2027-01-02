import { PassThrough, Readable } from 'node:stream';
import { and, asc, desc, eq, isNotNull, ne, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  capsule,
  garment,
  garmentRepair,
  outfit,
  outfitCalendar,
  outfitSlot,
  personalAccessToken,
  trip,
  wardrobeShare,
} from '../../src/db/schema';
import { runSeed } from '../../src/seed/seed';
import { addDays } from '../../src/calendar-date';
import {
  addInspirationPiece,
  saveInspiration,
} from '../../src/web/inspiration/queries';
import { avoidPair } from '../../src/web/gallery/queries';
import { createOptionGroup } from '../../src/web/wishlist/decisions';
import { MCP_WRITES } from '../../src/web/api/operations';
import { transitionRequest } from '../../src/web/requests/request-actions';
import {
  FULL_SCOPE,
  type TokenScope,
} from '../../src/web/auth/personal-tokens';
import { mcpTools } from '../../src/web/mcp/tools';
import { recordStatements } from '../support/query-recorder';
import {
  STUB_WEATHER_NOW,
  startWeatherStub,
  type WeatherStub,
} from '../support/weather-stub';
import {
  createTestApp,
  recordQueries,
  type TestApp,
  userIdOf,
  asFixture,
} from './harness';
import {
  html,
  jpeg,
  type LinkSites,
  productShot,
  startLinkSites,
} from './link-sites';
import {
  callTool,
  mcpRequest,
  mintToken,
  openSession,
  scopeFields,
} from './mcp';

/**
 * What each MCP tool costs in statements (#172): production reaches
 * Postgres over a link that costs a round trip per statement (#156), so
 * the count is the latency. Theo (the demo persona) calls every tool as
 * the page audit does (`npm run audit:pages -- --only '#172'`): with the
 * weather on, each call made once untimed and then counted, so a write
 * counts its repeat and a forecast is warm. Every count includes the
 * token's own read (authenticateToken). The tools' behaviour is mcp.spec,
 * mcp-agent.spec and mcp-photos.spec's; this one pins
 * the statements, and proves the reads #172 dropped are gone. With every
 * tool's arguments at hand it also holds the token scopes (#701): a
 * read-only token's reads write nothing, an own-wardrobe-only token is
 * refused every shared wardrobe.
 */

const DEMO_EMAIL = 'demo@closet.invalid';
const DEMO_PASSWORD = 'Closet-demo-1';

/**
 * The token's last-use mark is written at most once a minute
 * (authenticateToken), so whether a call pays it depends on the clock:
 * counts leave it out.
 */
const LAST_USED = /^update "personal_access_token"/;

describe('MCP statements per tool (#172)', () => {
  let t: TestApp;
  let stub: WeatherStub;
  let sites: LinkSites;
  /** Theo's tokens, taken in turn: /mcp allows 120 calls a minute per token. */
  const tokens: string[] = [];
  let turn = 0;
  let today: string;
  const ids = {
    theo: 0,
    dana: 0,
    garment: 0,
    other: 0,
    copies: 0,
    wishlist: 0,
    outfit: 0,
    outfitGarments: [] as number[],
    capsule: 0,
    danaCapsule: 0,
    trip: 0,
    /** The styling session the suggestion writes name (#1359). */
    session: 0,
    need: 0,
    /** Open needs withdraw_suggestion takes, one a call. */
    withdrawable: [] as number[],
    /** Open sessions withdraw_session takes, one a call. */
    withdrawableSessions: [] as number[],
    /** An agent's entries unplan_outfit takes, one a call. */
    unplannable: [] as number[],
    look: 0,
    claimable: 0,
  };
  let lookSets = 0;
  let fittingSet = 0;
  /** ifFits' proposals, one a call: closet triples with the wishlist item. */
  const fittingSets = [
    () => [ids.garment, ids.other, ids.wishlist],
    () => [ids.other, ids.copies, ids.wishlist],
  ];
  /** A closet garment with the wishlist item: a new set at every call. */
  const lookSet = () => [
    [ids.garment, ids.other, ids.copies][lookSets++ % 3],
    ids.wishlist,
  ];

  /** A tee's product page (a JSON-LD product with a photo and a price). */
  const teePage = () =>
    html(`<!doctype html><html><head><title>Pocket Tee</title>
      <script type="application/ld+json">${JSON.stringify({
        '@type': 'Product',
        name: 'Heavyweight Pocket Tee',
        brand: { '@type': 'Brand', name: 'Studio Knit' },
        color: 'Navy',
        image: [sites.url('/img/tee.jpg')],
        offers: { price: '48.00', priceCurrency: 'USD' },
      })}</script></head><body></body></html>`);

  beforeAll(async () => {
    // The seed's history and the stub's weather are both the date's.
    vi.useFakeTimers({ toFake: ['Date'], now: STUB_WEATHER_NOW });
    stub = await startWeatherStub();
    sites = await startLinkSites();
    sites.serve('/img/tee.jpg', jpeg(await productShot('#223355')));
    sites.serve('/products/tee', teePage());
    t = await createTestApp(
      { WEATHER_ENABLED: 'true' },
      { weather: stub.options, outboundFetch: sites.outboundFetch },
    );
    let stdout = '';
    const output = new PassThrough();
    output.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
    const status = await runSeed({
      args: ['--persona', 'demo', '--persona', 'sparse', '--password-stdin'],
      db: t.db,
      photos: t.photos,
      logger: t.logger,
      timeZone: 'America/New_York',
      weatherEnabled: true,
      input: Readable.from([`${DEMO_PASSWORD}\n`]),
      output,
      errors: new PassThrough(),
      now: new Date(),
    });
    expect(status, stdout).toBe(0);
    today = t.today();
    const cookie = await t.login(DEMO_EMAIL, DEMO_PASSWORD);
    for (let i = 0; i < 4; i++) {
      const res = await t.inject({
        method: 'POST',
        url: '/auth/tokens',
        payload: {
          name: `Statements ${i}`,
          currentPassword: DEMO_PASSWORD,
          ...scopeFields(FULL_SCOPE),
        },
        headers: { cookie },
      });
      expect(res.statusCode).toBe(200);
      tokens.push(/closet_[A-Za-z0-9_-]{43}/.exec(res.body)![0]);
    }
    await findIds();
  }, 180_000);

  afterAll(async () => {
    vi.useRealTimers();
    await t?.cleanup();
    await stub?.close();
    await sites?.close();
  });

  async function findIds() {
    ids.theo = await userIdOf(t, DEMO_EMAIL);
    ids.look = await saveInspiration(t.db, ids.theo, null, {
      title: 'Statements look',
      sourceUrl: sites.url('/products/tee'),
    });
    await addInspirationPiece(t.db, ids.look, ids.theo, {
      role: 'top',
      type: 't-shirt',
      colors: ['blue'],
      pattern: null,
    });
    const [repaired] = await t.db
      .select({ id: garment.id })
      .from(garmentRepair)
      .innerJoin(garment, eq(garment.id, garmentRepair.garmentId))
      .where(and(eq(garment.ownerId, ids.theo), eq(garment.status, 'closet')))
      .orderBy(asc(garmentRepair.id))
      .limit(1);
    ids.garment = repaired.id;
    const closet = await t.db
      .select({ id: garment.id })
      .from(garment)
      .where(
        and(
          eq(garment.ownerId, ids.theo),
          eq(garment.status, 'closet'),
          ne(garment.id, ids.garment),
        ),
      )
      .orderBy(asc(garment.id))
      .limit(2);
    [ids.other, ids.copies] = closet.map((row) => row.id);
    // ifFits' misfit (#1491): a pair said to clash, which no other case
    // proposes together.
    if (
      (await avoidPair(t.db, ids.theo, ids.garment, ids.copies)) !== 'added'
    ) {
      throw new Error('The statements clash exists');
    }
    // The newest closet garments, which no other case names: a proposal
    // each call (a garment in a pending proposal is refused).
    const proposable = await t.db
      .select({ id: garment.id })
      .from(garment)
      .where(and(eq(garment.ownerId, ids.theo), eq(garment.status, 'closet')))
      .orderBy(desc(garment.id))
      .limit(2);
    proposalPool.push(...proposable.map((row) => row.id));
    const [wished] = await t.db
      .select({ id: garment.id })
      .from(garment)
      .where(and(eq(garment.ownerId, ids.theo), eq(garment.status, 'wishlist')))
      .orderBy(asc(garment.id))
      .limit(1);
    ids.wishlist = wished.id;
    const [token] = await t.db
      .select({ id: personalAccessToken.id })
      .from(personalAccessToken)
      .where(eq(personalAccessToken.userId, ids.theo))
      .orderBy(asc(personalAccessToken.id))
      .limit(1);
    ids.session = await openSession(t, ids.theo, token.id, 'Statements');
    const need = await createOptionGroup(t.db, ids.theo, {
      name: 'Statements need',
      budget: null,
      note: null,
      tokenId: token.id,
      sessionId: ids.session,
    });
    if (!need.ok) throw new Error('The statements need exists');
    ids.need = need.id;
    for (const name of ['Statements withdrawn 1', 'Statements withdrawn 2']) {
      const withdrawable = await createOptionGroup(t.db, ids.theo, {
        name,
        budget: null,
        note: null,
        tokenId: token.id,
        sessionId: ids.session,
      });
      if (!withdrawable.ok) throw new Error(`${name} exists`);
      ids.withdrawable.push(withdrawable.id);
    }
    for (const title of ['Statements retired 1', 'Statements retired 2']) {
      ids.withdrawableSessions.push(
        await openSession(t, ids.theo, token.id, title),
      );
    }
    const worn = sql<number>`count(*)`;
    const [favourite] = await t.db
      .select({ id: outfit.id, worn })
      .from(outfit)
      .innerJoin(outfitCalendar, eq(outfitCalendar.outfitId, outfit.id))
      .where(
        and(eq(outfit.ownerId, ids.theo), isNotNull(outfitCalendar.wornAt)),
      )
      .groupBy(outfit.id)
      .orderBy(desc(worn), asc(outfit.id))
      .limit(1);
    ids.outfit = favourite.id;
    const agents = await asFixture(t.db, (tx) =>
      tx
        .insert(outfitCalendar)
        .values(
          [300, 301].map((ahead) => ({
            ownerId: ids.theo,
            outfitId: ids.outfit,
            day: day(ahead),
            occasion: 'all-day' as const,
            plannedBy: 'agent' as const,
            plannedByTokenId: token.id,
          })),
        )
        .returning({ id: outfitCalendar.id }),
    );
    ids.unplannable.push(...agents.map((row) => row.id));
    const slots = await t.db
      .select({ garmentId: outfitSlot.garmentId })
      .from(outfitSlot)
      .where(
        and(
          eq(outfitSlot.outfitId, ids.outfit),
          isNotNull(outfitSlot.garmentId),
        ),
      )
      .orderBy(asc(outfitSlot.position));
    ids.outfitGarments = slots.map((slot) => slot.garmentId!);
    const [office] = await t.db
      .select({ id: capsule.id })
      .from(capsule)
      .where(and(eq(capsule.ownerId, ids.theo), eq(capsule.name, 'Office')));
    ids.capsule = office.id;
    const [firstTrip] = await t.db
      .select({ id: trip.id })
      .from(trip)
      .where(eq(trip.ownerId, ids.theo))
      .orderBy(asc(trip.id))
      .limit(1);
    ids.trip = firstTrip.id;
    const [share] = await t.db
      .select({ danaId: wardrobeShare.grantorId })
      .from(wardrobeShare)
      .where(eq(wardrobeShare.granteeId, ids.theo));
    ids.dana = share.danaId;
    const [danas] = await asFixture(t.db, (tx) =>
      tx
        .insert(capsule)
        .values({ ownerId: ids.dana, name: 'Dana’s own' })
        .returning({ id: capsule.id }),
    );
    ids.danaCapsule = danas.id;
    await seedRequests();
  }

  /**
   * Theo's open requests (#1287): the list's subjects (a garment, a trip, a
   * need), the one claim_agent_request claims, and a pool answered one per
   * call (an answer repeated is refused: "Already answered").
   */
  const answerPool: number[] = [];
  /** A new brand per profile proposal (#1492): one waiting is refused. */
  let brands = 0;
  /** A closet garment per propose_housekeeping call (#1384). */
  const proposalPool: number[] = [];
  async function seedRequests() {
    const asker = { userId: ids.theo, surface: 'page' } as const;
    const ask = async (
      subject: { kind: 'garment' | 'trip' | 'need'; id: number } | null,
    ) =>
      (
        await transitionRequest({ db: t.db, logger: t.logger }, asker, {
          kind: 'ask',
          body: 'Statements request',
          subject,
          clientId: null,
        })
      ).id;
    // Two garments: a per-row read would add a statement per request.
    await ask({ kind: 'garment', id: ids.garment });
    await ask({ kind: 'garment', id: ids.other });
    await ask({ kind: 'garment', id: ids.copies });
    await ask({ kind: 'trip', id: ids.trip });
    await ask({ kind: 'need', id: ids.need });
    ids.claimable = await ask(null);
    for (let i = 0; i < 6; i += 1) answerPool.push(await ask(null));
    // A follow-up listed, so its earlier exchange is read in the same statement.
    const answered = await ask(null);
    const deps = { db: t.db, logger: t.logger };
    const minted = await mintToken(t, ids.theo, 'Replies');
    if (!minted.created) throw new Error(`no token: ${minted.reason}`);
    await transitionRequest(deps, asker, {
      kind: 'answer',
      id: answered,
      tokenId: minted.id,
      answer: 'Which?',
    });
    await transitionRequest(deps, asker, {
      kind: 'ask',
      body: 'Statements reply',
      subject: null,
      followsId: answered,
      clientId: null,
    });
  }

  const day = (offset: number) => addDays(today, offset);

  /**
   * The tool called once (a write's first effect, a forecast's first
   * fetch), then again, counted: the statements of the second call, the
   * token's last-use mark left out (LAST_USED). `againArgs` for a write
   * that refuses its own repeat (create_plan's name is taken by then).
   */
  async function statementsOf(
    name: string,
    args: Record<string, unknown>,
    againArgs = args,
  ) {
    const token = tokens[turn++ % tokens.length];
    const first = await callTool(t, token, name, args);
    expect(first.isError, JSON.stringify(first.value)).toBe(false);
    const record = await recordQueries(async () => {
      const again = await callTool(t, token, name, againArgs);
      expect(again.isError, JSON.stringify(again.value)).toBe(false);
    });
    return record.sql.filter((statement) => !LAST_USED.test(statement));
  }

  // The tool, its arguments (made anew for each call) and its statements
  // (the token's read included). Before #172 in the comment where it changed.
  let needs = 0;
  let withdrawals = 0;
  let sessionWithdrawals = 0;
  let unplans = 0;
  let products = 0;
  let warmths = 0;
  /** A product page of its own: suggest_garment refuses a link twice. */
  const product = () => {
    const path = `/products/pick-${++products}`;
    sites.serve(path, teePage());
    return sites.url(path);
  };
  const cases: [string, () => Record<string, unknown>, number][] = [
    ['get_today', () => ({}), 3], // 6: the weather twice, worn apart
    // The requests in one statement, then the trips (list_trips') and the
    // needs in parallel, and each garment subject's own read.
    ['list_agent_requests', () => ({}), 5],
    // begin, owner lock, the row locked and judged, the guarded update, commit
    // (the token's read is one more).
    ['claim_agent_request', () => ({ id: ids.claimable }), 6],
    // A request answered anew each call.
    [
      'answer_agent_request',
      () => ({ id: answerPool.shift()!, answer: 'Done' }),
      6,
    ],
    ['search_garments', () => ({ category: 'tops' }), 3],
    // #1478: `missing` is gridWhere's, the same page and count.
    ['search_garments', () => ({ missing: ['photo', 'care'] }), 3],
    // The candidates in one unpaged statement, grouped by the form's rule.
    ['search_garments', () => ({ likelyDuplicates: true }), 2],
    // get_wardrobe: the garments, then every garment's wears in one
    // grouped statement (`wearCountsByGarment`); a grantee's has the share read and no wears.
    ['get_wardrobe', () => ({}), 3],
    ['get_wardrobe', () => ({ ownerId: ids.dana }), 3],
    ['get_garment', () => ({ id: ids.garment }), 3], // 5
    ['get_garment_photo', () => ({ id: ids.garment }), 3],
    // The garment, its one update (only what changed: each call a new
    // warmth, or the repeat would write nothing), the answer's context.
    [
      'update_garment',
      () => ({ id: ids.other, warmth: (++warmths % 5) + 1 }),
      4, // 7; 5 until #372 read the garment back
    ],
    ['add_garment_copy', () => ({ id: ids.copies, copies: 1 }), 7], // 9
    ['list_wishlist', () => ({}), 2],
    [
      'add_garment_from_link',
      () => ({ url: sites.url('/products/tee'), destination: 'wishlist' }),
      // 14 with the capsules and the wears apart, and 1 for sameLink: a
      // wishlist save reads no lookalikes to fold it into.
      14,
    ],
    // add_garment_from_link's without the fetch (#1441): the token, the
    // insert (its owner lock folded in), the garment read back and its
    // context; no lookalikes read for an untyped garment, and no link.
    [
      'create_garment',
      () => ({ destination: 'closet', category: 'tops', name: 'Statements' }),
      4,
    ],
    // A suggestion (#1385): the room read first, the garment's transaction
    // marking it, the garment read back, and the profile's constraints.
    [
      'create_garment',
      () => ({
        destination: 'suggestion',
        category: 'tops',
        name: 'Statements',
        groupId: ids.need,
        sessionId: ids.session,
        sourceUrl: product(),
      }),
      13,
    ],
    ['list_capsules', () => ({}), 2],
    ['get_capsule', () => ({ id: ids.capsule }), 3],
    [
      'set_capsule_membership',
      () => ({ id: ids.capsule, add: [ids.garment] }),
      5, // 7: the capsule read first, and each side locked apart
    ],
    ['list_outfits', () => ({}), 2],
    ['get_outfit', () => ({ id: ids.outfit }), 2],
    // get_outfit's read, then publicPhotos for every piece at once; the thumbs are files, not statements.
    ['get_outfit_preview', () => ({ id: ids.outfit }), 3],
    [
      'create_outfit',
      () => ({ garmentIds: ids.outfitGarments, name: 'Statements' }),
      7, // 10 with four garments: a read per garment
    ],
    [
      'create_outfit',
      () => ({ outfitId: ids.outfit, name: 'Renamed', notes: '' }),
      5, // the token, begin, owner lock, the locked edit, commit
    ],
    [
      'schedule_outfit',
      () => ({ outfitId: ids.outfit, date: day(5), occasion: 'evening' }),
      6, // 7: the day's entries read again for the occasion kept
    ],
    ['outfit_ideas', () => ({ date: day(1), occasion: 'work' }), 2],
    // Saved looks (#22d): the list's one statement, the match view's one.
    ['list_inspiration', () => ({}), 2],
    ['get_inspiration', () => ({ id: ids.look }), 2],
    // The paste's: the pending photo kept (begin, insert, the cap's
    // eviction, commit), then claimed with the look (begin, the name's
    // lock, the pending row taken, the file, the look, commit), read back.
    ['add_inspiration', () => ({ url: sites.url('/products/tee') }), 12],
    // begin, the look's lock, its pieces (the same ones: no write),
    // commit, then get_inspiration's read.
    [
      'set_inspiration_pieces',
      () => ({
        id: ids.look,
        pieces: [{ role: 'top', type: 't-shirt', colors: ['blue'] }],
      }),
      6,
    ],
    ['goes_with_closet', () => ({ garmentId: ids.wishlist }), 2],
    // #1475: a candidate reads the same statement, without the item.
    [
      'goes_with_closet',
      () => ({
        candidate: {
          category: 'outerwear',
          type: 'parka',
          colors: ['blue'],
          warmth: 5,
          listedPrice: 450,
        },
      }),
      2,
    ],
    [
      'pick_outfit',
      () => ({
        garmentIds: ids.outfitGarments,
        date: day(6),
        occasion: 'evening',
      }),
      7,
    ],
    // begin, owner lock, the selfie's delete, the entry's, commit.
    ['unplan_outfit', () => ({ entryId: ids.unplannable[unplans++] }), 6],
    ['get_calendar', () => ({ from: day(-7), to: day(7) }), 2], // 3
    ['laundry_status', () => ({}), 2],
    ['mark_worn', () => ({ garmentId: ids.garment }), 2],
    ['mark_washed', () => ({ garmentIds: [ids.garment] }), 2],
    ['set_garment_away', () => ({ id: ids.garment, away: null }), 2],
    // The template, the window's entries and its trips in one (#684).
    ['plan_week', () => ({}), 6],
    ['list_trips', () => ({}), 2],
    ['get_trip', () => ({ tripId: ids.trip }), 2],
    // The trip and outfit locked, then the insert judged after the lock
    // (#335: an edit adding a piece to buy must be seen), in a transaction.
    ['plan_trip_outfit', () => ({ tripId: ids.trip, outfitId: ids.outfit }), 5],
    // A new trip (once: its owner transaction, the outfit read first), the
    // outfit and one statement per extra (2 here).
    [
      'plan_trip_outfit',
      () => ({
        newTrip: { name: 'Pinned', startsOn: today, endsOn: day(2) },
        extras: ['Charger', 'Umbrella'],
        outfitId: ids.outfit,
      }),
      12,
    ],
    ['wardrobe_stats', () => ({}), 3],
    ['get_weather', () => ({ from: today, to: day(3) }), 2],
    ['list_shared_wardrobes', () => ({}), 2],
    ['compare_with_shared_wardrobe', () => ({ ownerId: ids.dana }), 4],
    ['get_style_profile', () => ({}), 2], // 3
    // get_styling_context (#1450): the parts' reads in parallel: one
    // statement of scalars (the profile, brand sizes, capsules with their
    // pieces to buy, the agent's outfits), the measurements, the closet and
    // its wears, the open sessions, the inbox, the feedback, the looks and
    // the weather. At most the sum of the tools it composes, each less its
    // token read (21 - 8 = 13).
    ['get_styling_context', () => ({}), 10],
    ['get_sizes', () => ({}), 3],
    // The agent's (#337). The closet, as a plan's gap view read it; beside
    // it (#1477) the situations' one statement (Goes-with's closet, the
    // week template, the weather row), the rain gear (the stub's forecast
    // has a cool rainy day) and, with a group over-represented (Theo's tops
    // against one wanted), insights' garments with their wears.
    ['get_closet_coverage', () => ({ targets: [{ category: 'tops' }] }), 5],
    // The inbox's one statement (readInbox) and the Outfits tab's agent
    // outfits beside it, in parallel; scoped to a session, the same two.
    ['list_suggestions', () => ({ sessionId: ids.session }), 3],
    // #1478: `stale` is read from the inbox's own rows, no statement more.
    ['list_suggestions', () => ({ staleAfterDays: 7 }), 3],
    // Every list and the cursor's move in one statement.
    ['get_suggestion_feedback', () => ({}), 2],
    // Housekeeping (#1384): begin, owner lock, the checks in one, the
    // proposal and its items, commit.
    [
      'propose_housekeeping',
      () => ({
        action: 'archive',
        reason: 'Statements',
        garmentIds: [proposalPool.shift()!],
      }),
      7,
    ],
    // #1492: a profile proposal's checks (the profile and brand sizes now
    // among them) in the same one statement; its lines for its items.
    [
      'propose_housekeeping',
      () => ({
        action: 'profile',
        reason: 'Statements',
        changes: {
          brandSizes: [{ brand: `Statements brand ${++brands}`, size: '32' }],
        },
      }),
      7,
    ],
    // Styling sessions (#1359): begin, owner lock, then the open twin, the
    // prune of abandoned empty sessions, the cap, the request and the
    // insert in one, commit. The lock is its own statement so the prune
    // sees every first row committed while it waited (#1374).
    ['start_session', () => ({ title: `Statements session ${++needs}` }), 5],
    // The sessions with their latest rounds and counts in one.
    ['list_sessions', () => ({}), 2],
    // begin, owner lock, the lookup, the session's check and the insert in
    // one, commit.
    [
      'create_option_group',
      () => ({ name: `Statements need ${++needs}`, sessionId: ids.session }),
      5,
    ],
    // begin, owner lock, the guard and the update in one, commit.
    [
      'update_need',
      () => ({ needId: ids.need, note: `Statements ${++needs}` }),
      5,
    ],
    // decide's: begin, owner lock, the need with its picks read, the
    // writes in one, commit.
    [
      'withdraw_suggestion',
      () => ({ needId: ids.withdrawable[withdrawals++] }),
      6,
    ],
    // transitionSession's: begin, owner lock, the session with its needs
    // and outfits read, the writes in one, commit.
    [
      'withdraw_session',
      () => ({ sessionId: ids.withdrawableSessions[sessionWithdrawals++] }),
      6,
    ],
    // The room and the links read before the fetch (one), the link
    // import's own (add_garment_from_link's, its garment's transaction
    // holding markSuggestedProduct's savepoint, lock, links read again and
    // mark), the garment read back, and the profile's constraints with it
    // (#1385: one read a call, however many options).
    [
      'suggest_garment',
      () => ({
        url: product(),
        groupId: ids.need,
        sessionId: ids.session,
        note: 'Statements',
      }),
      19,
    ],
    // create_outfit's: the garments, begin, owner lock, the outfit, its
    // slots, commit.
    [
      'suggest_outfit',
      () => ({
        garmentIds: lookSet(),
        note: 'Statements',
        sessionId: ids.session,
      }),
      7,
    ],
    // #1476: the proposal's checks and the Ideas score in one statement,
    // no transaction, no lock.
    [
      'suggest_outfit',
      () => ({
        garmentIds: lookSet(),
        sessionId: ids.session,
        dryRun: true,
        date: day(1),
        occasion: 'work',
      }),
      2,
    ],
    // #1491: the dry run's statement, then the plain call's write; sets no
    // other case proposes (lookSet's are pairs).
    [
      'suggest_outfit',
      () => ({
        garmentIds: fittingSets[fittingSet++](),
        sessionId: ids.session,
        ifFits: true,
      }),
      8,
    ],
    // A misfit (the clash) is the dry run's statement alone: no
    // transaction, no lock.
    [
      'suggest_outfit',
      () => ({
        garmentIds: [ids.garment, ids.copies, ids.wishlist],
        sessionId: ids.session,
        ifFits: true,
      }),
      2,
    ],
    // begin, owner lock, the round (the previous one's end, the counts and
    // the insert in one), commit; the cursor's update is one more, left out
    // with the last-use mark (LAST_USED matches both). The counted repeat
    // has nothing new: no round, no notification.
    [
      'finish_round',
      () => ({
        sessionId: ids.session,
        summary: 'Statements',
        feedbackUntil: new Date().toISOString(),
      }),
      5,
    ],
  ];

  it.each(cases)('%s', async (name, args, expected) => {
    const statements = await statementsOf(name, args(), args());
    expect(statements, statements.join('\n\n')).toHaveLength(expected);
  });

  it('lists every tool the server offers', async () => {
    const res = await mcpRequest(t, tokens[0], 'tools/list');
    const listed = res
      .json<{ result: { tools: { name: string }[] } }>()
      .result.tools.map((tool) => tool.name);
    expect(new Set(cases.map(([name]) => name))).toEqual(new Set(listed));
  });

  /**
   * Token scope (#701), here for the fixture: every tool's arguments
   * (`cases`) and a MANAGE share (Dana's, the seed's) to refuse.
   */
  describe('a scoped token (#701)', () => {
    let readOnly: { id: number; token: string };
    let ownOnly: { id: number; token: string };
    let danaGarment: number;

    /** Through the writer: four page mints already spent ACCOUNT_LIMIT's minute. */
    const mint = async (name: string, scope: TokenScope) => {
      const created = await mintToken(t, ids.theo, name, 'mcp', scope);
      if (!created.created) throw new Error(`No ${name} token`);
      return { id: created.id, token: created.token };
    };

    beforeAll(async () => {
      readOnly = await mint('Read only', {
        readOnly: true,
        ownWardrobeOnly: false,
      });
      ownOnly = await mint('Own only', {
        readOnly: false,
        ownWardrobeOnly: true,
      });
      const [first] = await t.db
        .select({ id: garment.id })
        .from(garment)
        .where(and(eq(garment.ownerId, ids.dana), isNotNull(garment.photoId)))
        .orderBy(asc(garment.id))
        .limit(1);
      danaGarment = first.id;
    });

    /**
     * Every table's rows as one digest each, in one statement: what a call
     * changed, revisions and `updated_at` included. Left out: the location
     * caches (weather_forecast, weather_normals: no user's rows, refreshed
     * by any read of the weather) and the token's own last-use mark.
     */
    async function tableDigests(): Promise<Record<string, string>> {
      const { rows: tables } = await t.db.execute<{ name: string }>(sql`
        select table_name as name from information_schema.tables
        where table_schema = 'public' and table_type = 'BASE TABLE'
          and table_name not in ('weather_forecast', 'weather_normals')
        order by 1`);
      const digests = tables.map(
        ({ name }) => sql`select ${name} as name, count(*) || ':' ||
          coalesce(md5(string_agg(r::text, '|' order by r::text)), '') as digest
          from (select to_jsonb(x) - 'last_used_at' as r
                from ${sql.identifier(name)} x) rows`,
      );
      const { rows } = await t.db.execute<{ name: string; digest: string }>(
        sql.join(digests, sql` union all `),
      );
      return Object.fromEntries(rows.map((row) => [row.name, row.digest]));
    }

    /** The tables a statement writes, `for update` locks aside. */
    const writtenTables = (statement: string) =>
      [
        ...statement
          .replace(/\bfor (no key )?update( of "\w+")?/gi, '')
          .matchAll(/\b(?:insert into|update|delete from)\s+"(\w+)"/gi),
      ].map((match) => match[1]);
    const WEATHER_CACHES = new Set(['weather_forecast', 'weather_normals']);
    /** The token's last-use mark (authenticateToken), and nothing else of its row. */
    const LAST_USE_MARK =
      /^update "personal_access_token" set "last_used_at" = \$1 where "personal_access_token"\."id" = \$2$/;

    // The read tools, by their flag, each with the arguments its statement
    // case calls it with.
    const readCases = cases.filter(([name]) => !(name in MCP_WRITES));

    it('runs every tool marked writes: false, and only those', () => {
      expect(new Set(readCases.map(([name]) => name))).toEqual(
        new Set(
          mcpTools({ weather: true })
            .filter((listed) => listed.writes === false)
            .map((listed) => listed.name),
        ),
      );
    });

    it.each(readCases)(
      'a read-only token’s %s writes nothing but a location cache, on a cold cache, and wakes no job',
      async (name, args) => {
        // Cold: the forecast and the normals fetched again, the one write
        // a read may make (get_weather, get_today, get_calendar, get_trip).
        await t.db.execute(sql`delete from weather_forecast`);
        await t.db.execute(sql`delete from weather_normals`);
        const wake = vi.spyOn(t.cutouts, 'wake');
        const before = await tableDigests();
        const { statements } = await recordStatements(async () => {
          const answer = await callTool(t, readOnly.token, name, args());
          expect(answer.isError, JSON.stringify(answer.value)).toBe(false);
          await t.weather!.settled();
        });
        expect(await tableDigests()).toEqual(before);
        const writes = statements
          .filter(
            (statement) =>
              !LAST_USE_MARK.test(statement.sql) &&
              writtenTables(statement.sql).some(
                (table) => !WEATHER_CACHES.has(table),
              ),
          )
          .map((statement) => statement.sql);
        expect(writes).toEqual([]);
        expect(wake).not.toHaveBeenCalled();
        wake.mockRestore();
      },
    );

    it('suggest_outfit’s dryRun writes nothing, a new set or one proposed already (#1476)', async () => {
      // Every closet garment with the wishlist item: a set no case proposes (lookSet's are pairs).
      const set = [ids.garment, ids.other, ids.copies, ids.wishlist];
      const dryRun = () =>
        callTool(t, tokens[0], 'suggest_outfit', {
          garmentIds: set,
          sessionId: ids.session,
          dryRun: true,
        });
      for (const propose of [false, true]) {
        if (propose) {
          const proposed = await callTool(t, tokens[0], 'suggest_outfit', {
            garmentIds: set,
            sessionId: ids.session,
          });
          expect(proposed.isError, JSON.stringify(proposed.value)).toBe(false);
        }
        const before = await tableDigests();
        const { statements } = await recordStatements(async () => {
          const answer = await dryRun();
          expect(answer.isError, JSON.stringify(answer.value)).toBe(false);
          expect(answer.value.wouldPropose).toBe(!propose);
          await t.weather!.settled();
        });
        expect(await tableDigests()).toEqual(before);
        // Nothing written but a location cache, and no lock taken.
        expect(
          statements
            .filter(
              (statement) =>
                !LAST_USE_MARK.test(statement.sql) &&
                (writtenTables(statement.sql).some(
                  (table) => !WEATHER_CACHES.has(table),
                ) ||
                  /\bfor (no key )?(update|share)\b/i.test(statement.sql)),
            )
            .map((statement) => statement.sql),
        ).toEqual([]);
      }
    });

    it('a read-only token’s use is marked once its last mark is a minute old, and nothing else is written', async () => {
      const stale = new Date(Date.now() - 61_000);
      await t.db
        .update(personalAccessToken)
        .set({ lastUsedAt: stale })
        .where(eq(personalAccessToken.id, readOnly.id));
      const before = await tableDigests();
      const { statements } = await recordStatements(() =>
        callTool(t, readOnly.token, 'get_suggestion_feedback'),
      );
      expect(await tableDigests()).toEqual(before);
      expect(statements.filter((s) => writtenTables(s.sql).length > 0)).toEqual(
        [
          expect.objectContaining({
            sql: expect.stringMatching(LAST_USE_MARK),
          }),
        ],
      );
      const [row] = await t.db
        .select({
          lastUsedAt: personalAccessToken.lastUsedAt,
          feedbackReadAt: personalAccessToken.feedbackReadAt,
        })
        .from(personalAccessToken)
        .where(eq(personalAccessToken.id, readOnly.id));
      expect(row.lastUsedAt!.getTime()).toBe(Date.now());
      // A read leaves the cursor where it was: only finish_round moves it.
      expect(row.feedbackReadAt).toBeNull();
    });

    it('an own-wardrobe-only token is refused a MANAGE-shared wardrobe by every tool that takes an ownerId, as an unknown one, writing nothing', async () => {
      const shared = {
        get_wardrobe: {},
        search_garments: {},
        get_garment: { id: danaGarment },
        get_garment_photo: { id: danaGarment },
        update_garment: { id: danaGarment, name: 'Injected' },
        add_garment_copy: { id: danaGarment },
        list_wishlist: {},
        add_garment_from_link: { url: sites.url('/products/tee') },
        create_garment: { destination: 'closet', category: 'tops' },
        list_capsules: {},
        get_capsule: { id: ids.danaCapsule },
        set_capsule_membership: { id: ids.danaCapsule, add: [danaGarment] },
        mark_worn: { garmentId: danaGarment },
        mark_washed: { garmentIds: [danaGarment] },
        laundry_status: {},
        compare_with_shared_wardrobe: {},
        get_styling_context: {},
      } satisfies Record<string, Record<string, unknown>>;
      expect(Object.keys(shared).sort()).toEqual(
        mcpTools({ weather: true })
          .filter((listed) => 'ownerId' in listed.input.shape)
          .map((listed) => listed.name)
          .sort(),
      );
      // The share is real: a full token reads Dana's garment.
      const full = tokens[0];
      expect(
        await callTool(t, full, 'get_garment', {
          id: danaGarment,
          ownerId: ids.dana,
        }),
      ).toMatchObject({ isError: false });

      const unknownOwner = 2_000_000_000;
      const before = await tableDigests();
      for (const [name, args] of Object.entries(shared)) {
        const refused = await callTool(t, ownOnly.token, name, {
          ...args,
          ownerId: ids.dana,
        });
        expect(refused, name).toEqual({
          value: { error: 'Wardrobe not found' },
          isError: true,
        });
        expect(
          await callTool(t, ownOnly.token, name, {
            ...args,
            ownerId: unknownOwner,
          }),
          name,
        ).toEqual(refused);
      }
      expect(await tableDigests()).toEqual(before);

      // No share is listed to it, while a full token's lists Dana's.
      expect(await callTool(t, ownOnly.token, 'list_shared_wardrobes')).toEqual(
        { value: { wardrobes: [] }, isError: false },
      );
      const listed = await callTool(t, full, 'list_shared_wardrobes');
      expect(listed.value.wardrobes).toEqual([
        expect.objectContaining({ ownerId: ids.dana, permission: 'MANAGE' }),
      ]);
      // Its own wardrobe answers as ever.
      expect(
        await callTool(t, ownOnly.token, 'get_garment', { id: ids.garment }),
      ).toMatchObject({ isError: false });
    });
  });

  it('a write naming no session reads the token’s one open session once, before its transaction (#1490)', async () => {
    const minted = await mintToken(t, ids.theo, 'Statements default');
    if (!minted.created) throw new Error('No default token');
    const session = await openSession(
      t,
      ids.theo,
      minted.id,
      'Statements default',
    );
    const args = () => ({ name: `Statements need ${++needs}` });
    const first = await callTool(
      t,
      minted.token,
      'create_option_group',
      args(),
    );
    expect(first.isError, JSON.stringify(first.value)).toBe(false);
    let answer: unknown;
    const record = await recordQueries(async () => {
      answer = (await callTool(t, minted.token, 'create_option_group', args()))
        .value;
    });
    expect(answer).toEqual({
      id: expect.any(Number),
      defaultedSession: { id: session, title: 'Statements default' },
    });
    // create_option_group's 5 (the token's read among them) and the open
    // sessions' one read before its begin.
    const statements = record.sql.filter((sql) => !LAST_USED.test(sql));
    expect(statements, statements.join('\n\n')).toHaveLength(6);
    expect(statements.indexOf('begin')).toBe(2);
  });

  describe('the reads #172 dropped', () => {
    it('get_garment reads its capsules, wears and repairs in one statement', async () => {
      const statements = await statementsOf('get_garment', { id: ids.garment });
      const context = statements.filter((s) => s.includes('"capsule"'));
      expect(context).toHaveLength(1);
      expect(context[0]).toContain('"garment_wear"');
      expect(context[0]).toContain('"garment_repair"');
    });

    it('create_outfit reads its garments once, whatever their number', async () => {
      const statements = await statementsOf('create_outfit', {
        garmentIds: ids.outfitGarments,
      });
      expect(ids.outfitGarments.length).toBeGreaterThan(1);
      const before = statements.slice(0, statements.indexOf('begin'));
      expect(before.filter((s) => s.includes('from "garment"'))).toHaveLength(
        1,
      );
    });

    it('set_capsule_membership reads no capsule before its write, and refuses another’s after it', async () => {
      const statements = await statementsOf('set_capsule_membership', {
        id: ids.capsule,
        add: [ids.other],
      });
      expect(statements.indexOf('begin')).toBe(1);
      const refused = await callTool(t, tokens[0], 'set_capsule_membership', {
        id: ids.danaCapsule,
        add: [ids.garment],
      });
      expect(refused).toEqual({
        value: { error: 'Capsule not found' },
        isError: true,
      });
    });

    it('schedule_outfit answers the occasion an outfit kept without reading the day', async () => {
      const [first] = await t.db
        .select({ occasion: outfitCalendar.occasion })
        .from(outfitCalendar)
        .where(
          and(
            eq(outfitCalendar.ownerId, ids.theo),
            eq(outfitCalendar.outfitId, ids.outfit),
            eq(outfitCalendar.day, day(5)),
          ),
        );
      expect(first.occasion).toBe('evening');
      const again = await callTool(t, tokens[1], 'schedule_outfit', {
        outfitId: ids.outfit,
        date: day(5),
        occasion: 'work',
      });
      expect(again.value).toEqual({
        outcome: 'already-scheduled',
        date: day(5),
        occasion: 'evening',
      });
    });

    it('get_today reads worn today and the weather in its first statement', async () => {
      const statements = await statementsOf('get_today', {});
      const day = statements.filter((s) => s.includes('"outfit_calendar"'));
      expect(day[0]).toContain('"user_weather"');
      expect(day[0]).toContain('"garment_wear"');
      // The ideas take the model's weather: nothing reads it again.
      expect(
        statements.filter((s) => s.includes('"user_weather"')),
      ).toHaveLength(1);
    });
  });
});
