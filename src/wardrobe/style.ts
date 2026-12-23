/**
 * The style profile's value sets (#34, slice 34a; plan section 15): what a
 * person dresses for and toward, one profile per user. Pure: no database,
 * web or strings (labels are the catalog's `style.<set>.<value>`); the check
 * constraints on style_profile list these (src/db/schema.ts), so adding a
 * value is a migration, like a garment property's.
 *
 * The palette is GARMENT_COLORS (src/wardrobe/properties.ts). The week's
 * rhythm ("work 3 a week") is not stored with the profile: it is derived
 * from the week template (src/wardrobe/week.ts weeklyRhythm, #16), the one
 * model of the week's shape. The home city is not here either: the weather
 * (#14) keeps it (user_weather), and the style page shows it read-only from
 * there rather than hold a second copy.
 *
 * The constraints (#1385: avoided materials, warmth tendency, per-category
 * budget ceilings) are the owner's own, edited on the Style page and the
 * API; the agent reads them and constraintConflicts warns of a piece that
 * breaks one.
 */

import {
  GarmentCategory,
  type GarmentColor,
  type Material,
  MATERIALS,
} from './properties';
import { budgetFit } from './suggestions';

/** Ways of dressing, as a person would name their own. A profile holds a few. */
export const STYLES = [
  'elevated-basics',
  'smart-casual',
  'minimal',
  'classic',
  'workwear',
  'outdoor-technical',
  'streetwear',
  'athleisure',
] as const;
export type Style = (typeof STYLES)[number];

/**
 * What a typical piece costs, in the household's currency (US dollars):
 * budget under $50, mid $50 to $150, premium $150 to $400, luxury above.
 * Nothing enforces the bounds; goes_with_closet names a candidate priced
 * over its band's ceiling (BUDGET_CEILINGS, #1475).
 */
export const BUDGET_BANDS = ['budget', 'mid', 'premium', 'luxury'] as const;
export type BudgetBand = (typeof BUDGET_BANDS)[number];

/**
 * The most a piece of each band costs, in the household's currency (a
 * price as budgetFit takes it); luxury has no ceiling. The labels'
 * (`style.budget.*`) and get_style_profile's words say the same.
 */
export const BUDGET_CEILINGS: Readonly<Record<BudgetBand, string | null>> = {
  budget: '50.00',
  mid: '150.00',
  premium: '400.00',
  luxury: null,
};

/**
 * The materials a profile may avoid (#1385): every garment material but
 * `other`, which names none. A set stored on style_profile like the styles
 * (its check lists these).
 */
export type AvoidableMaterial = Exclude<Material, 'other'>;
export const AVOIDABLE_MATERIALS: readonly AvoidableMaterial[] =
  MATERIALS.filter(
    (material): material is AvoidableMaterial => material !== 'other',
  );

/**
 * How a person runs against the weather (#1385). Only the agent reads it:
 * the warmth checks already take the personal temperature offset (#14),
 * which is this same lean in °C, so it never biases them a second time.
 */
export const WARMTH_TENDENCIES = ['runs-hot', 'runs-cold'] as const;
export type WarmthTendency = (typeof WARMTH_TENDENCIES)[number];

/**
 * The categories a profile may give a budget ceiling of their own (#1385):
 * the built-in ones but `other`. A garment of `other` or of a category the
 * owner typed is judged by the band.
 */
export type BudgetedCategory = Exclude<GarmentCategory, 'other'>;
export const BUDGETED_CATEGORIES: readonly BudgetedCategory[] = Object.values(
  GarmentCategory,
).filter(
  (category): category is BudgetedCategory =>
    category !== GarmentCategory.OTHER,
);

/**
 * A category's most per piece, in the household's currency ('80.00', a
 * price as budgetFit takes it); a category left out has the band's.
 */
export type CategoryBudgets = Partial<Record<BudgetedCategory, string>>;

/**
 * Ceilings as stored: in BUDGETED_CATEGORIES' order, none at all null
 * (style_profile_category_budgets_check refuses `{}`). The form's and the
 * API's reader (storedStyleProfile) and a profile proposal's confirm.
 */
export function storedCeilings(
  ceilings: CategoryBudgets,
): CategoryBudgets | null {
  const entries = BUDGETED_CATEGORIES.flatMap((category) => {
    const ceiling = ceilings[category];
    return ceiling === undefined ? [] : [[category, ceiling] as const];
  });
  return entries.length > 0 ? Object.fromEntries(entries) : null;
}

/** The most the profile's notes hold (trimmed): the form, the API and an agent's proposed notes (housekeeping_proposal_line's check). */
export const STYLE_NOTES_MAX = 2000;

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

/** What of the style profile constraintConflicts reads. */
export interface StyleConstraints {
  budget: BudgetBand | null;
  avoidedMaterials: readonly AvoidableMaterial[] | null;
  categoryBudgets: CategoryBudgets | null;
}

/** A piece as constraintConflicts judges it: a garment's or a candidate's fields. */
export interface ConstrainedPiece {
  category: string;
  materials: readonly string[] | null;
  listedPrice: string | null;
  currency: string | null;
}

/** A listed price over a ceiling: the category's own, or the band's. */
export type BudgetConflict = {
  kind: 'budget';
  listedPrice: string;
  currency: string;
} & Ceiling;

/** The most a piece may cost and where it comes from. */
type Ceiling = { ceiling: string } & (
  | { from: 'category'; category: BudgetedCategory }
  | { from: 'band'; band: BudgetBand }
);

/** What the owner's constraints say against a piece: a warning, never a refusal. */
export type ConstraintConflict =
  | { kind: 'material'; materials: AvoidableMaterial[] }
  | BudgetConflict;

/**
 * The one check of a piece against the profile's constraints (#1385):
 * suggest_garment, create_garment's suggestion, goes_with_closet and
 * suggest_outfit's dry run all answer it, and none refuses on it (imported
 * materials are often wrong). The materials it lists that the profile
 * avoids; a listed price over its category's ceiling, else over the
 * band's (luxury has none). Nothing is guessed: no materials, no price, or
 * a price in another currency (never converted, budgetFit) is no conflict.
 */
export function constraintConflicts(
  constraints: StyleConstraints,
  piece: ConstrainedPiece,
): ConstraintConflict[] {
  const conflicts: ConstraintConflict[] = [];
  const avoided = (constraints.avoidedMaterials ?? []).filter((material) =>
    piece.materials?.includes(material),
  );
  if (avoided.length > 0) {
    conflicts.push({ kind: 'material', materials: avoided });
  }
  const budget = budgetConflict(constraints, piece);
  if (budget) conflicts.push(budget);
  return conflicts;
}

/** The most a piece of `category` may cost: its own ceiling, else the band's; none under luxury or no band. */
function ceilingFor(
  { budget, categoryBudgets }: StyleConstraints,
  category: string,
): Ceiling | null {
  const own = BUDGETED_CATEGORIES.find((c) => c === category);
  const ownCeiling = own && categoryBudgets?.[own];
  if (own && ownCeiling) {
    return { from: 'category', category: own, ceiling: ownCeiling };
  }
  const bandCeiling = budget && BUDGET_CEILINGS[budget];
  return budget && bandCeiling
    ? { from: 'band', band: budget, ceiling: bandCeiling }
    : null;
}

function budgetConflict(
  constraints: StyleConstraints,
  { category, listedPrice, currency }: ConstrainedPiece,
): BudgetConflict | null {
  if (listedPrice === null || currency === null) return null;
  const ceiling = ceilingFor(constraints, category);
  if (!ceiling) return null;
  return budgetFit(listedPrice, currency, ceiling.ceiling) === 'over'
    ? { kind: 'budget', ...ceiling, listedPrice, currency }
    : null;
}
