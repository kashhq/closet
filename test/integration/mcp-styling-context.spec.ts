import { and, asc, eq, isNotNull } from 'drizzle-orm';
import { PassThrough, Readable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { garment, personalAccessToken } from '../../src/db/schema';
import { runSeed } from '../../src/seed/seed';
import { STYLING_SECTIONS } from '../../src/web/mcp/tools/styling-context';
import {
  STUB_WEATHER_NOW,
  startWeatherStub,
  type WeatherStub,
} from '../support/weather-stub';
import { createTestApp, OWNER_EMAIL, type TestApp, userIdOf } from './harness';
import { callTool, createAccessToken, mintToken, tool } from './mcp';

/**
 * get_styling_context (#1450) over the seed personas: Theo (demo) reads
 * his own context, the owner (Theo's wardrobe shared with them at VIEW)
 * reads theirs, empty, and Theo's through the share. The statements and
 * the read-only token's digest run are mcp-statements.spec's.
 */

/**
 * The most the demo persona's whole answer may weigh, in bytes of the
 * tool's JSON text (tools.md). It was 54.6 KB when set: a closet that
 * grows past it is a reason to trim the answer, not to lift the budget.
 */
const DEMO_ANSWER_BUDGET = 64_000;

interface Missing {
  field: string;
  ask: string;
  names?: string[];
  count?: number;
  garmentIds?: number[];
}

describe('MCP get_styling_context (#1450)', () => {
  let t: TestApp;
  let stub: WeatherStub;
  let theo: number;
  let theoToken: { id: number; token: string };
  let ownerToken: string;
  let capsuleId: number;
  /** The piece to buy's listed price. */
  let price: string;

  beforeAll(async () => {
    // The seed's history and the stub's weather are both the date's.
    vi.useFakeTimers({ toFake: ['Date'], now: STUB_WEATHER_NOW });
    stub = await startWeatherStub();
    t = await createTestApp(
      { WEATHER_ENABLED: 'true' },
      { weather: stub.options },
    );
    let stdout = '';
    const output = new PassThrough();
    output.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
    const status = await runSeed({
      args: [
        ...['--persona', 'demo', '--persona', 'sparse'],
        '--password-stdin',
        ...['--share-with', OWNER_EMAIL],
      ],
      db: t.db,
      photos: t.photos,
      logger: t.logger,
      timeZone: 'America/New_York',
      weatherEnabled: true,
      input: Readable.from(['Closet-demo-1\n']),
      output,
      errors: new PassThrough(),
      now: new Date(),
    });
    expect(status, stdout).toBe(0);
    theo = await userIdOf(t, 'demo@closet.invalid');
    const minted = await mintToken(t, theo, 'Styling context');
    if (!minted.created) throw new Error('No token for Theo');
    theoToken = { id: minted.id, token: minted.token };
    ownerToken = await createAccessToken(t);

    // A priced piece to buy in a capsule of Theo's: what a VIEW grantee
    // must not see the price of.
    const [wanted] = await t.db
      .select({ id: garment.id, listedPrice: garment.listedPrice })
      .from(garment)
      .where(
        and(
          eq(garment.ownerId, theo),
          eq(garment.status, 'wishlist'),
          isNotNull(garment.listedPrice),
        ),
      )
      .orderBy(asc(garment.id))
      .limit(1);
    price = wanted.listedPrice!;
    ({ capsuleId } = await tool<{ capsuleId: number }>(
      t,
      theoToken.token,
      'set_capsule_membership',
      { capsuleName: 'Context to buy', add: [wanted.id] },
    ));
  }, 120_000);

  afterAll(async () => {
    vi.useRealTimers();
    await t?.cleanup();
    await stub?.close();
  });

  const context = (token: string, args: Record<string, unknown> = {}) =>
    callTool(t, token, 'get_styling_context', args);

  it('answers the owner’s whole context, each part as its own tool does, within the size budget', async () => {
    const answer = await context(theoToken.token);
    expect(answer.isError, JSON.stringify(answer.value)).toBe(false);
    const value = answer.value;
    expect(Object.keys(value).sort()).toEqual([...STYLING_SECTIONS].sort());

    for (const [section, toolName] of [
      ['profile', 'get_style_profile'],
      ['sizes', 'get_sizes'],
      ['closet', 'get_wardrobe'],
      ['suggestions', 'list_suggestions'],
    ] as const) {
      expect(value[section], section).toEqual(
        await tool(t, theoToken.token, toolName),
      );
    }
    const capsules = value.capsules as {
      id: number;
      count: number;
      toBuy: { listedPrice?: string }[];
      toSpend?: unknown;
    }[];
    const toBuy = capsules.find(({ id }) => id === capsuleId)!;
    expect(toBuy.toBuy).toEqual([
      expect.objectContaining({ listedPrice: price }),
    ]);
    expect(toBuy.toSpend).toBeDefined();
    expect(value.weather).toEqual(
      expect.objectContaining({ days: expect.any(Array) }),
    );
    expect(value.missing).toEqual(expect.any(Array));

    const bytes = Buffer.byteLength(JSON.stringify(value));
    expect(bytes).toBeLessThan(DEMO_ANSWER_BUDGET);
  });

  it('reads the feedback without moving the token’s cursor', async () => {
    const cursor = new Date(Date.now() - 7 * 86_400_000);
    await t.db
      .update(personalAccessToken)
      .set({ feedbackReadAt: cursor })
      .where(eq(personalAccessToken.id, theoToken.id));
    const { feedback } = await tool<{ feedback: { since: string } }>(
      t,
      theoToken.token,
      'get_styling_context',
      { sections: ['feedback'] },
    );
    expect(new Date(feedback.since)).toEqual(cursor);
    const [row] = await t.db
      .select({ at: personalAccessToken.feedbackReadAt })
      .from(personalAccessToken)
      .where(eq(personalAccessToken.id, theoToken.id));
    expect(row.at).toEqual(cursor);
  });

  it('answers only the sections asked for', async () => {
    const value = await tool(t, theoToken.token, 'get_styling_context', {
      sections: ['sizes', 'missing'],
    });
    expect(Object.keys(value).sort()).toEqual(['missing', 'sizes']);
  });

  it('lists every empty field of an empty profile as missing, not an error', async () => {
    const { missing } = await tool<{ missing: Missing[] }>(
      t,
      ownerToken,
      'get_styling_context',
      { sections: ['missing'] },
    );
    expect(missing.map(({ field }) => field)).toEqual(
      expect.arrayContaining([
        'profile.styles',
        'profile.budget',
        'profile.palette',
        'profile.week',
        'sizes.measurements',
      ]),
    );
    for (const item of missing) expect(item.ask).toMatch(/\?/);
    const measurements = missing.find(
      ({ field }) => field === 'sizes.measurements',
    );
    expect(measurements?.names).toContain('height');
  });

  it('reads a wardrobe shared at VIEW without its prices or wears', async () => {
    const value = await tool<{
      ownerId: number;
      closet: { garments: Record<string, unknown>[] };
      capsules: { id: number; toBuy: Record<string, unknown>[] }[];
    }>(t, ownerToken, 'get_styling_context', {
      ownerId: theo,
      sections: ['closet', 'capsules'],
    });
    expect(value.ownerId).toBe(theo);
    expect(value.closet.garments.length).toBeGreaterThan(0);
    expect(value.closet.garments[0]).not.toHaveProperty('wears');
    const shared = value.capsules.find(({ id }) => id === capsuleId)!;
    expect(shared).not.toHaveProperty('toSpend');
    expect(shared.toBuy).toHaveLength(1);
    expect(shared.toBuy[0]).not.toHaveProperty('listedPrice');
    expect(JSON.stringify(value)).not.toContain(`"${price}"`);
  });

  it('refuses a wardrobe not shared with the caller as unknown', async () => {
    const owner = await userIdOf(t, OWNER_EMAIL);
    const answer = await context(theoToken.token, { ownerId: owner });
    expect(answer).toEqual({
      isError: true,
      value: { error: 'Wardrobe not found' },
    });
  });
});
