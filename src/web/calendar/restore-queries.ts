import type { Db } from '../../db/client';
import { ownerTransaction } from '../auth/queries';
import {
  plannedNeedsOf,
  recordAutoEntry,
  weekPlanOf,
} from '../week-plan/queries';
import { BY_PERSON } from '../write-origin';
import { type ScheduledEntry, scheduleOutfit, takeOverEntry } from './queries';
import type { RemovedEntry } from './restore';

/**
 * Plans a removed entry again with what its delete took: the columns and
 * the week planner's row, without which the planner no longer knows its own
 * entry (no re-plan, no Undo of the plan). Its own module: ./queries cannot
 * import the week planner's, which reaches back to it through the outfits.
 *
 * The batch may be gone (the plan undone since the delete): the row has
 * nothing to belong to, so an `auto` entry comes back the person's. The
 * planner's choice takes over no entry, so an outfit on the day again
 * keeps its own untouched.
 */
export function restoreScheduledEntry(
  db: Db,
  ownerId: number,
  removed: RemovedEntry,
): Promise<ScheduledEntry | 'no-such-outfit'> {
  const { outfitId, day, occasion, plannedBy, planner } = removed;
  return ownerTransaction(db, ownerId, 'restoreEntry', async (tx) => {
    const scheduled = await scheduleOutfit(tx, {
      ownerId,
      outfitId,
      day,
      occasion,
      chooser: plannedBy === 'auto' ? 'planner' : BY_PERSON,
      outfitCreated: removed.outfitCreated ?? undefined,
    });
    if (scheduled === 'no-such-outfit' || scheduled.outcome !== 'scheduled') {
      return scheduled;
    }
    if (planner && (await weekPlanOf(tx, ownerId, planner.weekPlanId))) {
      await recordAutoEntry(tx, {
        entryId: scheduled.entryId,
        weekPlanId: planner.weekPlanId,
        outfitCreated: planner.outfitCreated,
        needs: plannedNeedsOf(planner),
      });
    } else if (plannedBy === 'auto') {
      await takeOverEntry(tx, scheduled.entryId, BY_PERSON);
    }
    return scheduled;
  });
}
