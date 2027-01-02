import { eq } from 'drizzle-orm';
import { createECDH, randomBytes } from 'node:crypto';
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
import webpush from 'web-push';
import { addDays, instantAt, type IsoDate } from '../../src/calendar-date';
import {
  pushReminder,
  tripGarmentPacked,
  tripItem,
  weatherForecast,
} from '../../src/db/schema';
import { parsePushPayload } from '../../src/web/push/payload';
import { ownerTransaction } from '../../src/web/auth/queries';
import { saveReminderSettings } from '../../src/web/push/queries';
import {
  type ReminderDeps,
  sendDueReminders,
} from '../../src/web/push/reminders';
import { clearHere, setHere, setHome } from '../../src/web/weather/queries';
import {
  startWeatherStub,
  STUB_WEATHER_NOW,
  type WeatherStub,
} from '../support/weather-stub';
import { deviceToken } from './api';
import { createGarment } from './garments';
import {
  createTestApp,
  PWA_ENV,
  type TestApp,
  unescapeHtml,
  userIdOf,
} from './harness';
import { createAccessToken, tool } from './mcp';

/**
 * Today on a trip: the destination's weather and the suitcase's garments,
 * on the page, Refresh, the API, get_today and the morning reminder.
 */

const AUSTIN = { latitude: '30.27', longitude: '-97.74' };

const form = (fields: Record<string, string>) => ({
  payload: new URLSearchParams(fields).toString(),
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
});

describe('Today on a trip', () => {
  let t: TestApp;
  let stub: WeatherStub;
  let deps: ReminderDeps;
  let userId: number;
  let phone: string;
  let today: IsoDate;
  let sent: string[];
  const trips: number[] = [];
  /** The garments of the outfits that get packed; the rest stay home. */
  let packable: number[];
  /** Three outfits of the packable garments: nine combinations, six new. */
  let outfits: number[];

  const get = async (url: string) =>
    unescapeHtml((await t.inject({ method: 'GET', url })).body);

  const post = async (url: string, fields: Record<string, string>) => {
    const res = await t.inject({ method: 'POST', url, ...form(fields) });
    expect(res.statusCode, res.body).toBeLessThan(400);
    return res;
  };

  const newTrip = async (
    startsOn: IsoDate,
    endsOn: IsoDate,
    place: { latitude: string; longitude: string } | null = AUSTIN,
  ) => {
    const res = await post('/trips', {
      name: 'Conference',
      destination: '',
      startsOn,
      endsOn,
      notes: '',
    });
    const id = Number(/^\/trips\/(\d+)/.exec(String(res.headers.location))![1]);
    trips.push(id);
    if (place) {
      await post(`/trips/${id}/destination`, {
        name: 'Austin, Texas, United States',
        ...place,
      });
    }
    return id;
  };

  /** Packs `outfitIds` for tomorrow, so nothing dresses today. */
  const pack = async (tripId: number, outfitIds: number[]) => {
    for (const outfitId of outfitIds) {
      await post(`/trips/${tripId}/outfits`, {
        outfitId: String(outfitId),
        day: addDays(today, 1),
        occasion: '',
      });
    }
  };

  const cardsOf = (html: string) =>
    [...html.matchAll(/data-idea="([\d,]+)"/g)].map((m) =>
      m[1].split(',').map(Number),
    );

  const lineOf = (html: string) =>
    /<p id="weather-line"[^]*?<\/p>/.exec(html)?.[0] ?? null;

  /** Austin's cached days made unmistakably not Brooklyn's. */
  const heatAustin = async () => {
    await get('/');
    const [row] = await t.db
      .select()
      .from(weatherForecast)
      .where(eq(weatherForecast.latitude, Number(AUSTIN.latitude)));
    await t.db
      .update(weatherForecast)
      .set({
        forecast: {
          ...row.forecast!,
          days: row.forecast!.days.map((day) => ({
            ...day,
            high: 41,
            low: 33,
            hours: day.hours.map((h) => ({ ...h, feelsLike: 38 })),
          })),
        },
      })
      .where(eq(weatherForecast.latitude, Number(AUSTIN.latitude)));
  };

  /** One morning run; the notification bodies it sent. */
  const morning = async (signal?: AbortSignal) => {
    sent = [];
    await t.db.delete(pushReminder);
    const run = await sendDueReminders(
      deps,
      new Date(instantAt(today, 7, t.timeZone).getTime() + 1_000),
      signal,
    );
    return { run, bodies: sent };
  };

  beforeAll(async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: STUB_WEATHER_NOW });
    stub = await startWeatherStub();
    t = await createTestApp(
      { ...PWA_ENV, WEATHER_ENABLED: 'true' },
      { weather: stub.options },
    );
    today = t.today();
    userId = t.owner.id;

    const add = async (name: string, category: string, color: string) => {
      const res = await t.inject({
        method: 'POST',
        url: '/wardrobe',
        payload: {
          name,
          category,
          props: '1',
          formality: '2',
          pattern: 'solid',
          color: [color],
        },
      });
      expect(res.statusCode, res.body).toBe(302);
      return Number(
        /^\/wardrobe\/(\d+)\?/.exec(String(res.headers.location))![1],
      );
    };
    const tops = [];
    const bottoms = [];
    for (const color of ['white', 'grey', 'black']) {
      tops.push(await add(`Packed tee ${color}`, 'tops', color));
    }
    for (const color of ['blue', 'black', 'beige']) {
      bottoms.push(await add(`Packed trousers ${color}`, 'bottoms', color));
    }
    packable = [...tops, ...bottoms];
    await add('Home tee', 'tops', 'white');
    await add('Home shirt', 'tops', 'beige');
    await add('Home trousers', 'bottoms', 'grey');
    outfits = [];
    for (const [i, top] of tops.entries()) {
      const res = await post('/outfits', {
        name: `Packed ${i}`,
        category: 'tops',
        garmentId: String(top),
      });
      const id = Number(
        /^\/outfits\/(\d+)$/.exec(String(res.headers.location))![1],
      );
      await t.inject({
        method: 'POST',
        url: `/outfits/${id}`,
        payload: new URLSearchParams([
          ['name', `Packed ${i}`],
          ['category', 'tops'],
          ['garmentId', String(top)],
          ['category', 'bottoms'],
          ['garmentId', String(bottoms[i])],
        ]).toString(),
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
      });
      outfits.push(id);
    }

    await setHome(t.db, userId, {
      name: 'Brooklyn, New York, United States',
      location: { latitude: 40.65, longitude: -73.95 },
    });
    phone = `https://fcm.googleapis.com/fcm/send/${randomBytes(8).toString('hex')}`;
    const subscribed = await t.inject({
      method: 'POST',
      url: '/push/subscribe',
      payload: {
        endpoint: phone,
        keys: {
          p256dh: createECDH('prime256v1').generateKeys().toString('base64url'),
          auth: randomBytes(16).toString('base64url'),
        },
      },
    });
    expect(subscribed.statusCode).toBe(204);
    await saveReminderSettings(
      t.db,
      userId,
      phone,
      { morning: 7 * 60, evening: null, agentRounds: false },
      new Date('2020-01-01T00:00:00Z'),
    );
    deps = {
      db: t.db,
      sender: t.push!,
      weather: t.weather,
      timeZone: t.timeZone,
      logger: t.logger.child({ logger: 'Push' }),
      replan: {
        db: t.db,
        weather: t.weather,
        push: t.push,
        timeZone: t.timeZone,
        logger: t.logger.child({ logger: 'WeekPlan' }),
      },
    };
  });

  afterAll(async () => {
    vi.useRealTimers();
    await t?.cleanup();
    await stub?.close();
  });

  beforeEach(() => {
    vi.spyOn(webpush, 'sendNotification').mockImplementation((_, payload) => {
      sent.push(parsePushPayload(JSON.parse(String(payload)))!.body);
      return Promise.resolve({ statusCode: 201, body: '', headers: {} });
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    stub.fail(false);
    stub.hold(false);
    await clearHere(t.db, userId);
    for (const id of trips.splice(0)) {
      await t.inject({ method: 'DELETE', url: `/trips/${id}` });
    }
  });

  it('says the destination’s weather and draws only packed garments, page 2 too', async () => {
    const trip = await newTrip(today, addDays(today, 2));
    await pack(trip, outfits);
    await heatAustin();

    const page = await get('/');
    expect(lineOf(page)).toContain('91–106');
    expect(lineOf(page)).toContain('Austin');
    expect(page).toMatch(
      new RegExp(`href="/outfits[^"]*for=trip(:|%3A)${trip}`),
    );
    const next = /hx-get="(\/today\/ideas\?[^"]+)"/.exec(page)![1];
    expect(next).toContain('away=1');
    const second = await get(next);
    expect(second).toContain('data-page="2"');
    const cards = [...cardsOf(page), ...cardsOf(second)];
    expect(cards.length).toBeGreaterThan(3);
    for (const card of cards) {
      expect(packable).toEqual(expect.arrayContaining(card));
    }

    const device = await deviceToken(t);
    const api = (
      await t.api(device.token, { method: 'GET', url: '/api/v1/today' })
    ).json<{
      weather: { source: string; days: { highC: number }[] };
      rows: { nextCursor?: string }[];
    }>();
    expect(api.weather).toMatchObject({
      source: 'trip',
      days: [{ highC: 41 }],
    });
    // GET /ideas would draw from home.
    expect(api.rows[0]).not.toHaveProperty('nextCursor');

    const token = await createAccessToken(t, { name: 'Away' });
    expect(await tool(t, token, 'get_today')).toMatchObject({
      weather: { highC: 41, lowC: 33 },
    });

    const { bodies } = await morning();
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toContain('91–106');
    expect(bodies[0]).toContain('Idea: Packed');
    expect(bodies[0]).not.toContain('Home');
  });

  it('does not fetch home’s forecast for a day that does not show it', async () => {
    await newTrip(today, today);
    await t.db.delete(weatherForecast);
    stub.hits.length = 0;
    await get('/');
    expect(stub.hits.filter((hit) => hit.includes('latitude=40.65'))).toEqual(
      [],
    );
    expect(stub.hits.join()).toContain('latitude=30.27');
  });

  it('follows the located one of two trips on a day', async () => {
    // Starts first, so the away links list it first.
    await newTrip(addDays(today, -1), today, null);
    await newTrip(today, today);
    expect(lineOf(await get('/'))).toContain('Austin');
  });

  it('is home’s the day before the trip and the day after it', async () => {
    for (const day of [addDays(today, 1), addDays(today, -1)]) {
      await newTrip(day, day);
      const page = await get('/');
      expect(lineOf(page)).toContain('Brooklyn');
      expect(page).not.toContain('away=1');
    }
  });

  it('lets a fresh phone location win, and keeps the suitcase', async () => {
    const trip = await newTrip(today, addDays(today, 1));
    await pack(trip, outfits);
    await setHere(t.db, userId, { latitude: 41.5, longitude: -73 }, new Date());
    const page = await get('/');
    expect(lineOf(page)).not.toContain('Austin');
    expect(lineOf(page)).toContain('Near you');
    expect(cardsOf(page).length).toBeGreaterThan(0);
    for (const card of cardsOf(page)) {
      expect(packable).toEqual(expect.arrayContaining(card));
    }
  });

  it('says nothing of the weather while the destination is not located', async () => {
    await newTrip(today, today, null);
    const page = await get('/');
    expect(lineOf(page)).toBeNull();
    expect(page).not.toContain('Set your location');
    // Nothing packed yet: the closet's ideas still.
    expect(cardsOf(page).length).toBeGreaterThan(0);
    const { bodies } = await morning();
    expect(bodies[0]).not.toContain('°');
  });

  it('shows no ideas row when the suitcase makes nothing new, never the closet’s', async () => {
    const trip = await newTrip(today, addDays(today, 1));
    await pack(trip, outfits.slice(0, 1));
    const page = await get('/');
    expect(page).toContain(`data-away="${trip}"`);
    expect(page).not.toContain('data-today-row="ideas"');
    // Refresh swaps the old row away.
    const refreshed = await t.inject({
      method: 'GET',
      url: '/today/ideas?away=1&page=2',
    });
    expect(refreshed.statusCode).toBe(200);
    expect(refreshed.body).toBe('');
    const { bodies } = await morning();
    expect(bodies[0]).not.toContain('Idea:');
  });

  it('still sends the reminder, with no weather line, when the provider fails', async () => {
    await newTrip(today, today, { latitude: '10.5', longitude: '10.5' });
    stub.fail(true);
    const { run, bodies } = await morning();
    expect(run.failed).toBe(0);
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).not.toContain('°');
  });

  it('a stop ends the wait on the destination’s forecast', async () => {
    await newTrip(today, today, null);
    // Located past the routes, so nothing has fetched it yet.
    await post(`/trips/${trips[0]}/destination`, {
      name: 'Elsewhere',
      latitude: '11.5',
      longitude: '11.5',
    });
    stub.hold(true);
    stub.hits.length = 0;
    const stop = new AbortController();
    const running = morning(stop.signal);
    await vi.waitFor(() => expect(stub.hits.join()).toContain('latitude=11.5'));
    stop.abort();
    const { run, bodies } = await running;
    expect(run.interrupted).toBe(true);
    expect(bodies).toEqual([]);
  });

  describe('what is left to pack before a trip', () => {
    /** A person of their own, so no other trip of this spec is theirs. */
    const packer = async (email: string) => {
      const cookie = await t.register(email);
      const send = (url: string, payload: Record<string, string | string[]>) =>
        t.inject({ method: 'POST', url, payload, headers: { cookie } });
      const garmentIds: number[] = [];
      for (const category of ['tops', 'bottoms', 'footwear']) {
        garmentIds.push(
          await createGarment(t, { name: category, category, cookie }),
        );
      }
      const outfit = await send('/outfits', {
        name: 'Travel',
        category: ['tops', 'bottoms'],
        garmentId: garmentIds.slice(0, 2).map(String),
      });
      const outfitId = /\/outfits\/(\d+)/.exec(
        String(outfit.headers.location),
      )![1];
      const trip = async (name: string, ahead: number) => {
        const startsOn = addDays(today, ahead);
        const res = await send('/trips', {
          name,
          destination: '',
          startsOn,
          endsOn: addDays(startsOn, 1),
          notes: '',
        });
        return Number(/\/trips\/(\d+)/.exec(String(res.headers.location))![1]);
      };
      const page = async () =>
        unescapeHtml(
          (await t.inject({ method: 'GET', url: '/', headers: { cookie } }))
            .body,
        );
      /** The packing lines as read: "Pack for X · tomorrow · …". */
      const lines = async () =>
        [...(await page()).matchAll(/data-pack="\d+"[^>]*>([^]*?)<\/a>/g)].map(
          (m) => m[1].replace(/<[^>]+>/g, ''),
        );
      const { token } = await deviceToken(t, { email });
      const api = async () =>
        (
          await t.inject({
            method: 'GET',
            url: '/api/v1/today',
            headers: { authorization: `Bearer ${token}` },
          })
        ).json<{ tripsToPack?: object[] }>();
      const userId = await userIdOf(t, email);
      return { cookie, userId, send, garmentIds, outfitId, trip, lines, api };
    };

    it('says it from 3 days before, until everything is ticked', async () => {
      const me = await packer('pack@example.com');
      const tripId = await me.trip('Lisbon', 4);
      await me.send(`/trips/${tripId}/outfits`, { outfitId: me.outfitId });
      await me.send(`/trips/${tripId}/items`, { label: 'Passport' });
      expect(await me.lines()).toEqual([]);
      expect(await me.api()).not.toHaveProperty('tripsToPack');

      // The same trip a day nearer.
      await me.send(`/trips/${tripId}`, {
        name: 'Lisbon',
        destination: '',
        startsOn: addDays(today, 3),
        endsOn: addDays(today, 4),
        notes: '',
      });
      expect(await me.lines()).toEqual([
        'Pack for Lisbon · in 3 days · 0 of 3 packed',
      ]);

      // A mark on a garment that is not on the list (stale) counts for nothing.
      const [top, bottom, shoes] = me.garmentIds;
      // Written past the routes: every writer prunes, so only a race leaves one.
      const mark = (garmentId: number) =>
        ownerTransaction(t.db, me.userId, 'stale-mark', (tx) =>
          tx.insert(tripGarmentPacked).values({ tripId, garmentId }),
        );
      await mark(top);
      await mark(shoes);
      expect(await me.lines()).toEqual([
        'Pack for Lisbon · in 3 days · 1 of 3 packed',
      ]);
      expect((await me.api()).tripsToPack).toEqual([
        {
          tripId,
          name: 'Lisbon',
          startsOn: addDays(today, 3),
          garments: 2,
          garmentsPacked: 1,
          extras: 1,
          extrasPacked: 0,
        },
      ]);

      await mark(bottom);
      const [item] = await t.db
        .select({ id: tripItem.id })
        .from(tripItem)
        .where(eq(tripItem.tripId, tripId));
      await me.send(`/trips/${tripId}/items/packed`, {
        packed: [String(item.id)],
        shown: [String(item.id)],
      });
      expect(await me.lines()).toEqual([]);
      expect(await me.api()).not.toHaveProperty('tripsToPack');
    });

    it('says an empty trip has nothing planned, first to start first, and only its owner’s', async () => {
      const other = await packer('other-packer@example.com');
      await other.trip('Elsewhere', 1);
      const me = await packer('two-trips@example.com');
      expect(await me.lines()).toEqual([]);
      const later = await me.trip('Porto', 2);
      await me.send(`/trips/${later}/items`, { label: 'Charger' });
      await me.trip('Faro', 0);
      expect(await me.lines()).toEqual([
        'Nothing planned for Faro yet',
        'Pack for Porto · in 2 days · 0 of 1 packed',
      ]);

      const agent = await createAccessToken(t, {
        cookie: me.cookie,
        name: 'Packing agent',
      });
      expect(
        await tool<{ tripsToPack: { name: string }[] }>(t, agent, 'get_today'),
      ).toMatchObject({ tripsToPack: [{ name: 'Faro' }, { name: 'Porto' }] });
    });
  });
});
