import type { MultipartFile } from '@fastify/multipart';
import { type CutoutOutcome, recordCutoutEvent } from '../../cutout/queries';
import { QUANTITY_MAX } from '../../wardrobe/availability';
import {
  type MergeRefusal,
  mergeRefusal,
  type PhotoChoice,
} from '../../wardrobe/merge';
import type { GarmentStatus } from '../../wardrobe/status';
import type { Queryable } from '../../db/client';
import type { Logger } from '../../logger';
import type { WriteOrigin } from '../write-origin';
import type { GarmentDetail } from './queries';
import { ownerTransaction } from '../auth/queries';
import { mergeGarmentRows, type MergeGate } from './merge';
import { HttpError } from '../errors';
import type { EditedCutout } from '../files/photos';
import { t, type Translated } from '../i18n';
import { type ActionDeps, logOp } from '../op-log';
import { NotFound } from '../refusals';
import { type ShareableIdAfter, setPublicShare } from '../share/queries';
import type { Actor, AuthorizedWardrobe } from '../sharing/access';
import { decide } from '../wishlist/decisions';
import {
  type AuthorizedGarment,
  type GarmentAddress,
  garmentIn,
  garmentNotFound,
  garmentWardrobe,
  requireGarment,
} from './garment-access';
import { type FormEdit, formWrite, mergeFormEdit } from './form-edit';
import {
  type ConditionFields,
  type GarmentFields,
  TEXT_MAX,
} from './garment-input';
import { type BulkChange, readTags, type TagBody } from './grid-schemas';
import { addCopies } from './lookalikes';
import {
  bulkSetProperty,
  findGarmentIdByPhoto,
  type GarmentPhoto,
  setCondition,
  updateGarmentFields,
  updateGarmentProperties,
} from './queries';
import {
  fetchLinkPhoto,
  type LinkImportDeps,
  LinkImportError,
  linkImportRefusal,
} from './link-import/import';
import { addRepair, deleteRepair, type NewRepair } from './repairs';
import {
  setGarmentsStatus,
  setGarmentStatus,
  type StatusOutcome,
} from './status';
import {
  cloneGarment,
  createGarment,
  createGarmentOnce,
  createGarmentWithPendingPhoto,
  discardUnclaimedPhoto,
  removeGarment,
  replacePhoto,
  replacePhotoWithPending,
  type RotateDirection,
  rotateGarmentPhoto,
  type SwappedCutout,
  type WardrobeDeps,
  type WithGarment,
} from './writes';

type Db = WardrobeDeps['db'];

/**
 * The garment write path (#188; docs/plans/2026-11-12-json-api.md section
 * 4): every change a surface makes to a garment, each taking the Actor and
 * the address and enforcing access itself, so a page, an MCP tool and the
 * API refuse alike. Who may do what is garment-access.ts's (a MANAGE share
 * or ownership changes a garment; archive, restore, delete and the repair
 * log are the owner's), and each refusal is typed here with a `logDetail`
 * for the request's log line: callers parse, call and render.
 *
 * A page that needs the wardrobe before its write (a form's audience, a
 * refused form drawn again) asks its guard first; the writer's own check is
 * then free (one's own wardrobe, or the share the session read ahead), so
 * statement counts hold. The owner-scoped queries underneath (queries.ts,
 * writes.ts, status.ts) trust their `ownerId`: only this path reaches them
 * from a surface.
 */

const CREATED = 'garment.created';
const UPDATED = 'garment.updated';
const STATUS_CHANGED = 'garment.status.changed';
const PHOTO_REPLACED = 'garment.photo.replaced';

/** What a new garment's line says besides the garment: where it went and what it was for. */
interface CreatedNote {
  destination: 'closet' | 'wishlist';
  replacesGarmentId?: number;
  boughtForNeedId?: number;
  orderItem?: number;
}

/**
 * A new garment in `ownerId`'s wardrobe (createGarment; the caller has
 * authorized the wardrobe), the line `garment.created`.
 */
export async function addGarment(
  deps: WardrobeDeps,
  actor: Actor,
  ownerId: number,
  fields: GarmentFields,
  note: CreatedNote,
  madeBy: WriteOrigin,
  withGarment?: WithGarment,
): Promise<number> {
  const id = await createGarment(
    deps,
    ownerId,
    fields,
    note.destination,
    madeBy,
    withGarment,
  );
  logOp(deps.logger, actor, CREATED, {
    garmentId: id,
    ownerId,
    ...note,
  });
  return id;
}

/**
 * addGarment claiming the actor's pending photo (`fileName`) in the
 * garment's transaction; undefined when it was claimed or evicted meanwhile
 * (nothing written, no line).
 */
export async function addGarmentWithPendingPhoto(
  deps: WardrobeDeps,
  actor: Actor,
  ownerId: number,
  fields: GarmentFields,
  fileName: string,
  note: CreatedNote,
  madeBy: WriteOrigin,
  withGarment?: WithGarment,
): Promise<Awaited<ReturnType<typeof createGarmentWithPendingPhoto>>> {
  const claimed = await createGarmentWithPendingPhoto(
    deps,
    ownerId,
    actor.userId,
    fields,
    fileName,
    note.destination,
    madeBy,
    withGarment,
  );
  if (claimed) {
    logOp(deps.logger, actor, CREATED, {
      garmentId: claimed.id,
      ownerId,
      photo: true,
      ...note,
    });
  }
  return claimed;
}

/**
 * The garment of `ownerId`'s wardrobe that already has the pending photo
 * `fileName` a new garment form holds: an earlier post of that form claimed
 * it.
 * Writes nothing; another wardrobe's photo is undefined like an unknown name.
 */
export async function findRepeatedSave(
  { db, logger }: WardrobeDeps,
  actor: Actor,
  ownerId: number,
  fileName: string,
): Promise<number | undefined> {
  const id = await findGarmentIdByPhoto(db, ownerId, fileName);
  if (id !== undefined) {
    logger.info(
      `Repeat of saved garment ${id} by user ${actor.userId} in wardrobe ${ownerId}: nothing written`,
    );
  }
  return id;
}

/**
 * addGarment with its photo fetched from `photoUrl` (create_garment,
 * #1441): fetched through the link import's outbound path as the actor's
 * pending photo (fetchLinkPhoto), then claimed in the garment's own
 * transaction (addGarmentWithPendingPhoto), so a refused photo writes no
 * garment and a refused save (`withGarment`'s refusal) keeps no photo. The
 * caller has authorized the wardrobe and counted the fetch against its
 * link-import budget. A photo claimed or evicted between the fetch and the
 * save (the same user's imports meanwhile) is a 409, nothing written.
 */
export async function addGarmentWithLinkPhoto(
  deps: WardrobeDeps & Pick<LinkImportDeps, 'fetcher'>,
  actor: Actor,
  ownerId: number,
  fields: GarmentFields,
  photoUrl: string,
  note: CreatedNote,
  madeBy: WriteOrigin,
  withGarment?: WithGarment,
): Promise<number> {
  const fileName = await fetchPhotoFromLink(
    deps,
    actor,
    photoUrl,
    'new garment',
  );
  let claimed: Awaited<ReturnType<typeof addGarmentWithPendingPhoto>>;
  try {
    claimed = await addGarmentWithPendingPhoto(
      deps,
      actor,
      ownerId,
      fields,
      fileName,
      note,
      madeBy,
      withGarment,
    );
  } catch (error) {
    await discardUnclaimedPhoto(deps, fileName, {
      userId: actor.userId,
      ownerId,
    });
    throw error;
  }
  if (!claimed) {
    await discardUnclaimedPhoto(deps, fileName, {
      userId: actor.userId,
      ownerId,
    });
    throw new HttpError(409, t('linkImport.PHOTO_GONE'));
  }
  return claimed.id;
}

/**
 * The image at `photoUrl` as the actor's pending photo (fetchLinkPhoto); a
 * refused fetch is logged and answered as linkImportRefusal's 400 or 422.
 * `subject` names what it was for in the line.
 */
async function fetchPhotoFromLink(
  deps: WardrobeDeps & Pick<LinkImportDeps, 'fetcher'>,
  actor: Actor,
  photoUrl: string,
  subject: string,
): Promise<string> {
  try {
    return await fetchLinkPhoto(deps, photoUrl, actor.userId);
  } catch (error) {
    if (!(error instanceof LinkImportError)) throw error;
    deps.logger.warn(
      `Photo link for ${subject} by user ${actor.userId} refused (${error.reason})`,
    );
    throw linkImportRefusal(error);
  }
}

/** addGarment for the API's retried create (createGarmentOnce): `changed` false for a retry. */
export async function addGarmentOnce(
  deps: WardrobeDeps,
  actor: Actor,
  ownerId: number,
  fields: GarmentFields,
  note: CreatedNote,
  clientId: string,
  settle?: (tx: Queryable) => Promise<WithGarment | undefined>,
): Promise<{ id: number; created: boolean }> {
  const once = await createGarmentOnce(
    deps,
    ownerId,
    fields,
    note.destination,
    clientId,
    settle,
  );
  logOp(deps.logger, actor, CREATED, {
    garmentId: once.id,
    ownerId,
    changed: once.created,
    clientId,
    ...note,
  });
  return once;
}

/** A copy of `source` in the actor's own wardrobe (cloneGarment), the line `garment.cloned`. */
export async function cloneGarmentFor(
  deps: WardrobeDeps,
  actor: Actor,
  source: GarmentDetail,
  fields: GarmentFields,
): Promise<number> {
  const id = await cloneGarment(deps, source, actor.userId, fields);
  logOp(deps.logger, actor, 'garment.cloned', {
    garmentId: id,
    sourceId: source.id,
  });
  return id;
}

/**
 * Select mode's "Set…" over the wardrobe `ownerId` (authorized by the
 * caller: owner or MANAGE): the garments named whose role has the property
 * are set, the rest counted as skipped. No change, or none named, writes
 * nothing (`garments.property.set` with zeros).
 */
export async function bulkSetGarments(
  { db, logger }: ActionDeps,
  actor: Actor,
  ownerId: number,
  ids: number[],
  change: BulkChange | undefined,
): Promise<{ updated: number; skipped: number }> {
  const result =
    change && ids.length > 0
      ? await bulkSetProperty(db, ownerId, ids, change)
      : { updated: 0, skipped: 0 };
  logOp(logger, actor, 'garments.property.set', {
    property: change?.property ?? null,
    ownerId,
    updated: result.updated,
    skipped: result.skipped,
    asked: ids.length,
  });
  return result;
}

/** What an archive of several garments did: each id named, by what became of it. */
export interface ArchivedGarments {
  /** Moved from the closet to the archive. */
  archived: number[];
  /** In the wardrobe but not in the closet (archived already, or a wishlist item): left as it was. */
  notInCloset: number[];
  /** Named but not in the wardrobe (unknown, or another's): counted, never told apart. */
  unseen: number;
}

/**
 * Where an archive of several came from, on its op line: select mode's
 * Archive (`all`: "Select all N"), or a housekeeping proposal the owner
 * confirmed (#1384: the proposal, the agent token that made it, and how
 * many of its garments the owner left unticked).
 */
export type ArchiveSource =
  | { kind: 'select'; all: boolean }
  | {
      kind: 'proposal';
      proposalId: number;
      proposedByToken: number | null;
      unticked: number;
    };

/**
 * Archives the garments `ids` of the wardrobe `ownerId` (authorized by the
 * caller: ownership) through setGarmentsStatus, the one status writer, in
 * `db` (a savepoint inside a caller's transaction: a confirmed proposal's).
 * What the machine refuses stays as it is. Logs nothing: the caller logs
 * logGarmentsArchived once its transaction committed (archiveGarments does).
 */
export async function archiveGarmentsIn(
  db: Queryable,
  ownerId: number,
  ids: readonly number[],
): Promise<ArchivedGarments> {
  const outcomes =
    ids.length > 0
      ? await setGarmentsStatus(db, ids, ownerId, { event: 'archive' })
      : new Map<number, StatusOutcome>();
  const archived: number[] = [];
  const notInCloset: number[] = [];
  for (const [id, outcome] of outcomes) {
    (outcome.ok ? archived : notInCloset).push(id);
  }
  return {
    archived,
    notInCloset,
    unseen: new Set(ids).size - outcomes.size,
  };
}

/** The one `garments.archived` line, whichever surface or source archived them. */
export function logGarmentsArchived(
  logger: Logger,
  actor: Actor,
  ownerId: number,
  result: ArchivedGarments,
  source: ArchiveSource,
): void {
  logOp(logger, actor, 'garments.archived', {
    ownerId,
    archived: result.archived.length,
    notInCloset: result.notInCloset.length,
    unseen: result.unseen,
    ...(source.kind === 'select'
      ? { all: source.all || undefined }
      : {
          proposalId: source.proposalId,
          proposedByToken: source.proposedByToken,
          unticked: source.unticked,
        }),
  });
}

/**
 * Select mode's Archive (#677) over the wardrobe `ownerId` (authorized by
 * the caller: ownership, even for a MANAGE grantee): archiveGarmentsIn,
 * then its line. A housekeeping proposal's confirm (#1384) runs the two
 * halves around its own transaction.
 */
export async function archiveGarments(
  { db, logger }: ActionDeps,
  actor: Actor,
  ownerId: number,
  ids: readonly number[],
  source: ArchiveSource,
): Promise<ArchivedGarments> {
  const result = await archiveGarmentsIn(db, ownerId, ids);
  logGarmentsArchived(logger, actor, ownerId, result, source);
  return result;
}

/**
 * The save of an edit form that does not say what it was opened with (one
 * the installed app cached before saveGarmentForm): every field it posts, a
 * cleared one null, without reading the garment (#161).
 */
export async function updateGarment(
  { db, logger }: ActionDeps,
  actor: Actor,
  address: GarmentAddress,
  fields: Partial<GarmentFields>,
): Promise<AuthorizedWardrobe> {
  const wardrobe = await garmentWardrobe(db, actor, address, 'manage');
  if (
    !(await updateGarmentFields(
      db,
      address.id,
      wardrobe.access.ownerId,
      fields,
    ))
  ) {
    throw garmentNotFound();
  }
  logOp(logger, actor, UPDATED, {
    garmentId: address.id,
    ownerId: wardrobe.access.ownerId,
  });
  return wardrobe;
}

/**
 * The edit form's save: only what the person changed since it was opened
 * (formWrite), so what anyone wrote meanwhile stays. One update, which
 * answers whether the garment was there; only when what it stands on changed
 * meanwhile is the garment read, under the owner's lock that every garment
 * write takes, and the edit laid over it (mergeFormEdit). A form saved
 * untouched writes nothing, and is still the 404 of a garment that is gone.
 */
export async function saveGarmentForm(
  { db, logger }: ActionDeps,
  actor: Actor,
  address: GarmentAddress,
  edit: FormEdit,
): Promise<AuthorizedWardrobe> {
  const wardrobe = await garmentWardrobe(db, actor, address, 'manage');
  const { access } = wardrobe;
  const { id } = address;
  const { fields, standsOn } = formWrite(edit);
  let written = fields;
  let merged = false;
  if (Object.keys(fields).length === 0) {
    await garmentIn(db, access, id);
  } else if (
    !(await updateGarmentFields(db, id, access.ownerId, fields, standsOn))
  ) {
    if (Object.keys(standsOn).length === 0) throw garmentNotFound();
    merged = true;
    written = await ownerTransaction(
      db,
      access.ownerId,
      'saveGarmentForm',
      async (tx) => {
        const over = mergeFormEdit(await garmentIn(tx, access, id), edit, {
          owner: access.isOwner,
        });
        if (Object.keys(over).length > 0) {
          await updateGarmentFields(tx, id, access.ownerId, over);
        }
        return over;
      },
    );
  }
  logOp(logger, actor, UPDATED, {
    garmentId: id,
    ownerId: access.ownerId,
    fields: Object.keys(written),
    ...(merged && { merged }),
  });
  return wardrobe;
}

/**
 * An edit judged against the stored garment (update_garment: only what
 * changed, and what the role keeps): `edit` answers the fields to write,
 * none writing nothing; the answer is the authorized garment as read, with
 * what `edit` answered.
 */
export async function editGarment<
  Edit extends { fields: Partial<GarmentFields> },
>(
  { db, logger }: ActionDeps,
  actor: Actor,
  address: GarmentAddress,
  edit: (stored: AuthorizedGarment) => Edit,
): Promise<AuthorizedGarment & { edit: Edit }> {
  const stored = await requireGarment(db, actor, address, 'manage');
  const edited = edit(stored);
  if (
    Object.keys(edited.fields).length > 0 &&
    !(await updateGarmentFields(
      db,
      address.id,
      stored.access.ownerId,
      edited.fields,
    ))
  ) {
    throw garmentNotFound();
  }
  logOp(logger, actor, UPDATED, {
    garmentId: address.id,
    ownerId: stored.access.ownerId,
    fields: Object.keys(edited.fields),
  });
  return { ...stored, edit: edited };
}

/** The garment page's condition control: owner and MANAGE, like any property. */
export async function setGarmentCondition(
  { db, logger }: ActionDeps,
  actor: Actor,
  address: GarmentAddress,
  fields: ConditionFields,
): Promise<AuthorizedWardrobe> {
  const wardrobe = await garmentWardrobe(db, actor, address, 'manage');
  if (!(await setCondition(db, address.id, wardrobe.access.ownerId, fields))) {
    throw garmentNotFound();
  }
  logOp(logger, actor, 'garment.condition.set', {
    garmentId: address.id,
    condition: fields.condition,
    note: Boolean(fields.conditionNote),
  });
  return wardrobe;
}

/**
 * A tagging card's tap (readTags: only what differs from the stored
 * garment, so a post that changes nothing writes nothing); a type the
 * category does not have is a 400. Answers the fields it changed.
 */
export async function tagGarment(
  { db, logger }: ActionDeps,
  actor: Actor,
  address: GarmentAddress,
  tags: Omit<TagBody, 'next'>,
): Promise<AuthorizedGarment & { changed: string[] }> {
  const stored = await requireGarment(db, actor, address, 'manage');
  const changes = readTags(tags, stored.garment);
  if (!changes) throw new HttpError(400, t('refusal.garment.notThisCategory'));
  const changed = Object.keys(changes);
  if (
    changed.length > 0 &&
    !(await updateGarmentProperties(
      db,
      address.id,
      stored.access.ownerId,
      changes,
    ))
  ) {
    throw garmentNotFound();
  }
  // A card left alone (Next posts its checked chips) is no event.
  if (changed.length > 0) {
    logOp(logger, actor, 'garment.tagged', {
      garmentId: address.id,
      fields: changed,
    });
  }
  return { ...stored, changed };
}

/**
 * Share (`shared`) or Stop sharing a garment's public link (#669,
 * setPublicShare): owner and MANAGE, as the ⋯ menu's Share always was, so
 * a link a grantee minted shows on the owner's page with Stop. Answers the
 * link's id after the write. Pages and the API (PUT and DELETE
 * /garments/{id}/share) alike: a Share of a shared garment keeps its id, a
 * Stop of an unshared one writes null again, so both are idempotent.
 */
export async function setGarmentPublicShare<Shared extends boolean>(
  { db, logger }: ActionDeps,
  actor: Actor,
  address: GarmentAddress,
  shared: Shared,
): Promise<AuthorizedWardrobe & { shareableId: ShareableIdAfter<Shared> }> {
  const wardrobe = await garmentWardrobe(db, actor, address, 'manage');
  const written = await setPublicShare(
    db,
    'garment',
    address.id,
    wardrobe.access.ownerId,
    shared,
  );
  if (!written) throw garmentNotFound();
  logOp(logger, actor, 'garment.share.set', {
    garmentId: address.id,
    shared,
  });
  return { ...wardrobe, ...written };
}

/** Archive and Restore's 409 when the garment's status does not take the event. */
const STATUS_REFUSED = {
  archive: 'refusal.status.archive',
  restore: 'refusal.status.restore',
} as const;

type StatusEvent = keyof typeof STATUS_REFUSED;

type MoveOutcome =
  | (StatusOutcome & { ok: false })
  /** `needId`: the agent need the garment settled by coming back. */
  | { ok: true; from: GarmentStatus; to: GarmentStatus; needId?: number };

/**
 * The status write of Archive and Restore, through setGarmentStatus (the
 * one status writer); Restore's is restoreInOwnerTransaction's, for one.
 */
async function moveGarmentStatus(
  db: Queryable,
  ownerId: number,
  garmentId: number,
  event: StatusEvent,
): Promise<MoveOutcome> {
  if (event === 'archive') {
    return setGarmentStatus(db, garmentId, ownerId, { event });
  }
  const restored = await restoreInOwnerTransaction(db, ownerId, [garmentId]);
  return restored.get(garmentId) ?? { ok: false, reason: 'not-found' };
}

/**
 * Restore, one garment or many, in one owner transaction: the owner lock
 * before the garments' as in purchaseIn. Restoring a garment marked
 * Returned undoes that too (decide's `kept`: no longer returned, its need
 * settled while it is open), one after another, so a second garment of a
 * need sees what the first settled. Nothing else sends a decision's
 * statements. Answers as setGarmentsStatus does.
 */
function restoreInOwnerTransaction(
  db: Queryable,
  ownerId: number,
  ids: readonly number[],
): Promise<Map<number, MoveOutcome>> {
  return ownerTransaction(db, ownerId, 'restoreGarment', async (tx) => {
    const outcomes = new Map<number, MoveOutcome>();
    const restored = await setGarmentsStatus(tx, ids, ownerId, {
      event: 'restore',
    });
    for (const [garmentId, outcome] of restored) {
      if (!outcome.ok || !outcome.returned) {
        outcomes.set(garmentId, outcome);
        continue;
      }
      const kept = await decide(tx, ownerId, { kind: 'kept', garmentId });
      // Read returned and owned under this lock: a refusal is a bug, and
      // rolls the restore back rather than leave it half undone.
      if (!kept.ok) {
        throw new Error(`Garment ${garmentId} not kept: ${kept.reason}`);
      }
      const needId = kept.settled ? (kept.groupId ?? undefined) : undefined;
      outcomes.set(garmentId, { ...outcome, needId });
    }
    return outcomes;
  });
}

export interface RestoredGarments {
  /** Moved from the archive back to the closet. */
  restored: number[];
  /** In the wardrobe but not archived: left as it was. */
  notArchived: number[];
  /** Named but not in the wardrobe, as ArchivedGarments' `unseen`. */
  unseen: number;
}

/**
 * Select mode's Restore (and the archive toast's Undo) over the wardrobe
 * `ownerId` (authorized by the caller: ownership, even for a MANAGE
 * grantee): the archived ones among `ids` come back, the rest stay. One
 * `garments.restored` line.
 */
export async function restoreGarments(
  { db, logger }: ActionDeps,
  actor: Actor,
  ownerId: number,
  ids: readonly number[],
  { all }: { all: boolean },
): Promise<RestoredGarments> {
  const outcomes =
    ids.length > 0
      ? await restoreInOwnerTransaction(db, ownerId, ids)
      : new Map<number, MoveOutcome>();
  const restored: number[] = [];
  const notArchived: number[] = [];
  const needIds: number[] = [];
  for (const [id, outcome] of outcomes) {
    if (!outcome.ok) {
      notArchived.push(id);
      continue;
    }
    restored.push(id);
    if (outcome.needId !== undefined) needIds.push(outcome.needId);
  }
  const unseen = new Set(ids).size - outcomes.size;
  logOp(logger, actor, 'garments.restored', {
    ownerId,
    restored: restored.length,
    notArchived: notArchived.length,
    unseen,
    all: all || undefined,
    needIds: needIds.length > 0 ? needIds : undefined,
  });
  return { restored, notArchived, unseen };
}

/** Archive and Restore's one line, whichever surface moved it. */
function logStatusMove(
  logger: Logger,
  actor: Actor,
  garmentId: number,
  { from, to, needId }: MoveOutcome & { ok: true },
): void {
  logOp(logger, actor, STATUS_CHANGED, { garmentId, from, to, needId });
}

/**
 * Archive or Restore (moveGarmentStatus):
 * owner only, even for a MANAGE grantee. Each names its move, so a page
 * that showed another status (another phone, a stale tab) gets a 409, never
 * the opposite move the old archive toggle made.
 */
export async function changeGarmentStatus(
  { db, logger }: ActionDeps,
  actor: Actor,
  address: GarmentAddress,
  event: StatusEvent,
): Promise<AuthorizedWardrobe & StatusMove> {
  const wardrobe = await garmentWardrobe(db, actor, address, 'own');
  const { ownerId } = wardrobe.access;
  const outcome = await moveGarmentStatus(db, ownerId, address.id, event);
  if (!outcome.ok) throw statusRefusal(address, event, outcome);
  logStatusMove(logger, actor, address.id, outcome);
  return { ...wardrobe, from: outcome.from, to: outcome.to };
}

interface StatusMove {
  from: GarmentStatus;
  to: GarmentStatus;
}

/** The statuses an owned garment is put in by hand ("Bought it" is the wishlist's). */
export const OWNED_STATUSES = ['closet', 'archived'] as const;
export type OwnedStatus = (typeof OWNED_STATUSES)[number];

/** The event that puts a garment in each. */
const EVENT_TO = { archived: 'archive', closet: 'restore' } as const;

/**
 * PUT /garments/{id}/status (#192b): the garment put in `to`, through the
 * same event as Archive or Restore, owner only. Set-state, so a garment
 * already there is answered as moved there (`from` = `to`, nothing
 * written): a client's retry after a lost answer is not a 409. Any other
 * status that does not take the event is Archive's or Restore's 409.
 */
export async function putGarmentStatus(
  { db, logger }: ActionDeps,
  actor: Actor,
  address: GarmentAddress,
  to: OwnedStatus,
): Promise<AuthorizedWardrobe & StatusMove> {
  const wardrobe = await garmentWardrobe(db, actor, address, 'own');
  const event = EVENT_TO[to];
  const { ownerId } = wardrobe.access;
  const outcome = await moveGarmentStatus(db, ownerId, address.id, event);
  if (outcome.ok) {
    logStatusMove(logger, actor, address.id, outcome);
    return { ...wardrobe, from: outcome.from, to: outcome.to };
  }
  if (outcome.reason === 'not-allowed' && outcome.status === to) {
    logOp(logger, actor, STATUS_CHANGED, {
      garmentId: address.id,
      from: to,
      to,
      changed: false,
    });
    return { ...wardrobe, from: to, to };
  }
  throw statusRefusal(address, event, outcome);
}

function statusRefusal(
  address: GarmentAddress,
  event: StatusEvent,
  outcome: StatusOutcome & { ok: false },
): HttpError {
  if (outcome.reason === 'not-found') return garmentNotFound();
  return new HttpError(409, t(STATUS_REFUSED[event]), {
    logDetail: `garment ${address.id} is ${outcome.status}`,
  });
}

/**
 * Deletes the owner's garment and its photo (removeGarment: the bytes after
 * the rows commit), with no read before it (#161); answers the status it
 * had. A suggestion (#333) is set aside through its decision, never
 * deleted: a 409.
 */
export async function deleteOwnGarment(
  deps: WardrobeDeps,
  actor: Actor,
  address: GarmentAddress,
): Promise<AuthorizedWardrobe & { status: GarmentStatus }> {
  const wardrobe = await garmentWardrobe(deps.db, actor, address, 'own');
  const deleted = await removeGarment(
    deps,
    address.id,
    wardrobe.access.ownerId,
  );
  if (!deleted.ok) {
    if (deleted.reason === 'not-found') throw garmentNotFound();
    throw new HttpError(409, t('wishlist.SUGGESTION_NOT_DELETED'), {
      logDetail: `garment ${address.id} is a suggestion, set aside, never deleted`,
    });
  }
  logOp(deps.logger, actor, 'garment.deleted', {
    garmentId: address.id,
    ownerId: wardrobe.access.ownerId,
    status: deleted.status,
  });
  return { ...wardrobe, status: deleted.status };
}

/**
 * `copies` more of a closet garment (its quantity; addCopies, under the
 * owner lock): owner and MANAGE. A garment not in the closet (a wishlist
 * item, an archived one) and one past QUANTITY_MAX are 409s.
 */
export async function addGarmentCopies(
  { db, logger }: ActionDeps,
  actor: Actor,
  address: GarmentAddress,
  copies: number,
): Promise<AuthorizedWardrobe & { from: number; to: number }> {
  const wardrobe = await garmentWardrobe(db, actor, address, 'manage');
  const outcome = await addCopies(
    db,
    wardrobe.access.ownerId,
    address.id,
    copies,
  );
  if (!outcome.ok) {
    const logDetail = `copies of garment ${address.id}: ${outcome.reason}`;
    if (outcome.reason === 'not-found') {
      throw new NotFound('garment', { logDetail });
    }
    throw new HttpError(
      409,
      outcome.reason === 'too-many'
        ? t('lookalikes.TOO_MANY', { max: QUANTITY_MAX })
        : t('lookalikes.NOT_IN_CLOSET'),
      { logDetail },
    );
  }
  logOp(logger, actor, 'garment.copies.added', {
    garmentId: address.id,
    from: outcome.from,
    to: outcome.to,
  });
  return { ...wardrobe, from: outcome.from, to: outcome.to };
}

/**
 * The garment's photo for a change to it (owner or MANAGE): a garment
 * without one is a 400 (the page offers no such change).
 */
async function photoToChange(
  db: Db,
  actor: Actor,
  address: GarmentAddress,
): Promise<AuthorizedWardrobe & { photo: GarmentPhoto }> {
  const { garment, ...wardrobe } = await requireGarment(
    db,
    actor,
    address,
    'manage',
  );
  if (!garment.photo) throw new HttpError(400, t('refusal.garment.noPhoto'));
  return { ...wardrobe, photo: garment.photo };
}

/**
 * The photo sheet's upload (replacePhoto: stored, queued for its cutout,
 * swapped in). The garment is checked before `parts` is read, so a refused
 * upload stores nothing: `parts` must be lazy (request.files()).
 */
export async function replaceGarmentPhoto(
  deps: WardrobeDeps,
  actor: Actor,
  address: GarmentAddress,
  parts: AsyncIterable<MultipartFile>,
): Promise<AuthorizedWardrobe & { cutoutStatus: SwappedCutout }> {
  const { garment, ...wardrobe } = await requireGarment(
    deps.db,
    actor,
    address,
    'manage',
  );
  const cutoutStatus = await replacePhoto(
    deps,
    garment.id,
    wardrobe.access.ownerId,
    parts,
  );
  logOp(deps.logger, actor, PHOTO_REPLACED, {
    garmentId: garment.id,
    ownerId: wardrobe.access.ownerId,
    from: 'upload',
  });
  return { ...wardrobe, cutoutStatus };
}

/**
 * A garment's photo replaced by the image at `photoUrl` (MCP's
 * update_garment, #1440): fetched through the link import's outbound path
 * as the actor's pending photo (fetchLinkPhoto), then claimed and swapped
 * in (replacePhotoWithPending), its cutout queued as any new photo's. The
 * caller has counted the fetch against its link-import budget. A refused
 * fetch is linkImportRefusal's 400 or 422, and a swap that fails discards
 * the fetched photo: either way the garment keeps the photo it had.
 */
export async function replaceGarmentPhotoFromLink(
  deps: WardrobeDeps & Pick<LinkImportDeps, 'fetcher'>,
  actor: Actor,
  address: GarmentAddress,
  photoUrl: string,
): Promise<AuthorizedWardrobe & { cutoutStatus: SwappedCutout }> {
  const { garment, ...wardrobe } = await requireGarment(
    deps.db,
    actor,
    address,
    'manage',
  );
  const { userId } = actor;
  const { ownerId } = wardrobe.access;
  const fileName = await fetchPhotoFromLink(
    deps,
    actor,
    photoUrl,
    `garment ${garment.id}`,
  );
  const discard = () =>
    discardUnclaimedPhoto(deps, fileName, { userId, ownerId });
  let cutoutStatus: SwappedCutout | undefined;
  try {
    cutoutStatus = await replacePhotoWithPending(
      deps,
      garment.id,
      ownerId,
      userId,
      fileName,
    );
  } catch (error) {
    await discard();
    throw error;
  }
  if (cutoutStatus === undefined) {
    // Evicted between the fetch and the swap (the same user's imports
    // meanwhile): nothing was written, and a retry fetches it again.
    await discard();
    throw new HttpError(409, t('refusal.garment.photoChanged'));
  }
  logOp(deps.logger, actor, PHOTO_REPLACED, {
    garmentId: garment.id,
    ownerId,
    from: 'link',
  });
  return { ...wardrobe, cutoutStatus };
}

/** The photo sheet's quarter turn (rotateGarmentPhoto; a photo changed meanwhile is its 409). */
export async function turnGarmentPhoto(
  deps: WardrobeDeps,
  actor: Actor,
  address: GarmentAddress,
  direction: RotateDirection,
): Promise<AuthorizedWardrobe & { cutoutStatus: SwappedCutout }> {
  const { photo, ...wardrobe } = await photoToChange(deps.db, actor, address);
  const cutoutStatus = await rotateGarmentPhoto(
    deps,
    address.id,
    wardrobe.access.ownerId,
    photo,
    direction,
  );
  return { ...wardrobe, cutoutStatus };
}

type CutoutRequeueDeps = Pick<WardrobeDeps, 'db' | 'cutouts' | 'logger'>;

/**
 * A garment photo's cutout queued again by `record`, waking the queue when
 * it took; a state that does not take it is left alone (its outcome says
 * why), so a second tap is harmless. With removal off nothing would run it,
 * so it is refused (the page offers neither button then).
 */
async function requeueCutout(
  deps: CutoutRequeueDeps,
  actor: Actor,
  address: GarmentAddress,
  op: Parameters<typeof logOp>[2],
  record: (fileName: string) => Promise<CutoutOutcome>,
): Promise<AuthorizedWardrobe & { outcome: CutoutOutcome }> {
  const { photo, ...wardrobe } = await photoToChange(deps.db, actor, address);
  const outcome: CutoutOutcome = deps.cutouts.enabled
    ? await record(photo.fileName)
    : { ok: false, reason: 'not-allowed' };
  if (outcome.ok) deps.cutouts.wake();
  logOp(deps.logger, actor, op, {
    garmentId: address.id,
    changed: outcome.ok,
    reason: outcome.ok ? undefined : outcome.reason,
  });
  return { ...wardrobe, outcome };
}

/** "Try again" on a failed cutout: the retry event. */
export function retryGarmentCutout(
  deps: CutoutRequeueDeps,
  actor: Actor,
  address: GarmentAddress,
): Promise<AuthorizedWardrobe & { outcome: CutoutOutcome }> {
  return requeueCutout(
    deps,
    actor,
    address,
    'garment.cutout.requeued',
    (fileName) => recordCutoutEvent(deps.db, fileName, { type: 'retry' }),
  );
}

/**
 * The photo sheet's "Remove the background again": the redo event, which
 * gives up the current cutout, a touch-up included (Photos.redoCutout).
 */
export function redoGarmentCutout(
  deps: CutoutRequeueDeps & Pick<WardrobeDeps, 'photos'>,
  actor: Actor,
  address: GarmentAddress,
): Promise<AuthorizedWardrobe & { outcome: CutoutOutcome }> {
  return requeueCutout(
    deps,
    actor,
    address,
    'garment.cutout.redone',
    (fileName) => deps.photos.redoCutout(fileName),
  );
}

/**
 * The mask editor's save: the edited cutout replaces the stored one. The
 * garment is checked before `upload` opens the body (request.file(), which
 * starts reading it); no file is a 400. `drawnOn` is the file name of the
 * photo the mask was drawn on: one that is no longer the garment's
 * (replaced or turned since) is a 409, so a mask never lands on another
 * photo. Pages cached before it existed send none. A photo whose row went
 * after this read (a delete, a photo replaced) is a 404.
 */
export async function saveEditedGarmentCutout(
  deps: Pick<WardrobeDeps, 'db' | 'photos' | 'logger'>,
  actor: Actor,
  address: GarmentAddress,
  upload: () => Promise<MultipartFile | undefined>,
  drawnOn: string | undefined,
): Promise<EditedCutout> {
  const { photo } = await photoToChange(deps.db, actor, address);
  if (drawnOn !== undefined && drawnOn !== photo.fileName) {
    throw new HttpError(409, t('refusal.garment.photoChanged'), {
      logDetail: `mask of garment ${address.id} refused: its photo is now ${photo.fileName}`,
    });
  }
  const part = await upload();
  if (!part) throw new HttpError(400, t('refusal.request.noFile'));
  const edited = await deps.photos.saveEditedCutout(part.file, photo.fileName);
  if (!edited) {
    throw new NotFound('garmentPhoto', {
      logDetail: `photo ${photo.fileName} of garment ${address.id} went while its mask was saved`,
    });
  }
  logOp(deps.logger, actor, 'garment.cutout.replaced', {
    garmentId: address.id,
    version: edited.version,
  });
  return edited;
}

/**
 * The garment the repair log writes to (#23): the owner's own record, like
 * wears, so a grantee is refused (403 through `?ownerId=`, where they can
 * see it; 404 without, where it is not in their wardrobe), and a wishlist
 * item is not owned yet (409). The read a refused entry's form needs.
 */
export async function garmentToMend(
  db: Db,
  actor: Actor,
  address: GarmentAddress,
): Promise<AuthorizedGarment> {
  const owned = await requireGarment(db, actor, address, 'own');
  if (owned.garment.status === 'wishlist') throw garmentNotOwnedYet();
  return owned;
}

/**
 * A wishlist item, seen but not owned yet, where an owner's record needs a
 * garment they have (a repair, a wear, a wash, away: wear-actions.ts): 409.
 */
export function garmentNotOwnedYet(): HttpError {
  return new HttpError(409, t('refusal.garment.notOwnedYet'));
}

/**
 * Logs `entry` on the owner's garment (addRepair, under the owner lock,
 * judges the garment again); the entry's id. A garment deleted or moved to
 * the wishlist since it was read is a 404. `once` answers the same entry
 * already logged instead of a second (addRepair's: update_garment, #1501).
 */
export async function logRepair(
  { db, logger }: ActionDeps,
  actor: Actor,
  address: GarmentAddress,
  entry: NewRepair,
  options: { once?: boolean } = {},
): Promise<number> {
  const { access } = await garmentWardrobe(db, actor, address, 'own');
  const logged = await addRepair(
    db,
    access.ownerId,
    address.id,
    entry,
    options,
  );
  if (logged === undefined) {
    throw new NotFound('garment', {
      logDetail: `garment ${address.id} gone or on the wishlist since it was read`,
    });
  }
  logOp(logger, actor, 'garment.repair.logged', {
    garmentId: address.id,
    repairId: logged.id,
    kind: entry.kind,
    day: entry.day,
    // A retry's: the entry was already there, nothing written.
    ...(!logged.added && { reused: true }),
  });
  return logged.id;
}

/** Removes entry `repairId` from the owner's garment's log; another garment's entry is a 404. */
export async function removeRepair(
  { db, logger }: ActionDeps,
  actor: Actor,
  address: GarmentAddress,
  repairId: number,
): Promise<void> {
  const { access } = await garmentToMend(db, actor, address);
  if (!(await deleteRepair(db, access.ownerId, address.id, repairId))) {
    throw new NotFound('repair');
  }
  logOp(logger, actor, 'garment.repair.removed', {
    garmentId: address.id,
    repairId,
  });
}

/** What the duplicate's page asked: the garment to keep, and whose photo when both have one. */
export interface MergeRequest {
  into: number;
  photo: PhotoChoice;
}

/**
 * A merge the owner confirms from an agent's housekeeping proposal
 * (#1384, mergeProposedPair): its id, named on the `garment.merged` line,
 * and its gate, which records the pair's decision in the merge's
 * transaction.
 */
export interface ProposedMerge {
  proposalId: number;
  gate: MergeGate;
}

const MERGE_REFUSED = {
  wishlist: 'merge.REFUSED_WISHLIST',
  category: 'merge.REFUSED_CATEGORY',
  'notes-too-long': 'merge.REFUSED_NOTES',
} as const satisfies Record<MergeRefusal, string>;

/** Why the merge rule refuses a merge, in the owner's words (also a housekeeping proposal's refusal, #1384). */
export function mergeRefusedWords(reason: MergeRefusal): Translated {
  return t(MERGE_REFUSED[reason]);
}

/**
 * The 409 of a merge the rule refuses (mergeRefusal), the same before the
 * tap (the confirm step) and after it.
 */
export function mergeRefused(
  address: GarmentAddress,
  into: number,
  reason: MergeRefusal,
): HttpError {
  return new HttpError(409, mergeRefusedWords(reason), {
    logDetail: `merge of garment ${address.id} into ${into}: ${reason}`,
  });
}

/**
 * The duplicate the picker starts from: the owner's own (`'own'`), and owned
 * (a wishlist item is bought or removed, never merged: 409).
 */
export async function mergeSource(
  db: Db,
  actor: Actor,
  address: GarmentAddress,
): Promise<AuthorizedGarment> {
  const owned = await requireGarment(db, actor, address, 'own');
  if (owned.garment.status === 'wishlist') {
    throw new HttpError(409, t(MERGE_REFUSED.wishlist), {
      logDetail: `merge of garment ${address.id}: it is on the wishlist`,
    });
  }
  return owned;
}

/**
 * The garment the merge keeps, judged before the tap for the confirm step
 * (#1439): the owner's own (`'own'`, so a grantee is refused before any
 * garment is read), `into` in the same wardrobe (else the 404 of an unknown
 * id, whoever's it is), never the duplicate itself (400), and what
 * mergeRefusal refuses (409). The post judges all of it again under the
 * lock.
 */
export async function mergePair(
  db: Db,
  actor: Actor,
  address: GarmentAddress,
  into: number,
): Promise<AuthorizedGarment & { keep: GarmentDetail }> {
  const owned = await mergeSource(db, actor, address);
  if (into === address.id) throw mergeIntoItself(address);
  const keep = await garmentIn(db, owned.access, into);
  const refusal = mergeRefusal(keep, owned.garment, TEXT_MAX);
  if (refusal) throw mergeRefused(address, into, refusal);
  return { ...owned, keep };
}

function mergeIntoItself(address: GarmentAddress): HttpError {
  return new HttpError(400, t('merge.REFUSED_ITSELF'), {
    logDetail: `garment ${address.id} merged into itself`,
  });
}

/**
 * Merges the owner's garment at `address` (the duplicate) into `into` in
 * the same wardrobe (mergeGarmentRows, one transaction under the owner
 * lock): every reference moves to the kept garment, the kept one keeps its
 * own fields and takes the duplicate's where it has none, and the
 * duplicate is deleted. Owner only (a grantee's 403 or 404 comes before
 * anything else is judged); the photos whose rows went are unlinked after
 * commit, as a delete's are. A replay of an outbox write queued for the
 * duplicate finds it gone: the 404 of a deleted garment. From a
 * housekeeping proposal (`proposed`), its gate may hold the merge
 * (`merged: false`, nothing written but what the gate wrote).
 */
export async function mergeGarments(
  deps: WardrobeDeps,
  actor: Actor,
  address: GarmentAddress,
  request: MergeRequest,
  proposed?: ProposedMerge,
): Promise<AuthorizedWardrobe & { merged: boolean }> {
  const wardrobe = await garmentWardrobe(deps.db, actor, address, 'own');
  const { into } = request;
  if (into === address.id) throw mergeIntoItself(address);
  const ownerId = wardrobe.access.ownerId;
  const merged = await mergeGarmentRows(
    deps.db,
    ownerId,
    into,
    address.id,
    request.photo,
    proposed?.gate,
  );
  if (!merged.ok) {
    if (merged.reason === 'held') return { ...wardrobe, merged: false };
    if (merged.reason === 'not-found') {
      throw new NotFound('garment', {
        logDetail: `merge of garment ${address.id} into ${into}: either is not in wardrobe ${ownerId}`,
      });
    }
    throw mergeRefused(address, into, merged.reason);
  }
  // Only after commit: an unlink cannot be rolled back.
  for (const photo of merged.unlink) await deps.photos.deleteVariants(photo);
  logOp(deps.logger, actor, 'garment.merged', {
    garmentId: into,
    mergedId: address.id,
    ownerId,
    photo: merged.photo,
    photosDeleted: merged.unlink.length,
    ...merged.moved,
    ...(proposed && { proposalId: proposed.proposalId }),
  });
  return { ...wardrobe, merged: true };
}
