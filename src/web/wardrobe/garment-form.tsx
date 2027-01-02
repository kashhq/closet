import { BRAND_MAX, SIZE_MAX } from '../../wardrobe/brands';
import {
  NEVER_WASH,
  QUANTITY_MAX,
  WASH_AFTER_CHOICES,
} from '../../wardrobe/availability';
import { fromCents, HOUSEHOLD_CURRENCY, toCents } from '../../wardrobe/money';
import { CONDITIONS, SIZE_FITS } from '../../wardrobe/properties';
import type { FieldErrors } from '../auth/validation';
import { t } from '../i18n';
import { FIELD_GRID } from '../layout/columns';
import { FormPage } from '../layout/form-page';
import {
  FieldMessages,
  FieldRow,
  FormField,
  inputAttributes,
} from '../form-field';
import {
  colorOption,
  colorPicker,
  colorPickerPart,
  colorPill,
  pageModule,
} from '../page-contract';
import type { ViewContext } from '../view-context';
import { GARMENT_COLORS } from '../../wardrobe/properties';
import { categoryLabel, normalizeCategory } from './garment';
import { GarmentPhotoView, type PhotoSubject } from './garment-photo';
import { valueLabel } from './labels';
import { Icon } from '../layout/icon';
import {
  LinkImportSection,
  type LinkImportView,
} from './link-import/photo-choice';
import {
  PropertiesMain,
  PropertiesMore,
  REFRESH_PROPERTIES,
} from './property-fields';
import type { NeedBoughtFor } from '../wishlist/inbox';
import type { ReplaceableGarment } from '../wishlist/queries';
import type { BrandSize } from '../sizes/queries';
import { BRAND_SIZE_HINT_TRIGGER, BrandSizeHint } from '../sizes/views';
import { type DraftQueue, DraftQueueSection } from './draft-queue';
import {
  LookalikeCopyForm,
  type LookalikesPanel,
  LookalikesRegion,
} from './lookalike-region';
import { RepairEditor } from './repair-log';
import type { RepairPanel } from './repairs';
import type { SameLinkMatch } from './same-link';
import { SameLinkNotice } from './same-link-notice';
import {
  type Destination,
  destinationParams,
  garmentUrl,
  idListValue,
  LINK_IMPORT_PATH,
  wardrobeUrl,
  WISHLIST_PATH,
} from './urls';
import {
  CARE_NOTE_MAX,
  type CareFormValues,
  CATEGORY_MAX,
  COLOR_NAME_MAX,
  CURRENCY_INPUT_MAX,
  type DetailFormValues,
  formAudience,
  type GarmentField,
  type GarmentFormValues,
  type LookingFormValues,
  NAME_MAX,
  PRICE_INPUT_MAX,
  type PriceFormValues,
  RATING_INPUT_MAX,
  RETAILER_MAX,
  REVIEW_COUNT_INPUT_MAX,
  SOURCE_URL_MAX,
  STYLE_CODE_MAX,
  TEXT_MAX,
} from './garment-input';

/**
 * Which form: a new garment (to the closet or the wishlist), an edit (of a
 * wishlist item, or not), or a clone of `garmentId`.
 */
export type GarmentFormMode =
  | { kind: 'new'; destination: Destination }
  | {
      kind: 'edit';
      garmentId: number;
      wishlist: boolean;
      /** An agent's option: a real product, never "Looking for" (#1535). */
      suggestion: boolean;
      /**
       * The values the form was opened with (openedText, form-edit.ts), the
       * base its save is compared with: a refused save's goes back as it was
       * posted, never read again. Undefined for a form that posted none.
       */
      opened: string | undefined;
    }
  | { kind: 'clone'; garmentId: number; wishlist: boolean };

/**
 * A form whose save puts a new garment in the closet: a new one there, or
 * a clone of a closet garment (a wishlist item's clone lands on the
 * wishlist, statusOfClone). Where the duplicate check (#20) runs.
 */
export function addsToCloset(mode: GarmentFormMode): boolean {
  if (mode.kind === 'new') return mode.destination.to === 'closet';
  return mode.kind === 'clone' && !mode.wishlist;
}

/**
 * The garment the form saves is on the wishlist: a new one there, an edit
 * of one, or a wishlist item's clone (statusOfClone). Its price is then the
 * listed one, else the price paid (#1441, PriceField).
 */
function savesWishlistItem(mode: GarmentFormMode): boolean {
  if (mode.kind === 'new') return mode.destination.to === 'wishlist';
  return mode.wishlist;
}

/**
 * The form asks "I'm still looking for the right one" (#1535): the garment it
 * saves is on the wishlist and no agent's option.
 */
function mayLookFor(mode: GarmentFormMode): boolean {
  return savesWishlistItem(mode) && !(mode.kind === 'edit' && mode.suggestion);
}

/** A form for a wishlist item: a new one, or an edit of one. */
export function isWishlistForm(mode: GarmentFormMode): boolean {
  return (
    (mode.kind === 'new' && mode.destination.to === 'wishlist') ||
    (mode.kind === 'edit' && mode.wishlist)
  );
}

export interface GarmentFormModel {
  mode: GarmentFormMode;
  /**
   * The garment edited or cloned, its photo as shown (withShownPhoto): the
   * page's subject from lg (#1069). A new garment has none (its pending
   * photo is a field of the form, `link`).
   */
  subject?: PhotoSubject;
  values: GarmentFormValues;
  /** The category suggestions (built-in, then the wardrobe's own). */
  categories: string[];
  /** The shared wardrobe the form was opened in; undefined for one's own. */
  viewOwner: number | undefined;
  errors?: FieldErrors<GarmentField>;
  /**
   * A new garment form with a pending photo: prefilled from a link
   * (link-import/routes.tsx), or started from an upload (GET
   * /wardrobe/new?photo=).
   */
  link?: LinkImportView;
  /** A wishlist form's "Replaces" choices (renderGarmentForm reads them). */
  replaceable?: ReplaceableGarment[];
  /** The owner's agent need a new closet garment is bought for instead of its picks (#333; its destination's forNeed). */
  boughtFor?: NeedBoughtFor;
  /**
   * The requester's note on the form's brand (#24), under Size; read, and
   * the brand field refreshing it, only on the requester's own wardrobe
   * (renderGarmentForm).
   */
  brandSize?: BrandSize;
  /**
   * The repair log's editor (#23), below the form: the owner's edit of an
   * owned garment only (repairPanel, repairs.ts).
   */
  repairs?: RepairPanel;
  /**
   * The duplicate check (#20), under Brand and Size: a form that adds to
   * the closet only (addsToCloset; renderGarmentForm reads it).
   */
  lookalikes?: LookalikesPanel;
  /**
   * The garments a new form's product link names already
   * (renderGarmentForm reads them), said above the form.
   */
  sameLink?: SameLinkMatch[];
  /**
   * A draft of a multi-photo batch (#200): its queue above the form, the
   * category asked first, and the save moving on to the next draft.
   */
  draft?: DraftQueue;
}

const TITLES = {
  new: 'NEW_GARMENT',
  edit: 'EDIT_GARMENT',
  clone: 'CLONE_GARMENT',
} as const;

/** The bar's title; bought for a need, it names the need (#1399). */
function formTitle({ mode, boughtFor }: GarmentFormModel): string {
  if (boughtFor) return t('agent.BOUGHT_FOR_TITLE', { need: boughtFor.name });
  if (mode.kind === 'new' && mode.destination.looking) {
    return t('wishlist.LOOKING_FOR_TITLE');
  }
  return mode.kind === 'new' && mode.destination.to === 'wishlist'
    ? t('wishlist.ADD_TITLE')
    : t(TITLES[mode.kind]);
}

/** Where Cancel and the back arrow go. */
function backUrl({ mode, viewOwner }: GarmentFormModel): string {
  if (mode.kind !== 'new') return garmentUrl(mode.garmentId, viewOwner);
  return mode.destination.to === 'wishlist'
    ? wardrobeUrl(viewOwner, {}, WISHLIST_PATH)
    : wardrobeUrl(viewOwner);
}

function formAction({ mode, viewOwner }: GarmentFormModel): string {
  switch (mode.kind) {
    case 'new':
      return wardrobeUrl(viewOwner);
    case 'edit':
      return garmentUrl(mode.garmentId, viewOwner);
    case 'clone':
      return garmentUrl(mode.garmentId, viewOwner, '/clone');
  }
}

/**
 * GET /wardrobe/new, /wardrobe/:id/edit and /wardrobe/:id/clone, and their
 * re-render with the messages when a post is refused (400), in the shared
 * add/edit frame (`FormPage`: a native post, disabled offline, #411; a
 * batch's draft queue does not cover the save itself, only its Discard).
 * An edit or a clone shows the garment's photo beside the fields from lg
 * (FormPage `aside`, #1069), with the cutout's state as the garment page
 * draws it; a phone sees the form alone, as before. Field names are the ones the form has always posted (cached pages of the
 * installed app still send them), dateAquired included.
 */
export function GarmentFormPage(props: {
  ctx: ViewContext;
  model: GarmentFormModel;
}) {
  const { ctx, model } = props;
  const { mode, values, viewOwner, link, draft, errors = {} } = model;
  const back = backUrl(model);
  const wishlist = isWishlistForm(mode);
  const title = formTitle(model);
  const category = normalizeCategory(values.category);
  return (
    <FormPage
      ctx={ctx}
      title={title}
      back={back}
      action={formAction(model)}
      submitLabel={t('SAVE')}
      aside={
        model.subject && (
          <GarmentPhotoView
            garment={model.subject}
            viewOwner={viewOwner}
            place="form"
          />
        )
      }
      intro={
        <>
          {draft && <DraftQueueSection queue={draft} viewOwner={viewOwner} />}
          <DestinationBanner model={model} />
          {model.sameLink && (
            <SameLinkNotice
              matches={model.sameLink}
              toCloset={addsToCloset(mode)}
              viewOwner={viewOwner}
              orderItem={
                mode.kind === 'new' ? mode.destination.orderItem : undefined
              }
            />
          )}
          {/* Something not found yet has no link to add it from. */}
          {mode.kind === 'new' && !link && !mode.destination.looking && (
            <a
              href={wardrobeUrl(
                viewOwner,
                destinationParams(mode.destination),
                LINK_IMPORT_PATH,
              )}
              class="btn btn-outline btn-sm w-full mb-4"
            >
              {t('linkImport.ADD_FROM_LINK')}
            </a>
          )}
        </>
      }
      after={
        <>
          {/* views/assets/page/share-saved.ts: a photo shared into the app
              and added here (share-confirm-page.tsx) is on the server now,
              so it leaves the device. Nothing marked, nothing done. */}
          {link?.photo && <template {...pageModule('share-saved')} />}
          {model.lookalikes && <LookalikeCopyForm />}
          {model.repairs && <RepairEditor panel={model.repairs} />}
        </>
      }
    >
      {mode.kind === 'edit' && mode.opened !== undefined && (
        <input type="hidden" name="opened" value={mode.opened} />
      )}
      {link && (
        <LinkImportSection
          link={link}
          viewOwner={viewOwner}
          errors={errors.linkPhoto}
        />
      )}
      {draft && (
        <input
          type="hidden"
          name="draftsSaved"
          value={idListValue(draft.saved)}
        />
      )}
      <NameAndCategory model={model} category={category} />
      {mayLookFor(mode) && (
        <LookingForFields
          values={values.looking}
          errors={errors.lookingForBudget}
        />
      )}
      <ColorPicker selected={values.colors} errors={errors.color} />
      <BrandAndSize model={model} />
      <OwnershipFields model={model} wishlist={wishlist} />
      <MoreDetails model={model} wishlist={wishlist} category={category} />
    </FormPage>
  );
}

/**
 * The name, the category and what the category suggests (its type,
 * warmth and weight). A draft of a batch (#200) asks the category first,
 * so its properties follow it before anything else is typed.
 */
function NameAndCategory(props: { model: GarmentFormModel; category: string }) {
  const { model, category } = props;
  const { values, errors = {} } = model;
  const name = (
    <TextField
      name="name"
      label={t('NAME')}
      value={values.name}
      maxlength={NAME_MAX}
      placeholder={t('NAME_PLACEHOLDER')}
    />
  );
  return (
    <>
      {!model.draft && name}
      <FormField
        id="garment-category"
        label={t('CATEGORY')}
        required
        messages={errors.category}
      >
        <input
          {...inputAttributes('garment-category', 'w-full', errors.category)}
          list="category-suggestions"
          name="category"
          value={categoryLabel(values.category)}
          maxlength={CATEGORY_MAX}
          required
          placeholder={t('TYPE_OR_SELECT_CATEGORY')}
          autocomplete="off"
          {...REFRESH_PROPERTIES}
        />
        <datalist id="category-suggestions">
          {model.categories.map((label) => (
            <option value={label} />
          ))}
        </datalist>
      </FormField>
      <PropertiesMain
        category={category}
        values={values.properties}
        errors={errors.fabricWeight}
      />
      {model.draft && name}
    </>
  );
}

/**
 * "I'm still looking for the right one" (#1535), and the most to pay for it:
 * unticking it and saving makes the item a real one (the budget goes with
 * it, so its field shows only while ticked). With the marker the save reads
 * both by (GarmentBody.looking).
 */
function LookingForFields(props: {
  values: LookingFormValues;
  errors?: string[];
}) {
  const { values } = props;
  return (
    <fieldset class="group/looking flex flex-col gap-3">
      <legend class="sr-only">{t('mark.LOOKING_FOR')}</legend>
      <input type="hidden" name="looking" value="1" />
      <label class="flex items-start gap-3 cursor-pointer py-2">
        <input
          type="checkbox"
          name="lookingFor"
          value="true"
          checked={values.lookingFor}
          class="checkbox checkbox-primary"
        />
        <span class="flex flex-col">
          <span>{t('wishlist.STILL_LOOKING')}</span>
          <span class="text-sm text-muted">
            {t('wishlist.STILL_LOOKING_HINT')}
          </span>
        </span>
      </label>
      <div class="hidden group-has-checked/looking:block">
        <TextField
          name="lookingForBudget"
          label={t('wishlist.BUDGET_FIELD', { currency: HOUSEHOLD_CURRENCY })}
          value={twoDecimals(values.budget)}
          maxlength={PRICE_INPUT_MAX}
          placeholder={t('PRICE_PLACEHOLDER')}
          inputmode="decimal"
          errors={props.errors}
        />
      </div>
    </fieldset>
  );
}

/**
 * Brand and size, then what they (and the fields above) tell: the
 * requester's own note on the brand (#24; their body, so only on their own
 * wardrobe) and the duplicate check (#20) when the form adds to the closet.
 */
function BrandAndSize({ model }: { model: GarmentFormModel }) {
  const { values, viewOwner } = model;
  const own = viewOwner === undefined;
  return (
    <>
      <FieldRow>
        <TextField
          name="brand"
          label={t('BRAND')}
          value={values.brand}
          maxlength={BRAND_MAX}
          placeholder={t('BRAND_PLACEHOLDER')}
          refresh={own ? BRAND_SIZE_HINT_TRIGGER : {}}
        />
        <TextField
          name="size"
          label={t('SIZE')}
          value={values.size}
          maxlength={SIZE_MAX}
          placeholder={t('SIZE_PLACEHOLDER')}
        />
      </FieldRow>
      {own && <BrandSizeHint note={model.brandSize} />}
      {model.lookalikes && <LookalikesRegion panel={model.lookalikes} />}
    </>
  );
}

/**
 * Why this form exists, said first, above every field (#1399: under nine
 * fields a phone never saw it): bought for an agent need, or added from an
 * order. Outside the form; its hidden fields are OwnershipFields'.
 */
function DestinationBanner({ model }: { model: GarmentFormModel }) {
  const { mode } = model;
  if (model.boughtFor) {
    return (
      <p class="alert alert-info text-sm mb-4" id="garment-bought-for">
        {t('agent.BOUGHT_FOR')}
      </p>
    );
  }
  if (mode.kind === 'new' && mode.destination.orderItem !== undefined) {
    return (
      <p class="alert alert-info text-sm mb-4" id="garment-order-item">
        {t('orders.FROM_ORDER')}
      </p>
    );
  }
  return null;
}

/**
 * What depends on whether the garment is owned: copies for the closet's
 * form, what it replaces for a wishlist form.
 */
function OwnershipFields(props: {
  model: GarmentFormModel;
  wishlist: boolean;
}) {
  const { model, wishlist } = props;
  const { values, mode, errors = {} } = model;
  if (wishlist) {
    return (
      <WishlistFields
        mode={mode}
        replaces={values.replaces}
        choices={model.replaceable ?? []}
      />
    );
  }
  const orderItem =
    mode.kind === 'new' ? mode.destination.orderItem : undefined;
  return (
    <>
      {model.boughtFor && (
        // "Bought a different one" (#333): the save settles the need with
        // the garment, in its transaction (destination.ts, decide).
        <input
          type="hidden"
          name="forNeed"
          value={String(model.boughtFor.id)}
        />
      )}
      {orderItem !== undefined && (
        // "Add to closet" from the order mail's review list (#25): the save
        // marks the order item added with the garment.
        <input type="hidden" name="orderItem" value={String(orderItem)} />
      )}
      {/* The save writes the care fields only when this is posted (see GarmentBody.care). */}
      <input type="hidden" name="care" value="1" />
      <QuantityField value={values.care.quantity} errors={errors.quantity} />
    </>
  );
}

/**
 * The collapsed "More details": the other properties, washing, and the
 * closet's care, condition and acquired date (not on a wishlist form: those
 * come with "Bought it"), then the product link, its prices and details,
 * and notes.
 */
function MoreDetails(props: {
  model: GarmentFormModel;
  wishlist: boolean;
  category: string;
}) {
  const { model, wishlist, category } = props;
  const { values, errors = {} } = model;
  const { owner } = formAudience(model.mode, model.viewOwner);
  return (
    <details
      class="collapse collapse-arrow bg-base-200"
      open={moreDetailsOpen(model, wishlist)}
    >
      <summary class="collapse-title font-medium">{t('MORE_DETAILS')}</summary>
      <div class="collapse-content flex flex-col gap-4">
        <PropertiesMore category={category} values={values.properties} />
        {/* A wishlist item is not worn, washed or acquired yet: those
              fields come with "Bought it" and the closet's form. The wash
              limit is the owner's own record (formAudience). */}
        {!wishlist && owner && (
          <WashAfterField value={values.care.washAfterWears} />
        )}
        <TextArea
          name="washingDetails"
          label={t('WASHING_DETAILS')}
          value={values.washingDetails}
          placeholder={t('WASHING_DETAILS_PLACEHOLDER')}
        />
        {!wishlist && <ConditionFields care={values.care} />}
        {!wishlist && (
          <FormField
            id="garment-acquired"
            label={t('DATE_ACQUIRED')}
            messages={errors.dateAquired}
          >
            <input
              {...inputAttributes(
                'garment-acquired',
                'w-full',
                errors.dateAquired,
              )}
              type="date"
              name="dateAquired"
              value={values.dateAquired}
            />
          </FormField>
        )}
        {/* The save writes the link and the prices only when this is posted (see GarmentBody.product). */}
        <input type="hidden" name="product" value="1" />
        <TextField
          name="sourceUrl"
          label={t('PRODUCT_LINK')}
          value={values.sourceUrl}
          maxlength={SOURCE_URL_MAX}
          placeholder={t('PRODUCT_LINK_PLACEHOLDER')}
          type="url"
          errors={errors.sourceUrl}
        />
        <PriceFields model={model} />
        {/* The save writes the details only when this is posted (see GarmentBody.details). */}
        <input type="hidden" name="details" value="1" />
        <DetailFields values={values.details} errors={errors} />
        <TextArea
          name="notes"
          label={t('NOTES')}
          value={values.notes}
          placeholder={t('NOTES_PLACEHOLDER')}
        />
      </div>
    </details>
  );
}

/** A well-formed price at two decimals ('139.5' as '139.50'); anything else as typed. */
function twoDecimals(price: string): string {
  return /^\d+(\.\d+)?$/.test(price) ? fromCents(toCents(price)) : price;
}

/**
 * The prices (#1441, #1452), each with its currency (blank is the
 * household's, readCurrency): the listing (the listed price, its regular
 * "was" price and their currency) and, for a garment the closet keeps, the
 * price paid first, what it is there. A wishlist item is not bought: its
 * price paid goes back hidden as it stands (an agent's update_garment can
 * set one), so the reader sees the pair whole.
 */
function PriceFields({ model }: { model: GarmentFormModel }) {
  const { prices, care } = model.values;
  const { errors = {} } = model;
  const field = (
    name: keyof PriceFormValues,
    label: string,
    placeholder = t('PRICE_PLACEHOLDER'),
  ) => (
    <TextField
      name={name}
      label={label}
      value={twoDecimals(prices[name])}
      maxlength={PRICE_INPUT_MAX}
      placeholder={placeholder}
      inputmode="decimal"
      errors={errors[name]}
      cell
    />
  );
  const currency = (name: 'currency' | 'paidCurrency', label: string) => (
    <TextField
      name={name}
      label={label}
      value={prices[name]}
      maxlength={CURRENCY_INPUT_MAX}
      placeholder={t('CURRENCY_PLACEHOLDER')}
      errors={errors[name]}
      cell
    />
  );
  const listing = (
    <div class={FIELD_GRID}>
      {field('listedPrice', t('LISTED_PRICE'))}
      {field(
        'regularPrice',
        t('REGULAR_PRICE'),
        t('REGULAR_PRICE_PLACEHOLDER'),
      )}
      {currency('currency', t('CURRENCY'))}
    </div>
  );
  if (savesWishlistItem(model.mode)) {
    return (
      <>
        <input type="hidden" name="pricePaid" value={prices.pricePaid} />
        <input type="hidden" name="paidCurrency" value={prices.paidCurrency} />
        {listing}
      </>
    );
  }
  return (
    <>
      <div class={FIELD_GRID}>
        {field(
          'pricePaid',
          Number(care.quantity) > 1 ? t('PRICE_PER_PIECE') : t('PRICE_PAID'),
        )}
        {currency('paidCurrency', t('PAID_CURRENCY'))}
      </div>
      {listing}
    </>
  );
}

/**
 * The product's details (#1452): where it is sold, the maker's style code
 * and colour name, how its sizes run, and its rating at the shop.
 */
function DetailFields(props: {
  values: DetailFormValues;
  errors: FieldErrors<GarmentField>;
}) {
  const { values, errors } = props;
  return (
    <div class={FIELD_GRID}>
      <TextField
        name="retailer"
        label={t('RETAILER')}
        value={values.retailer}
        maxlength={RETAILER_MAX}
        placeholder={t('RETAILER_PLACEHOLDER')}
        cell
      />
      <TextField
        name="styleCode"
        label={t('STYLE_CODE')}
        value={values.styleCode}
        maxlength={STYLE_CODE_MAX}
        placeholder={t('STYLE_CODE_PLACEHOLDER')}
        cell
      />
      <TextField
        name="colorName"
        label={t('COLOR_NAME')}
        value={values.colorName}
        maxlength={COLOR_NAME_MAX}
        placeholder={t('COLOR_NAME_PLACEHOLDER')}
        cell
      />
      <FormField id="garment-sizeFit" label={t('SIZE_FIT')} class="min-w-0">
        <select
          id="garment-sizeFit"
          name="sizeFit"
          class="select select-bordered w-full"
        >
          <option value="" selected={values.sizeFit === ''}>
            {t('SIZE_FIT_UNKNOWN')}
          </option>
          {SIZE_FITS.map((fit) => (
            <option value={fit} selected={values.sizeFit === fit}>
              {valueLabel('sizeFit', fit)}
            </option>
          ))}
        </select>
      </FormField>
      <TextField
        name="rating"
        label={t('RATING')}
        value={values.rating}
        maxlength={RATING_INPUT_MAX}
        placeholder={t('RATING_PLACEHOLDER')}
        inputmode="decimal"
        errors={errors.rating}
        cell
      />
      <TextField
        name="reviewCount"
        label={t('REVIEW_COUNT')}
        value={values.reviewCount}
        maxlength={REVIEW_COUNT_INPUT_MAX}
        placeholder={t('REVIEW_COUNT_PLACEHOLDER')}
        inputmode="numeric"
        errors={errors.reviewCount}
        cell
      />
    </div>
  );
}

const PRICE_FIELDS = [
  'listedPrice',
  'regularPrice',
  'currency',
  'pricePaid',
  'paidCurrency',
] as const satisfies readonly (keyof PriceFormValues)[];

/**
 * "More details" opens by default only when something inside needs
 * attention: a message, or what a link filled in there (materials, the
 * link, the price) for review; and on a wishlist form, where the product
 * link and price are what the item is, unless it is not found yet (#1535).
 */
function moreDetailsOpen(
  { errors = {}, link, values }: GarmentFormModel,
  wishlist: boolean,
): boolean {
  const refused = [
    errors.dateAquired,
    errors.sourceUrl,
    ...PRICE_FIELDS.map((field) => errors[field]),
    errors.rating,
    errors.reviewCount,
  ].some((messages) => messages !== undefined);
  const linkFilled = link !== undefined && values.sourceUrl !== '';
  return (wishlist && !values.looking.lookingFor) || refused || linkFilled;
}

/**
 * A wishlist form's own fields: its destination (a new one), and what it
 * replaces, with the marker the save reads it by (GarmentBody.wishlist).
 * The choices are the closet's garments, those that need replacing first.
 */
function WishlistFields(props: {
  mode: GarmentFormMode;
  replaces: string;
  choices: ReplaceableGarment[];
}) {
  const attention = props.choices.filter((g) => g.condition !== 'good');
  const rest = props.choices.filter((g) => g.condition === 'good');
  const option = (garment: ReplaceableGarment) => (
    <option
      value={String(garment.id)}
      selected={props.replaces === String(garment.id)}
    >
      {garment.name ?? categoryLabel(garment.category)}
      {garment.condition !== 'good' &&
        ` (${valueLabel('condition', garment.condition)})`}
    </option>
  );
  return (
    <>
      {props.mode.kind === 'new' && (
        <input type="hidden" name="to" value="wishlist" />
      )}
      <input type="hidden" name="wishlist" value="1" />
      <div class="flex flex-col">
        <label class="label" for="garment-replaces">
          <span class="label-text">{t('wishlist.REPLACES_LABEL')}</span>
        </label>
        <select
          id="garment-replaces"
          name="replaces"
          class="select select-bordered w-full"
        >
          <option value="" selected={props.replaces === ''}>
            {t('wishlist.REPLACES_NOTHING')}
          </option>
          {attention.length > 0 && (
            <optgroup label={t('wishlist.REPLACES_ATTENTION')}>
              {attention.map(option)}
            </optgroup>
          )}
          {rest.length > 0 && (
            <optgroup label={t('wishlist.REPLACES_OTHERS')}>
              {rest.map(option)}
            </optgroup>
          )}
        </select>
      </div>
    </>
  );
}

function TextField(props: {
  name: string;
  label: string;
  value: string;
  maxlength: number;
  placeholder: string;
  type?: 'text' | 'url';
  inputmode?: 'decimal' | 'numeric';
  errors?: string[];
  /** htmx attributes a typed value sends somewhere (the brand's size hint). */
  refresh?: Record<string, string>;
  /** A cell of a FIELD_GRID: it may shrink below its input's own width. */
  cell?: boolean;
}) {
  const id = `garment-${props.name}`;
  return (
    <FormField
      id={id}
      label={props.label}
      messages={props.errors}
      class={props.cell ? 'min-w-0' : undefined}
    >
      <input
        {...inputAttributes(id, 'w-full', props.errors)}
        type={props.type ?? 'text'}
        inputmode={props.inputmode}
        name={props.name}
        value={props.value}
        maxlength={props.maxlength}
        placeholder={props.placeholder}
        {...props.refresh}
      />
    </FormField>
  );
}

/** Identical copies (three white tees): a number stepper, 1 to QUANTITY_MAX. */
function QuantityField(props: { value: string; errors?: string[] }) {
  return (
    // items-start: the label hugs its text instead of stretching over the
    // row, so the narrow field, not a 24 px label strip, is the tap (#1210).
    <FormField
      id="garment-quantity"
      label={t('QUANTITY')}
      messages={props.errors}
      class="items-start"
    >
      <input
        {...inputAttributes('garment-quantity', 'w-28', props.errors)}
        type="number"
        name="quantity"
        min="1"
        max={QUANTITY_MAX}
        step="1"
        inputmode="numeric"
        value={props.value}
      />
      <span class="text-xs text-muted mt-1">{t('QUANTITY_HINT')}</span>
    </FormField>
  );
}

/** Wears before a wash: the category's default, a count, or never. */
function WashAfterField(props: { value: string }) {
  const options: { value: string; label: string }[] = [
    { value: '', label: t('WASH_AFTER_DEFAULT') },
    ...WASH_AFTER_CHOICES.map((wears) => ({
      value: String(wears),
      label:
        wears === 1
          ? t('WASH_AFTER_EVERY')
          : t('WASH_AFTER_WEARS', { count: wears }),
    })),
    { value: String(NEVER_WASH), label: t('WASH_AFTER_NEVER') },
  ];
  return (
    <div class="flex flex-col">
      <label class="label" for="garment-wash-after">
        <span class="label-text">{t('WASH_AFTER')}</span>
      </label>
      <select
        id="garment-wash-after"
        name="washAfterWears"
        class="select select-bordered w-full"
      >
        {options.map((option) => (
          <option value={option.value} selected={option.value === props.value}>
            {option.label}
          </option>
        ))}
      </select>
    </div>
  );
}

/** The condition chips and what is wrong (kept only with a problem). */
function ConditionFields({ care }: { care: CareFormValues }) {
  return (
    <div class="flex flex-col gap-2">
      <span class="label">
        <span class="label-text">{t('CONDITION')}</span>
      </span>
      <div class="chip-row">
        {CONDITIONS.map((condition) => (
          <input
            type="radio"
            name="condition"
            value={condition}
            class="btn btn-sm rounded-full"
            aria-label={valueLabel('condition', condition)}
            checked={condition === care.condition}
          />
        ))}
      </div>
      <input
        type="text"
        name="conditionNote"
        value={care.conditionNote}
        maxlength={CARE_NOTE_MAX}
        placeholder={t('CONDITION_NOTE_PLACEHOLDER')}
        aria-label={t('CONDITION_NOTE')}
        class="input input-bordered w-full"
      />
    </div>
  );
}

function TextArea(props: {
  name: string;
  label: string;
  value: string;
  placeholder: string;
}) {
  const id = `garment-${props.name}`;
  return (
    <FormField id={id} label={props.label}>
      <textarea
        id={id}
        name={props.name}
        class="textarea textarea-bordered w-full"
        rows={3}
        maxlength={TEXT_MAX}
        placeholder={props.placeholder}
      >
        {/* The parser drops a textarea's first line break: this one, not the text's. */}
        {`\n${props.value}`}
      </textarea>
    </FormField>
  );
}

/**
 * One checkbox per built-in colour (the form's `color` fields), in a
 * searchable dropdown whose summary shows the ticked colours as pills.
 * Every pill is rendered here, hidden unless its colour is ticked, with the
 * count: views/assets/page/color-picker.ts only shows and hides them as the
 * ticks change, and without it the field is still a working list. A posted
 * value outside the list (a hand-made request) is refused by the server and
 * named in the message, never rendered as an option.
 */
function ColorPicker(props: { selected: string[]; errors?: string[] }) {
  const selected = new Set(props.selected);
  const count = GARMENT_COLORS.filter((color) => selected.has(color)).length;
  return (
    <div class="flex flex-col w-full min-w-0">
      <span class="label">
        <span class="label-text">{t('COLOR')}</span>
      </span>
      <details class="color-ms w-full min-w-0" {...colorPicker()}>
        <summary>
          <span class="ms-pills">
            <span
              class="ms-placeholder"
              {...colorPickerPart('placeholder')}
              hidden={count > 0}
            >
              {t('SELECT_COLOR')}
            </span>
            {GARMENT_COLORS.map((color) => (
              <span
                class="ms-pill badge badge-ghost"
                {...colorPill(color)}
                hidden={!selected.has(color)}
              >
                <span class="capitalize">{color}</span>
              </span>
            ))}
          </span>
          <Icon paths="m6 9 6 6 6-6" class="ms-chevron size-4" weight="2" />
        </summary>
        {/* A zero-height anchor: the open list overlays the fields below. */}
        <div class="relative h-0">
          <div class="ms-dropdown">
            <label class="ms-search">
              <Icon
                paths={[
                  'M19 11a8 8 0 1 1-16 0 8 8 0 0 1 16 0Z',
                  'M21 21l-4.35-4.35',
                ]}
                class="size-3.5 shrink-0"
                weight="2"
              />
              <input
                class="ms-search-input"
                placeholder={t('SEARCH_COLORS')}
                aria-label={t('SEARCH_COLORS')}
                autocomplete="off"
                {...colorPickerPart('search')}
              />
            </label>
            <div class="ms-options">
              {GARMENT_COLORS.map((color) => (
                <label class="ms-option" {...colorOption(color)}>
                  <input
                    type="checkbox"
                    name="color"
                    value={color}
                    checked={selected.has(color)}
                  />
                  <span class="capitalize">{color}</span>
                </label>
              ))}
            </div>
            <div class="ms-empty" {...colorPickerPart('empty')} hidden>
              {t('NO_MATCHES')}
            </div>
            <div class="ms-footer">
              <span class="ms-count">
                <span {...colorPickerPart('count')}>{count}</span>{' '}
                {t('SELECTED')}
              </span>
              <button
                type="button"
                class="ms-clear"
                {...colorPickerPart('clear')}
              >
                {t('CLEAR_ALL')}
              </button>
            </div>
          </div>
        </div>
      </details>
      <FieldMessages id="garment-color" messages={props.errors} />
    </div>
  );
}
