import { describe, expect, it } from 'vitest';
import {
  agentRewriteEvent,
  type CascadeLook,
  LOOK_REACTION_EVENTS,
  LOOK_REACTIONS,
  type LookNoteEffect,
  type LookReaction,
  type LookReactionEvent,
  lookReactionTransition,
  withdrawalCascade,
} from './look-reaction';

/** Every edge the machine allows, as (from, event, to, note). */
const ALLOWED: [
  LookReaction,
  LookReactionEvent,
  LookReaction,
  LookNoteEffect,
][] = [
  ['proposed', 'love', 'loved', 'clear'],
  ['revise', 'love', 'loved', 'clear'],
  ['proposed', 'change', 'revise', 'write'],
  ['loved', 'change', 'revise', 'write'],
  ['proposed', 'decline', 'declined', 'write'],
  ['revise', 'decline', 'declined', 'write'],
  ['loved', 'decline', 'declined', 'write'],
  ['revise', 'repropose', 'proposed', 'keep'],
  ['loved', 'repropose', 'proposed', 'keep'],
  ['declined', 'reconsider', 'proposed', 'clear'],
  ['proposed', 'set-aside', 'declined', 'keep'],
  ['revise', 'set-aside', 'declined', 'keep'],
  ['loved', 'set-aside', 'declined', 'keep'],
  ['proposed', 'withdraw', 'declined', 'keep'],
];

const allowed = (reaction: LookReaction, event: LookReactionEvent) =>
  ALLOWED.some(([from, on]) => from === reaction && on === event);

/** Every (reaction, event) pair the machine refuses. */
const REFUSED = LOOK_REACTIONS.flatMap((reaction) =>
  LOOK_REACTION_EVENTS.filter((event) => !allowed(reaction, event)).map(
    (event) => [reaction, event] as const,
  ),
);

describe('look reaction machine', () => {
  it.each(ALLOWED)('%s --%s--> %s (note: %s)', (from, event, to, note) => {
    expect(lookReactionTransition(from, event)).toEqual({
      ok: true,
      from,
      to,
      note,
    });
  });

  it.each(REFUSED)('refuses %s on %s', (reaction, event) => {
    expect(lookReactionTransition(reaction, event)).toEqual({
      ok: false,
      reaction,
    });
  });

  it('checks every pair: 4 reactions by 8 events (restore without a Set aside refused)', () => {
    expect(ALLOWED.length + REFUSED.length).toBe(32);
  });

  it('restore returns a look its session set aside to exactly where it was, note kept', () => {
    for (const from of ['proposed', 'revise', 'loved'] as const) {
      expect(lookReactionTransition('declined', 'restore', from)).toEqual({
        ok: true,
        from: 'declined',
        to: from,
        note: 'keep',
      });
      expect(lookReactionTransition(from, 'restore', from)).toEqual({
        ok: false,
        reaction: from,
      });
      // Its own Undo is refused: it comes back with its session.
      expect(lookReactionTransition('declined', 'reconsider', from)).toEqual({
        ok: false,
        reaction: 'declined',
      });
    }
  });

  it('never moves a look to where it already is', () => {
    for (const [from, , to] of ALLOWED) expect(to).not.toBe(from);
  });

  it('an agent rewrite: a content edit of a proposal, else a repropose a declined look refuses', () => {
    expect(agentRewriteEvent('proposed')).toBeNull();
    for (const reaction of ['revise', 'loved'] as const) {
      expect(
        lookReactionTransition(reaction, agentRewriteEvent(reaction)!),
      ).toMatchObject({ ok: true, to: 'proposed', note: 'keep' });
    }
    expect(
      lookReactionTransition('declined', agentRewriteEvent('declined')!),
    ).toEqual({ ok: false, reaction: 'declined' });
  });
});

describe('withdrawalCascade (#1383)', () => {
  const look = (id: number, extra: Partial<CascadeLook> = {}): CascadeLook => ({
    id,
    reaction: 'proposed',
    dismissedReason: null,
    sessionId: 1,
    sessionWithdrawn: false,
    pieces: [],
    withdrawnPieces: [],
    ...extra,
  });
  const none = new Set<number>();
  const withdrawnLook = (id: number, extra: Partial<CascadeLook> = {}) =>
    look(id, { reaction: 'declined', dismissedReason: 'withdrawn', ...extra });

  it('withdraws a proposal holding a piece withdrawn, or of the session withdrawn, never one the owner reacted to', () => {
    const looks = [
      look(1, { pieces: [10] }),
      look(2, { pieces: [11] }),
      look(3, { reaction: 'loved', pieces: [10] }),
      look(4, { reaction: 'revise', sessionId: 2 }),
      look(5, { sessionId: 2 }),
    ];
    expect(
      withdrawalCascade(looks, { withdrawn: new Set([10]), restored: none }),
    ).toEqual([{ id: 1, event: 'withdraw' }]);
    expect(
      withdrawalCascade(looks, {
        withdrawn: none,
        restored: none,
        session: { id: 2, move: 'withdraw' },
      }),
    ).toEqual([{ id: 5, event: 'withdraw' }]);
  });

  it('brings one back only once none of its pieces stays withdrawn, and one of a withdrawn session only with that session', () => {
    const looks = [
      withdrawnLook(1, { pieces: [10], withdrawnPieces: [10] }),
      withdrawnLook(2, { pieces: [10, 11], withdrawnPieces: [10, 11] }),
      withdrawnLook(3, {
        pieces: [10],
        withdrawnPieces: [10],
        sessionWithdrawn: true,
      }),
      look(4, { reaction: 'declined', dismissedReason: 'style', pieces: [10] }),
    ];
    expect(
      withdrawalCascade(looks, { withdrawn: none, restored: new Set([10]) }),
    ).toEqual([{ id: 1, event: 'restore' }]);
    expect(
      withdrawalCascade(looks, {
        withdrawn: none,
        restored: new Set([10]),
        session: { id: 1, move: 'restore' },
      }),
    ).toEqual([
      { id: 1, event: 'restore' },
      { id: 3, event: 'restore' },
    ]);
  });
});
