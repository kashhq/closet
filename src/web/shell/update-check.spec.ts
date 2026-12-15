import { describe, expect, it } from 'vitest';
import {
  UPDATE_CHECK_INTERVAL_MS,
  UPDATE_CHECK_MIN_GAP_MS,
  updateChecker,
} from './update-check';

// pwa.ts calls the trigger on `visibilitychange` and every
// UPDATE_CHECK_INTERVAL_MS (#1398): a long-open installed app must ask for a
// new worker, but never offline, hidden, twice at once, or on every app switch.
function harness() {
  const state = { now: 1_000_000, can: true, checks: 0 };
  let settle: () => void = () => undefined;
  const check = updateChecker({
    check: () => {
      state.checks += 1;
      return new Promise<void>((resolve) => {
        settle = resolve;
      });
    },
    canCheck: () => state.can,
    now: () => state.now,
    onError: () => undefined,
  });
  return { state, check, settle: () => settle() };
}

describe('updateChecker', () => {
  it('checks when the app returns to the foreground after the gap since load', async () => {
    const { state, check, settle } = harness();
    // Right after the load: the registration itself just fetched sw.js.
    expect(check()).toBe(false);
    state.now += UPDATE_CHECK_MIN_GAP_MS;
    expect(check()).toBe(true);
    expect(state.checks).toBe(1);
    settle();
    await Promise.resolve();
  });

  it('checks on each interval tick while visible, the interval past the gap', async () => {
    expect(UPDATE_CHECK_INTERVAL_MS).toBeGreaterThan(UPDATE_CHECK_MIN_GAP_MS);
    const { state, check, settle } = harness();
    for (let tick = 1; tick <= 3; tick += 1) {
      state.now += UPDATE_CHECK_INTERVAL_MS;
      expect(check()).toBe(true);
      settle();
      await new Promise((resolve) => setTimeout(resolve));
    }
    expect(state.checks).toBe(3);
  });

  it('never checks hidden or offline, and does not use up the gap then', () => {
    const { state, check } = harness();
    state.now += UPDATE_CHECK_INTERVAL_MS;
    state.can = false;
    expect(check()).toBe(false);
    state.can = true;
    expect(check()).toBe(true);
    expect(state.checks).toBe(1);
  });

  it('never asks while a check is in flight, nor within the gap after one', async () => {
    const { state, check, settle } = harness();
    state.now += UPDATE_CHECK_MIN_GAP_MS;
    expect(check()).toBe(true);
    // Past the gap, but the first check has not answered.
    state.now += UPDATE_CHECK_MIN_GAP_MS;
    expect(check()).toBe(false);
    settle();
    await new Promise((resolve) => setTimeout(resolve));
    expect(check()).toBe(true);
    settle();
    await new Promise((resolve) => setTimeout(resolve));
    // A quick app switch after a check is not another one.
    state.now += 1_000;
    expect(check()).toBe(false);
    expect(state.checks).toBe(2);
  });

  it('survives a failed check: the next one is still asked', async () => {
    const errors: unknown[] = [];
    let now = 0;
    let calls = 0;
    const check = updateChecker({
      check: () => {
        calls += 1;
        return Promise.reject(new Error('unreachable'));
      },
      canCheck: () => true,
      now: () => now,
      onError: (error) => errors.push(error),
    });
    now += UPDATE_CHECK_MIN_GAP_MS;
    expect(check()).toBe(true);
    await new Promise((resolve) => setTimeout(resolve));
    expect(errors).toHaveLength(1);
    now += UPDATE_CHECK_MIN_GAP_MS;
    expect(check()).toBe(true);
    expect(calls).toBe(2);
  });
});
