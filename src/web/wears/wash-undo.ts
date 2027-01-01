import type { StatusUndo } from '../announce';
import { t } from '../i18n';
import type { UndoStore } from '../undo-store';
import { LAUNDRY_RESTORE_PATH } from '../wardrobe/urls';
import type { MovedWash } from './queries';

/**
 * The washes' Undo, held for the person who washed (createUndoStore): the
 * wardrobe washed in and what each garment's wash was before. Only the pages
 * offer it (the laundry, select mode, the garment page), never the API, MCP
 * or a replayed offline wash. webPlugin makes the one store they share.
 */
export type WashUndoStore = UndoStore<{ ownerId: number; moved: MovedWash[] }>;

/** The token a wash's toast carries; none when no wash moved. */
export function holdWashUndo(
  store: WashUndoStore,
  userId: number,
  ownerId: number,
  moved: MovedWash[],
): string | undefined {
  return moved.length > 0 ? store.put(userId, { ownerId, moved }) : undefined;
}

/** The toast's Undo (POST /laundry/restore), landing on `returnTo`. */
export function washUndoAction(token: string, returnTo: string): StatusUndo {
  return {
    label: t('UNDO'),
    action: LAUNDRY_RESTORE_PATH,
    fields: { token, returnTo },
  };
}
