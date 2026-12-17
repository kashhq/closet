import { and, eq, inArray, sql } from 'drizzle-orm';
import { readdir } from 'node:fs/promises';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { addDays, type IsoDate } from '../../src/calendar-date';
import {
  agentRequest,
  capsule,
  capsuleGarment,
  garment,
  garmentRepair,
  garmentWear,
  generatorAvoid,
  housekeepingProposalItem,
  optionGroup,
  outfit,
  outfitCalendar,
  outfitRule,
  outfitSlot,
  syncTombstone,
  trip,
  tripGarmentPacked,
  user,
} from '../../src/db/schema';
import { insertProposal } from '../../src/web/housekeeping/queries';
import { mergeGarmentRows } from '../../src/web/wardrobe/merge';
import { WISHLIST_PATH } from '../../src/web/wardrobe/urls';
import { setWoreToday, wearCountsByGarment } from '../../src/web/wears/queries';
import { decide } from '../../src/web/wishlist/decisions';
import { failCutout, fakeRunner, halfMask, storedCutout } from './cutouts';
import {
  createGarment,
  createWishlistItem,
  garmentRow,
  jpegPhoto,
  photoFileName,
  photoRow,
  uploadPhoto,
} from './garments';
import { deviceToken } from './api';
import { asFixture, createTestApp, type TestApp } from './harness';
import { interleave } from './interleave';
import { createAccessToken, mintToken, tool } from './mcp';
import { openSession } from './styling-session';

/**
 * Merging a duplicate garment into another (#1439; src/web/wardrobe/merge.ts,
 * the rule src/wardrobe/merge.ts): every reference moves without a
 * collision losing a worn day or doubling a row, the kept garment keeps its
 * own fields and fills the rest, the duplicate goes with its photo, and
 * whatever raced it (a wear, an outbox replay, a cutout job) ends cleanly.
 * Who may merge is the matrix's (authorization-wardrobe.routes.ts).
 */
describe('merging a duplicate garment', () => {
  let t: TestApp;
  let ownerId: number;

  beforeAll(async () => {
    t = await createTestApp();
    ownerId = t.owner.id;
  });

  afterEach(async () => {
    await t.cutouts.stop();
  });

  afterAll(() => t?.cleanup());

  const daysAgo = (days: number): IsoDate => addDays(t.today(), -days);

  const form = (fields: Record<string, string>) => ({
    payload: new URLSearchParams(fields).toString(),
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
  });

  const merge = (drop: number, into: number, photo?: 'keep' | 'drop') =>
    t.inject({
      method: 'POST',
      url: `/wardrobe/${drop}/merge`,
      ...form({ into: String(into), ...(photo ? { photo } : {}) }),
    });

  const merged = async (
    drop: number,
    into: number,
    photo?: 'keep' | 'drop',
  ) => {
    const res = await merge(drop, into, photo);
    expect(res.statusCode, res.body).toBe(303);
    expect(res.headers.location).toBe(`/wardrobe/${into}?merged=1`);
  };

  /** The owner's outfit of these slots (null: an empty one), and its id. */
  const newOutfit = (slots: (number | null)[]) =>
    asFixture(t.db, async (tx) => {
      const [row] = await tx
        .insert(outfit)
        .values({ ownerId, name: 'Merge look' })
        .returning({ id: outfit.id });
      await tx.insert(outfitSlot).values(
        slots.map((garmentId, position) => ({
          outfitId: row.id,
          position,
          category: 'shirt',
          garmentId,
        })),
      );
      return row.id;
    });

  const slotsOf = async (outfitId: number) =>
    (
      await t.db
        .select({ garmentId: outfitSlot.garmentId })
        .from(outfitSlot)
        .where(eq(outfitSlot.outfitId, outfitId))
        .orderBy(outfitSlot.position)
    ).map((slot) => slot.garmentId);

  /** A calendar entry of `outfitId` on `day`, marked worn: a wear per garment. */
  const wornEntry = async (outfitId: number, day: IsoDate) => {
    const planned = await t.inject({
      method: 'POST',
      url: '/calendar',
      ...form({ outfitId: String(outfitId), date: day }),
    });
    expect(planned.statusCode).toBe(302);
    const [entry] = await t.db
      .select({ id: outfitCalendar.id })
      .from(outfitCalendar)
      .where(
        and(eq(outfitCalendar.outfitId, outfitId), eq(outfitCalendar.day, day)),
      );
    const worn = await t.inject({
      method: 'POST',
      url: `/calendar/${entry.id}/worn`,
      ...form({ worn: '1' }),
    });
    expect(worn.statusCode).toBeLessThan(400);
    return entry.id;
  };

  const woreOn = (garmentId: number, day: IsoDate, wornAt: Date | null) =>
    setWoreToday(t.db, { garmentId, ownerId, day, worn: true, wornAt });

  const wearsOf = (garmentId: number) =>
    t.db
      .select({
        day: garmentWear.day,
        entry: garmentWear.outfitCalendarId,
        wornAt: garmentWear.wornAt,
      })
      .from(garmentWear)
      .where(eq(garmentWear.garmentId, garmentId))
      .orderBy(garmentWear.day, garmentWear.outfitCalendarId);

  const pair = async (
    name: string,
    fields: { keep?: object; drop?: object } = {},
  ) => ({
    keep: await createGarment(t, { name: `${name} kept`, ...fields.keep }),
    drop: await createGarment(t, { name: `${name} dup`, ...fields.drop }),
  });

  const tombstoned = async (resource: string, id: number) =>
    (
      await t.db
        .select({ id: syncTombstone.id })
        .from(syncTombstone)
        .where(
          and(
            eq(syncTombstone.resource, resource),
            eq(syncTombstone.resourceId, id),
          ),
        )
    ).length;

  it('moves every reference, fills only the kept garment’s blanks, deletes the duplicate and logs once', async () => {
    const { keep, drop } = await pair('Puffer', {
      keep: { notes: 'Dry clean only' },
      drop: { brand: 'Arc', notes: 'A gift' },
    });
    // The page form has no currency or retailer yet (#1452).
    await asFixture(t.db, (tx) =>
      tx
        .update(garment)
        .set({
          pricePaid: '120.00',
          paidCurrency: 'EUR',
          retailer: 'Arc store',
        })
        .where(eq(garment.id, drop)),
    );
    const repairDay = daysAgo(5);
    const { capsuleBoth, capsuleDrop, tripId } = await asFixture(
      t.db,
      async (tx) => {
        const [both, onlyDrop] = await tx
          .insert(capsule)
          .values([
            { ownerId, name: 'Merge both' },
            { ownerId, name: 'Merge dup only' },
          ])
          .returning({ id: capsule.id });
        await tx.insert(capsuleGarment).values([
          { capsuleId: both.id, garmentId: keep },
          { capsuleId: both.id, garmentId: drop },
          { capsuleId: onlyDrop.id, garmentId: drop },
        ]);
        const [trp] = await tx
          .insert(trip)
          .values({
            ownerId,
            name: 'Merge trip',
            startsOn: t.today(),
            endsOn: addDays(t.today(), 2),
          })
          .returning({ id: trip.id });
        await tx
          .insert(tripGarmentPacked)
          .values({ tripId: trp.id, garmentId: drop });
        await tx.insert(garmentRepair).values({
          garmentId: drop,
          day: repairDay,
          kind: 'repair',
          note: 'New zip',
        });
        await tx.insert(agentRequest).values({
          ownerId,
          body: 'Style the duplicate',
          garmentId: drop,
        });
        return {
          capsuleBoth: both.id,
          capsuleDrop: onlyDrop.id,
          tripId: trp.id,
        };
      },
    );
    const revisionBefore = await ownerRevision();

    await merged(drop, keep);

    expect(await garmentRow(t, drop)).toBeUndefined();
    expect(await tombstoned('garment', drop)).toBe(1);
    expect(await garmentRow(t, keep)).toMatchObject({
      brand: 'Arc',
      pricePaid: '120.00',
      paidCurrency: 'EUR',
      retailer: 'Arc store',
      notes: 'Dry clean only\n\nA gift',
    });
    expect(
      await t.db
        .select({ capsuleId: capsuleGarment.capsuleId })
        .from(capsuleGarment)
        .where(inArray(capsuleGarment.capsuleId, [capsuleBoth, capsuleDrop]))
        .orderBy(capsuleGarment.capsuleId),
    ).toEqual([{ capsuleId: capsuleBoth }, { capsuleId: capsuleDrop }]);
    expect(
      await t.db
        .select({ garmentId: tripGarmentPacked.garmentId })
        .from(tripGarmentPacked)
        .where(eq(tripGarmentPacked.tripId, tripId)),
    ).toEqual([{ garmentId: keep }]);
    expect(
      await t.db
        .select({ garmentId: garmentRepair.garmentId })
        .from(garmentRepair)
        .where(eq(garmentRepair.day, repairDay)),
    ).toContainEqual({ garmentId: keep });
    expect(
      await t.db
        .select({ garmentId: agentRequest.garmentId })
        .from(agentRequest)
        .where(eq(agentRequest.body, 'Style the duplicate')),
    ).toEqual([{ garmentId: keep }]);
    // One transaction, one owner: one revision, and the kept garment carries it.
    const revisionAfter = await ownerRevision();
    expect(revisionAfter).toBe(revisionBefore + 1);
    expect((await garmentRow(t, keep))?.revision).toBe(revisionAfter);
    expect(t.logs.ops('garment.merged')).toContainEqual(
      expect.objectContaining({
        garmentId: keep,
        mergedId: drop,
        ownerId,
        capsules: 1,
        packed: 1,
        repairs: 1,
        requests: 1,
      }),
    );
  });

  async function ownerRevision(): Promise<number> {
    const [row] = await t.db
      .select({ revision: user.revision })
      .from(user)
      .where(eq(user.id, ownerId));
    return row.revision;
  }

  it('judges slots per outfit: a duplicate held twice is kept twice, one beside the kept garment is emptied', async () => {
    const { keep, drop } = await pair('Slot tee');
    const twice = await newOutfit([drop, drop]);
    const beside = await newOutfit([keep, drop]);
    const besideTwice = await newOutfit([drop, keep, drop]);

    await merged(drop, keep);

    expect(await slotsOf(twice)).toEqual([keep, keep]);
    expect(await slotsOf(beside)).toEqual([keep, null]);
    expect(await slotsOf(besideTwice)).toEqual([null, keep, null]);
  });

  it('never loses a worn day: only a wear the kept garment has on the same entry or day goes, keeping the later instant', async () => {
    const { keep, drop } = await pair('Wear tee');
    const both = await newOutfit([keep, drop]);
    const onlyDrop = await newOutfit([drop]);
    const sharedEntry = await wornEntry(both, daysAgo(4));
    const dropEntry = await wornEntry(onlyDrop, daysAgo(3));
    const morning = new Date(`${daysAgo(2)}T08:00:00Z`);
    const evening = new Date(`${daysAgo(2)}T20:00:00Z`);
    expect(await woreOn(keep, daysAgo(2), morning)).toBe('changed');
    expect(await woreOn(drop, daysAgo(2), evening)).toBe('changed');
    expect(await woreOn(drop, daysAgo(1), null)).toBe('changed');
    // A day-level wear of the duplicate on a day the kept garment was worn
    // on an entry: no constraint meets them, both stay, one day.
    expect(await woreOn(drop, daysAgo(4), null)).toBe('changed');

    await merged(drop, keep);

    expect(await wearsOf(drop)).toEqual([]);
    expect(await wearsOf(keep)).toEqual([
      // A live tap on a past entry knows no instant (instantOnDay).
      { day: daysAgo(4), entry: sharedEntry, wornAt: null },
      { day: daysAgo(4), entry: null, wornAt: null },
      { day: daysAgo(3), entry: dropEntry, wornAt: null },
      { day: daysAgo(2), entry: null, wornAt: evening },
      { day: daysAgo(1), entry: null, wornAt: null },
    ]);
    // Every count is distinct days (wears/AGENTS.md): four days, not five rows.
    expect((await wearCountsByGarment(t.db, ownerId)).get(keep)).toMatchObject({
      worn: 4,
    });
    expect(t.logs.ops('garment.merged')).toContainEqual(
      expect.objectContaining({ mergedId: drop, wears: 3, wearsFolded: 2 }),
    );
  });

  it('keeps one avoided pair and one rule where the kept garment has them, and drops those between the two', async () => {
    const { keep, drop } = await pair('Rule tee');
    const [x, y] = [
      await createGarment(t, { name: 'Rule x', category: 'trousers' }),
      await createGarment(t, { name: 'Rule y', category: 'trousers' }),
    ];
    const sorted = (a: number, b: number) => (a < b ? [a, b] : [b, a]);
    const pairRow = (a: number, b: number) => {
      const [first, second] = sorted(a, b);
      return { ownerId, garmentAId: first, garmentBId: second };
    };
    await asFixture(t.db, async (tx) => {
      await tx
        .insert(generatorAvoid)
        .values([
          pairRow(keep, drop),
          pairRow(drop, x),
          pairRow(keep, x),
          pairRow(drop, y),
        ]);
      await tx.insert(outfitRule).values([
        { ownerId, kind: 'never', aGarmentId: keep, bGarmentId: drop },
        { ownerId, kind: 'never', aGarmentId: drop, bColor: 'black' },
        { ownerId, kind: 'never', aGarmentId: keep, bColor: 'black' },
        { ownerId, kind: 'always', aGarmentId: x, bGarmentId: drop },
      ]);
    });

    await merged(drop, keep);

    const pairs = await t.db
      .select({ a: generatorAvoid.garmentAId, b: generatorAvoid.garmentBId })
      .from(generatorAvoid)
      .where(inArray(generatorAvoid.garmentAId, [keep, drop, x, y]));
    expect(
      pairs
        .map(({ a, b }) => [a, b])
        .sort((p, q) => p[0] - q[0] || p[1] - q[1]),
    ).toEqual(
      [sorted(keep, x), sorted(keep, y)].sort(
        (p, q) => p[0] - q[0] || p[1] - q[1],
      ),
    );
    const rules = await t.db
      .select({
        kind: outfitRule.kind,
        a: outfitRule.aGarmentId,
        b: outfitRule.bGarmentId,
        bColor: outfitRule.bColor,
      })
      .from(outfitRule)
      .where(
        sql`${outfitRule.aGarmentId} in (${keep}, ${drop}, ${x}) or ${outfitRule.bGarmentId} in (${keep}, ${drop})`,
      )
      .orderBy(outfitRule.kind);
    expect(rules).toEqual([
      { kind: 'always', a: x, b: keep, bColor: null },
      { kind: 'never', a: keep, b: null, bColor: 'black' },
    ]);
  });

  it('points what replaced the duplicate at the kept garment, and never the kept garment at itself', async () => {
    // The kept garment replaced the duplicate: its pointer goes, never to itself.
    const { keep, drop } = await pair('Replaced coat');
    await setReplaces(keep, drop);
    const wish = await createWishlistItem(t, {
      name: 'Replacement coat',
      replaces: drop,
    });
    await merged(drop, keep);
    expect((await garmentRow(t, keep))?.replacesGarmentId).toBeNull();
    expect((await garmentRow(t, wish))?.replacesGarmentId).toBe(keep);

    // The duplicate replaced the kept garment: nothing points at itself.
    const second = await pair('Replacing coat');
    await setReplaces(second.drop, second.keep);
    await merged(second.drop, second.keep);
    expect((await garmentRow(t, second.keep))?.replacesGarmentId).toBeNull();
  });

  // The one table naming a garment that repoint leaves to its cascade
  // (merge.md, docs/decisions.md 2026-12-17): a proposal about the
  // duplicate has nothing left to ask once it is merged away.
  it('drops a housekeeping proposal’s item for the duplicate and keeps the kept garment’s', async () => {
    const { keep, drop } = await pair('Proposed tee');
    const token = await mintToken(t, ownerId, 'Merge housekeeping');
    if (!token.created) throw new Error('No token');
    const proposalId = await insertProposal(t.db, {
      ownerId,
      tokenId: token.id,
      action: 'archive',
      reason: 'Both idle',
      items: [
        { garmentId: drop, intoGarmentId: null },
        { garmentId: keep, intoGarmentId: null },
      ],
    });
    await merged(drop, keep);
    const items = await t.db
      .select({ garmentId: housekeepingProposalItem.garmentId })
      .from(housekeepingProposalItem)
      .where(eq(housekeepingProposalItem.proposalId, proposalId));
    expect(items).toEqual([{ garmentId: keep }]);
  });

  // #1384 C1: the owner merging a proposed pair themselves takes the pair
  // with it, so the proposal's review of it finds the garment gone.
  it('drops a merge proposal’s pair the owner merged outside it, whose review is then the garment’s 404', async () => {
    const { keep, drop } = await pair('Merged meanwhile');
    const token = await mintToken(t, ownerId, 'Merge pair housekeeping');
    if (!token.created) throw new Error('No token');
    const proposalId = await insertProposal(t.db, {
      ownerId,
      tokenId: token.id,
      action: 'merge',
      reason: 'The same tee twice',
      items: [{ garmentId: drop, intoGarmentId: keep }],
    });
    await merged(drop, keep);
    const review = await t.inject({
      method: 'POST',
      url: `/housekeeping/${proposalId}/merges/0`,
      ...form({}),
    });
    expect(review.statusCode, review.body).toBe(404);
    expect(review.body).toContain('Garment not found');
  });

  async function setReplaces(id: number, replaces: number) {
    await asFixture(t.db, (tx) =>
      tx
        .update(garment)
        .set({ replacesGarmentId: replaces })
        .where(eq(garment.id, id)),
    );
  }

  it('hands the duplicate’s public link to a kept garment without one', async () => {
    const { keep, drop } = await pair('Shared tee');
    const shared = await t.inject({
      method: 'POST',
      url: `/wardrobe/${drop}/share`,
    });
    expect(shared.statusCode).toBeLessThan(400);
    const link = (await garmentRow(t, drop))?.shareableId;
    expect(link).toBeTruthy();

    await merged(drop, keep);

    expect((await garmentRow(t, keep))?.shareableId).toBe(link);
    const page = await t.inject({
      method: 'GET',
      url: `/share?shareableId=${link}&type=garment`,
      anonymous: true,
    });
    expect(page.statusCode).toBe(200);

    // Both shared: the kept garment's link stays, the duplicate's goes.
    const both = await pair('Shared shirt');
    const links = await Promise.all(
      [both.keep, both.drop].map(async (id) => {
        await t.inject({ method: 'POST', url: `/wardrobe/${id}/share` });
        return (await garmentRow(t, id))?.shareableId;
      }),
    );
    await merged(both.drop, both.keep);
    expect((await garmentRow(t, both.keep))?.shareableId).toBe(links[0]);
    const gone = await t.inject({
      method: 'GET',
      url: `/share?shareableId=${links[1]}&type=garment`,
      anonymous: true,
    });
    expect(gone.statusCode).toBe(404);
  });

  it('leaves the kept garment the resolution of both needs each settled, and every reader of them answers', async () => {
    const token = await createAccessToken(t, { name: 'Merge stylist' });
    const sessionId = await openSession(t.db, ownerId);
    const need = async (name: string) =>
      (
        await t.db
          .insert(optionGroup)
          .values({ ownerId, name, sessionId })
          .returning({ id: optionGroup.id })
      )[0].id;
    const { keep, drop } = await pair('Settled shirt');
    const first = await need('A winter coat');
    const second = await need('A rain coat');
    // "Bought a different one" on each, the duplicate settling the second.
    for (const [groupId, garmentId] of [
      [first, keep],
      [second, drop],
    ]) {
      expect(
        await decide(t.db, ownerId, { kind: 'bought', groupId, garmentId }),
      ).toMatchObject({ ok: true });
    }

    await merged(drop, keep);

    const settled = await t.db
      .select({ id: optionGroup.id })
      .from(optionGroup)
      .where(eq(optionGroup.resolvedGarmentId, keep))
      .orderBy(optionGroup.id);
    expect(settled.map((row) => row.id)).toEqual([first, second]);
    // Each need reports its own resolution; the purchase, the first need.
    const feedback = await tool<{
      needs: { needId: number; garment: { id: number } | null }[];
      purchases: { garmentId: number; needId: number | null }[];
    }>(t, token, 'get_suggestion_feedback', { all: true });
    expect(
      feedback.needs
        .filter((one) => one.needId === first || one.needId === second)
        .map((one) => [one.needId, one.garment?.id]),
    ).toEqual([
      [first, keep],
      [second, keep],
    ]);
    expect(
      feedback.purchases.filter((one) => one.garmentId === keep),
    ).toMatchObject([{ needId: first }]);
    await tool(t, token, 'list_suggestions');
    const inbox = await t.inject({ method: 'GET', url: WISHLIST_PATH });
    expect(inbox.statusCode).toBe(200);
    // A decision on the garment alone finds its group the same way.
    expect(
      await decide(t.db, ownerId, { kind: 'bought', garmentId: keep }),
    ).toMatchObject({ ok: true, groupId: first });
  });

  it('refuses after the owner check: an unknown and another wardrobe’s garment are one 404, itself a 400, a wishlist item or another category a 409, nothing written', async () => {
    const { keep, drop } = await pair('Refused tee');
    const strangerCookie = await t.register('merge-stranger@example.com');
    const theirs = await createGarment(t, {
      name: 'Their tee',
      cookie: strangerCookie,
    });
    const wish = await createWishlistItem(t, { name: 'Wished tee' });
    const coat = await createGarment(t, { name: 'Coat', category: 'coat' });
    const before = await garmentRow(t, drop);

    const unknown = await merge(drop, 2_000_000_000);
    const foreign = await merge(drop, theirs);
    expect(unknown.statusCode).toBe(404);
    expect(foreign.statusCode).toBe(404);
    expect(normalize(foreign.body)).toBe(normalize(unknown.body));
    expect((await merge(drop, drop)).statusCode).toBe(400);
    expect((await merge(drop, wish)).statusCode).toBe(409);
    expect((await merge(wish, keep)).statusCode).toBe(409);
    expect((await merge(drop, coat)).statusCode).toBe(409);
    // The confirm step refuses alike, before the tap.
    const confirm = (into: number) =>
      t.inject({ method: 'GET', url: `/wardrobe/${drop}/merge?into=${into}` });
    expect((await confirm(theirs)).statusCode).toBe(404);
    expect((await confirm(coat)).statusCode).toBe(409);
    expect((await confirm(keep)).statusCode).toBe(200);
    // A stranger merging the owner's garment into their own: the 404 of a
    // garment outside their wardrobe, the owner's row untouched.
    const stranger = await t.inject({
      method: 'POST',
      url: `/wardrobe/${drop}/merge`,
      ...form({ into: String(theirs) }),
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        cookie: strangerCookie,
      },
    });
    expect(stranger.statusCode).toBe(404);
    expect(await garmentRow(t, drop)).toEqual(before);
    expect(await garmentRow(t, theirs)).toBeDefined();
  });

  /** A page body without what differs per request (its request id). */
  function normalize(body: string): string {
    return body.replace(/[0-9a-f-]{36}|req-[\w-]+/g, '');
  }

  describe('photos', () => {
    let photo: Buffer;

    beforeAll(async () => {
      photo = await jpegPhoto(320, 240);
    });

    it('moves the duplicate’s photo to a kept garment without one, its pending cutout landing there', async () => {
      const { keep, drop } = await pair('Photo dup');
      await uploadPhoto(t, drop, photo);
      const fileName = await photoFileName(t, drop);

      await merged(drop, keep);

      expect(await photoFileName(t, keep)).toBe(fileName);
      t.cutouts.start(fakeRunner(() => halfMask()));
      await t.cutouts.whenIdle();
      expect(await photoRow(t, fileName)).toMatchObject({
        cutoutStatus: 'ready',
      });
      expect(await storedCutout(t, fileName)).toBeDefined();
    });

    it('keeps the chosen photo when both have one and unlinks the other’s bytes', async () => {
      const { keep, drop } = await pair('Two photos');
      await uploadPhoto(t, keep, photo);
      await uploadPhoto(t, drop, photo);
      const kept = await photoFileName(t, keep);
      const chosen = await photoFileName(t, drop);

      await merged(drop, keep, 'drop');

      expect(await photoFileName(t, keep)).toBe(chosen);
      expect(await photoRow(t, kept)).toBeUndefined();
      expect(await filesOf(kept)).toEqual([]);
      expect(await filesOf(chosen)).not.toEqual([]);
    });

    // The job holds the lease on the losing photo when the merge deletes
    // its row and unlinks its bytes: the job's result finds the row gone
    // (or its original gone) and deletes whatever it stored itself
    // (Photos.writeCutout), so no variant is left for reconciliation.
    it('leaves no file of a losing photo whose cutout job was running', async () => {
      const { keep, drop } = await pair('Leased photo');
      await uploadPhoto(t, keep, photo);
      await failCutout(t, await photoFileName(t, keep));
      // Earlier cases' photos still queued run first, with a plain runner:
      // the job below is the losing photo's alone.
      t.cutouts.start(fakeRunner());
      await t.cutouts.whenIdle();
      await t.cutouts.stop();
      await uploadPhoto(t, drop, photo);
      const losing = await photoFileName(t, drop);
      const runner = fakeRunner(async () => {
        expect(await photoRow(t, losing)).toMatchObject({
          cutoutStatus: 'pending',
          cutoutWorker: expect.any(String),
        });
        await merged(drop, keep, 'keep');
        return halfMask();
      });

      t.cutouts.start(runner);
      await t.cutouts.whenIdle();

      expect(runner.calls).toBe(1);
      expect(await photoRow(t, losing)).toBeUndefined();
      expect(await filesOf(losing)).toEqual([]);
      expect(t.logs.messages('info', 'Cutout')).toContainEqual(
        expect.stringMatching(/^Cutout discarded \(gone\): /),
      );
    });

    /** The stored files of a photo (original and variants), by its base name. */
    async function filesOf(fileName: string): Promise<string[]> {
      const base = fileName.replace(/\.webp$/, '');
      return (await readdir(t.dataPath)).filter((name) =>
        name.startsWith(base),
      );
    }
  });

  describe('what raced it', () => {
    const KEY = '1a2b3c4d-0000-4000-8000-0000000014a9';
    const replay = (url: string, fields: Record<string, string>) =>
      t.inject({
        method: 'POST',
        url,
        ...form(fields),
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          'x-closet-queued': String(ownerId),
          'idempotency-key': KEY,
          'sec-fetch-mode': 'cors',
        },
      });

    it('answers an outbox replay for the duplicate a clean 404, resurrecting nothing', async () => {
      const { keep, drop } = await pair('Replayed tee');
      await merged(drop, keep);
      for (const [url, fields] of [
        [`/wardrobe/${drop}/wear`, { worn: '1', day: t.today() }],
        [`/wardrobe/${drop}/washed`, {}],
      ] as const) {
        expect((await replay(url, fields)).statusCode, url).toBe(404);
      }
      expect(await garmentRow(t, drop)).toBeUndefined();
      expect(await wearsOf(drop)).toEqual([]);
      expect(await wearsOf(keep)).toEqual([]);
    });

    it('a wear queued behind the merge’s lock finds the duplicate gone', async () => {
      const { keep, drop } = await pair('Queued behind');
      const [outcome, replayed] = await interleave(
        t.db,
        (tx) => mergeGarmentRows(tx, ownerId, keep, drop, 'keep'),
        () => replay(`/wardrobe/${drop}/wear`, { worn: '1', day: t.today() }),
      );
      expect(outcome.ok).toBe(true);
      expect(replayed.statusCode).toBe(404);
      expect(await wearsOf(keep)).toEqual([]);
    });

    it('a wear committed first is moved by the merge that waited for it', async () => {
      const { keep, drop } = await pair('Worn first');
      const day = daysAgo(1);
      const [worn, res] = await interleave(
        t.db,
        (tx) =>
          setWoreToday(tx, {
            garmentId: drop,
            ownerId,
            day,
            worn: true,
            wornAt: null,
          }),
        () => merge(drop, keep),
      );
      expect(worn).toBe('changed');
      expect(res.statusCode).toBe(303);
      expect(await wearsOf(keep)).toEqual([{ day, entry: null, wornAt: null }]);
    });
  });

  it('answers the API twin with the kept garment and the one deleted', async () => {
    const { keep, drop } = await pair('API tee');
    const { token } = await deviceToken(t);
    const res = await t.api(token, {
      method: 'POST',
      url: `/api/v1/garments/${drop}/merge`,
      payload: { into: keep },
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ id: keep, deleted: drop });
    expect(await garmentRow(t, drop)).toBeUndefined();
  });
});
