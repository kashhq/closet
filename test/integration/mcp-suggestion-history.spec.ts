import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  garment,
  optionGroup,
  outfit,
  outfitSlot,
  personalAccessToken,
} from '../../src/db/schema';
const FEEDBACK_SHOWN = 30;
const HISTORY_SHOWN = 15;
import { createGarment } from './garments';
import { asFixture, createTestApp, type TestApp } from './harness';
import { callTool, createAccessToken, tool } from './mcp';
import { openSession } from './styling-session';

/**
 * What an agent's reads carry after a year of weekly rounds: the history
 * lists are bounded (HISTORY_SHOWN, FEEDBACK_SHOWN), what is standing or
 * new is not. The rounds are written straight into the tables.
 */

/** tools.md's budget for get_styling_context's whole answer, in bytes. */
const ANSWER_BUDGET = 64_000;

const ROUNDS = 52;
/** Set-aside and withdrawn options under the one standing open need, each. */
const OPTIONS = 40;

const NOTE = 'A mid-weight piece that goes with most of what you already wear.';

/** Round `n`'s time, a week apart, 0 the oldest; all in the past. */
const week = (n: number) => new Date(Date.UTC(2026, 0, 5 + n * 7, 12));
/** Older than every decided row: what is standing. */
const LONG_AGO = new Date(Date.UTC(2024, 0, 1));

interface Ids {
  id: number;
}
interface Lists {
  needs: Ids[];
  options: Ids[];
}
interface Suggestions {
  needs: (Ids & { options: Ids[] })[];
  readyToBuy: { need: Ids }[];
  stillLooking: Ids[];
  setAside: Lists;
  withdrawn: Lists;
  sessionSetAside: Ids[];
  outfits: (Ids & { reaction: string })[];
  older?: Record<string, number>;
}
type Feedback = Record<
  'needs' | 'picksSetAside' | 'purchases' | 'outfits' | 'wears',
  unknown[]
> & { since: string | null; older?: Record<string, number> };

const ids = (rows: Ids[]) => rows.map(({ id }) => id).sort((a, b) => a - b);

describe('MCP suggestion history', () => {
  let t: TestApp;
  let token: string;
  let history: number;
  const closet: number[] = [];
  /** Ids by list, oldest first. */
  const made = {
    setAsideNeeds: [] as number[],
    withdrawnNeeds: [] as number[],
    sessionNeeds: [] as number[],
    declinedOutfits: [] as number[],
    setAsideOptions: [] as number[],
    withdrawnOptions: [] as number[],
  };
  const standing = {
    openNeed: 0,
    openOption: 0,
    lookingNeed: 0,
    readyNeed: 0,
    outfits: [] as number[],
  };

  beforeAll(async () => {
    t = await createTestApp();
    const ownerId = t.owner.id;
    token = await createAccessToken(t);
    for (let i = 0; i < 30; i++) {
      closet.push(
        await createGarment(t, {
          name: `Closet piece ${i + 1}`,
          category: i % 2 ? 'tops' : 'bottoms',
        }),
      );
    }
    history = await openSession(t.db, ownerId, 'A year of rounds');
    const current = await openSession(t.db, ownerId, 'This week');

    await asFixture(t.db, async (tx) => {
      const need = async (
        name: string,
        sessionId: number,
        values: Partial<typeof optionGroup.$inferInsert> = {},
      ) => {
        const [row] = await tx
          .insert(optionGroup)
          .values({ ownerId, name, note: NOTE, sessionId, ...values })
          .returning({ id: optionGroup.id });
        return row.id;
      };
      const pick = async (
        name: string,
        groupId: number,
        values: Partial<typeof garment.$inferInsert> = {},
      ) => {
        const [row] = await tx
          .insert(garment)
          .values({
            ownerId,
            name,
            category: 'tops',
            status: 'wishlist',
            sourceUrl: `https://shop.example/products/${name.replaceAll(' ', '-')}`,
            suggestedAt: LONG_AGO,
            suggestionGroupId: groupId,
            suggestionNote: NOTE,
            ...values,
          })
          .returning({ id: garment.id });
        return row.id;
      };
      const proposal = async (
        name: string,
        sessionId: number,
        pieces: number[],
        values: Partial<typeof outfit.$inferInsert>,
      ) => {
        const [row] = await tx
          .insert(outfit)
          .values({
            ownerId,
            name,
            proposalNote: NOTE,
            proposedAt: LONG_AGO,
            reaction: 'proposed',
            origin: 'agent',
            sessionId,
            ...values,
          })
          .returning({ id: outfit.id });
        await tx.insert(outfitSlot).values(
          pieces.map((garmentId, position) => ({
            outfitId: row.id,
            position,
            category: 'tops',
            garmentId,
          })),
        );
        return row.id;
      };

      standing.openNeed = await need('A navy blazer', current);
      standing.openOption = await pick('Navy blazer', standing.openNeed);
      standing.lookingNeed = await need('A rain shell', current);
      standing.readyNeed = await need('A leather belt', current, {
        createdAt: LONG_AGO,
      });
      const belt = await pick('Tan belt', standing.readyNeed);
      await tx
        .update(optionGroup)
        .set({
          status: 'resolved',
          resolvedGarmentId: belt,
          decidedAt: LONG_AGO,
        })
        .where(eq(optionGroup.id, standing.readyNeed));
      const gone = await pick('Gone shirt', standing.openNeed, {
        dismissedAt: LONG_AGO,
        dismissedReason: 'colour',
      });
      for (const [name, pieces, values] of [
        ['Proposed', [closet[0], closet[1]], {}],
        [
          'Sent back',
          [closet[2], closet[3]],
          { reaction: 'revise', ownerNote: 'Warmer', reactedAt: LONG_AGO },
        ],
        ['Needs a replacement', [closet[4], gone], {}],
        [
          'Loved with a piece to buy',
          [closet[5], standing.openOption],
          { reaction: 'loved', reactedAt: LONG_AGO },
        ],
      ] as const) {
        standing.outfits.push(
          await proposal(name, current, [...pieces], values),
        );
      }

      const declined = { reaction: 'declined' as const };
      for (let round = 0; round < ROUNDS; round++) {
        const at = week(round);
        const dismissed = { status: 'dismissed' as const, decidedAt: at };
        for (const [list, reason] of [
          [made.setAsideNeeds, 'not_now'],
          [made.setAsideNeeds, 'already_have'],
          [made.withdrawnNeeds, 'withdrawn'],
          [made.sessionNeeds, 'session_set_aside'],
        ] as const) {
          const name = `Round ${round} need ${reason}`;
          const groupId = await need(name, history, {
            ...dismissed,
            dismissedReason: reason,
          });
          list.push(groupId);
          for (let option = 0; option < 3; option++) {
            await pick(`${name} option ${option}`, groupId, {
              dismissedAt: at,
              dismissedReason: reason === 'not_now' ? 'colour' : 'withdrawn',
            });
          }
        }
        for (let i = 0; i < 4; i++) {
          const pieces = [
            closet[(round + i) % 30],
            closet[(round + i + 7) % 30],
          ];
          made.declinedOutfits.push(
            await proposal(
              `Round ${round} outfit ${i}`,
              history,
              pieces,
              // One of the four with no word of the owner's, and no time.
              i === 3
                ? {
                    ...declined,
                    proposedAt: at,
                    dismissedReason: 'withdrawn',
                    setAsideFrom: 'proposed',
                  }
                : { ...declined, dismissedReason: 'style', reactedAt: at },
            ),
          );
        }
      }
      for (let i = 0; i < OPTIONS; i++) {
        for (const [list, reason] of [
          [made.setAsideOptions, 'colour'],
          [made.withdrawnOptions, 'withdrawn'],
        ] as const) {
          // The first written is the newest decided: by time, not by id.
          list.unshift(
            await pick(`Blazer ${reason} ${i}`, standing.openNeed, {
              dismissedAt: week(ROUNDS - i),
              dismissedReason: reason,
            }),
          );
        }
      }
      // Bought suggestions: the feedback's purchases and wears.
      for (const [i, id] of closet.entries()) {
        await tx
          .update(garment)
          .set({ suggestedAt: LONG_AGO, boughtAt: week(i) })
          .where(eq(garment.id, id));
      }
    });
  }, 120_000);

  afterAll(() => t?.cleanup());

  const newest = (list: number[]) => list.slice(-HISTORY_SHOWN);

  const expectStanding = (answer: Suggestions) => {
    expect(ids(answer.needs)).toEqual([standing.openNeed]);
    expect(ids(answer.needs[0].options)).toEqual([standing.openOption]);
    expect(ids(answer.stillLooking)).toEqual([standing.lookingNeed]);
    expect(answer.readyToBuy.map(({ need }) => need.id)).toEqual([
      standing.readyNeed,
    ]);
    expect(
      ids(answer.outfits.filter(({ reaction }) => reaction !== 'declined')),
    ).toEqual(standing.outfits);
  };

  it('holds the newest history and everything standing', async () => {
    const answer = await tool<Suggestions>(t, token, 'list_suggestions');
    expectStanding(answer);
    // The one set aside long ago under the open need is the oldest of its list.
    expect(ids(answer.setAside.needs)).toEqual(newest(made.setAsideNeeds));
    expect(ids(answer.setAside.options)).toEqual(
      ids(newest(made.setAsideOptions).map((id) => ({ id }))),
    );
    expect(ids(answer.withdrawn.needs)).toEqual(newest(made.withdrawnNeeds));
    expect(ids(answer.withdrawn.options)).toEqual(
      ids(newest(made.withdrawnOptions).map((id) => ({ id }))),
    );
    expect(ids(answer.sessionSetAside)).toEqual(newest(made.sessionNeeds));
    expect(
      ids(answer.outfits.filter(({ reaction }) => reaction === 'declined')),
    ).toEqual(newest(made.declinedOutfits));
    expect(answer.older).toEqual({
      'setAside.needs': made.setAsideNeeds.length - HISTORY_SHOWN,
      'setAside.options': OPTIONS + 1 - HISTORY_SHOWN,
      'withdrawn.needs': made.withdrawnNeeds.length - HISTORY_SHOWN,
      'withdrawn.options': OPTIONS - HISTORY_SHOWN,
      sessionSetAside: made.sessionNeeds.length - HISTORY_SHOWN,
      outfits: made.declinedOutfits.length - HISTORY_SHOWN,
    });
  });

  it('answers a session’s read whole', async () => {
    const answer = await tool<Suggestions>(t, token, 'list_suggestions', {
      sessionId: history,
    });
    expect(ids(answer.setAside.needs)).toEqual(made.setAsideNeeds);
    expect(ids(answer.withdrawn.needs)).toEqual(made.withdrawnNeeds);
    expect(ids(answer.sessionSetAside)).toEqual(made.sessionNeeds);
    expect(ids(answer.outfits)).toEqual(made.declinedOutfits);
    expect(answer).not.toHaveProperty('older');
  });

  it('keeps the styling context within its budget', async () => {
    const suggestions = await tool(t, token, 'list_suggestions');
    const context = await tool(t, token, 'get_styling_context');
    expect(context.suggestions).toEqual(suggestions);
    const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
    process.stdout.write(
      `SIZES list ${bytes(suggestions)} context ${bytes(context)} feedback ${bytes(context.feedback)}\n`,
    );
    expect(bytes(context)).toBeLessThan(ANSWER_BUDGET);
  });

  it('bounds the feedback with no cursor', async () => {
    const first = await tool<Feedback>(t, token, 'get_suggestion_feedback');
    const all = await tool<Feedback>(t, token, 'get_suggestion_feedback', {
      all: true,
    });
    expect(first.since).toBeNull();
    for (const list of [
      'needs',
      'picksSetAside',
      'outfits',
      'purchases',
      'wears',
    ] as const) {
      expect(all[list], list).toEqual(first[list]);
      expect(first[list].length, list).toBeLessThanOrEqual(FEEDBACK_SHOWN);
    }
    // The owner's word: two needs and three outfits a round, and the ready one.
    expect(first.older).toEqual({
      needs: ROUNDS * 2 + 1 - FEEDBACK_SHOWN,
      picksSetAside: ROUNDS * 3 + OPTIONS + 1 - FEEDBACK_SHOWN,
      outfits: ROUNDS * 3 + 2 - FEEDBACK_SHOWN,
    });
    // Newest kept, in the read's own order.
    const needs = first.needs as { needId: number }[];
    expect(needs.map(({ needId }) => needId)).toEqual(
      made.setAsideNeeds.slice(-FEEDBACK_SHOWN),
    );
  });

  it('cuts nothing from a session’s feedback or one read from a cursor', async () => {
    const scoped = await tool<Feedback>(t, token, 'get_suggestion_feedback', {
      all: true,
      sessionId: history,
    });
    expect(scoped.needs).toHaveLength(ROUNDS * 2);
    expect(scoped).not.toHaveProperty('older');
    await t.db.update(personalAccessToken).set({ feedbackReadAt: LONG_AGO });
    const since = await tool<Feedback>(t, token, 'get_suggestion_feedback');
    expect(since.needs).toHaveLength(ROUNDS * 2);
    expect(since.outfits).toHaveLength(ROUNDS * 3);
    expect(since).not.toHaveProperty('older');
  });

  it('still refuses a need set aside before the newest, with its reason', async () => {
    const answer = await callTool(t, token, 'create_option_group', {
      name: 'Round 0 need not_now',
      sessionId: history,
    });
    expect(answer.isError).toBe(true);
    expect(JSON.stringify(answer.value)).toMatch(/set that need aside/i);
  });
});
