import { type AnyColumn, type SQL, sql } from 'drizzle-orm';
import { NO_SIGNAL_REASONS } from '../../wardrobe/suggestions';

/**
 * The row's dismissal, if any, is the owner's word: not a withdrawal
 * (#1358) or a session's Set aside (#1359), NO_SIGNAL_REASONS. Every reader
 * of the owner's word asks it: the never-again checks (decisions.ts), the
 * feedback and a session's `decided` count (sessions.ts). Its own module:
 * decisions.ts imports sessions.ts.
 */
export function ownersWord(reason: AnyColumn): SQL {
  return sql`(${reason} is null or ${reason} not in (${sql.join(
    NO_SIGNAL_REASONS.map((r) => sql`${r}`),
    sql`, `,
  )}))`;
}
