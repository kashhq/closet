import { Value } from '@sinclair/typebox/value';
import { HttpError } from '../errors';
import { lfLineBreaks } from '../form-body';
import { t } from '../i18n';
import { changedFields, PROPERTY_OF } from './garment-changes';
import {
  type FormAudience,
  formPost,
  formValues,
  GarmentBody,
  type GarmentFields,
  type GarmentForm,
  type GarmentFormValues,
  readGarmentForm,
  storedFormValues,
} from './garment-input';
import { withPrivateFields } from './private-fields';
import type { GarmentDetail } from './queries';

/**
 * The edit form's save as what the person changed, not every field it posts:
 * the form carries the values it was opened with (GarmentBody.opened), so
 * what an agent, a MANAGE grantee or another phone wrote meanwhile stays.
 * Both sides go through readGarmentForm, and their difference is the edit.
 * The opened values come back from the client and grant nothing: whoever
 * posts them may write every one of these fields anyway.
 */

/** What an edit form was opened with: its values, and as they would be stored. */
export interface OpenedForm {
  values: GarmentFormValues;
  fields: GarmentFields;
}

/** An edit form's post: what it says now, over what it was opened with. */
export interface FormEdit {
  opened: GarmentFields;
  posted: GarmentFields;
}

/** An edit form's hidden `opened` field: its own post, were it saved untouched. */
export function openedText(stored: GarmentFormValues): string {
  return JSON.stringify(formPost(stored));
}

/**
 * The edit form's post, and what it was opened with: undefined for a form
 * the installed app cached before the field existed, whose save writes every
 * field it posts. So does one whose base cannot be read: a stored value past
 * today's rules must stay editable, and the base is no permission to refuse.
 */
export function readFormEdit(
  body: GarmentBody,
  audience: FormAudience,
): { form: GarmentForm; opened?: OpenedForm } {
  const opened = readOpened(body.opened, audience);
  if (!opened) return { form: readGarmentForm(body, audience) };
  // A wishlist item's form has no acquired date: absent is untouched.
  const dateAquired = body.dateAquired ?? opened.values.dateAquired;
  return { form: readGarmentForm({ ...body, dateAquired }, audience), opened };
}

function readOpened(
  text: string | undefined,
  audience: FormAudience,
): OpenedForm | undefined {
  const body = text === undefined ? undefined : parsed(text);
  if (!Value.Check(GarmentBody, body)) return undefined;
  const form = readGarmentForm(body, audience);
  return form.ok
    ? { values: formValues(body), fields: form.fields }
    : undefined;
}

/** The fields shown in a textarea; a browser's other inputs hold no line break. */
const MULTI_LINE = new Set(['notes', 'washingDetails']);

/** The JSON with its text's line breaks as a browser posts them back untouched. */
function parsed(text: string): unknown {
  try {
    return JSON.parse(text, (key, value: unknown) => {
      if (typeof value !== 'string') return value;
      return MULTI_LINE.has(key)
        ? lfLineBreaks(value)
        : value.replaceAll(/[\r\n]/g, '');
    });
  } catch {
    return undefined;
  }
}

type FieldKey = keyof GarmentFields;

const PROPERTIES: readonly FieldKey[] = Object.values(PROPERTY_OF);
const LISTING = ['listedPrice', 'regularPrice', 'currency'] as const;
const PAID = ['pricePaid', 'paidCurrency'] as const;
const CONDITION = ['condition', 'conditionNote'] as const;
const LOOKING = ['lookingFor', 'lookingForBudget'] as const;

/** The fields another field's rule is judged against; each a plain column. */
export type StandsOn = Partial<
  Pick<
    GarmentFields,
    'category' | (typeof LISTING)[number] | (typeof CONDITION)[number]
  >
>;

/**
 * What the save writes, `fields`, and the opened values it `standsOn`: while
 * the row still has those, the fields keep readGarmentForm's rules beside
 * what is stored, and one guarded update is the save; else mergeFormEdit.
 * A new category writes the properties whole, so none set meanwhile stays on
 * a role without it; a price paid and its currency are one amount, and a
 * budget is nothing without its "Looking for".
 */
export function formWrite({ opened, posted }: FormEdit): {
  fields: Partial<GarmentFields>;
  standsOn: StandsOn;
} {
  const fields = changedFields(opened, posted);
  const touches = (keys: readonly FieldKey[]) =>
    keys.some((key) => key in fields);
  if ('category' in fields) Object.assign(fields, picked(posted, PROPERTIES));
  for (const pair of [PAID, LOOKING]) {
    if (touches(pair)) Object.assign(fields, picked(posted, pair));
  }
  return {
    fields,
    standsOn: {
      ...(!('category' in fields) &&
        touches(PROPERTIES) && { category: opened.category }),
      ...(touches(LISTING) && picked(opened, LISTING)),
      ...(touches(CONDITION) && picked(opened, CONDITION)),
    },
  };
}

/**
 * The edit over the garment as it is `stored` now, when what it stands on
 * changed since the form was opened: the person's fields laid over the row
 * and read as the form's own post, so a property the category now stored
 * does not have is dropped. Answers only what differs from the row. Where
 * the two cannot both stand, the form's save wins: a listing in another
 * currency, or a regular price below the listed one, is written as posted,
 * and so are a problem and its note where the garment was set good.
 */
export function mergeFormEdit(
  stored: GarmentDetail,
  edit: FormEdit,
  audience: FormAudience,
): Partial<GarmentFields> {
  const { posted } = edit;
  const { fields, standsOn } = formWrite(edit);
  const row = withPrivateFields(stored);
  const over = (more: Partial<GarmentFields>) =>
    readGarmentForm(
      formPost(storedFormValues({ ...row, ...fields, ...more }, audience)),
      audience,
    );
  const listing = 'currency' in standsOn ? picked(posted, LISTING) : {};
  const condition =
    'condition' in standsOn && posted.conditionNote && row.condition === 'good'
      ? picked(posted, CONDITION)
      : {};
  let read = over({
    ...condition,
    ...(row.currency !== posted.currency && listing),
  });
  if (!read.ok && read.errors.regularPrice) {
    read = over({ ...condition, ...listing });
  }
  if (!read.ok) {
    throw new HttpError(409, t('agent.STALE'), {
      logDetail: `the merged edit breaks ${Object.keys(read.errors).join(', ')}`,
    });
  }
  return changedFields(row, read.fields);
}

/** The named fields `from` has; one its form left out stays out. */
function picked<Key extends FieldKey>(
  from: GarmentFields,
  keys: readonly Key[],
): Partial<Pick<GarmentFields, Key>> {
  return Object.fromEntries(
    keys.filter((key) => key in from).map((key) => [key, from[key]]),
  ) as Partial<Pick<GarmentFields, Key>>;
}
