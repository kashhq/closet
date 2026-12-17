import { eq, inArray, type SQL, sql } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import type { Queryable } from '../../db/client';
import { file, garment, inspiration, selfie } from '../../db/schema';
import type { StoredPhoto } from './image-variant';

/**
 * What points at a photo's `file` row: a garment's photo, an outfit
 * selfie (#19) and a saved look's (#22). The one list. Reconciliation deletes a row (and its bytes)
 * that nothing here references once it is a day old
 * (src/maintenance/reconcile.ts), so a new table with a photo column must
 * be added here, or every one of its photos is deleted the night after it
 * was stored.
 */
export function photoIsReferenced(fileId: AnyPgColumn): SQL<boolean> {
  // Uncorrelated on purpose: in a single-table select drizzle writes the
  // columns of a SQL field without their table, so a correlated
  // `garment.photo_id = file.id` would compare garment.photo_id with
  // garment.id. The nulls are left out, or `not in` would be null.
  return sql<boolean>`(${fileId} in (select ${garment.photoId} from ${garment} where ${garment.photoId} is not null union all select ${selfie.photoId} from ${selfie} union all select ${inspiration.photoId} from ${inspiration} where ${inspiration.photoId} is not null))`;
}

/**
 * The stored name as anything that serves photos by name alone serves it
 * (the public /file/** routes, the MCP photo tool): its StoredPhoto, whose
 * variant key names the nobg and thumb its row points at (none for a name
 * without a row: a link import's pending photo), or undefined when only its
 * owner may see it: an outfit selfie, served by the session-checked GET
 * /selfies/* (src/web/selfies), or a saved look's photo, by GET
 * /inspiration/photo/* (src/web/inspiration). A new kind of private photo
 * joins the refusal here. One statement per image request.
 */
export async function publicPhoto(
  q: Queryable,
  fileName: string,
): Promise<StoredPhoto | undefined> {
  return (await publicPhotos(q, [fileName])).get(fileName);
}

/**
 * publicPhoto for several names in one statement (an outfit's garments):
 * the public ones by name, a private one left out of the map.
 */
export async function publicPhotos(
  q: Queryable,
  fileNames: readonly string[],
): Promise<Map<string, StoredPhoto>> {
  const rows =
    fileNames.length === 0
      ? []
      : await q
          .select({
            fileName: file.fileName,
            variantKey: file.variantKey,
            selfieId: selfie.id,
            inspirationId: inspiration.id,
          })
          .from(file)
          .leftJoin(selfie, eq(selfie.photoId, file.id))
          .leftJoin(inspiration, eq(inspiration.photoId, file.id))
          .where(inArray(file.fileName, [...fileNames]));
  const privateNames = new Set(
    rows
      .filter((row) => row.selfieId != null || row.inspirationId != null)
      .map((row) => row.fileName),
  );
  const keys = new Map(rows.map((row) => [row.fileName, row.variantKey]));
  return new Map(
    fileNames
      .filter((fileName) => !privateNames.has(fileName))
      .map((fileName) => [
        fileName,
        { fileName, variantKey: keys.get(fileName) ?? null },
      ]),
  );
}
