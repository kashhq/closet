import { describe, expect, it } from 'vitest';
import {
  SESSION_EVENTS,
  SESSION_STATES,
  type SessionEvent,
  type SessionState,
  type SessionTransition,
  sessionTransition,
} from './styling-sessions';

// Every state, event and waiting flag: the header's table and its refusals.
const EXPECTED: Record<
  SessionState,
  Record<SessionEvent, [waiting: SessionTransition, idle: SessionTransition]>
> = {
  open: {
    'set-aside': [
      { ok: true, from: 'open', to: 'set_aside', items: 'set-aside' },
      { ok: false, reason: 'nothing-waiting' },
    ],
    done: [
      { ok: false, reason: 'still-waiting' },
      { ok: true, from: 'open', to: 'done', items: 'none' },
    ],
    // The agent's: what waits does not matter, nothing of the owner's is taken.
    withdraw: [
      { ok: true, from: 'open', to: 'withdrawn', items: 'withdraw' },
      { ok: true, from: 'open', to: 'withdrawn', items: 'withdraw' },
    ],
    undo: [
      { ok: false, reason: 'not-allowed' },
      { ok: false, reason: 'not-allowed' },
    ],
  },
  set_aside: {
    'set-aside': [
      { ok: false, reason: 'not-allowed' },
      { ok: false, reason: 'not-allowed' },
    ],
    done: [
      { ok: false, reason: 'not-allowed' },
      { ok: false, reason: 'not-allowed' },
    ],
    withdraw: [
      { ok: false, reason: 'not-allowed' },
      { ok: false, reason: 'not-allowed' },
    ],
    // What waits does not matter: the items set aside come back.
    undo: [
      { ok: true, from: 'set_aside', to: 'open', items: 'restore-set-aside' },
      { ok: true, from: 'set_aside', to: 'open', items: 'restore-set-aside' },
    ],
  },
  done: {
    'set-aside': [
      { ok: false, reason: 'not-allowed' },
      { ok: false, reason: 'not-allowed' },
    ],
    done: [
      { ok: false, reason: 'not-allowed' },
      { ok: false, reason: 'not-allowed' },
    ],
    withdraw: [
      { ok: false, reason: 'not-allowed' },
      { ok: false, reason: 'not-allowed' },
    ],
    undo: [
      { ok: true, from: 'done', to: 'open', items: 'none' },
      { ok: true, from: 'done', to: 'open', items: 'none' },
    ],
  },
  withdrawn: {
    'set-aside': [
      { ok: false, reason: 'not-allowed' },
      { ok: false, reason: 'not-allowed' },
    ],
    done: [
      { ok: false, reason: 'not-allowed' },
      { ok: false, reason: 'not-allowed' },
    ],
    withdraw: [
      { ok: false, reason: 'not-allowed' },
      { ok: false, reason: 'not-allowed' },
    ],
    undo: [
      { ok: true, from: 'withdrawn', to: 'open', items: 'restore-withdrawn' },
      { ok: true, from: 'withdrawn', to: 'open', items: 'restore-withdrawn' },
    ],
  },
};

describe('sessionTransition', () => {
  for (const state of SESSION_STATES) {
    for (const event of SESSION_EVENTS) {
      it(`${event} from ${state}`, () => {
        const [waiting, idle] = EXPECTED[state][event];
        expect(sessionTransition(state, event, true, null)).toEqual(waiting);
        expect(sessionTransition(state, event, false, null)).toEqual(idle);
      });
    }
  }

  it('offers exactly one of Set aside and Done on an open session', () => {
    for (const waiting of [true, false]) {
      const offered = (['set-aside', 'done'] as const).filter(
        (event) => sessionTransition('open', event, waiting, null).ok,
      );
      expect(offered).toHaveLength(1);
    }
  });

  it('refuses an undo that may not open the session again, and only an undo', () => {
    for (const bar of ['title-open', 'too-many'] as const) {
      for (const state of ['set_aside', 'done', 'withdrawn'] as const) {
        expect(sessionTransition(state, 'undo', false, bar)).toEqual({
          ok: false,
          reason: bar,
        });
      }
      expect(sessionTransition('open', 'undo', false, bar)).toEqual({
        ok: false,
        reason: 'not-allowed',
      });
      expect(sessionTransition('open', 'done', false, bar)).toMatchObject({
        ok: true,
      });
    }
  });
});
