import { describe, expect, it } from 'vitest';
import { nextWaitingNeed, type QueuedNeed } from './review-queue';

const queue = (...waiting: boolean[]): QueuedNeed[] =>
  waiting.map((w, index) => ({ id: index + 1, waiting: w }));

describe('nextWaitingNeed', () => {
  it('stays on the need while it still waits (one option of several set aside)', () => {
    expect(
      nextWaitingNeed(queue(true, true, true), { id: 2, waiting: true }),
    ).toBe(2);
  });

  it('leads to the next need that waits once this one is decided', () => {
    expect(
      nextWaitingNeed(queue(true, true, false, true), {
        id: 2,
        waiting: false,
      }),
    ).toBe(4);
  });

  it('wraps round to a need skipped before', () => {
    expect(
      nextWaitingNeed(queue(true, false, true), { id: 3, waiting: false }),
    ).toBe(1);
  });

  it('answers null once nothing waits', () => {
    expect(
      nextWaitingNeed(queue(false, true), { id: 2, waiting: false }),
    ).toBeNull();
  });

  it('reads the decided need from `current`, never its row read before the write', () => {
    expect(nextWaitingNeed(queue(true), { id: 1, waiting: false })).toBeNull();
  });
});
