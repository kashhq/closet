import { BRAND_MAX, SIZE_MAX } from '../../../wardrobe/brands';
import * as z from 'zod';
import { QUANTITY_MAX } from '../../../wardrobe/availability';
import {
  CARE_BLEACH,
  CARE_DRY,
  CARE_DRY_CLEAN,
  CARE_IRON,
  CARE_WASH,
} from '../../../wardrobe/care';
import { CURRENCY_PATTERN } from '../../../wardrobe/money';
import {
  FITS,
  FORMALITIES,
  GARMENT_COLORS,
  LENGTHS,
  MATERIALS,
  PATTERNS,
  SIZE_FITS,
  SLEEVES,
  WARMTHS,
} from '../../../wardrobe/properties';
import type { GarmentChanges } from '../../wardrobe/garment-changes';
import {
  CATEGORY_MAX,
  COLOR_NAME_MAX,
  NAME_MAX,
  RETAILER_MAX,
  REVIEW_COUNT_MAX,
  SOURCE_URL_MAX,
  STYLE_CODE_MAX,
  TEXT_MAX,
} from '../../wardrobe/garment-input';
import { centsPriceInput, isoDate, ratingInput } from './common';

/**
 * A garment's full details as the agent gives them (#1441): one shape for
 * create_garment, update_garment, add_garment_from_link and
 * suggest_garment, so the four take the same fields by the same rules and
 * cannot drift. Each becomes GarmentChanges (detailsChanges), which the
 * garment form's reader judges over its base: the stored garment (an
 * edit), a blank form (a create), or the page's prefill (a link import).
 * Absent leaves the base's value, null clears it, and a blank or
 * whitespace text is refused here (#1446: blank is never "absent" nor a
 * stored ""); a category is never null.
 */

const detail = <T extends z.ZodType>(schema: T, description: string) =>
  schema.nullable().optional().describe(`${description} null clears it.`);

/** One-line text: trimmed, never blank. */
const words = (max: number) => z.string().trim().min(1).max(max);

const priceInput = (description: string) =>
  detail(centsPriceInput(), `${description} (at most two decimals).`);

const currencyInput = (description: string) =>
  detail(z.string().regex(CURRENCY_PATTERN), description);

export const GarmentDetailsInput = {
  name: detail(words(NAME_MAX), 'The name.'),
  category: words(CATEGORY_MAX)
    .optional()
    .describe(
      'tops, bottoms, dresses, outerwear, footwear, accessories, bags, other, or a custom one. A new role drops the properties and care label it does not have, and a type not of the new category (each named in `ignored`); nothing is preset, and a `type` given with it is checked against the new category.',
    ),
  colors: z
    .array(z.enum(GARMENT_COLORS))
    .max(GARMENT_COLORS.length)
    .optional()
    .describe('The whole set of colours (the palette); [] clears them.'),
  size: detail(
    words(SIZE_MAX),
    'The size as on the label (XL is stored as X-Large).',
  ),
  brand: detail(words(BRAND_MAX), 'The brand (who makes it).'),
  notes: detail(
    words(TEXT_MAX),
    'Free notes: advice and reasons only. Every fact below has its own field.',
  ),
  acquiredOn: detail(isoDate(), 'When it was bought or received, YYYY-MM-DD.'),
  sourceUrl: detail(
    words(SOURCE_URL_MAX),
    'The product link, an absolute http(s) URL (keep it here, not in notes).',
  ),
  quantity: z
    .number()
    .int()
    .min(1)
    .max(QUANTITY_MAX)
    .optional()
    .describe(
      `Identical copies the closet holds (five white tees are one garment, quantity 5), 1 to ${QUANTITY_MAX}.`,
    ),
  listedPrice: priceInput(
    'What the product lists for now, in `currency`: what a wishlist item or an option costs',
  ),
  regularPrice: priceInput(
    'Its regular ("was") price, in `currency`, when the listing is a sale: never below `listedPrice`',
  ),
  currency: currencyInput(
    'The ISO 4217 code of `listedPrice` and `regularPrice` (EUR, GBP); omitted beside a new price, the household currency (USD). Clearing it while a price stays is refused.',
  ),
  pricePaid: priceInput(
    'What one copy cost the owner, in `paidCurrency` (cost per wear reads it alone, never the listing)',
  ),
  paidCurrency: currencyInput(
    'The ISO 4217 code of `pricePaid`; the same rules as `currency`.',
  ),
  retailer: detail(
    words(RETAILER_MAX),
    'Where it was bought or is sold (Marshalls), apart from the brand.',
  ),
  styleCode: detail(
    words(STYLE_CODE_MAX),
    "The retailer's or maker's item code: a style number, an ASIN, a SKU.",
  ),
  colorName: detail(
    words(COLOR_NAME_MAX),
    'The maker\'s colour name ("Charcoal/White/Gum"); `colors` is the palette.',
  ),
  sizeFit: detail(
    z.enum(SIZE_FITS),
    'How the size runs against its label; the advice itself ("go half a size up") stays in notes.',
  ),
  rating: detail(
    ratingInput(),
    "The product's rating out of 5, at most two decimals (convert another scale: 9.2/10 is 4.6).",
  ),
  reviewCount: detail(
    z.number().int().min(0).max(REVIEW_COUNT_MAX),
    'How many reviews the rating is from.',
  ),
  type: detail(
    words(40),
    "A type of the garment's category (e.g. t-shirt, jeans, overshirt); presets for warmth, formality, sleeve and length follow it where they were unset or still at the old type's.",
  ),
  warmth: detail(
    z.union(WARMTHS.map((w) => z.literal(w))),
    '1 very light to 5 very warm.',
  ),
  formality: detail(
    z.union(FORMALITIES.map((f) => z.literal(f))),
    '1 lounge, 2 casual, 3 smart casual, 4 dressy.',
  ),
  materials: detail(
    z.array(z.enum(MATERIALS)).max(MATERIALS.length),
    'The whole set of materials.',
  ),
  pattern: detail(z.enum(PATTERNS), 'Pattern.'),
  fit: detail(z.enum(FITS), 'Fit (the cut: slim, regular, relaxed).'),
  sleeve: detail(z.enum(SLEEVES), 'Sleeve length (tops, one-pieces).'),
  length: detail(z.enum(LENGTHS), 'Length (bottoms, one-pieces).'),
  fabricWeightGsm: detail(
    z.number().int().min(1).max(10_000),
    'Fabric weight in grams per square metre.',
  ),
  waterResistant: z
    .boolean()
    .optional()
    .describe('Water resistant (layers, footwear, accessories).'),
  careWash: detail(
    z.enum(CARE_WASH),
    "The care label's washing: machine hot (60 °C), warm (40 °C) or cold (30 °C), hand, or do not wash. Changing `materials` fills the label's washing, bleach, drying and ironing where they were unset or still at the old materials' usual care.",
  ),
  careBleach: detail(z.enum(CARE_BLEACH), "The care label's bleach."),
  careDry: detail(z.enum(CARE_DRY), "The care label's drying."),
  careIron: detail(z.enum(CARE_IRON), "The care label's ironing."),
  careDryClean: detail(
    z.enum(CARE_DRY_CLEAN),
    "The care label's dry cleaning: allowed, only, never.",
  ),
};

/**
 * "Looking for" (#1535), create_garment's and update_garment's: not among
 * the details above, which a link import and a suggestion share, both of a
 * real product.
 */
export const LookingForInput = {
  lookingFor: z
    .boolean()
    .optional()
    .describe(
      'A wishlist item only, never a suggestion: the owner has not found the right one yet, so it is a placeholder to style with (category alone will do). false once it is a real product; the budget goes with it.',
    ),
  lookingForBudget: centsPriceInput()
    .nullable()
    .optional()
    .describe(
      'The most to pay for it, in the household currency: only while lookingFor.',
    ),
};

export type GarmentDetails = z.infer<z.ZodObject<typeof GarmentDetailsInput>>;

/** A price in dollars as the form's text: whole cents (centsPriceInput). */
const asTyped = (dollars: number | null | undefined) =>
  typeof dollars === 'number' ? dollars.toFixed(2) : dollars;

/** LookingForInput as the garment form's changes. */
export function lookingForChanges(
  input: z.infer<z.ZodObject<typeof LookingForInput>>,
): Pick<GarmentChanges, 'lookingFor' | 'lookingForBudget'> {
  return {
    lookingFor: input.lookingFor,
    lookingForBudget: asTyped(input.lookingForBudget),
  };
}

/** The details as the garment form's changes (readGarmentEdit, readNewGarment, a link import's). */
export function detailsChanges(details: GarmentDetails): GarmentChanges {
  const { listedPrice, regularPrice, pricePaid, ...rest } = details;
  return {
    ...rest,
    listedPrice: asTyped(listedPrice),
    regularPrice: asTyped(regularPrice),
    pricePaid: asTyped(pricePaid),
  };
}
