import { describe, expect, it } from 'vitest';
import { updateFlow } from './update-flow';

// pwa.ts's update toast and reloads (#1398 review round 2): the app's first
// worker passed `installed` and was offered as an update, so the clientsClaim
// that followed reloaded the page. A worker is an update only beside a prior.
describe('updateFlow', () => {
  const first = { name: 'first build' };
  const second = { name: 'second build' };
  const third = { name: 'third build' };

  it('offers nothing for the first install, and never reloads as it claims the page', () => {
    const flow = updateFlow<object>();
    expect(flow.found(first, false)).toBe('none');
    expect(flow.phase).toBe('none');
    // clientsClaim: the first worker takes the page.
    expect(flow.controlling(first)).toBe('none');
    expect(flow.accept()).toBe('none');
  });

  it('offers a worker found while one controls once, and reloads only on Reload', () => {
    const flow = updateFlow<object>();
    expect(flow.found(second, true)).toBe('show-toast');
    // Workbox's `waiting` and the update check's own watch report it again.
    expect(flow.found(second, true)).toBe('none');
    expect(flow.phase).toBe('waiting');
    // Another worker claiming the page is not the update.
    expect(flow.controlling(first)).toBe('none');
    expect(flow.accept()).toBe('skip-waiting');
    expect(flow.controlling(second)).toBe('reload');
  });

  it('keeps the toast when another window accepted it; its Reload only reloads', () => {
    const flow = updateFlow<object>();
    flow.found(second, true);
    expect(flow.controlling(second)).toBe('show-toast');
    expect(flow.phase).toBe('active');
    expect(flow.accept()).toBe('reload');
  });

  it('offers a later deploy found in the same session', () => {
    const flow = updateFlow<object>();
    flow.found(second, true);
    expect(flow.found(third, true)).toBe('show-toast');
    expect(flow.controlling(second)).toBe('none');
    expect(flow.accept()).toBe('skip-waiting');
    expect(flow.controlling(third)).toBe('reload');
  });
});
