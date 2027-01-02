import type { Queryable } from '../../db/client';
import type { IsoDate } from '../../calendar-date';
import type { Occasion } from '../../wardrobe/occasions';
import { ownerTransaction } from '../auth/queries';
import { occasionLabel } from '../date-labels';
import { HttpError } from '../errors';
import { t } from '../i18n';
import { NotFound } from '../refusals';
import { detachEntrySelfie } from '../selfies/queries';
import { entryOf, lockEntryToReplace, setEntrySlot } from './queries';

/** Where the entry goes: a field left out stays as it is. */
export interface EntryMove {
  entryId: number;
  day?: IsoDate;
  occasion?: Occasion;
}

export interface MovedEntry {
  day: IsoDate;
  occasion: Occasion;
  /** False: it was there already, and nothing was written. */
  changed: boolean;
  /** The selfie kept as a look on the old day, if the day changed. */
  selfieDetached?: number;
}

/**
 * A planned outfit to another day or occasion. The entry keeps its id, its
 * outfit and `outfit_created` (a later Remove still takes its one-off), and
 * becomes the person's, so the re-plan and Undo leave it alone. Refused
 * with nothing written: not the owner's entry (404), a worn one (409: that
 * day's record) and a day its outfit is already on (409). A selfie belongs
 * to its day: a change of day leaves it there as a look.
 */
export function moveEntry(
  db: Queryable,
  ownerId: number,
  move: EntryMove,
): Promise<MovedEntry> {
  const refused = (reason: string) =>
    `Calendar entry ${move.entryId} not moved for user ${ownerId}: ${reason}`;
  return ownerTransaction(db, ownerId, 'moveEntry', async (tx) => {
    const entry = await lockEntryToReplace(tx, ownerId, {
      entryId: move.entryId,
    });
    if (!entry) {
      throw new NotFound('calendarEntry', {
        logDetail: refused('not their entry'),
      });
    }
    if (entry.worn) {
      throw new HttpError(409, t('moveEntry.REFUSED_WORN'), {
        logDetail: refused('it is worn'),
      });
    }
    const day = move.day ?? entry.day;
    const occasion = move.occasion ?? entry.occasion;
    if (day === entry.day && occasion === entry.occasion) {
      return { day, occasion, changed: false };
    }
    // Asked, never left to the unique index. The entry itself does not
    // count: an occasion alone can change.
    const onDay = await entryOf(tx, ownerId, day, entry.outfitId);
    if (onDay && onDay.id !== entry.id) {
      throw new HttpError(
        409,
        t('changeEntry.REFUSED_ON_DAY', {
          occasion: occasionLabel(onDay.occasion),
        }),
        {
          logDetail: refused(
            `its outfit is already on ${day} (${onDay.occasion})`,
          ),
        },
      );
    }
    await setEntrySlot(tx, entry.id, { day, occasion });
    const selfieDetached =
      day === entry.day ? undefined : await detachEntrySelfie(tx, entry.id);
    return { day, occasion, changed: true, selfieDetached };
  });
}
