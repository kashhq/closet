import type { AwayReason } from '../../../wardrobe/availability';
import * as z from 'zod';
import type { FieldErrors } from '../../auth/validation';
import { HttpError } from '../../errors';
import { joinCopy, t, type Translated } from '../../i18n';
import { OCCASIONS } from '../../../wardrobe/occasions';
import { ROW_ID_MAX } from '../../schemas';
import {
  GRID_CURSOR_PATTERN,
  type GridCursor,
  readGridCursor,
} from '../../wardrobe/grid-cursor';

/**
 * Input pieces the tools share. Ids are Postgres serials (32-bit), as the
 * routes' RowId (src/web/schemas.ts); a larger number is refused by the
 * schema, not failed in the query.
 */

/**
 * A form's reader refused (readGarmentForm, readTripForm), as a tool's 400:
 * each field with the messages the form would show under it. Used by every
 * tool that judges input with a page's form reader.
 */
export function refusedForm<Field extends string>(
  errors: FieldErrors<Field>,
): HttpError {
  const messages = Object.entries<Translated[] | undefined>(errors).map(
    ([field, fieldErrors]) =>
      t('refusal.form.fieldErrors', {
        field,
        errors: joinCopy(fieldErrors ?? [], ' '),
      }),
  );
  return new HttpError(400, joinCopy(messages, '; '));
}

/** An id; `missing`, the message when it is left out (a required input whose fix needs saying). */
export const rowId = (missing?: string) =>
  z
    .number(
      missing === undefined
        ? undefined
        : {
            error: (issue) => (issue.input === undefined ? missing : undefined),
          },
    )
    .int()
    .min(1)
    .max(ROW_ID_MAX);

export const ownerIdInput = rowId()
  .optional()
  .describe(
    "A wardrobe shared with you: its owner's id, from list_shared_wardrobes. Omit for your own.",
  );

/**
 * A garment list's page cursor (search_garments, get_capsule): the previous
 * answer's `next`, a string (GridCursor's text), or a bare id as answers
 * before #784 gave it, which is the same cursor (rank 0).
 */
export const pageCursorInput = z
  .union([rowId(), z.string().regex(GRID_CURSOR_PATTERN)])
  .optional()
  .describe(
    "The previous page's `next`, passed back as it came (a bare garment id also reads).",
  );

/** The cursor pageCursorInput names; a rank no page answers is a 400. */
export function readPageCursor(
  before: number | string | undefined,
): GridCursor | undefined {
  if (before === undefined) return undefined;
  return typeof before === 'number'
    ? { rank: 0, id: before }
    : readGridCursor(before);
}

/**
 * A link the server fetches (add_garment_from_link's and suggest_garment's
 * `url` and `photoUrl`, update_garment's `photoUrl`, save_inspiration's
 * `url`), and add_garment_from_link's and suggest_garment's `sourceUrl`
 * override: one absolute http(s) URL, trimmed (a blank or padded value must
 * not become a stored link or a duplicate-check key); the outbound fetcher
 * refuses the rest.
 */
export const fetchedLinkInput = () =>
  z
    .url({ protocol: /^https?$/ })
    .trim()
    .max(2048);

/** A calendar day, 'YYYY-MM-DD' (a real date, like the routes' IsoDateSchema). */
export const isoDate = () => z.iso.date();

/**
 * A price as the tools take it, in its field's currency: numeric(10, 2)
 * holds 8 digits before the point. Posted to the form's readPrice as
 * `toFixed(2)`.
 */
export const priceInput = () => z.number().nonnegative().max(99_999_999);

/**
 * At most two decimals, exact up to the float error of the number sent
 * (0.1 + 0.2 is 0.30; 19.999 is not): a stored price or rating is refused
 * rather than rounded by `toFixed(2)`.
 */
function twoDecimals(value: number): boolean {
  const hundredths = value * 100;
  return (
    Math.abs(hundredths - Math.round(hundredths)) <=
    hundredths * 4 * Number.EPSILON
  );
}

/** priceInput in whole cents (twoDecimals): every garment price the tools write. */
export const centsPriceInput = () =>
  priceInput().refine(twoDecimals, {
    message: 'At most two decimals (whole cents)',
  });

/** A rating out of 5, at most two decimals: numeric(3, 2). */
export const ratingInput = () =>
  z
    .number()
    .min(0)
    .max(5)
    .refine(twoDecimals, { message: 'At most two decimals' });

/** A calendar entry's occasion (src/wardrobe/occasions.ts); all day when omitted. */
export const occasionInput = z
  .enum(OCCASIONS)
  .optional()
  .describe(
    `The part of the day it is for: ${OCCASIONS.join(', ')}. Omit for all-day.`,
  );

/**
 * A garment's `away` in a tool's answer, only while it is away, so no other
 * garment's answer grows. Give it only what a read loaded: the mark is the
 * owner's record.
 */
export function awayOut({ away }: { away?: AwayReason | null }) {
  return away ? { away } : {};
}
