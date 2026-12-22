import { brandKey } from './brands';
import { GARMENT_COLORS, type GarmentColor, storedSet } from './properties';
import {
  AVOIDABLE_MATERIALS,
  type AvoidableMaterial,
  type BudgetBand,
  type BudgetedCategory,
  type CategoryBudgets,
  type Style,
  storedCeilings,
  type StyleProfileFields,
  STYLES,
  type WarmthTendency,
} from './style';

/**
 * A profile proposal's lines (#1492; src/web/housekeeping/AGENTS.md): the
 * changes to the style profile, its constraints (#1385) and the brand sizes
 * the agent proposes, one tickable line each, stored as
 * housekeeping_proposal_line (its checks list these sets). Pure: what a
 * line's re-propose key is, whether it changes anything, and the profile
 * the ticked lines make of the live one.
 *
 * - A set line adds or removes one value (styles, palette, avoided
 *   materials): a delta, so it merges with whatever the owner saved since.
 * - A scalar line sets the budget band, the warmth tendency or the notes,
 *   null clearing it; a category line sets or removes one ceiling; a brand
 *   line sets one brand's size and note, added when the owner has no row.
 */

export const PROFILE_LINE_FIELDS = [
  'styles',
  'palette',
  'avoidedMaterials',
  'budget',
  'warmthTendency',
  'notes',
  'categoryBudget',
  'brandSize',
] as const;
export type ProfileLineField = (typeof PROFILE_LINE_FIELDS)[number];

/** The set fields: their lines carry an `op` and key on the value. */
export const SET_LINE_FIELDS = [
  'styles',
  'palette',
  'avoidedMaterials',
] as const satisfies readonly ProfileLineField[];
/** The scalar fields: their lines carry a `value` (null clears) and no key. */
export const SCALAR_LINE_FIELDS = [
  'budget',
  'warmthTendency',
  'notes',
] as const satisfies readonly ProfileLineField[];

export const LINE_OPS = ['add', 'remove'] as const;
export type LineOp = (typeof LINE_OPS)[number];

/**
 * What a confirm made of each line: written (`done`), left by the owner
 * (`unticked`), or ticked but so already (`already_set`: the owner set it
 * meanwhile). Only an unticked line, or one of a dismissed proposal,
 * blocks its key from being proposed again.
 */
export const LINE_DECISIONS = ['done', 'unticked', 'already_set'] as const;
export type LineDecision = (typeof LINE_DECISIONS)[number];

/** The most lines one profile proposal holds (housekeeping_proposal_line_position_check). */
export const PROFILE_PROPOSAL_MAX = 12;

export type ProfileLine =
  | { field: 'styles'; op: LineOp; value: Style }
  | { field: 'palette'; op: LineOp; value: GarmentColor }
  | { field: 'avoidedMaterials'; op: LineOp; value: AvoidableMaterial }
  | { field: 'budget'; value: BudgetBand | null }
  | { field: 'warmthTendency'; value: WarmthTendency | null }
  | { field: 'notes'; value: string | null }
  | {
      field: 'categoryBudget';
      category: BudgetedCategory;
      /** A price as the profile stores it ('80.00'); null removes the ceiling. */
      ceiling: string | null;
    }
  | {
      field: 'brandSize';
      /** The spelling shown (brandSpelling), keyed by its brandKey. */
      brand: string;
      size: string | null;
      note: string | null;
    };

/** A brand's row as a brand line is judged against it. */
export interface LiveBrandSize {
  id: number;
  brand: string;
  size: string | null;
  note: string | null;
}

/** What a line is judged against: the profile as stored (none: EMPTY) and the brand rows by brandKey. */
export interface LiveProfile {
  profile: StyleProfileFields;
  brands: ReadonlyMap<string, LiveBrandSize>;
}

/**
 * The line's key beside its field, for the re-propose block and the
 * pending check: a set line's value, a category line's category, a brand
 * line's brandKey; none for a scalar (the field is the key).
 */
export function lineSubject(line: ProfileLine): string | null {
  switch (line.field) {
    case 'styles':
    case 'palette':
    case 'avoidedMaterials':
      return line.value;
    case 'categoryBudget':
      return line.category;
    case 'brandSize':
      return brandKey(line.brand);
    case 'budget':
    case 'warmthTendency':
    case 'notes':
      return null;
  }
}

/** Two lines with one key ask one thing twice. */
export function lineKey(line: ProfileLine): string {
  return `${line.field}:${lineSubject(line) ?? ''}`;
}

/** Whether `line` would change anything of `live`: a line that would not is dropped at propose, `already_set` at confirm. */
export function lineChanges(line: ProfileLine, live: LiveProfile): boolean {
  const { profile } = live;
  switch (line.field) {
    case 'styles':
    case 'palette':
    case 'avoidedMaterials': {
      const held = (profile[line.field] as readonly string[] | null) ?? [];
      return held.includes(line.value) !== (line.op === 'add');
    }
    case 'budget':
    case 'warmthTendency':
    case 'notes':
      return profile[line.field] !== line.value;
    case 'categoryBudget':
      return (
        (profile.categoryBudgets?.[line.category] ?? null) !== line.ceiling
      );
    case 'brandSize': {
      const row = live.brands.get(brandKey(line.brand));
      return !row || row.size !== line.size || row.note !== line.note;
    }
  }
}

/**
 * The profile fields the ticked `lines` change, each in three states:
 * absent (untouched, so the save keeps the live value), a value (set), or
 * null (cleared). Sets are the live set with each delta applied, in the
 * set's own order; ceilings the live map with each line's category set or
 * removed. Brand lines are not the profile's: the confirm writes them.
 */
export function profileChange(
  profile: StyleProfileFields,
  lines: readonly ProfileLine[],
): Partial<StyleProfileFields> {
  const change: Partial<StyleProfileFields> = {};
  const sets = {
    styles: [...(profile.styles ?? [])] as string[],
    palette: [...(profile.palette ?? [])] as string[],
    avoidedMaterials: [...(profile.avoidedMaterials ?? [])] as string[],
  };
  const ceilings: CategoryBudgets = { ...profile.categoryBudgets };
  let ceilingsTouched = false;
  for (const line of lines) {
    switch (line.field) {
      case 'styles':
      case 'palette':
      case 'avoidedMaterials': {
        const held = sets[line.field];
        sets[line.field] =
          line.op === 'add'
            ? [...held, line.value]
            : held.filter((value) => value !== line.value);
        break;
      }
      case 'budget':
        change.budget = line.value;
        break;
      case 'warmthTendency':
        change.warmthTendency = line.value;
        break;
      case 'notes':
        change.notes = line.value;
        break;
      case 'categoryBudget':
        ceilingsTouched = true;
        if (line.ceiling === null) delete ceilings[line.category];
        else ceilings[line.category] = line.ceiling;
        break;
      case 'brandSize':
        break;
    }
  }
  const touched = new Set(lines.map((line) => line.field));
  if (touched.has('styles')) change.styles = storedSet(STYLES, sets.styles);
  if (touched.has('palette')) {
    change.palette = storedSet(GARMENT_COLORS, sets.palette);
  }
  if (touched.has('avoidedMaterials')) {
    change.avoidedMaterials = storedSet(
      AVOIDABLE_MATERIALS,
      sets.avoidedMaterials,
    );
  }
  if (ceilingsTouched) change.categoryBudgets = storedCeilings(ceilings);
  return change;
}
