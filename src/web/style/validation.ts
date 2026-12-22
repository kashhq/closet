import { type Static, Type } from '@sinclair/typebox';
import {
  OUTFIT_RULE_KINDS,
  type StoredMatcher,
} from '../../wardrobe/outfit-rules';
import {
  GARMENT_COLORS,
  GARMENT_TYPES,
  GarmentCategory,
  type GarmentColor,
  type Pattern,
  PATTERNS,
  storedSet,
} from '../../wardrobe/properties';
import {
  AVOIDABLE_MATERIALS,
  type AvoidableMaterial,
  type BudgetBand,
  BUDGET_BANDS,
  type BudgetedCategory,
  BUDGETED_CATEGORIES,
  type CategoryBudgets,
  type Style,
  STYLES,
  WARMTH_TENDENCIES,
  type WarmthTendency,
} from '../../wardrobe/style';
import { t, type Translated } from '../i18n';
import { choice, pick, ROW_ID_MAX } from '../schemas';
import { PRICE_INPUT_MAX, readPrice } from '../wardrobe/garment-input';
import { STYLE_SAVED_FLAG } from './urls';

export const STYLE_NOTES_MAX = 2000;

/** The style page's one-shot flag (the toast after a write): navigation state, anything else shows none. */
export const StyleProfileQuery = Type.Object({
  [STYLE_SAVED_FLAG]: Type.Optional(Type.String({ maxLength: 20 })),
});

/**
 * The style profile form: the chips of each set (one value per checked
 * chip), the budget band ('' for none) and notes. Only the form's own chips
 * post the sets, so anything else is a 400. The week's rhythm is not posted
 * here: it is the week template's (#16, Profile › Your week), and a page
 * cached before that still posting `times-*`/`per-*` fields has them
 * stripped by the schema, unread.
 */
export const StyleProfileBody = Type.Object({
  styles: Type.Optional(
    Type.Array(Type.Union(STYLES.map((s) => Type.Literal(s))), {
      maxItems: STYLES.length * 2,
    }),
  ),
  budget: choice(BUDGET_BANDS),
  palette: Type.Optional(
    Type.Array(Type.Union(GARMENT_COLORS.map((c) => Type.Literal(c))), {
      maxItems: GARMENT_COLORS.length * 2,
    }),
  ),
  notes: Type.Optional(Type.String({ maxLength: STYLE_NOTES_MAX })),
  avoidedMaterials: Type.Optional(
    Type.Array(Type.Union(AVOIDABLE_MATERIALS.map((m) => Type.Literal(m))), {
      maxItems: AVOIDABLE_MATERIALS.length * 2,
    }),
  ),
  warmthTendency: choice(WARMTH_TENDENCIES),
  // Posted beside the constraints' fields (#1385): a page cached before
  // them posts none, and must leave them as stored, not clear them.
  constraints: Type.Optional(Type.Literal('1')),
  // A ceiling per category as typed ("80", "$1,200"), blank for the band's:
  // a typed price is read like the garment form's, a bad one the page again.
  ...Object.fromEntries(
    BUDGETED_CATEGORIES.map((category) => [
      ceilingField(category),
      Type.Optional(Type.String({ maxLength: PRICE_INPUT_MAX })),
    ]),
  ),
});
export type StyleProfileBody = Static<typeof StyleProfileBody> &
  Partial<Record<CeilingField, string>>;

/** A category's ceiling input on the style form ("ceiling-tops"). */
type CeilingField = `ceiling-${BudgetedCategory}`;
export function ceilingField(category: BudgetedCategory): CeilingField {
  return `ceiling-${category}`;
}

/** A style profile as stored (a set or map with nothing chosen is null). */
export interface StyleProfileFields {
  styles: Style[] | null;
  budget: BudgetBand | null;
  palette: GarmentColor[] | null;
  notes: string | null;
  avoidedMaterials: AvoidableMaterial[] | null;
  warmthTendency: WarmthTendency | null;
  categoryBudgets: CategoryBudgets | null;
}

/** The constraints (#1385): what a style form cached before them does not post. */
type ConstraintField =
  | 'avoidedMaterials'
  | 'warmthTendency'
  | 'categoryBudgets';

/** A profile as saveStyleProfile writes it: constraints left out are kept as stored. */
export type StyleProfileSave = Omit<StyleProfileFields, ConstraintField> &
  Partial<Pick<StyleProfileFields, ConstraintField>>;

export const EMPTY_STYLE_PROFILE: StyleProfileFields = {
  styles: null,
  budget: null,
  palette: null,
  notes: null,
  avoidedMaterials: null,
  warmthTendency: null,
  categoryBudgets: null,
};

/**
 * A style profile's chosen values as stored, the one rule for the page's
 * post (readStyleProfileForm) and PUT /api/v1/style-profile: each set in
 * its own order, repeats gone, an empty one null; blank notes are none;
 * the ceilings in BUDGETED_CATEGORIES' order, none at all null (never
 * `{}`, which the column's check refuses).
 */
export function storedStyleProfile(values: {
  styles: readonly Style[];
  palette: readonly GarmentColor[];
  budget: BudgetBand | null;
  notes: string | null;
  avoidedMaterials: readonly AvoidableMaterial[];
  warmthTendency: WarmthTendency | null;
  categoryBudgets: CategoryBudgets;
}): StyleProfileFields {
  const ceilings = BUDGETED_CATEGORIES.flatMap((category) => {
    const ceiling = values.categoryBudgets[category];
    return ceiling === undefined ? [] : [[category, ceiling] as const];
  });
  return {
    styles: storedSet(STYLES, values.styles),
    budget: values.budget,
    palette: storedSet(GARMENT_COLORS, values.palette),
    notes: values.notes?.trim() || null,
    avoidedMaterials: storedSet(AVOIDABLE_MATERIALS, values.avoidedMaterials),
    warmthTendency: values.warmthTendency,
    categoryBudgets: ceilings.length > 0 ? Object.fromEntries(ceilings) : null,
  };
}

/** The form's messages per ceiling input it refused. */
export type CeilingErrors = Partial<Record<BudgetedCategory, Translated[]>>;

/**
 * A posted style profile as stored, or the ceilings it could not read
 * (the page again, 400, with their messages): every other value the
 * schema let through is one of its set's, so nothing else is refused.
 * Without the `constraints` marker (a page cached before #1385) the
 * constraints are left out, so the save keeps them.
 */
export function readStyleProfileForm(
  body: StyleProfileBody,
):
  | { ok: true; fields: StyleProfileSave }
  | { ok: false; errors: CeilingErrors } {
  const ceilings = readCeilings(body);
  if ('errors' in ceilings) return { ok: false, errors: ceilings.errors };
  const stored = storedStyleProfile({
    styles: body.styles ?? [],
    palette: body.palette ?? [],
    budget: pick(BUDGET_BANDS, body.budget ?? ''),
    notes: body.notes ?? null,
    avoidedMaterials: body.avoidedMaterials ?? [],
    warmthTendency: pick(WARMTH_TENDENCIES, body.warmthTendency ?? ''),
    categoryBudgets: ceilings.categoryBudgets,
  });
  if (body.constraints === '1') return { ok: true, fields: stored };
  const { styles, budget, palette, notes } = stored;
  return { ok: true, fields: { styles, budget, palette, notes } };
}

/**
 * The typed ceilings as prices ('$1,200' is '1200.00'), blank ones left
 * out, or each one's message: a ceiling of 0 is refused (blank is the
 * band's), as the API's schema and the column's check refuse it.
 */
function readCeilings(
  body: StyleProfileBody,
): { categoryBudgets: CategoryBudgets } | { errors: CeilingErrors } {
  const categoryBudgets: CategoryBudgets = {};
  const errors: CeilingErrors = {};
  for (const category of BUDGETED_CATEGORIES) {
    const read = readPrice(body[ceilingField(category)]);
    if ('error' in read) errors[category] = [read.error];
    else if (read.price !== null && Number(read.price) === 0) {
      errors[category] = [t('validation.CEILING_NOT_POSITIVE')];
    } else if (read.price !== null) categoryBudgets[category] = read.price;
  }
  return Object.keys(errors).length > 0 ? { errors } : { categoryBudgets };
}

/** A stored profile as the form posts it (the form's initial values). */
export function styleProfilePost(
  profile: StyleProfileFields,
): StyleProfileBody {
  return {
    styles: profile.styles ?? [],
    budget: profile.budget ?? '',
    palette: profile.palette ?? [],
    notes: profile.notes ?? '',
    avoidedMaterials: profile.avoidedMaterials ?? [],
    warmthTendency: profile.warmthTendency ?? '',
    ...Object.fromEntries(
      BUDGETED_CATEGORIES.map((category) => [
        ceilingField(category),
        profile.categoryBudgets?.[category] ?? '',
      ]),
    ),
  };
}

/**
 * An outfit rule's side (#21b) as its select posts it, one option per
 * matcher: `garment:<id>`, `category:<category>[:<type>]`, `color:<colour>`
 * or `pattern:<pattern>`. The view spells its options with these and the
 * schema accepts exactly them, so a type outside its category or a value
 * outside its set is a 400 (a hand-made request; the form offers none).
 */
export const ruleSideValue = {
  garment: (id: number) => `garment:${id}`,
  category: (category: GarmentCategory, type: string | null = null) =>
    type === null ? `category:${category}` : `category:${category}:${type}`,
  color: (color: GarmentColor) => `color:${color}`,
  pattern: (pattern: Pattern) => `pattern:${pattern}`,
};

/** A side with no matcher set: one of its columns is spread over it. */
export const NO_MATCHER: StoredMatcher = {
  garmentId: null,
  category: null,
  type: null,
  color: null,
  pattern: null,
};

/** Every property option, as posted, and the side it stores. */
const PROPERTY_SIDES: ReadonlyMap<string, StoredMatcher> = new Map<
  string,
  StoredMatcher
>([
  ...Object.values(GarmentCategory).flatMap((category) =>
    [null, ...GARMENT_TYPES[category].map(({ value }) => value)].map(
      (type): [string, StoredMatcher] => [
        ruleSideValue.category(category, type),
        { ...NO_MATCHER, category, type },
      ],
    ),
  ),
  ...GARMENT_COLORS.map((color): [string, StoredMatcher] => [
    ruleSideValue.color(color),
    { ...NO_MATCHER, color },
  ]),
  ...PATTERNS.map((pattern): [string, StoredMatcher] => [
    ruleSideValue.pattern(pattern),
    { ...NO_MATCHER, pattern },
  ]),
]);

const GARMENT_SIDE = /^garment:([1-9]\d{0,9})$/;

const RuleSide = Type.Union([
  ...[...PROPERTY_SIDES.keys()].map((value) => Type.Literal(value)),
  Type.String({ pattern: GARMENT_SIDE.source }),
]);

/** The add form: the kind, then side A and side B. */
export const OutfitRuleBody = Type.Object({
  kind: Type.Union(OUTFIT_RULE_KINDS.map((kind) => Type.Literal(kind))),
  a: RuleSide,
  b: RuleSide,
});
export type OutfitRuleBody = Static<typeof OutfitRuleBody>;

/**
 * A side the schema let through, as stored; undefined for a garment id past
 * ROW_ID_MAX, which its pattern cannot bound (the route's 400, like RowId's).
 */
export function readRuleSide(value: string): StoredMatcher | undefined {
  const property = PROPERTY_SIDES.get(value);
  if (property) return property;
  const match = GARMENT_SIDE.exec(value);
  if (!match) return undefined;
  const garmentId = Number(match[1]);
  return garmentId <= ROW_ID_MAX ? { ...NO_MATCHER, garmentId } : undefined;
}
