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
    // What waits does not matter: the items set aside come back.
    undo: [
      { ok: true, from: 'set_aside', to: 'open', items: 'restore' },
      { ok: true, from: 'set_aside', to: 'open', items: 'restore' },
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
    undo: [
      { ok: true, from: 'done', to: 'open', items: 'none' },
      { ok: true, from: 'done', to: 'open', items: 'none' },
    ],
  },
};

describe('sessionTransition', () => {
  for (const state of SESSION_STATES) {
    for (const event of SESSION_EVENTS) {
      it(`${event} from ${state}`, () => {
        const [waiting, idle] = EXPECTED[state][event];
        expect(sessionTransition(state, event, true)).toEqual(waiting);
        expect(sessionTransition(state, event, false)).toEqual(idle);
      });
    }
  }

  it('offers exactly one of Set aside and Done on an open session', () => {
    for (const waiting of [true, false]) {
      const offered = (['set-aside', 'done'] as const).filter(
        (event) => sessionTransition('open', event, waiting).ok,
      );
      expect(offered).toHaveLength(1);
    }
  });
});
