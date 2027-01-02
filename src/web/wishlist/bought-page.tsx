import type { FieldErrors } from '../auth/validation';
import { proposalUrl } from '../housekeeping/urls';
import { t } from '../i18n';
import { FormPage } from '../layout/form-page';
import { FormField, inputAttributes } from '../form-field';
import type { ViewContext } from '../view-context';
import { categoryLabel } from '../wardrobe/garment';
import { garmentUrl } from '../wardrobe/urls';
import { PRICE_INPUT_MAX } from '../wardrobe/garment-input';
import type { BoughtField } from './purchase-input';
import type { GarmentRef } from './queries';

export interface BoughtModel {
  garment: { id: number; name: string | null; category: string };
  viewOwner: number | undefined;
  /**
   * As the form shows them: today and the listed price in its currency, or
   * what was posted. A blank price is recorded as not known (#1441).
   */
  values: {
    acquiredOn: string;
    pricePaid: string;
    paidCurrency: string;
    /** The replaced garment's box ticked: what an agent's proposal asked, or what was posted. */
    archiveReplaced: boolean;
  };
  /**
   * The closet garment it replaces, offered for the archive; undefined when
   * there is none still in the closet, or the requester may not archive
   * (a grantee: archiving is the owner's).
   */
  archivable: GarmentRef | undefined;
  /**
   * An agent's bought proposal this form confirms (#1384): it comes back to
   * the proposal, and its post (`?proposal=`) records the decision.
   */
  proposal?: number;
  /** The order item the purchase settles (#25): its post (`?order=`) marks it added. */
  order?: number;
  errors?: FieldErrors<BoughtField>;
}

/**
 * GET /wardrobe/:id/bought: "Bought it" for a wishlist item. The day it was
 * bought (today) and the price paid (the listed price) prefilled, and, when
 * it replaces a garment still in the closet, a checkbox to archive that one
 * too, unchecked: the old one is never archived without asking. From an
 * agent's bought proposal (`proposal`) the values are what it proposed,
 * the box ticked if it asked, and the post confirms the proposal. From an
 * order (`order`) they are its day and price. In the
 * shared add/edit frame (`FormPage`: a native post, disabled offline, #411);
 * a refusal re-renders this page with a 400.
 */
export function BoughtPage(props: { ctx: ViewContext; model: BoughtModel }) {
  const { ctx, model } = props;
  const { garment, values, errors = {} } = model;
  const name = garment.name ?? categoryLabel(garment.category);
  return (
    <FormPage
      ctx={ctx}
      title={t('wishlist.BOUGHT_TITLE', { name })}
      back={
        model.proposal === undefined
          ? garmentUrl(garment.id, model.viewOwner)
          : proposalUrl(model.proposal)
      }
      action={garmentUrl(garment.id, model.viewOwner, '/bought', {
        proposal: model.proposal,
        order: model.order,
      })}
      submitLabel={t('wishlist.MOVE_TO_CLOSET')}
      intro={
        <p class="text-sm text-base-content/70 mb-4">
          {t('wishlist.BOUGHT_INTRO')}
        </p>
      }
    >
      <FormField
        id="bought-acquired"
        label={t('DATE_ACQUIRED')}
        messages={errors.acquiredOn}
      >
        <input
          {...inputAttributes('bought-acquired', 'w-full', errors.acquiredOn)}
          type="date"
          name="acquiredOn"
          value={values.acquiredOn}
        />
      </FormField>
      <FormField
        id="bought-price"
        label={t('PRICE_PAID')}
        messages={errors.pricePaid}
      >
        <input
          {...inputAttributes('bought-price', 'w-full', errors.pricePaid)}
          type="text"
          inputmode="decimal"
          name="pricePaid"
          value={values.pricePaid}
          maxlength={PRICE_INPUT_MAX}
          placeholder={t('PRICE_PLACEHOLDER')}
        />
      </FormField>
      {/* The listing's currency, the price paid's until #1452 lets it be chosen. */}
      <input type="hidden" name="paidCurrency" value={values.paidCurrency} />
      {model.archivable && (
        <label class="label cursor-pointer justify-start gap-3 whitespace-normal">
          <input
            type="checkbox"
            name="archiveReplaced"
            value="1"
            class="checkbox checkbox-sm"
            checked={values.archiveReplaced}
          />
          <span class="label-text">
            {t('wishlist.ARCHIVE_REPLACED', {
              name:
                model.archivable.name ??
                categoryLabel(model.archivable.category),
            })}
          </span>
        </label>
      )}
    </FormPage>
  );
}
