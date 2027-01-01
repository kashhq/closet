import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addDays } from '../../src/calendar-date';
import { acceptInvite, createInvite } from '../../src/web/sharing/queries';
import { createGarment } from './garments';
import { createTestApp, type TestApp, userIdOf } from './harness';
import { callTool, createAccessToken, startSession, tool } from './mcp';

/** set_garment_away, and what the reads say of a piece lent or at repair. */

interface Pieces {
  garments: { id: number; away?: string }[];
}

describe('MCP garments away', () => {
  let t: TestApp;
  let token: string;
  let sessionId: number;
  let boots: number;
  let top: number;
  let trousers: number;
  /** Proposed with: the planned outfit is the owner's, which none may propose. */
  let other: number;

  const AWAY = { away: 'repair', note: 'Cobbler' } as const;
  const bootsIn = ({ garments }: Pieces) =>
    garments.find((g) => g.id === boots);
  const suggest = (args: Record<string, unknown>) =>
    tool<{ proposed?: boolean; away: unknown[] }>(t, token, 'suggest_outfit', {
      sessionId,
      garmentIds: [other, trousers, boots],
      ...args,
    });

  beforeAll(async () => {
    t = await createTestApp();
    token = await createAccessToken(t);
    sessionId = await startSession(t, token);
    top = await createGarment(t, { name: 'Shirt', category: 'tops' });
    trousers = await createGarment(t, { name: 'Jeans', category: 'bottoms' });
    boots = await createGarment(t, { name: 'Boots', category: 'footwear' });
    other = await createGarment(t, { name: 'Tee', category: 'tops' });
    await tool(t, token, 'create_outfit', {
      garmentIds: [top, trousers, boots],
      scheduleDate: t.today(),
    });
  });

  afterAll(() => t?.cleanup());

  it('marks a piece away, shows it in every read, and brings it back', async () => {
    expect(
      await tool(t, token, 'set_garment_away', { id: boots, ...AWAY }),
    ).toEqual({ id: boots, ...AWAY });

    const closet = await tool<Pieces>(t, token, 'get_wardrobe');
    expect(bootsIn(closet)).toMatchObject({ away: 'repair' });
    expect(closet.garments.find((g) => g.id === top)).not.toHaveProperty(
      'away',
    );
    expect(
      bootsIn(await tool<Pieces>(t, token, 'search_garments')),
    ).toMatchObject({ away: 'repair' });

    const { entries } = await tool<{
      entries: { outfit: Pieces & { id: number } }[];
    }>(t, token, 'get_calendar');
    const { outfit } = entries[0];
    expect(bootsIn(outfit)).toMatchObject({ away: 'repair' });
    expect(
      bootsIn(await tool<Pieces>(t, token, 'get_outfit', { id: outfit.id })),
    ).toMatchObject({ away: 'repair' });
    const listed = await tool<{ outfits: Pieces[] }>(t, token, 'list_outfits');
    expect(bootsIn(listed.outfits[0])).toMatchObject({ away: 'repair' });
    const today = await tool<{ rows: { planned?: Pieces[] }[] }>(
      t,
      token,
      'get_today',
    );
    expect(bootsIn(today.rows[0].planned![0])).toMatchObject({
      away: 'repair',
    });

    await tool(t, token, 'set_garment_away', { id: boots, away: null });
    expect(
      bootsIn(await tool<Pieces>(t, token, 'get_wardrobe')),
    ).not.toHaveProperty('away');
    expect((await suggest({ dryRun: true })).away).toEqual([]);
  });

  it('warns suggest_outfit, and stops ifFits only for today', async () => {
    await tool(t, token, 'set_garment_away', { id: boots, ...AWAY });
    const away = [{ garmentId: boots, away: 'repair' }];
    expect((await suggest({ dryRun: true })).away).toEqual(away);
    expect(await suggest({ ifFits: true, date: t.today() })).toMatchObject({
      proposed: false,
      away,
    });
    expect(
      await suggest({
        ifFits: true,
        date: addDays(t.today(), 1),
      }),
    ).toMatchObject({ proposed: true, away });
    // No date given: today is a guess, so the warning only.
    expect(
      await suggest({ ifFits: true, garmentIds: [trousers, boots] }),
    ).toMatchObject({ proposed: true, away });
  });

  it('keeps where a piece is from a MANAGE partner and refuses theirs', async () => {
    const email = 'partner@example.com';
    const cookie = await t.register(email);
    const partner = await createAccessToken(t, { cookie });
    const invite = await createInvite(t.db, t.owner.id, 'MANAGE');
    await acceptInvite(t.db, invite.inviteToken, await userIdOf(t, email));
    await tool(t, token, 'set_garment_away', { id: boots, ...AWAY });
    const ownerId = t.owner.id;

    const shared = await tool<Pieces>(t, partner, 'get_wardrobe', { ownerId });
    expect(bootsIn(shared)).toBeDefined();
    expect(bootsIn(shared)).not.toHaveProperty('away');
    const found = await tool<Pieces>(t, partner, 'search_garments', {
      ownerId,
    });
    expect(bootsIn(found)).not.toHaveProperty('away');

    const refused = await callTool(t, partner, 'set_garment_away', {
      id: boots,
      away: null,
    });
    expect(refused).toMatchObject({
      isError: true,
      value: { error: expect.stringContaining('Garment not found') },
    });
    expect(bootsIn(await tool<Pieces>(t, token, 'get_wardrobe'))).toMatchObject(
      {
        away: 'repair',
      },
    );
  });
});
