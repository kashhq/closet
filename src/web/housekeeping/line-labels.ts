import { brandKey } from '../../wardrobe/brands';
import type {
  LineOf,
  LiveProfile,
  ProfileLine,
  ProfileLineField,
} from '../../wardrobe/profile-lines';
import { t, type Translated } from '../i18n';
import { budgetLabel, styleLabel, warmthTendencyLabel } from '../style/labels';
import { categoryLabel, priceLabel } from '../wardrobe/garment';
import { valueLabel } from '../wardrobe/labels';

/** One field's lines in the app's words: the line itself, and what it would replace. */
interface LineLabels<F extends ProfileLineField> {
  label(line: LineOf<F>): string;
  /**
   * What the line would replace, as it is now ("Now: Premium", "Now:
   * none"), for a line that sets a value; undefined for a set's line,
   * whose add or remove says it all, and for the notes, shown whole
   * beside it.
   */
  now(line: LineOf<F>, live: LiveProfile): Translated | undefined;
}

const noNow = () => undefined;

/** Keyed as profile-lines.ts's LINE_FIELDS: a new field is a type error until it has its words. */
const LINE_LABELS: { [F in ProfileLineField]: LineLabels<F> } = {
  styles: {
    label: (line) =>
      t(
        line.op === 'add'
          ? 'housekeeping.line.STYLE_ADD'
          : 'housekeeping.line.STYLE_REMOVE',
        { style: styleLabel(line.value) },
      ),
    now: noNow,
  },
  palette: {
    label: (line) =>
      t(
        line.op === 'add'
          ? 'housekeeping.line.COLOUR_ADD'
          : 'housekeeping.line.COLOUR_REMOVE',
        { colour: valueLabel('color', line.value) },
      ),
    now: noNow,
  },
  avoidedMaterials: {
    label: (line) =>
      t(
        line.op === 'add'
          ? 'housekeeping.line.AVOID_ADD'
          : 'housekeeping.line.AVOID_REMOVE',
        { material: valueLabel('materials', line.value) },
      ),
    now: noNow,
  },
  budget: {
    label: ({ value }) =>
      value === null
        ? t('housekeeping.line.BUDGET_CLEAR')
        : t('housekeeping.line.BUDGET', { band: budgetLabel(value) }),
    now: (_line, { profile }) =>
      now(profile.budget && budgetLabel(profile.budget)),
  },
  warmthTendency: {
    label: ({ value }) =>
      value === null
        ? t('housekeeping.line.WARMTH_CLEAR')
        : t('housekeeping.line.WARMTH', {
            tendency: warmthTendencyLabel(value),
          }),
    now: (_line, { profile }) =>
      now(
        profile.warmthTendency && warmthTendencyLabel(profile.warmthTendency),
      ),
  },
  notes: {
    label: ({ value }) =>
      value === null
        ? t('housekeeping.line.NOTES_CLEAR')
        : t('housekeeping.line.NOTES'),
    now: noNow,
  },
  categoryBudget: {
    label: ({ category, ceiling }) =>
      ceiling === null
        ? t('housekeeping.line.CEILING_CLEAR', {
            category: categoryLabel(category),
          })
        : t('housekeeping.line.CEILING', {
            category: categoryLabel(category),
            price: priceLabel(ceiling),
          }),
    now: ({ category }, { profile }) => {
      const ceiling = profile.categoryBudgets?.[category];
      return now(ceiling && priceLabel(ceiling));
    },
  },
  brandSize: {
    label: (line) =>
      t('housekeeping.line.BRAND', {
        brand: line.brand,
        size: sizeWords(line),
      }),
    now: (line, { brands }) => {
      const row = brands.get(brandKey(line.brand));
      return now(row && sizeWords(row));
    },
  },
};

/** The field's words, typed by the field (profile-lines.ts's rulesOf). */
function labelsOf<F extends ProfileLineField>(field: F): LineLabels<F> {
  return LINE_LABELS[field];
}

/**
 * A profile proposal's line in the app's words (#1492), one source for the
 * proposal's page and the refusals that name a line: "Avoid Leather",
 * "Budget: Mid", "Most for Tops: $80.00", "Levi's: size 32". Never logged
 * (a brand is the owner's words).
 */
export function lineLabel(line: ProfileLine): string {
  return labelsOf(line.field).label(line);
}

/** What the line would replace, as it is now (LineLabels.now). */
export function nowLabel(
  line: ProfileLine,
  live: LiveProfile,
): Translated | undefined {
  return labelsOf(line.field).now(line, live);
}

/** A brand line's size and note: "size 32", "runs small", "size 32, runs small". */
function sizeWords(row: { size: string | null; note: string | null }): string {
  if (row.size !== null && row.note !== null) {
    return t('housekeeping.line.SIZE_AND_NOTE', {
      size: row.size,
      note: row.note,
    });
  }
  return row.size !== null
    ? t('housekeeping.line.SIZE', { size: row.size })
    : (row.note ?? '');
}

function now(value: string | null | undefined): Translated {
  return value
    ? t('housekeeping.line.NOW', { value })
    : t('housekeeping.line.NOW_NONE');
}
