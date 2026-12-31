import { describe, expect, it } from 'vitest';
import {
  budgetFit,
  choosePieces,
  decideSuggestion,
  type GroupState,
  needsHeldTwice,
  type OutfitPieceToChoose,
  type PickState,
  productUrlKey,
} from './suggestions';

const AT = new Date('2026-10-05T12:00:00.000Z');
const EARLIER = new Date('2026-10-04T09:00:00.000Z');

const open: GroupState = {
  status: 'open',
  resolvedGarmentId: null,
  decidedAt: null,
  sessionOpen: true,
  dismissedReason: null,
};

function pick(id: number, extra: Partial<PickState> = {}): PickState {
  return {
    id,
    wanted: true,
    dismissedAt: null,
    dismissedReason: null,
    ...extra,
  };
}

/** Three options: 1 and 2 open, 3 set aside by the owner earlier. */
const picks = [
  pick(1),
  pick(2),
  pick(3, { dismissedAt: EARLIER, dismissedReason: 'colour' }),
];

describe('decideSuggestion', () => {
  it('This one resolves an open group and sets the other open picks aside', () => {
    expect(
      decideSuggestion(open, picks, { kind: 'choose', garmentId: 1 }),
    ).toEqual({
      ok: true,
      group: {
        status: 'resolved',
        resolvedGarmentId: 1,
        decided: true,
        dismissedReason: null,
      },
      dismiss: [{ garmentId: 2, reason: 'chose_another', note: null }],
      restore: [],
    });
  });

  it('refuses This one on a decided group, a dismissed pick, or a garment not in the group', () => {
    const resolved: GroupState = {
      status: 'resolved',
      resolvedGarmentId: 1,
      decidedAt: AT,
      sessionOpen: true,
      dismissedReason: null,
    };
    expect(
      decideSuggestion(resolved, picks, { kind: 'choose', garmentId: 2 }),
    ).toEqual({ ok: false, refusal: 'not-allowed' });
    expect(
      decideSuggestion(open, picks, { kind: 'choose', garmentId: 3 }),
    ).toEqual({ ok: false, refusal: 'not-allowed' });
    expect(
      decideSuggestion(open, picks, { kind: 'choose', garmentId: 9 }),
    ).toEqual({ ok: false, refusal: 'not-in-group' });
  });

  it('Not for me on a pick records the owner’s reason; on the chosen one it reopens the group', () => {
    const decision = {
      kind: 'dismiss-pick',
      garmentId: 2,
      reason: 'too_pricey',
      note: 'over budget',
    } as const;
    expect(decideSuggestion(open, picks, decision)).toEqual({
      ok: true,
      group: undefined,
      dismiss: [{ garmentId: 2, reason: 'too_pricey', note: 'over budget' }],
      restore: [],
    });
    const chosen: GroupState = {
      status: 'resolved',
      resolvedGarmentId: 2,
      decidedAt: AT,
      sessionOpen: true,
      dismissedReason: null,
    };
    const outcome = decideSuggestion(chosen, picks, decision);
    expect(outcome.ok && outcome.group?.status).toBe('open');
    // A suggestion outside any group is set aside alone.
    expect(decideSuggestion(undefined, [pick(2)], decision).ok).toBe(true);
  });

  it('Undo of a pick only inside an open group, never of a return', () => {
    expect(
      decideSuggestion(open, picks, { kind: 'undo-pick', garmentId: 3 }),
    ).toEqual({ ok: true, group: undefined, dismiss: [], restore: [3] });
    const dismissed: GroupState = {
      status: 'dismissed',
      resolvedGarmentId: null,
      decidedAt: AT,
      sessionOpen: true,
      dismissedReason: 'not_now',
    };
    expect(
      decideSuggestion(dismissed, picks, { kind: 'undo-pick', garmentId: 3 }),
    ).toEqual({ ok: false, refusal: 'not-allowed' });
    expect(
      decideSuggestion(open, picks, { kind: 'undo-pick', garmentId: 1 }),
    ).toEqual({ ok: false, refusal: 'not-allowed' });
    const returned = pick(4, {
      wanted: false,
      dismissedAt: AT,
      dismissedReason: 'returned',
    });
    expect(
      decideSuggestion(open, [returned], { kind: 'undo-pick', garmentId: 4 }),
    ).toEqual({ ok: false, refusal: 'not-allowed' });
  });

  it('Not for me on the need dismisses an open group with its reason and note, picks untouched', () => {
    expect(
      decideSuggestion(open, picks, {
        kind: 'dismiss-group',
        groupId: 7,
        reason: 'not_now',
        note: 'next spring',
      }),
    ).toEqual({
      ok: true,
      group: {
        status: 'dismissed',
        resolvedGarmentId: null,
        decided: true,
        dismissedReason: 'not_now',
        ownerNote: 'next spring',
      },
      dismiss: [],
      restore: [],
    });
  });

  it('Undo of a choice restores exactly the siblings it set aside', () => {
    const chosen: GroupState = {
      status: 'resolved',
      resolvedGarmentId: 1,
      decidedAt: AT,
      sessionOpen: true,
      dismissedReason: null,
    };
    const after = [
      pick(1),
      pick(2, { dismissedAt: AT, dismissedReason: 'chose_another' }),
      // Set aside by an earlier choice that was undone, then by the owner:
      // neither is this choice's doing.
      pick(3, { dismissedAt: EARLIER, dismissedReason: 'chose_another' }),
      pick(5, { dismissedAt: EARLIER, dismissedReason: 'style' }),
    ];
    expect(
      decideSuggestion(chosen, after, { kind: 'undo-group', groupId: 7 }),
    ).toEqual({
      ok: true,
      group: {
        status: 'open',
        resolvedGarmentId: null,
        decided: false,
        dismissedReason: null,
      },
      dismiss: [],
      restore: [2],
    });
  });

  it('Undo reopens a dismissed need, but never undoes a purchase', () => {
    const dismissed: GroupState = {
      status: 'dismissed',
      resolvedGarmentId: null,
      decidedAt: AT,
      sessionOpen: true,
      dismissedReason: 'not_now',
    };
    const reopened = decideSuggestion(dismissed, picks, {
      kind: 'undo-group',
      groupId: 7,
    });
    expect(reopened.ok && reopened.group?.status).toBe('open');
    const bought: GroupState = {
      status: 'resolved',
      resolvedGarmentId: 1,
      decidedAt: AT,
      sessionOpen: true,
      dismissedReason: null,
    };
    expect(
      decideSuggestion(bought, [pick(1, { wanted: false }), pick(2)], {
        kind: 'undo-group',
        groupId: 7,
      }),
    ).toEqual({ ok: false, refusal: 'not-allowed' });
    expect(
      decideSuggestion(open, picks, { kind: 'undo-group', groupId: 7 }),
    ).toEqual({
      ok: false,
      refusal: 'not-allowed',
    });
  });

  it('Bought it resolves the group by the garment, a pick or a different one, setting the open picks aside', () => {
    const chosen: GroupState = {
      status: 'resolved',
      resolvedGarmentId: 1,
      decidedAt: AT,
      sessionOpen: true,
      dismissedReason: null,
    };
    // A different one: the chosen pick 1 and the open 2 both go.
    expect(
      decideSuggestion(chosen, picks, { kind: 'bought', garmentId: 42 }),
    ).toEqual({
      ok: true,
      group: {
        status: 'resolved',
        resolvedGarmentId: 42,
        decided: true,
        dismissedReason: null,
      },
      dismiss: [
        { garmentId: 1, reason: 'chose_another', note: null },
        { garmentId: 2, reason: 'chose_another', note: null },
      ],
      restore: [],
    });
    expect(
      decideSuggestion(undefined, [pick(1)], { kind: 'bought', garmentId: 1 }),
    ).toEqual({ ok: false, refusal: 'not-in-group' });
  });

  it('records a pick bought after another purchase settled the need, keeping the first resolver', () => {
    const settled: GroupState = {
      status: 'resolved',
      resolvedGarmentId: 42,
      decidedAt: AT,
      sessionOpen: true,
      dismissedReason: null,
    };
    const after = [
      pick(42, { wanted: false }),
      pick(1, { dismissedAt: AT, dismissedReason: 'chose_another' }),
      pick(2, { dismissedAt: AT, dismissedReason: 'chose_another' }),
    ];
    expect(
      decideSuggestion(settled, after, { kind: 'bought', garmentId: 1 }),
    ).toEqual({ ok: true, group: undefined, dismiss: [], restore: [1] });
    // Settled by a resolver deleted since: the same, nothing to overwrite.
    expect(
      decideSuggestion(
        { ...settled, resolvedGarmentId: null },
        after.slice(1),
        { kind: 'bought', garmentId: 2 },
      ),
    ).toEqual({ ok: true, group: undefined, dismiss: [], restore: [2] });
  });

  it('takes a different one only for a need still to buy for: open, or its choice unbought', () => {
    const different = { kind: 'bought', garmentId: 42, groupId: 7 } as const;
    const boughtFirst: GroupState = {
      status: 'resolved',
      resolvedGarmentId: 41,
      decidedAt: AT,
      sessionOpen: true,
      dismissedReason: null,
    };
    // Settled by another different one already (a second phone, a double post).
    expect(
      decideSuggestion(
        boughtFirst,
        [...picks, pick(41, { wanted: false })],
        different,
      ),
    ).toEqual({ ok: false, refusal: 'not-allowed' });
    // Settled by a pick bought.
    const pickBought: GroupState = { ...boughtFirst, resolvedGarmentId: 1 };
    expect(
      decideSuggestion(
        pickBought,
        [pick(1, { wanted: false }), pick(2)],
        different,
      ),
    ).toEqual({ ok: false, refusal: 'not-allowed' });
    // Set aside.
    const dismissed: GroupState = {
      status: 'dismissed',
      resolvedGarmentId: null,
      decidedAt: AT,
      sessionOpen: true,
      dismissedReason: 'not_now',
    };
    expect(decideSuggestion(dismissed, picks, different)).toEqual({
      ok: false,
      refusal: 'not-allowed',
    });
    // Open, or chosen and unbought: taken.
    expect(decideSuggestion(open, picks, different).ok).toBe(true);
    expect(
      decideSuggestion(
        { ...boughtFirst, resolvedGarmentId: 1 },
        picks,
        different,
      ).ok,
    ).toBe(true);
  });

  it('Returned sets the bought garment aside and reopens the need it settled', () => {
    const bought: GroupState = {
      status: 'resolved',
      resolvedGarmentId: 1,
      decidedAt: AT,
      sessionOpen: true,
      dismissedReason: null,
    };
    const owned = [pick(1, { wanted: false }), pick(2)];
    expect(
      decideSuggestion(bought, owned, { kind: 'returned', garmentId: 1 }),
    ).toEqual({
      ok: true,
      group: {
        status: 'open',
        resolvedGarmentId: null,
        decided: false,
        dismissedReason: null,
      },
      dismiss: [{ garmentId: 1, reason: 'returned', note: null }],
      restore: [],
    });
    // Not bought yet: nothing to return.
    expect(
      decideSuggestion(bought, owned, { kind: 'returned', garmentId: 2 }),
    ).toEqual({ ok: false, refusal: 'not-allowed' });
    // The agent reused the need's name since the purchase freed it: the
    // return is recorded, the need stays settled (no two open needs of one
    // name, #1367).
    expect(
      decideSuggestion(
        bought,
        owned,
        { kind: 'returned', garmentId: 1 },
        { nameTaken: true, repeated: new Set() },
      ),
    ).toEqual({
      ok: true,
      group: undefined,
      dismiss: [{ garmentId: 1, reason: 'returned', note: null }],
      restore: [],
    });
  });

  it('a session’s Set aside dismisses an open need alone, and only its session’s Undo brings it back', () => {
    const reopened = {
      status: 'open',
      resolvedGarmentId: null,
      decided: false,
      dismissedReason: null,
    };
    expect(
      decideSuggestion(open, picks, { kind: 'set-aside-group', groupId: 7 }),
    ).toEqual({
      ok: true,
      group: {
        status: 'dismissed',
        resolvedGarmentId: null,
        decided: true,
        dismissedReason: 'session_set_aside',
      },
      // Its picks are not written: hidden with the need.
      dismiss: [],
      restore: [],
    });
    const setAside: GroupState = {
      status: 'dismissed',
      resolvedGarmentId: null,
      decidedAt: AT,
      sessionOpen: false,
      dismissedReason: 'session_set_aside',
    };
    expect(
      decideSuggestion(setAside, picks, {
        kind: 'set-aside-group',
        groupId: 7,
      }),
    ).toEqual({ ok: false, refusal: 'not-allowed' });
    const undo = { kind: 'undo-set-aside-group', groupId: 7 } as const;
    expect(decideSuggestion(setAside, picks, undo)).toEqual({
      ok: true,
      group: reopened,
      dismiss: [],
      restore: [],
    });
    // The need's own Undo refuses it while its session is past: it comes
    // back with its session. Kept set aside by that Undo (its session open
    // again), it is the owner's, the same clash checks applying.
    const ownUndo = { kind: 'undo-group', groupId: 7 } as const;
    expect(decideSuggestion(setAside, picks, ownUndo)).toEqual({
      ok: false,
      refusal: 'not-allowed',
    });
    const kept = { ...setAside, sessionOpen: true };
    expect(decideSuggestion(kept, picks, ownUndo)).toEqual({
      ok: true,
      group: reopened,
      dismiss: [],
      restore: [],
    });
    expect(
      decideSuggestion(kept, picks, ownUndo, {
        nameTaken: true,
        repeated: new Set(),
      }),
    ).toEqual({ ok: false, refusal: 'name-taken' });
    // The session's Undo takes only a need it set aside.
    expect(
      decideSuggestion(
        { ...setAside, dismissedReason: 'not_now' },
        picks,
        undo,
      ),
    ).toEqual({ ok: false, refusal: 'not-allowed' });
    // Its name and its open picks' links were freed: either taken since clashes.
    const clashes = (nameTaken: boolean, repeated: number[]) => ({
      nameTaken,
      repeated: new Set(repeated),
    });
    expect(decideSuggestion(setAside, picks, undo, clashes(true, []))).toEqual({
      ok: false,
      refusal: 'name-taken',
    });
    expect(
      decideSuggestion(setAside, picks, undo, clashes(false, [2])),
    ).toEqual({ ok: false, refusal: 'product-repeated' });
    // Pick 3 was the owner's own set-aside, never shown again: no clash.
    expect(
      decideSuggestion(setAside, picks, undo, clashes(false, [3])).ok,
    ).toBe(true);
  });

  it('a need withdrawn with its session comes back with the picks withdrawn with it, and only by that session’s Undo while it is past (#1383)', () => {
    const withdrawn: GroupState = {
      status: 'dismissed',
      resolvedGarmentId: null,
      decidedAt: AT,
      sessionOpen: false,
      dismissedReason: 'withdrawn',
    };
    const after = [
      pick(1, { dismissedAt: AT, dismissedReason: 'withdrawn' }),
      pick(2, { dismissedAt: EARLIER, dismissedReason: 'withdrawn' }),
      pick(3, { dismissedAt: EARLIER, dismissedReason: 'style' }),
    ];
    const undo = { kind: 'undo-withdrawn-group', groupId: 7 } as const;
    // Only what was withdrawn at its instant: pick 2 was withdrawn alone before.
    expect(decideSuggestion(withdrawn, after, undo)).toMatchObject({
      ok: true,
      group: { status: 'open' },
      restore: [1],
    });
    const ownUndo = { kind: 'undo-group', groupId: 7 } as const;
    expect(decideSuggestion(withdrawn, after, ownUndo)).toEqual({
      ok: false,
      refusal: 'not-allowed',
    });
    expect(
      decideSuggestion({ ...withdrawn, sessionOpen: true }, after, ownUndo),
    ).toMatchObject({ ok: true, restore: [1] });
    expect(
      decideSuggestion(
        { ...withdrawn, dismissedReason: 'not_now' },
        after,
        undo,
      ),
    ).toEqual({ ok: false, refusal: 'not-allowed' });
    expect(
      decideSuggestion(withdrawn, after, undo, {
        nameTaken: false,
        repeated: new Set([1]),
      }),
    ).toEqual({ ok: false, refusal: 'product-repeated' });
  });

  it('a group whose resolving garment was deleted can still be undone', () => {
    const orphaned: GroupState = {
      status: 'resolved',
      resolvedGarmentId: null,
      decidedAt: AT,
      sessionOpen: true,
      dismissedReason: null,
    };
    const after = [
      pick(2, { dismissedAt: AT, dismissedReason: 'chose_another' }),
    ];
    expect(
      decideSuggestion(orphaned, after, { kind: 'undo-group', groupId: 7 }),
    ).toMatchObject({ ok: true, group: { status: 'open' }, restore: [2] });
  });

  it('buying a pick that was set aside restores it, and sets the chosen one aside', () => {
    const chosen: GroupState = {
      status: 'resolved',
      resolvedGarmentId: 1,
      decidedAt: AT,
      sessionOpen: true,
      dismissedReason: null,
    };
    const after = [
      pick(1),
      pick(2, {
        wanted: false,
        dismissedAt: AT,
        dismissedReason: 'chose_another',
      }),
    ];
    expect(
      decideSuggestion(chosen, after, { kind: 'bought', garmentId: 2 }),
    ).toMatchObject({
      ok: true,
      group: { status: 'resolved', resolvedGarmentId: 2 },
      dismiss: [{ garmentId: 1, reason: 'chose_another', note: null }],
      restore: [2],
    });
  });

  it('Not for me on the chosen pick restores the siblings its choice set aside', () => {
    const chosen: GroupState = {
      status: 'resolved',
      resolvedGarmentId: 1,
      decidedAt: AT,
      sessionOpen: true,
      dismissedReason: null,
    };
    const after = [
      pick(1),
      pick(2, { dismissedAt: AT, dismissedReason: 'chose_another' }),
      pick(3, { dismissedAt: EARLIER, dismissedReason: 'colour' }),
    ];
    expect(
      decideSuggestion(chosen, after, {
        kind: 'dismiss-pick',
        garmentId: 1,
        reason: 'fit_size',
        note: null,
      }),
    ).toEqual({
      ok: true,
      group: {
        status: 'open',
        resolvedGarmentId: null,
        decided: false,
        dismissedReason: null,
      },
      dismiss: [{ garmentId: 1, reason: 'fit_size', note: null }],
      restore: [2],
    });
  });

  it('withdraw-pick takes an open pick of an open need, or a lone suggestion, by its token', () => {
    expect(
      decideSuggestion(open, picks, {
        kind: 'withdraw-pick',
        garmentId: 2,
        tokenId: 40,
      }),
    ).toEqual({
      ok: true,
      group: undefined,
      dismiss: [
        { garmentId: 2, reason: 'withdrawn', note: null, withdrawnBy: 40 },
      ],
      restore: [],
    });
    expect(
      decideSuggestion(undefined, [pick(5)], {
        kind: 'withdraw-pick',
        garmentId: 5,
        tokenId: 40,
      }),
    ).toMatchObject({
      ok: true,
      dismiss: [{ garmentId: 5, reason: 'withdrawn' }],
    });
  });

  it('refuses withdraw-pick of anything the owner decided: chosen, set aside, bought, or of a decided need', () => {
    const withdraw = (garmentId: number) =>
      ({ kind: 'withdraw-pick', garmentId, tokenId: 40 }) as const;
    const chosen: GroupState = {
      status: 'resolved',
      resolvedGarmentId: 1,
      decidedAt: AT,
      sessionOpen: true,
      dismissedReason: null,
    };
    const aside = pick(2, {
      dismissedAt: AT,
      dismissedReason: 'chose_another',
    });
    expect(decideSuggestion(chosen, [pick(1), aside], withdraw(1))).toEqual({
      ok: false,
      refusal: 'not-allowed',
    });
    expect(decideSuggestion(chosen, [pick(1), aside], withdraw(2))).toEqual({
      ok: false,
      refusal: 'not-allowed',
    });
    // Set aside by the owner, and an open pick of a need they set aside.
    expect(decideSuggestion(open, picks, withdraw(3))).toEqual({
      ok: false,
      refusal: 'not-allowed',
    });
    const dismissed: GroupState = {
      status: 'dismissed',
      resolvedGarmentId: null,
      decidedAt: AT,
      sessionOpen: true,
      dismissedReason: 'too_pricey',
    };
    expect(decideSuggestion(dismissed, picks, withdraw(1))).toEqual({
      ok: false,
      refusal: 'not-allowed',
    });
    expect(
      decideSuggestion(open, [pick(1, { wanted: false })], withdraw(1)),
    ).toEqual({ ok: false, refusal: 'not-allowed' });
    expect(decideSuggestion(open, picks, withdraw(9))).toEqual({
      ok: false,
      refusal: 'not-in-group',
    });
  });

  it('withdraw-group dismisses an open need and its open picks, leaving the owner’s own set-asides', () => {
    expect(
      decideSuggestion(open, picks, {
        kind: 'withdraw-group',
        groupId: 7,
        tokenId: 40,
      }),
    ).toEqual({
      ok: true,
      group: {
        status: 'dismissed',
        resolvedGarmentId: null,
        decided: true,
        dismissedReason: 'withdrawn',
        withdrawnBy: 40,
      },
      dismiss: [
        { garmentId: 1, reason: 'withdrawn', note: null, withdrawnBy: 40 },
        { garmentId: 2, reason: 'withdrawn', note: null, withdrawnBy: 40 },
      ],
      restore: [],
    });
    for (const status of ['resolved', 'dismissed'] as const) {
      const decided: GroupState = {
        status,
        resolvedGarmentId: status === 'resolved' ? 1 : null,
        decidedAt: AT,
        sessionOpen: true,
        dismissedReason: status === 'dismissed' ? 'not_now' : null,
      };
      expect(
        decideSuggestion(decided, picks, {
          kind: 'withdraw-group',
          groupId: 7,
          tokenId: 40,
        }),
      ).toEqual({ ok: false, refusal: 'not-allowed' });
    }
    expect(
      decideSuggestion(undefined, [], {
        kind: 'withdraw-group',
        groupId: 7,
        tokenId: 40,
      }),
    ).toEqual({ ok: false, refusal: 'not-in-group' });
  });

  it('the owner’s Undo of a withdrawn need restores the picks withdrawn with it, not one withdrawn before', () => {
    const withdrawn: GroupState = {
      status: 'dismissed',
      resolvedGarmentId: null,
      decidedAt: AT,
      sessionOpen: true,
      dismissedReason: 'withdrawn',
    };
    const rows = [
      pick(1, { dismissedAt: AT, dismissedReason: 'withdrawn' }),
      pick(2, { dismissedAt: EARLIER, dismissedReason: 'withdrawn' }),
      pick(3, { dismissedAt: EARLIER, dismissedReason: 'colour' }),
    ];
    expect(
      decideSuggestion(withdrawn, rows, { kind: 'undo-group', groupId: 7 }),
    ).toEqual({
      ok: true,
      group: {
        status: 'open',
        resolvedGarmentId: null,
        decided: false,
        dismissedReason: null,
      },
      dismiss: [],
      restore: [1],
    });
    // A pick withdrawn alone comes back by its own Undo, into the open need.
    expect(
      decideSuggestion(open, rows, { kind: 'undo-pick', garmentId: 2 }),
    ).toEqual({ ok: true, group: undefined, dismiss: [], restore: [2] });
    // Never into the withdrawn need: undo the need first.
    expect(
      decideSuggestion(withdrawn, rows, { kind: 'undo-pick', garmentId: 1 }),
    ).toEqual({ ok: false, refusal: 'not-allowed' });
    // Not for me on a withdrawn pick: only Undo applies.
    expect(
      decideSuggestion(open, rows, {
        kind: 'dismiss-pick',
        garmentId: 2,
        reason: 'style',
        note: null,
      }),
    ).toEqual({ ok: false, refusal: 'not-allowed' });
  });

  it('refuses an Undo that would repeat what the agent has since: the need’s name, a pick’s link, a full need', () => {
    const withdrawn: GroupState = {
      status: 'dismissed',
      resolvedGarmentId: null,
      decidedAt: AT,
      sessionOpen: true,
      dismissedReason: 'withdrawn',
    };
    const rows = [
      pick(1, { dismissedAt: AT, dismissedReason: 'withdrawn' }),
      pick(2, { dismissedAt: EARLIER, dismissedReason: 'colour' }),
    ];
    const undoNeed = { kind: 'undo-group', groupId: 7 } as const;
    const clashes = (nameTaken: boolean, repeated: number[]) => ({
      nameTaken,
      repeated: new Set(repeated),
    });
    expect(
      decideSuggestion(withdrawn, rows, undoNeed, clashes(true, [])),
    ).toEqual({ ok: false, refusal: 'name-taken' });
    expect(
      decideSuggestion(withdrawn, rows, undoNeed, clashes(false, [1])),
    ).toEqual({ ok: false, refusal: 'product-repeated' });
    // Only what the Undo restores counts, and only a withdrawal's.
    expect(
      decideSuggestion(withdrawn, rows, undoNeed, clashes(false, [2])).ok,
    ).toBe(true);
    const ownDismissal = { ...withdrawn, dismissedReason: 'not_now' } as const;
    expect(
      decideSuggestion(ownDismissal, rows, undoNeed, clashes(true, [1])).ok,
    ).toBe(true);

    const undoPick = (id: number) =>
      ({ kind: 'undo-pick', garmentId: id }) as const;
    expect(
      decideSuggestion(open, rows, undoPick(1), clashes(false, [1])),
    ).toEqual({ ok: false, refusal: 'product-repeated' });
    expect(
      decideSuggestion(open, rows, undoPick(2), clashes(false, [2])).ok,
    ).toBe(true);
    // A need the agent filled since takes no more, whoever set the pick aside.
    const full = [...rows, ...[3, 4, 5, 6, 7].map((id) => pick(id))];
    for (const id of [1, 2]) {
      expect(decideSuggestion(open, full, undoPick(id))).toEqual({
        ok: false,
        refusal: 'need-full',
      });
    }
    expect(decideSuggestion(open, full.slice(0, -1), undoPick(2)).ok).toBe(
      true,
    );
  });
});

describe('a returned garment restored (kept)', () => {
  const back = pick(1, {
    wanted: false,
    dismissedAt: AT,
    dismissedReason: 'returned',
  });
  const kept = { kind: 'kept', garmentId: 1 } as const;
  const clears = { ok: true, group: undefined, dismiss: [], restore: [1] };

  it('settles its open need as a purchase does', () => {
    expect(decideSuggestion(open, [back, pick(2), picks[2]], kept)).toEqual({
      ok: true,
      group: {
        status: 'resolved',
        resolvedGarmentId: 1,
        decided: true,
        dismissedReason: null,
      },
      dismiss: [{ garmentId: 2, reason: 'chose_another', note: null }],
      restore: [1],
    });
    const piece = { id: 40, state: 'wanted' } as const;
    expect(decideSuggestion({ ...open, piece }, [back], kept)).toMatchObject({
      dismiss: [{ garmentId: 40, reason: 'found', note: null }],
      restore: [1],
      swap: { from: 40, to: 1 },
    });
  });

  it('only clears its own dismissal with its need settled, dismissed or withdrawn, or with none', () => {
    const resolved = { ...open, status: 'resolved', decidedAt: AT } as const;
    const dismissed = { ...open, status: 'dismissed', decidedAt: AT } as const;
    for (const group of [
      { ...resolved, resolvedGarmentId: 2 },
      { ...resolved, resolvedGarmentId: 1 },
      { ...dismissed, dismissedReason: 'not_now' as const },
      { ...dismissed, dismissedReason: 'withdrawn' as const },
      undefined,
    ]) {
      expect(decideSuggestion(group, [back, pick(2)], kept)).toEqual(clears);
    }
  });

  it('is refused for a garment not owned or not returned', () => {
    for (const other of [
      { ...back, wanted: true },
      { ...back, dismissedAt: null, dismissedReason: null },
      { ...back, dismissedReason: 'colour' as const },
    ]) {
      expect(decideSuggestion(open, [other], kept)).toEqual({
        ok: false,
        refusal: 'not-allowed',
      });
    }
  });
});

describe('a need for a piece looked for (#1535)', () => {
  const PIECE = 40;
  const forPiece = (
    state: 'wanted' | 'found' | 'other',
    group: Partial<GroupState> = {},
  ): GroupState => ({ ...open, ...group, piece: { id: PIECE, state } });
  const settled = {
    status: 'resolved',
    resolvedGarmentId: 1,
    decidedAt: AT,
  } as const;
  const undo = { kind: 'undo-group', groupId: 7 } as const;
  const clash = (stands: boolean) => ({
    nameTaken: true,
    stands,
    repeated: new Set<number>(),
  });

  it('is found by whichever garment is bought for it, which takes its places', () => {
    for (const garmentId of [1, 9]) {
      const outcome = decideSuggestion(forPiece('wanted'), picks, {
        kind: 'bought',
        garmentId,
      });
      expect(outcome).toMatchObject({
        ok: true,
        swap: { from: PIECE, to: garmentId },
      });
      expect(outcome.ok && outcome.dismiss).toContainEqual({
        garmentId: PIECE,
        reason: 'found',
        note: null,
      });
    }
  });

  it('is moved by nothing else: not a choice, not its own purchase, not once found, bought or unticked', () => {
    const outcomes = [
      decideSuggestion(forPiece('wanted'), picks, {
        kind: 'choose',
        garmentId: 1,
      }),
      decideSuggestion(forPiece('wanted'), picks, {
        kind: 'bought',
        garmentId: PIECE,
      }),
      decideSuggestion(forPiece('found', settled), picks, {
        kind: 'bought',
        garmentId: 2,
      }),
      decideSuggestion(forPiece('other'), picks, {
        kind: 'bought',
        garmentId: 1,
      }),
    ];
    for (const outcome of outcomes) {
      expect(outcome.ok).toBe(true);
      expect(outcome).not.toHaveProperty('swap');
      expect(JSON.stringify(outcome)).not.toContain('found');
    }
  });

  it('a return looks for it again, unless another garment bought for the need still stands', () => {
    const bought = pick(1, { wanted: false });
    const back = (group: GroupState, all: PickState[]) =>
      decideSuggestion(group, all, { kind: 'returned', garmentId: 1 });
    expect(back(forPiece('found', settled), [bought, pick(2)])).toMatchObject({
      group: { status: 'open' },
      restore: [PIECE],
    });
    expect(back(forPiece('other', settled), [bought])).toMatchObject({
      restore: [],
    });
    const byAnother = forPiece('found', { ...settled, resolvedGarmentId: 2 });
    expect(back(byAnother, [bought, pick(2, { wanted: false })])).toMatchObject(
      { group: undefined, restore: [] },
    );
  });

  it('is looked for again only once found and still on the wishlist, its need left alone', () => {
    const again = { kind: 'look-again', garmentId: PIECE } as const;
    const found = pick(PIECE, { dismissedAt: AT, dismissedReason: 'found' });
    expect(
      decideSuggestion(forPiece('found', settled), [found], again),
    ).toEqual({ ok: true, group: undefined, dismiss: [], restore: [PIECE] });
    for (const other of [
      pick(PIECE),
      { ...found, wanted: false },
      { ...found, dismissedReason: 'not_now' as const },
    ]) {
      expect(decideSuggestion(undefined, [other], again)).toEqual({
        ok: false,
        refusal: 'not-allowed',
      });
    }
    expect(decideSuggestion(undefined, [], again).ok).toBe(false);
  });

  it('a need undone after what was bought was deleted looks for its piece again, unless another purchase stands', () => {
    const lost = forPiece('found', { ...settled, resolvedGarmentId: null });
    const undoNeed = { kind: 'undo-group', groupId: 7 } as const;
    expect(decideSuggestion(lost, [pick(2)], undoNeed)).toMatchObject({
      group: { status: 'open' },
      restore: [PIECE],
    });
    expect(
      decideSuggestion(lost, [pick(2, { wanted: false })], undoNeed),
    ).toMatchObject({ restore: [] });
  });

  it('refuses an Undo that would leave two standing needs in one place, whoever decided', () => {
    const groups: GroupState[] = [
      {
        ...open,
        status: 'dismissed',
        decidedAt: AT,
        dismissedReason: 'not_now',
      },
      { ...open, ...settled, resolvedGarmentId: null },
    ];
    for (const group of groups) {
      expect(decideSuggestion(group, picks, undo, clash(true))).toEqual({
        ok: false,
        refusal: 'name-taken',
      });
      // One of the name the owner set aside too does not hold it back.
      expect(decideSuggestion(group, picks, undo, clash(false)).ok).toBe(true);
    }
  });
});

describe('productUrlKey', () => {
  const key = (url: string) => productUrlKey(url);

  it.each([
    [
      'the fragment and a trailing slash',
      'https://shop.example/p/blazer/#reviews',
    ],
    ['http for https', 'http://shop.example/p/blazer'],
    ['www.', 'https://www.shop.example/p/blazer'],
    ['m.', 'https://m.shop.example/p/blazer'],
    ['the host’s case', 'https://Shop.Example/p/blazer'],
    ['utm_*', 'https://shop.example/p/blazer?utm_source=agent&utm_medium=x'],
    [
      'gclid, fbclid, msclkid',
      'https://shop.example/p/blazer?gclid=a&fbclid=b&msclkid=c',
    ],
    ['srsltid, igshid', 'https://shop.example/p/blazer?srsltid=a&igshid=b'],
    ['mc_cid, mc_eid', 'https://shop.example/p/blazer?mc_cid=a&mc_eid=b'],
    ['_ga, spm', 'https://shop.example/p/blazer?_ga=1.2&spm=a.b'],
  ])('ignores %s', (_what, url) => {
    expect(key(url)).toBe('shop.example/p/blazer');
  });

  it('sorts the parameters it keeps, which may name the variant', () => {
    expect(
      key('https://shop.example/p/blazer?size=40&color=navy&utm_x=1'),
    ).toBe('shop.example/p/blazer?color=navy&size=40');
    expect(key('https://shop.example/p/blazer?color=navy&size=40')).toBe(
      key('https://shop.example/p/blazer?size=40&color=navy'),
    );
    expect(key('https://shop.example/p/blazer?color=navy')).not.toBe(
      key('https://shop.example/p/blazer?color=black'),
    );
  });

  it('keeps a ref parameter: some shops name the product with it', () => {
    expect(key('https://shop.example/product?ref=SKU-1234')).toBe(
      'shop.example/product?ref=SKU-1234',
    );
    expect(key('https://shop.example/product?ref=SKU-1234')).not.toBe(
      key('https://shop.example/product?ref=SKU-5678'),
    );
  });

  it('drops Amazon’s /ref= segment after the product', () => {
    expect(
      key(
        'https://www.amazon.com/Wool-Blazer/dp/B0ABC12345/ref=sr_1_3?keywords=blazer&qid=1',
      ),
    ).toBe('amazon.com/Wool-Blazer/dp/B0ABC12345?keywords=blazer&qid=1');
    expect(key('https://www.amazon.com/dp/B0ABC12345/ref=cm_sw')).toBe(
      key('https://amazon.com/dp/B0ABC12345'),
    );
  });

  it('answers nothing for what is not a URL', () => {
    expect(productUrlKey('not a link')).toBeUndefined();
  });
});

describe('budgetFit', () => {
  it('compares in cents, the budget inclusive, and knows nothing without both', () => {
    expect(budgetFit('49.90', 'USD', '49.90')).toBe('within');
    expect(budgetFit('0.30', 'USD', '0.29')).toBe('over');
    expect(budgetFit(null, null, '50.00')).toBe('unknown');
    expect(budgetFit('50.00', 'USD', null)).toBe('unknown');
    // The budget is the household's: another currency is never compared.
    expect(budgetFit('10.00', 'EUR', '50.00')).toBe('unknown');
  });
});

describe('choosePieces (#1395: Love and choose its pieces)', () => {
  const piece = (
    garmentId: number,
    needId: number | null,
    extra: Partial<OutfitPieceToChoose> = {},
  ): OutfitPieceToChoose => ({
    garmentId,
    name: `Piece ${garmentId}`,
    category: 'top',
    needId,
    needName: needId === null ? null : `Need ${needId}`,
    needStatus: needId === null ? null : 'open',
    resolvedGarmentId: null,
    wanted: true,
    ...extra,
  });
  const ids = (pieces: OutfitPieceToChoose[]) => pieces.map((p) => p.garmentId);

  it('chooses each open need’s piece; one chosen already and an own item need nothing', () => {
    const answer = choosePieces([
      piece(1, 10),
      piece(2, 11, { needStatus: 'resolved', resolvedGarmentId: 2 }),
      piece(6, null),
    ]);
    if (!answer.ok) throw new Error(answer.reason);
    expect(ids(answer.choose)).toEqual([1]);
  });

  it('refuses an outfit with a piece gone: set aside, withdrawn, its need set aside or resolved by another (#1411)', () => {
    const answer = choosePieces([
      piece(1, 10),
      piece(3, 12, { needStatus: 'resolved', resolvedGarmentId: 9 }),
      piece(4, 13, { needStatus: 'dismissed' }),
      piece(5, 14, { wanted: false }),
      piece(6, null, { wanted: false }),
    ]);
    if (answer.ok || answer.reason !== 'needs-replacement') {
      throw new Error('expected needs-replacement');
    }
    expect(ids(answer.pieces)).toEqual([3, 4, 5, 6]);
  });

  it('refuses two options of one need as alternatives, naming the need once (#1411)', () => {
    expect(
      choosePieces([piece(1, 10), piece(2, 10), piece(3, 10), piece(4, 11)]),
    ).toEqual({
      ok: false,
      reason: 'alternatives',
      needs: [{ needId: 10, name: 'Need 10' }],
    });
    // A piece gone is told first: it needs a replacement either way.
    expect(
      choosePieces([
        piece(1, 10),
        piece(2, 10),
        piece(5, 14, { wanted: false }),
      ]),
    ).toMatchObject({ ok: false, reason: 'needs-replacement' });
  });

  it('needsHeldTwice: the needs held more than once, in the order each repeats; an own item is in none', () => {
    expect(
      needsHeldTwice([
        { needId: 11 },
        { needId: 10 },
        { needId: null },
        { needId: null },
        { needId: 10 },
        { needId: 11 },
        { needId: 10 },
      ]),
    ).toEqual([10, 11]);
  });
});
