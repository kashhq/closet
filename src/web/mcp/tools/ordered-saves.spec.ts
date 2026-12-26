import { describe, expect, it } from 'vitest';
import { OrderedSaves } from './ordered-saves';

/** A fetch the spec settles. */
function heldFetch() {
  const { promise, resolve, reject } = Promise.withResolvers<string>();
  return { fetch: () => promise, resolve, reject };
}

/** Lets every settled promise's callbacks run. */
const turn = () => new Promise<void>((resolve) => setImmediate(resolve));

describe('OrderedSaves', () => {
  it('saves in the order added, one at a time, whichever fetch ends first', async () => {
    const line = new OrderedSaves<number>(3);
    const held = [heldFetch(), heldFetch(), heldFetch()];
    const log: string[] = [];
    const saves = held.map(({ fetch }, n) =>
      line.add(n, fetch, async (fetched) => {
        const value = await fetched;
        log.push(`begin ${value}`);
        await turn();
        log.push(`end ${value}`);
        return value;
      }),
    );
    held[2].resolve('c');
    held[1].resolve('b');
    await turn();
    expect(log).toEqual([]);
    expect(line.ahead).toEqual([0, 1, 2]);
    held[0].resolve('a');
    expect(await Promise.all(saves)).toEqual(['a', 'b', 'c']);
    expect(log).toEqual(
      ['a', 'b', 'c'].flatMap((value) => [`begin ${value}`, `end ${value}`]),
    );
    expect(line.ahead).toEqual([]);
  });

  it('has room only while fewer than the limit are fetching or waiting to save', async () => {
    const line = new OrderedSaves<number>(2);
    const [first, second] = [heldFetch(), heldFetch()];
    await line.room();
    void line.add(1, first.fetch, (fetched) => fetched);
    await line.room();
    void line.add(2, second.fetch, (fetched) => fetched);
    let room = false;
    const waiting = line.room().then(() => (room = true));
    // Fetched, but behind the first: it still holds its place.
    second.resolve('b');
    await turn();
    expect(room).toBe(false);
    first.resolve('a');
    await waiting;
  });

  it('saves nothing after a failed save, and settles only once every fetch has', async () => {
    const line = new OrderedSaves<number>(3);
    const held = [heldFetch(), heldFetch(), heldFetch()];
    const saved: number[] = [];
    const saves = held.map(({ fetch }, n) =>
      line.add(n, fetch, async (fetched) => {
        await fetched;
        if (n === 1) throw new Error('the database is gone');
        saved.push(n);
      }),
    );
    held[0].resolve('a');
    held[1].resolve('b');
    await expect(saves[1]).rejects.toThrow('the database is gone');
    let settled = false;
    const drained = line.drained().finally(() => (settled = true));
    drained.catch(() => undefined);
    await turn();
    expect(settled).toBe(false);
    held[2].reject(new Error('a later failure'));
    // The first failure is the one told.
    await expect(drained).rejects.toThrow('the database is gone');
    await expect(line.room()).rejects.toThrow('the database is gone');
    expect(saved).toEqual([0]);
  });
});
