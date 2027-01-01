import { sql } from 'drizzle-orm';
import type { Queryable } from '../../db/client';
import { outfit, stylingSession } from '../../db/schema';
import { ownerTransaction } from '../auth/queries';
import { type ActionDeps, logOp } from '../op-log';
import type { Actor } from '../sharing/access';
import { staleProposal } from './references';

/**
 * The one-off cleanup of stale proposals (#1395; `npm run
 * maintenance:delete-stale-proposals`): the agent's outfits still
 * `proposed` whose every piece to buy the agent withdrew (staleProposal). Production
 * held 22 such outfits in "Earlier suggestions": their pieces were
 * withdrawn before #1387's cascade existed, which runs only at withdrawal
 * time and backfilled nothing. The owner decided they go (2026-12-15).
 *
 * A delete, not a decline: nothing about them is the owner's word (never
 * reacted to), so nothing the agent learns from is lost; their pieces keep
 * their own dismissal, the "never again". Generic over any install and
 * owner, never keyed to ids: what the rule takes is listed first (the dry
 * run, the CLI's default).
 */

/** A stale proposal as the run lists it. A type, not an interface: it is a raw row (execute). */
export type StaleProposal = {
  id: number;
  name: string | null;
  sessionId: number | null;
  sessionTitle: string | null;
};

/**
 * The owner's stale proposals, and with `apply` deleted, in one owner
 * transaction: the rows locked FOR UPDATE in id order (a reaction or an
 * edit of one waits, then finds it gone), then one delete re-asking the
 * rule, so a row that changed while the lock was awaited stays. A plain
 * delete, as removeUnheldOutfits' (./references.ts), never
 * deleteOutfit per outfit: the rule asks outfitIsHeld, so there is no
 * calendar entry (no wears or selfies to keep) and no trip (no packing list
 * to prune); its slots cascade, and the sync trigger writes each outfit's
 * tombstone under the owner's one revision of this transaction. Answers
 * what was listed and, applied, the ids deleted.
 */
export function staleProposals(
  db: Queryable,
  ownerId: number,
  apply: boolean,
): Promise<{ listed: StaleProposal[]; deleted: number[] }> {
  // Raw SQL, so `outfit` renders qualified inside the rule's correlated
  // subqueries (a single-table drizzle select drops the table name).
  return ownerTransaction(db, ownerId, 'staleProposals', async (tx) => {
    const { rows: listed } = await tx.execute<StaleProposal>(sql`
      select ${outfit.id} as "id", ${outfit.name} as "name",
        ${outfit.sessionId} as "sessionId",
        (select ${stylingSession.title} from ${stylingSession}
          where ${stylingSession.id} = ${outfit.sessionId}) as "sessionTitle"
      from ${outfit}
      where ${outfit.ownerId} = ${ownerId} and ${staleProposal()}
      order by ${outfit.id}
      for update of ${outfit}`);
    if (!apply || listed.length === 0) return { listed, deleted: [] };
    const { rows } = await tx.execute<{ id: number }>(sql`
      delete from ${outfit}
      where ${outfit.ownerId} = ${ownerId}
        and ${outfit.id} = any(${sql.param(listed.map((row) => row.id))}::int[])
        and ${staleProposal()}
      returning ${outfit.id} as "id"`);
    // RETURNING has no order of its own: id order, as listed.
    return { listed, deleted: rows.map((row) => row.id).sort((a, b) => a - b) };
  });
}

/**
 * The action: staleProposals for the actor's own outfits, and one
 * `outfit.stale_proposals.deleted` line when applied.
 */
export async function deleteStaleProposals(
  { db, logger }: ActionDeps,
  actor: Actor,
  apply: boolean,
): Promise<{ listed: StaleProposal[]; deleted: number[] }> {
  const run = await staleProposals(db, actor.userId, apply);
  if (apply) {
    logOp(logger, actor, 'outfit.stale_proposals.deleted', {
      listed: run.listed.length,
      deleted: run.deleted.length,
      outfitIds: run.deleted,
    });
  }
  return run;
}
