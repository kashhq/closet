import { brandKey } from '../../wardrobe/brands';
import type { LiveProfile, ProfileLine } from '../../wardrobe/profile-lines';
import { t, type Translated } from '../i18n';
import { budgetLabel, styleLabel, warmthTendencyLabel } from '../style/labels';
import { categoryLabel, priceLabel } from '../wardrobe/garment';
import { valueLabel } from '../wardrobe/labels';

/**
 * A profile proposal's line in the app's words (#1492), one source for the
 * proposal's page and the refusals that name a line: "Avoid Leather",
 * "Budget: Mid", "Most for Tops: $80.00", "Levi's: size 32". Never logged
 * (a brand is the owner's words).
 */
export function lineLabel(line: ProfileLine): string {
  switch (line.field) {
    case 'styles':
      return t(
        line.op === 'add'
          ? 'housekeeping.line.STYLE_ADD'
          : 'housekeeping.line.STYLE_REMOVE',
        { style: styleLabel(line.value) },
      );
    case 'palette':
      return t(
        line.op === 'add'
          ? 'housekeeping.line.COLOUR_ADD'
          : 'housekeeping.line.COLOUR_REMOVE',
        { colour: valueLabel('color', line.value) },
      );
    case 'avoidedMaterials':
      return t(
        line.op === 'add'
          ? 'housekeeping.line.AVOID_ADD'
          : 'housekeeping.line.AVOID_REMOVE',
        { material: valueLabel('materials', line.value) },
      );
    case 'budget':
      return line.value === null
        ? t('housekeeping.line.BUDGET_CLEAR')
        : t('housekeeping.line.BUDGET', { band: budgetLabel(line.value) });
    case 'warmthTendency':
      return line.value === null
        ? t('housekeeping.line.WARMTH_CLEAR')
        : t('housekeeping.line.WARMTH', {
            tendency: warmthTendencyLabel(line.value),
          });
    case 'notes':
      return line.value === null
        ? t('housekeeping.line.NOTES_CLEAR')
        : t('housekeeping.line.NOTES');
    case 'categoryBudget':
      return line.ceiling === null
        ? t('housekeeping.line.CEILING_CLEAR', {
            category: categoryLabel(line.category),
          })
        : t('housekeeping.line.CEILING', {
            category: categoryLabel(line.category),
            price: priceLabel(line.ceiling),
          });
    case 'brandSize':
      return t('housekeeping.line.BRAND', {
        brand: line.brand,
        size: sizeWords(line),
      });
  }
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

/**
 * What the line would replace, as it is now ("Now: Premium", "Now:
 * none"), for a line that sets a value; undefined for a set's line, whose
 * add or remove says it all, and for the notes, shown whole beside it.
 */
export function nowLabel(
  line: ProfileLine,
  live: LiveProfile,
): Translated | undefined {
  const { profile } = live;
  switch (line.field) {
    case 'styles':
    case 'palette':
    case 'avoidedMaterials':
    case 'notes':
      return undefined;
    case 'budget':
      return now(profile.budget && budgetLabel(profile.budget));
    case 'warmthTendency':
      return now(
        profile.warmthTendency && warmthTendencyLabel(profile.warmthTendency),
      );
    case 'categoryBudget': {
      const ceiling = profile.categoryBudgets?.[line.category];
      return now(ceiling && priceLabel(ceiling));
    }
    case 'brandSize': {
      const row = live.brands.get(brandKey(line.brand));
      return now(row && sizeWords(row));
    }
  }
}

function now(value: string | null | undefined): Translated {
  return value
    ? t('housekeeping.line.NOW', { value })
    : t('housekeeping.line.NOW_NONE');
}
