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

interface SetLine<F extends ProfileLineField, V extends string> {
  field: F;
  op: LineOp;
  value: V;
}

interface ScalarLine<F extends ProfileLineField, V extends string> {
  field: F;
  /** Null clears the field. */
  value: V | null;
}

/** Each field's line, by field: LineOf names one, ProfileLine is any. */
interface ProfileLines {
  styles: SetLine<'styles', Style>;
  palette: SetLine<'palette', GarmentColor>;
  avoidedMaterials: SetLine<'avoidedMaterials', AvoidableMaterial>;
  budget: ScalarLine<'budget', BudgetBand>;
  warmthTendency: ScalarLine<'warmthTendency', WarmthTendency>;
  notes: ScalarLine<'notes', string>;
  categoryBudget: {
    field: 'categoryBudget';
    category: BudgetedCategory;
    /** A price as the profile stores it ('80.00'); null removes the ceiling. */
    ceiling: string | null;
  };
  brandSize: {
    field: 'brandSize';
    /** The spelling shown (brandSpelling), keyed by its brandKey. */
    brand: string;
    size: string | null;
    note: string | null;
  };
}

/** The line of one field. */
export type LineOf<F extends ProfileLineField> = ProfileLines[F];
export type ProfileLine = LineOf<ProfileLineField>;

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
 * What one field's lines mean: LINE_FIELDS holds one per field, and the
 * web's tables keyed alike (labels: housekeeping/line-labels.ts; stored
 * columns: housekeeping/queries.ts; readers: proposal-actions.ts; the MCP
 * tool's changes: mcp/tools/housekeeping.ts) are each a type error until a
 * new field has its entry.
 */
interface LineRules<F extends ProfileLineField> {
  /**
   * The line's key beside its field, for the re-propose block and the
   * pending check: a set line's value, a category line's category, a brand
   * line's brandKey; none for a scalar (the field is the key).
   */
  subject(line: LineOf<F>): string | null;
  /** Whether the line would change anything of `live`: a line that would not is dropped at propose, `already_set` at confirm. */
  changes(line: LineOf<F>, live: LiveProfile): boolean;
  /**
   * The profile fields the line sets, given `profile` as the lines before
   * it left it; none for a brand line (not the profile's: the confirm
   * writes it).
   */
  merge(
    profile: StyleProfileFields,
    line: LineOf<F>,
  ): Partial<StyleProfileFields>;
}

type SetLineField = (typeof SET_LINE_FIELDS)[number];
type ScalarLineField = (typeof SCALAR_LINE_FIELDS)[number];

/** A set's lines: a delta on the set, kept in the set's own order (`values`). */
function setField<F extends SetLineField>(
  field: F,
  values: readonly LineOf<F>['value'][],
): LineRules<F> {
  const held = (profile: StyleProfileFields): readonly string[] =>
    profile[field] ?? [];
  return {
    subject: (line) => line.value,
    changes: (line, { profile }) =>
      held(profile).includes(line.value) !== (line.op === 'add'),
    merge: (profile, line) => {
      const set =
        line.op === 'add'
          ? [...held(profile), line.value]
          : held(profile).filter((value) => value !== line.value);
      return { [field]: storedSet(values, set) };
    },
  };
}

/** A scalar's lines: the field set whole, null clearing it. */
function scalarField<F extends ScalarLineField>(field: F): LineRules<F> {
  return {
    subject: () => null,
    changes: (line, { profile }) => profile[field] !== line.value,
    merge: (_profile, line) => ({ [field]: line.value }),
  };
}

const LINE_FIELDS: { [F in ProfileLineField]: LineRules<F> } = {
  styles: setField('styles', STYLES),
  palette: setField('palette', GARMENT_COLORS),
  avoidedMaterials: setField('avoidedMaterials', AVOIDABLE_MATERIALS),
  budget: scalarField('budget'),
  warmthTendency: scalarField('warmthTendency'),
  notes: scalarField('notes'),
  categoryBudget: {
    subject: (line) => line.category,
    changes: (line, { profile }) =>
      (profile.categoryBudgets?.[line.category] ?? null) !== line.ceiling,
    merge: (profile, { category, ceiling }) => {
      const ceilings: CategoryBudgets = { ...profile.categoryBudgets };
      if (ceiling === null) delete ceilings[category];
      else ceilings[category] = ceiling;
      return { categoryBudgets: storedCeilings(ceilings) };
    },
  },
  brandSize: {
    subject: (line) => brandKey(line.brand),
    changes: (line, { brands }) => {
      const row = brands.get(brandKey(line.brand));
      return !row || row.size !== line.size || row.note !== line.note;
    },
    merge: () => ({}),
  },
};

/**
 * A field's rules, typed by the field (TypeScript's correlated-union form:
 * indexing the mapped type with `F` is `LineRules<F>`), so a ProfileLine
 * passed to them needs no narrowing.
 */
function rulesOf<F extends ProfileLineField>(field: F): LineRules<F> {
  return LINE_FIELDS[field];
}

/** The line's key beside its field (LineRules.subject). */
export function lineSubject(line: ProfileLine): string | null {
  return rulesOf(line.field).subject(line);
}

/** Two lines with one key ask one thing twice. */
export function lineKey(line: ProfileLine): string {
  return `${line.field}:${lineSubject(line) ?? ''}`;
}

/** Whether `line` would change anything of `live`: a line that would not is dropped at propose, `already_set` at confirm. */
export function lineChanges(line: ProfileLine, live: LiveProfile): boolean {
  return rulesOf(line.field).changes(line, live);
}

/**
 * The profile fields the ticked `lines` change, each in three states:
 * absent (untouched, so the save keeps the live value), a value (set), or
 * null (cleared). Each line merges onto the profile as the lines before it
 * left it: a set's delta onto the set so far, a ceiling onto the map.
 * Brand lines are not the profile's: the confirm writes them.
 */
export function profileChange(
  profile: StyleProfileFields,
  lines: readonly ProfileLine[],
): Partial<StyleProfileFields> {
  let merged = profile;
  let change: Partial<StyleProfileFields> = {};
  for (const line of lines) {
    const part = rulesOf(line.field).merge(merged, line);
    merged = { ...merged, ...part };
    change = { ...change, ...part };
  }
  return change;
}
