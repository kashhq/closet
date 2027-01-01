import { randomBytes } from 'node:crypto';

/** Longer than the toast shows Undo (toast.js UNDO_TOAST_MS), so a tap in time always finds it. */
const UNDO_TTL_MS = 30_000;

/**
 * What a toast's Undo may put back, held by the server (#686): the post
 * takes only a random token, never the values, so a client cannot mint a
 * state it never had. In memory and short-lived: a restart or the TTL just
 * loses Undo. A token is its holder's alone (the person who made the write)
 * and works once. Used by the calendar's Remove and the washes.
 */
export function createUndoStore<T>(now: () => number = () => Date.now()) {
  const held = new Map<string, { userId: number; value: T; expires: number }>();
  return {
    put(userId: number, value: T): string {
      for (const [token, kept] of held) {
        if (kept.expires <= now()) held.delete(token);
      }
      const token = randomBytes(16).toString('base64url');
      held.set(token, { userId, value, expires: now() + UNDO_TTL_MS });
      return token;
    },
    /** Consumes the token: undefined when unknown, expired, used or another user's. */
    take(userId: number, token: string): T | undefined {
      const kept = held.get(token);
      if (kept?.userId !== userId) return undefined;
      held.delete(token);
      return kept.expires > now() ? kept.value : undefined;
    },
  };
}

export type UndoStore<T> = ReturnType<typeof createUndoStore<T>>;
