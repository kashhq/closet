import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { user } from '../../src/db/schema';
import { acceptInvite, createInvite } from '../../src/web/sharing/queries';
import { invitePath } from '../../src/web/sharing/urls';
import { deviceToken } from './api';
import { createGarment, garmentRow } from './garments';
import { createTestApp, type TestApp, unescapeHtml, userIdOf } from './harness';
import { createAccessToken, tool } from './mcp';

/**
 * The name an account sets for itself (/auth/update-name): what the people it
 * shares with, its public pages and their agents call it instead of the
 * email address.
 */

const PARTNER = 'name-partner@example.com';

let t: TestApp;
let garmentId: number;
let partner: { id: number; cookie: string; token: string; agent: string };
let publicUrl: string;
let inviteToken: string;

const get = (url: string, cookie?: string) =>
  t.inject({
    method: 'GET',
    url,
    headers: cookie ? { cookie } : {},
    anonymous: !cookie,
  });

const setName = (firstName: string, cookie?: string) =>
  t.inject({
    method: 'POST',
    url: '/auth/update-name',
    payload: { firstName },
    headers: cookie ? { cookie } : {},
  });

const storedName = async (id = t.owner.id) =>
  (
    await t.db
      .select({ firstName: user.firstName })
      .from(user)
      .where(eq(user.id, id))
  )[0].firstName;

/** Every surface that names the owner, as the partner or a stranger reads it. */
async function surfaces() {
  const wardrobe = await get(`/wardrobe?ownerId=${t.owner.id}`, partner.cookie);
  const own = await get('/wardrobe', partner.cookie);
  const invite = await get(invitePath(inviteToken));
  const share = await get(publicUrl);
  const api = await t.api(partner.token, {
    method: 'GET',
    url: '/api/v1/shared-wardrobes',
  });
  const mcp = await tool<{ wardrobes: { name: string | null }[] }>(
    t,
    partner.agent,
    'list_shared_wardrobes',
  );
  for (const res of [wardrobe, own, invite, share]) {
    expect(res.statusCode).toBe(200);
  }
  // No email on the public pages, the API or MCP, with a name or without.
  for (const body of [invite.body, share.body, api.body, JSON.stringify(mcp)]) {
    expect(body).not.toContain(t.owner.email);
  }
  return {
    wardrobe: unescapeHtml(wardrobe.body),
    switcher: unescapeHtml(own.body),
    invite: unescapeHtml(invite.body),
    share: unescapeHtml(share.body),
    api: api.json<{ data: { ownerFirstName?: string }[] }>().data,
    mcp: mcp.wardrobes,
  };
}

beforeAll(async () => {
  t = await createTestApp();
  garmentId = await createGarment(t, { name: 'Named coat' });
  const cookie = await t.register(PARTNER);
  const id = await userIdOf(t, PARTNER);
  const { inviteToken: accepted } = await createInvite(
    t.db,
    t.owner.id,
    'VIEW',
  );
  expect(await acceptInvite(t.db, accepted, id)).toMatchObject({
    accepted: true,
  });
  partner = {
    id,
    cookie,
    token: (await deviceToken(t, { email: PARTNER })).token,
    agent: await createAccessToken(t, { cookie }),
  };
  ({ inviteToken } = await createInvite(t.db, t.owner.id, 'VIEW'));
  await t.inject({ method: 'POST', url: `/wardrobe/${garmentId}/share` });
  const { shareableId } = (await garmentRow(t, garmentId))!;
  publicUrl = `/share?shareableId=${shareableId}&type=garment`;
});

afterAll(async () => {
  await t?.cleanup();
});

describe('the account name', () => {
  it('a set name titles the shared wardrobe everywhere, with no email on public pages', async () => {
    const res = await setName('  Dana\u202E  Q  ');
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe('/auth/profile');
    expect(await storedName()).toBe('Dana Q');

    const seen = await surfaces();
    expect(seen.wardrobe).toContain('Dana Q’s wardrobe');
    expect(seen.switcher).toContain('Dana Q');
    expect(seen.invite).toContain('Dana Q');
    expect(seen.share).toContain('Dana Q');
    expect(seen.api).toEqual([
      expect.objectContaining({ ownerFirstName: 'Dana Q' }),
    ]);
    expect(seen.mcp).toEqual([expect.objectContaining({ name: 'Dana Q' })]);

    const form = await t.inject({ method: 'GET', url: '/auth/update-name' });
    expect(form.body).toContain('value="Dana Q"');
    // Sharing says who, and still which account.
    const sharing = await get('/auth/profile/sharing', partner.cookie);
    expect(sharing.body).toContain('Dana Q');
    expect(sharing.body).toContain(t.owner.email);
  });

  it.each([
    ['blank', '   '],
    ['only hidden characters', '\u200B\u202E\u2066\uFEFF'],
  ])('a %s name clears it, and the email fallback returns', async (_, raw) => {
    await setName('Dana');
    expect((await setName(raw)).statusCode).toBe(302);
    expect(await storedName()).toBeNull();

    const seen = await surfaces();
    expect(seen.wardrobe).toContain(`${t.owner.email}’s wardrobe`);
    expect(seen.invite).toContain('A user');
    expect(seen.api[0].ownerFirstName).toBeUndefined();
    expect(seen.mcp).toEqual([expect.objectContaining({ name: null })]);
  });

  it('escapes markup and cuts the name at 50 characters', async () => {
    await setName('<img src=x onerror=a()>');
    for (const url of [invitePath(inviteToken), publicUrl]) {
      const { body } = await get(url);
      expect(body).not.toContain('<img src=x');
      expect(body).toContain('&lt;img src=x');
    }
    await setName('é'.repeat(80));
    expect(await storedName()).toBe('é'.repeat(50));
  });

  it('refuses an over-long post, and names only the session’s own account', async () => {
    await setName('Dana');
    expect((await setName('a'.repeat(201))).statusCode).toBe(400);
    expect(await storedName()).toBe('Dana');

    await setName('Sam', partner.cookie);
    expect(await storedName(partner.id)).toBe('Sam');
    expect(await storedName()).toBe('Dana');
  });
});
