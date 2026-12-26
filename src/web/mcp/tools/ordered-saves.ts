/**
 * Work in two halves, a slow fetch that may overlap others and a save that
 * may not: fetches run together, at most `limit` begun and not yet saved,
 * and saves run one at a time in the order they were added
 * (suggest_garment's `options`, #1524). A save that throws ends the line:
 * nothing added after it is saved, and every later promise rejects with
 * that first error.
 */
export class OrderedSaves<Item> {
  readonly #limit: number;
  readonly #ahead: { item: Item; saved: Promise<unknown> }[] = [];
  #last: Promise<unknown> = Promise.resolve();
  #failed = false;

  constructor(limit: number) {
    this.#limit = limit;
  }

  /** What is fetching or waiting to save: an order's later items may depend on it. */
  get ahead(): readonly Item[] {
    return this.#ahead.map(({ item }) => item);
  }

  /** Settles once another fetch may begin; rejects once a save has failed. */
  async room(): Promise<void> {
    if (this.#failed) await this.#last;
    while (this.#ahead.length >= this.#limit) await this.#ahead[0].saved;
  }

  /**
   * Begins the fetch now, with `begin`, and runs `save` after every save before it, with the
   * fetch settled: a failed one rejects as `save` awaits it, so it is told
   * in its turn. Call it after room().
   */
  add<Fetched, Saved>(
    item: Item,
    begin: () => Promise<Fetched>,
    save: (fetched: Promise<Fetched>) => Promise<Saved>,
  ): Promise<Saved> {
    const previous = this.#last;
    const fetched = begin();
    const run = async () => {
      // The fetch first, whatever became of the saves before: once the last
      // save settles, no fetch is still running.
      await Promise.allSettled([fetched]);
      await previous;
      const answer = await save(fetched);
      this.#ahead.shift();
      return answer;
    };
    const saved = run();
    // Handled here, since the caller may await something else (the next
    // item's turn) when it rejects; drained() and room() rethrow it.
    saved.catch(() => {
      this.#failed = true;
    });
    this.#ahead.push({ item, saved });
    this.#last = saved;
    return saved;
  }

  /** Settles once nothing is fetching or saving; rejects with the first failed save's error. */
  async drained(): Promise<void> {
    await this.#last;
  }
}
