import type { Child } from 'hono/jsx';
import { garmentMarks } from '../../wardrobe/marks';
import { PostForm } from '../form';
import { GarmentCapsules } from '../capsules/garment-capsules';
import type { GarmentCapsule } from '../capsules/queries';
import { DayTime } from '../day-time';
import { AvoidedPartners } from '../gallery/avoided';
import { GoesWithSection } from '../gallery/goes-with';
import type { GoesWithCloset } from '../gallery/ideas';
import type { AvoidedPartner } from '../gallery/queries';
import { AgentBadge } from '../agent-badge';
import { t } from '../i18n';
import { GarmentMark } from '../layout/garment-mark';
import { AskAgent } from '../requests/ask-sheet';
import { PageShell } from '../layout/page-shell';
import {
  CameraIcon,
  PHOTO_ACCEPT,
  PhotoLibraryIcon,
  SavedToast,
  StripFlags,
} from '../layout/parts';
import { Sheet, SheetCancel, sheetOpener } from '../layout/sheet';
import { GarmentOutfitsStrip } from '../outfits/garment-outfits';
import type { GarmentOutfits } from '../outfits/queries';
import {
  type PublicShare,
  PublicSharePanel,
  ShareLinkButton,
} from '../share/share-button';
import { StyleThisLink } from '../styling/style-this';
import {
  closesMenu,
  MASK_EDITOR_IDS,
  maskEditorTexts,
  pageModule,
  photoPick,
} from '../page-contract';
import type { ViewContext } from '../view-context';
import { inCapsulesRow } from './garment-context';
import {
  type WearPanel,
  WearSection,
  WhereaboutsSection,
} from '../wears/wear-section';
import type { SuggestionContext } from '../wishlist/inbox';
import type { AgentLabel } from '../write-origin';
import type { GarmentRef } from '../wishlist/queries';
import {
  DecisionToastMessage,
  type DecisionToastState,
  SUBJECT_FLAG,
} from '../wishlist/suggestion-parts';
import { type PieceNeed, PieceOptions } from '../wishlist/piece-options';
import { SuggestionSection } from '../wishlist/suggestion-section';
import type { BrandSize } from '../sizes/queries';
import { BrandSizeNote } from '../sizes/views';
import { categoryLabel, priceLabel } from './garment';
import { GarmentCondition } from './garment-condition';
import { GarmentPhotoView, PHOTO_SHEET_ID, RedoCutout } from './garment-photo';
import { RepairLogSection } from './repair-log';
import type { RepairLog } from './repairs';
import { BoughtItLink } from '../wishlist/bought-it';
import { fabricWeightLabel, valueLabel } from './labels';
import { ListedPrice, priceCheckedOn } from './listed-price';
import type { GarmentDetail } from './queries';
import {
  destinationParams,
  garmentUrl,
  mergeUrl,
  needUrl,
  wardrobeUrl,
  WISHLIST_PATH,
} from './urls';

export interface GarmentPageModel {
  garment: GarmentDetail;
  /** The wardrobe's capsules, and whether the garment is in each. */
  capsules: GarmentCapsule[];
  /** The shared wardrobe it is in; undefined for the requester's own. */
  viewOwner: number | undefined;
  /**
   * The wear line, Wore today and Washed: the owner's and a MANAGE
   * partner's (#680), with the owner's record (and away) the owner's alone.
   */
  wear: WearPanel | undefined;
  /** The garment this one replaces (a wishlist item's, or a bought one's). */
  replaces: GarmentRef | undefined;
  /** Wishlist items that would replace this closet garment. */
  replacedBy: { id: number; name: string | null; category: string }[];
  /**
   * The outfit gallery's side of the garment (#9): "Style this" for a
   * closet garment (anyone's who sees it: Styling browses a shared
   * wardrobe), and the garments it is never paired with (the owner's).
   */
  styling: { canStyle: boolean; avoided: AvoidedPartner[] };
  /**
   * "Goes with my closet" (#18b): a wishlist item against the closet, the
   * owner's alone. Undefined for a grantee and for anything not on the
   * wishlist.
   */
  goesWith: GoesWithCloset | undefined;
  /**
   * The owner's size in a wishlist item's brand (#24), under the facts.
   * Undefined for a grantee and for anything not on the wishlist.
   */
  brandSize: BrandSize | undefined;
  /**
   * "In N outfits" (#84): the owner's outfits that hold it, private like
   * outfits. Undefined for a grantee and for a wishlist item.
   */
  outfits: GarmentOutfits | undefined;
  /**
   * The repair and alteration log (#23), the owner's own record like the
   * wears. Undefined for a grantee and for a wishlist item.
   */
  repairs: RepairLog | undefined;
  /** Edit, photo, mask, condition and "Bought it": the owner and a MANAGE grantee. */
  canEdit: boolean;
  /** Archive, restore and delete: the owner only. */
  canDelete: boolean;
  /** Background removal is on (CUTOUT_ENABLED). */
  cutoutsEnabled: boolean;
  justCreated: boolean;
  /** A repeat of a new garment's post landed here: the first one saved it. */
  justRepeatedSave: boolean;
  justSavedPhoto: boolean;
  /** A rotate landed here: the photo sheet opens again for the next turn. */
  justRotatedPhoto: boolean;
  justBought: boolean;
  justLoggedRepair: boolean;
  /** "Add a copy" from a new garment's form (#20) landed here. */
  justAddedCopy: boolean;
  /** A duplicate was merged into this garment (#1439). */
  justMerged: boolean;
  /**
   * The agent's suggestion (#333): its note, its need and where it stands
   * (SuggestionSection); undefined for any other garment.
   */
  suggestion: SuggestionContext | undefined;
  /** A looked-for piece's need with its options, or what was bought for it (#1535). */
  pieceNeed: PieceNeed | undefined;
  /** The agent that made it over MCP, as the viewer may see it (#822). */
  agent: AgentLabel | null;
  /** An agent decision made on this page landed here: its toast. */
  decided: DecisionToastState | undefined;
}

/** The one-shot flags the garment page's toasts read (GarmentPageQuery). */
const GARMENT_PAGE_FLAGS = [
  'created',
  'alreadySaved',
  'photoSaved',
  'photoRotated',
  'bought',
  'repairSaved',
  'copyAdded',
  'merged',
  'decided',
  SUBJECT_FLAG,
] as const;

/**
 * GET /wardrobe/:id (redesign plan, "Garment page"; #84): the hero, the
 * facts, the wear line with the primary actions, the property chips, the
 * capsules row, "In N outfits", then the details and care; "Shared
 * publicly" under the summary while it has a public link. Everything
 * else (edit, photo, clone, share, archive, delete) is in the app bar's ⋯
 * menu; the photo is taken or chosen in a sheet. A `split` page (#1068):
 * the hero is the subject, first on a phone and left and sticky from lg,
 * with the rest beside it.
 */
export function GarmentPage(props: {
  ctx: ViewContext;
  model: GarmentPageModel;
}) {
  const { ctx, model } = props;
  const { garment } = model;
  const title = garment.name ?? categoryLabel(garment.category);
  return (
    <PageShell
      ctx={ctx}
      name="garment"
      bar={{
        title,
        back: backUrl(garment, model.viewOwner),
        actions: <GarmentMenu ctx={ctx} model={model} />,
      }}
      layout="split"
      // An agent's option leads with its price and decision (#1399): the
      // photo gives way so they are on a phone's first screen.
      subjectBelowLg={model.suggestion ? 'compact' : 'first'}
      aside={
        // The mask editor (views/assets/page/mask-editor.ts) binds here, on
        // every visit (page-mount.ts), for whoever may change a photo: the
        // cutout polling swaps the pencil inside, never the slot.
        <div
          id="garment-photo-slot"
          {...(model.canEdit && garment.photo ? pageModule('mask-editor') : {})}
        >
          <GarmentPhotoView
            garment={garment}
            viewOwner={model.viewOwner}
            canEdit={model.canEdit}
          />
        </div>
      }
      body={{ gap: 6 }}
      overlays={
        <>
          <PhotoTools model={model} />
          <Toasts model={model} />
        </>
      }
    >
      <Summary model={model}>
        {model.suggestion && (
          <SuggestionSection
            garment={garment}
            suggestion={model.suggestion}
            isOwner={model.canDelete}
            canEdit={model.canEdit}
            viewOwner={model.viewOwner}
          />
        )}
        {model.pieceNeed && (
          <PieceOptions
            pieceId={garment.id}
            piece={model.pieceNeed}
            isOwner={model.canDelete}
            viewOwner={model.viewOwner}
          />
        )}
      </Summary>
      {/* Anyone who sees the garment may ask about it, a grantee too (#1286). */}
      <AskAgent subject={{ kind: 'garment', id: garment.id }} label={title} />
      {model.canEdit && (
        <PublicSharePanel siteUrl={ctx.siteUrl} share={publicShareOf(model)} />
      )}
      <Replacement model={model} />
      {/* A wishlist item is not in the closet: it has no condition, wears
            or outfits until "Bought it" (the route reads none); what it
            has is how it would go with the closet, and the capsules it is
            to buy for (#1454) until set aside. */}
      {/* A found piece is not to buy any more: nothing to weigh up. */}
      {!garment.found && <GoesWithSection goesWith={model.goesWith} />}
      {inCapsulesRow(garment) && (
        <GarmentCapsules
          garmentId={garment.id}
          capsules={model.capsules}
          viewOwner={model.viewOwner}
          canEdit={model.canEdit}
        />
      )}
      {model.outfits && <GarmentOutfitsStrip outfits={model.outfits} />}
      <AvoidedPartners
        garmentId={garment.id}
        partners={model.styling.avoided}
      />
      <GarmentDetails garment={garment} timeZone={ctx.timeZone} />
      <Care model={model} />
    </PageShell>
  );
}

/**
 * Under the hero: where it is when not in the closet, the facts, the wear
 * line with the primary actions (the owner's; anyone else's actions
 * alone), `children` (an agent's option: its price and the decision, above
 * the chips, so a phone's first screen holds them, #1399), and the property
 * chips.
 */
function Summary({
  model,
  children,
}: {
  model: GarmentPageModel;
  children?: Child;
}) {
  const { garment } = model;
  return (
    <section class="flex flex-col gap-4" aria-label={t('garment.SUMMARY')}>
      <div class="flex flex-col gap-2">
        <StatusMark model={model} />
        {model.agent && (
          <p>
            <AgentBadge
              agent={model.agent}
              byAgent={model.garment.suggestedAt !== null}
            />
          </p>
        )}
        <FactsLine garment={garment} />
        <BrandSizeNote note={model.brandSize} />
      </div>
      {model.wear ? (
        <WearSection garment={garment} panel={model.wear} />
      ) : (
        <PrimaryActions model={model} />
      )}
      {children}
      <PropertyChips garment={garment} />
    </section>
  );
}

/**
 * The care label (anyone's who sees the garment: a garment property), then
 * for an owned garment the condition, and the owner's "Where it is" and
 * repair log.
 */
function Care({ model }: { model: GarmentPageModel }) {
  const { garment } = model;
  return (
    <>
      <CareLabelSection garment={garment} />
      {garment.status !== 'wishlist' && (
        <GarmentCondition
          garment={garment}
          viewOwner={model.viewOwner}
          canEdit={model.canEdit}
        />
      )}
      {/* Away is the owner's record, like the wear count (#680). */}
      {model.wear?.record && <WhereaboutsSection garment={garment} />}
      {model.repairs && (
        <RepairLogSection garmentId={garment.id} log={model.repairs} />
      )}
    </>
  );
}

/**
 * The care label (#23): each instruction the label gives, in the label's
 * order, and the free-text care notes; nothing when neither is set.
 */
function CareLabelSection({ garment }: { garment: GarmentDetail }) {
  const instructions = (
    [
      ['careWash', garment.careWash],
      ['careBleach', garment.careBleach],
      ['careDry', garment.careDry],
      ['careIron', garment.careIron],
      ['careDryClean', garment.careDryClean],
    ] as const
  ).flatMap(([property, value]) =>
    value === null ? [] : [valueLabel(property, value)],
  );
  if (instructions.length === 0 && !garment.washingDetails) return null;
  return (
    <section id="garment-care" aria-labelledby="garment-care-title">
      <h2 id="garment-care-title" class="text-sm text-muted mb-2">
        {t('care.LABEL')}
      </h2>
      {instructions.length > 0 && (
        <ul class="flex flex-wrap gap-2">
          {instructions.map((instruction) => (
            <li class="badge badge-outline">{instruction}</li>
          ))}
        </ul>
      )}
      {garment.washingDetails && (
        <p class="whitespace-pre-line text-sm mt-2">{garment.washingDetails}</p>
      )}
    </section>
  );
}

/**
 * For whoever may change the photo: the photo sheet, and with a photo the
 * mask editor (bound on #garment-photo-slot, above).
 */
function PhotoTools({ model }: { model: GarmentPageModel }) {
  if (!model.canEdit) return null;
  const { garment } = model;
  return (
    <>
      {/* After a rotate (?photoRotated=1) the sheet opens again, so repeated
          quarter turns are one tap each; StripFlags drops the flag, so a
          reload does not reopen it. */}
      <PhotoSheet
        garment={garment}
        viewOwner={model.viewOwner}
        cutoutsEnabled={model.cutoutsEnabled}
        opensOnLoad={model.justRotatedPhoto}
      />
      {garment.photo && <MaskEditorDialog />}
    </>
  );
}

/** The one-shot toasts after a create, a photo, "Bought it" or a logged repair. */
function Toasts({ model }: { model: GarmentPageModel }) {
  return (
    <>
      {model.justCreated && (
        <SavedToast id="garment-saved-toast" text={t('GARMENT_SAVED')} />
      )}
      {model.justRepeatedSave && (
        <SavedToast
          id="garment-already-saved-toast"
          text={t('GARMENT_ALREADY_SAVED')}
        />
      )}
      {model.justSavedPhoto && (
        <SavedToast id="photo-saved-toast" text={t('PHOTO_SAVED')} />
      )}
      {model.justBought && (
        <SavedToast id="bought-toast" text={t('wishlist.BOUGHT_TOAST')} />
      )}
      {model.justLoggedRepair && (
        <SavedToast id="repair-saved-toast" text={t('care.REPAIR_SAVED')} />
      )}
      {model.justAddedCopy && (
        <SavedToast id="copy-added-toast" text={t('lookalikes.COPY_ADDED')} />
      )}
      {model.justMerged && (
        <SavedToast id="merged-toast" text={t('merge.MERGED')} />
      )}
      <DecisionToastMessage
        toast={model.decided}
        returnTo={garmentUrl(model.garment.id, model.viewOwner)}
      />
      <StripFlags names={GARMENT_PAGE_FLAGS} />
    </>
  );
}

/**
 * The back arrow: to its need's decision screen for an agent pick on the
 * wishlist, to the wishlist for any other wishlist item, else the grid.
 */
function backUrl(garment: GarmentDetail, viewOwner: number | undefined) {
  if (garment.status === 'wishlist' && garment.suggestionGroupId !== null) {
    return needUrl(garment.suggestionGroupId, viewOwner);
  }
  return wardrobeUrl(
    viewOwner,
    {},
    garment.status === 'wishlist' ? WISHLIST_PATH : '/wardrobe',
  );
}

/**
 * Where the garment is when it is not the closet: to buy, looked for, or
 * archived.
 * Status only: the owner's away and wash state are the wear section's,
 * just below.
 */
function StatusMark({ model }: { model: GarmentPageModel }) {
  // Neither to buy nor to find any more: PieceOptions says what it became.
  if (model.garment.found) return null;
  const marks = garmentMarks(
    {
      status: model.garment.status,
      lookingFor: model.garment.lookingFor,
    },
    { ownerView: model.wear !== undefined },
  );
  if (marks.length === 0) return null;
  // A block of its own, so the column's stretch never widens the badge.
  return (
    <p>
      <GarmentMark marks={marks} />
    </p>
  );
}

/**
 * The facts line: "Red Wing · Boots · Iron Ranger · 9 · 3 identical", what
 * is set of the brand, the category and type, the size and the copies.
 */
function FactsLine({ garment }: { garment: GarmentDetail }) {
  const facts: Child[] = [
    garment.brand,
    // capitalize is for a custom category stored lower case; a type's
    // label is already written as it should read.
    <span class="capitalize">{categoryLabel(garment.category)}</span>,
    garment.type && valueLabel('type', garment.type),
    garment.size,
    garment.quantity > 1 && t('QUANTITY_VALUE', { quantity: garment.quantity }),
  ].filter(Boolean);
  return (
    <p class="text-muted">
      {facts.map((fact, index) => (
        <>
          {index > 0 && ' · '}
          {fact}
        </>
      ))}
    </p>
  );
}

/**
 * The primary actions for whoever has no wear line (the owner's own is in
 * WearSection, with Wore today and Washed): "Style this" on a closet
 * garment, "Bought it" on a wishlist item for the owner and a MANAGE
 * grantee. Nothing when neither applies.
 */
function PrimaryActions({ model }: { model: GarmentPageModel }) {
  const { garment, viewOwner } = model;
  // The owner decides on an agent pick in its own section, Bought it among them.
  const buy =
    model.canEdit &&
    garment.status === 'wishlist' &&
    !garment.found &&
    !(model.canDelete && model.suggestion);
  if (!model.styling.canStyle && !buy) return null;
  return (
    <div class="flex flex-wrap gap-2">
      {model.styling.canStyle && (
        <StyleThisLink garmentId={garment.id} viewOwner={viewOwner} />
      )}
      {buy && (
        <BoughtItLink
          href={garmentUrl(garment.id, viewOwner, '/bought')}
          class="btn btn-primary flex-1"
          noteClass="basis-full"
        />
      )}
    </div>
  );
}

/** The garment's public link and where Share and Stop post (#669). */
function publicShareOf(model: GarmentPageModel): PublicShare {
  const { garment, viewOwner } = model;
  return {
    type: 'garment',
    shareableId: garment.shareableId,
    shareUrl: garmentUrl(garment.id, viewOwner, '/share'),
    stopUrl: garmentUrl(garment.id, viewOwner, '/share/stop'),
  };
}

/**
 * The ⋯ menu in the app bar: what the requester may do, and nothing else.
 * Edit, the photo sheet and Share for the owner and a MANAGE grantee;
 * Clone for anyone who can see the garment (the copy lands in their own
 * wardrobe); archive or restore, and delete, for the owner
 * (OwnerMenuItems). Buttons and links only: a form inside a daisyUI
 * menu item loses its styling.
 */
function GarmentMenu({
  ctx,
  model,
}: {
  ctx: ViewContext;
  model: GarmentPageModel;
}) {
  const { garment, viewOwner } = model;
  return (
    <details class="dropdown dropdown-end" id="garment-menu">
      <summary
        class="btn btn-ghost btn-circle text-xl"
        aria-label={t('MORE_ACTIONS')}
      >
        ⋯
      </summary>
      <ul class="menu dropdown-content bg-base-100 rounded-box shadow-lg z-20 w-56 p-2">
        {model.canEdit && (
          <li>
            <a href={garmentUrl(garment.id, viewOwner, '/edit')}>
              {t('garment.EDIT')}
            </a>
          </li>
        )}
        {model.canEdit && (
          <li>
            <button
              type="button"
              {...sheetOpener(PHOTO_SHEET_ID)}
              // The menu closes as the sheet opens over it.
              {...closesMenu()}
            >
              {photoActionLabel(garment)}
            </button>
          </li>
        )}
        <li>
          <a href={garmentUrl(garment.id, viewOwner, '/clone')}>
            {t('garment.CLONE')}
          </a>
        </li>
        {model.canEdit && (
          <li>
            <ShareLinkButton
              siteUrl={ctx.siteUrl}
              share={publicShareOf(model)}
              variant="menu"
            />
          </li>
        )}
        {model.canDelete && <OwnerMenuItems model={model} />}
      </ul>
    </details>
  );
}

/**
 * The owner's items of the ⋯ menu: archive (a closet garment) or restore
 * (an archived one), and delete (a wishlist item's is "Remove from
 * wishlist": it has no history to keep). An agent pick on the wishlist is
 * never deleted (it is the agent's feedback: Not for me sets it aside), and a
 * bought one may be Returned (archived, its need open again; #333).
 */
function OwnerMenuItems({ model }: { model: GarmentPageModel }) {
  const { garment, viewOwner } = model;
  const wishlist = garment.status === 'wishlist';
  const suggestion = garment.suggestedAt !== null;
  return (
    <>
      {garment.status === 'closet' && (
        <li>
          <button
            type="button"
            hx-post={garmentUrl(garment.id, viewOwner, '/archive')}
            hx-confirm={t('CONFIRM_ARCHIVE')}
          >
            {t('ARCHIVE')}
          </button>
        </li>
      )}
      {garment.status === 'closet' && suggestion && (
        <li>
          <button
            type="button"
            hx-post={garmentUrl(garment.id, viewOwner, '/returned')}
            hx-confirm={t('agent.CONFIRM_RETURNED')}
          >
            {t('agent.RETURNED_IT')}
          </button>
        </li>
      )}
      {!wishlist && (
        <li>
          <a href={mergeUrl(garment.id)}>{t('merge.MENU')}</a>
        </li>
      )}
      {garment.status === 'archived' && (
        <li>
          <button
            type="button"
            hx-post={garmentUrl(garment.id, viewOwner, '/restore')}
            hx-confirm={t('CONFIRM_RESTORE')}
          >
            {t('RESTORE')}
          </button>
        </li>
      )}
      {!(wishlist && suggestion) && (
        <li>
          <button
            type="button"
            class="text-error"
            hx-delete={garmentUrl(garment.id, viewOwner)}
            hx-confirm={t(
              wishlist ? 'wishlist.CONFIRM_REMOVE' : 'CONFIRM_DELETE',
            )}
          >
            {t(wishlist ? 'wishlist.REMOVE' : 'DELETE')}
          </button>
        </li>
      )}
    </>
  );
}

/**
 * The set properties as one row of chips ("Warmth: Light · Casual · 6 oz ·
 * 203 gsm · Cotton · Short sleeve"); nothing when none is set.
 */
function PropertyChips({ garment }: { garment: GarmentDetail }) {
  const words = (
    [
      ['formality', garment.formality],
      ['pattern', garment.pattern],
      ['fit', garment.fit],
      ['sleeve', garment.sleeve],
      ['length', garment.length],
    ] as const
  ).flatMap(([property, value]) =>
    value === null ? [] : [valueLabel(property, value)],
  );
  const chips = [
    ...(garment.warmth === null
      ? []
      : [`${t('PROPERTY_WARMTH')}: ${valueLabel('warmth', garment.warmth)}`]),
    ...words,
    ...(garment.fabricWeight === null
      ? []
      : [fabricWeightLabel(garment.fabricWeight)]),
    ...(garment.materials ?? []).map((material) =>
      valueLabel('materials', material),
    ),
    ...(garment.waterResistant ? [t('WATER_RESISTANT_YES')] : []),
  ];
  if (chips.length === 0) return null;
  return (
    <ul class="flex flex-wrap gap-2" aria-label={t('MORE_DETAILS')}>
      {chips.map((chip) => (
        <li class="badge badge-outline">{chip}</li>
      ))}
    </ul>
  );
}

/**
 * The rest, a plain list: what the facts line leaves out (colours, the
 * maker's colour name, how the sizes run, the retailer and style code, the
 * listed price (a sale's regular price struck through beside it) and the
 * price paid, each in its currency, when it was acquired, notes) and the
 * product link. Nothing when none is set. The care notes are the care
 * label's (CareLabelSection).
 */
function GarmentDetails({
  garment,
  timeZone,
}: {
  garment: GarmentDetail;
  timeZone: string;
}) {
  // Absent for a VIEW grantee (`private`, #680): none of these rows shows.
  const {
    listedPrice,
    regularPrice,
    currency,
    priceCheckedAt,
    pricePaid,
    paidCurrency,
    lookingForBudget,
    notes,
  } = garment;
  const rows = [
    garment.colors && (
      <Detail label={t('COLOR')}>
        <span class="capitalize">{garment.colors.join(', ')}</span>
      </Detail>
    ),
    garment.colorName && (
      <Detail label={t('COLOR_NAME')}>{garment.colorName}</Detail>
    ),
    garment.sizeFit && (
      <Detail label={t('SIZE_FIT')}>
        {valueLabel('sizeFit', garment.sizeFit)}
      </Detail>
    ),
    garment.retailer && (
      <Detail label={t('RETAILER')}>{garment.retailer}</Detail>
    ),
    garment.styleCode && (
      <Detail label={t('STYLE_CODE')}>{garment.styleCode}</Detail>
    ),
    lookingForBudget && (
      <Detail label={t('wishlist.BUDGET')}>
        {priceLabel(lookingForBudget)}
      </Detail>
    ),
    listedPrice && currency && (
      <Detail label={t('LISTED_PRICE')}>
        <ListedPrice
          listedPrice={listedPrice}
          regularPrice={regularPrice}
          currency={currency}
          checkedOn={priceCheckedOn(priceCheckedAt, timeZone)}
        />
      </Detail>
    ),
    pricePaid && paidCurrency && (
      <Detail label={t('PRICE_PAID')}>
        {priceLabel(pricePaid, paidCurrency)}
      </Detail>
    ),
    garment.acquiredOn && (
      <Detail label={t('DATE_ACQUIRED')}>
        <DayTime day={garment.acquiredOn} kind="date" />
      </Detail>
    ),
    notes && (
      <Detail label={t('NOTES')} block>
        <p class="whitespace-pre-line">{notes}</p>
      </Detail>
    ),
  ].filter(Boolean);
  if (rows.length === 0 && !garment.sourceUrl) return null;
  return (
    <section aria-labelledby="garment-details-title">
      <h2 id="garment-details-title" class="text-sm text-muted mb-2">
        {t('garment.DETAILS')}
      </h2>
      <dl class="flex flex-col divide-y divide-base-300 text-sm">{rows}</dl>
      {garment.sourceUrl && (
        // Only ever http(s) (readSourceUrl, and the column's check). A new
        // tab, so the app stays where it was; noopener keeps the shop's page
        // from reaching back into this one, noreferrer from learning its URL.
        <a
          href={garment.sourceUrl}
          target="_blank"
          rel="noopener noreferrer"
          class="link link-primary text-sm inline-block mt-2"
        >
          {t('VIEW_PRODUCT')}
        </a>
      )}
    </section>
  );
}

function Detail(props: { label: string; block?: boolean; children: Child }) {
  return (
    <div
      class={
        props.block
          ? 'flex flex-col gap-1 py-2'
          : 'flex justify-between gap-4 py-2'
      }
    >
      <dt class="text-muted">{props.label}</dt>
      {/* min-w-0: a long retailer or style code wraps rather than widening the page. */}
      <dd class={props.block ? '' : 'text-right min-w-0 break-words'}>
        {props.children}
      </dd>
    </div>
  );
}

/**
 * The replacement links: what this garment replaces, the wishlist items that
 * would replace it, and on a garment marked "replace soon", for whoever may
 * add to the wishlist, "Find a replacement" (the wishlist's new form,
 * prefilled from this garment).
 */
function Replacement({ model }: { model: GarmentPageModel }) {
  const { garment, viewOwner, replaces, replacedBy } = model;
  const findable =
    model.canEdit &&
    garment.status === 'closet' &&
    garment.condition === 'replace_soon';
  if (!replaces && replacedBy.length === 0 && !findable) return null;
  const link = (ref: { id: number; name: string | null; category: string }) => (
    <a href={garmentUrl(ref.id, viewOwner)} class="link link-primary">
      {ref.name ?? categoryLabel(ref.category)}
    </a>
  );
  return (
    <section
      id="garment-replacement"
      class="flex flex-col gap-2 text-sm"
      aria-label={t('wishlist.REPLACEMENT')}
    >
      {replaces && (
        <p>
          {t('wishlist.REPLACEMENT_FOR')} {link(replaces)}
        </p>
      )}
      {replacedBy.length > 0 && (
        <p>
          {t('wishlist.ON_WISHLIST_TO_REPLACE')}{' '}
          {replacedBy.map((item, index) => (
            <>
              {index > 0 && ', '}
              {link(item)}
            </>
          ))}
        </p>
      )}
      {findable && (
        <a
          href={wardrobeUrl(
            viewOwner,
            destinationParams({ to: 'wishlist', replaces: garment.id }),
            '/wardrobe/new',
          )}
          class="btn btn-sm btn-outline self-start"
        >
          {t('wishlist.FIND_REPLACEMENT')}
        </a>
      )}
    </section>
  );
}

/** The photo sheet's title and the menu item that opens it. */
function photoActionLabel(garment: GarmentDetail): string {
  return t(garment.photo ? 'garment.CHANGE_PHOTO' : 'garment.ADD_PHOTO');
}

/**
 * The photo sheet (the ⋯ menu's Photo): take one with the camera or choose
 * one from the library. Choosing uploads at once: the photo is prepared on
 * the phone (`photoPick`), posted as a native multipart post
 * to POST /wardrobe/:id/photo, and its 303 reloads this page with
 * ?photoSaved=1, its cutout pending. Native, as the add sheet's and the
 * selfies': a refused photo (too large, not an image) is the error page,
 * where an htmx post dropped the 4xx and the sheet failed silently.
 * "Uploading…" shows while one is submitting (submit-once marks it
 * `data-submitting`; the two are the `upload` group, so the rotate form's
 * submit does not show it). With a photo, ↺ and ↻ too. The camera has an
 * input of its own: some Chrome/Android versions drop the Camera option
 * from the library input's chooser depending on its accept value
 * (upstream issue 99).
 */
function PhotoSheet(props: {
  garment: GarmentDetail;
  viewOwner: number | undefined;
  cutoutsEnabled: boolean;
  opensOnLoad: boolean;
}) {
  const action = garmentUrl(props.garment.id, props.viewOwner, '/photo');
  return (
    <Sheet
      id={PHOTO_SHEET_ID}
      kind="form"
      labelledBy="garment-photo-sheet-title"
      gap={3}
      dismiss="close"
      opensOnLoad={props.opensOnLoad}
    >
      <h2 id="garment-photo-sheet-title" class="font-bold text-lg">
        {photoActionLabel(props.garment)}
      </h2>
      <p class="text-sm text-muted">{t('garment.PHOTO_HINT')}</p>
      <div class="group/upload flex flex-col gap-3">
        <PhotoSource action={action} source="camera" />
        <PhotoSource action={action} source="library" />
        <p
          class="hidden items-center gap-2 text-sm group-has-[form[data-submitting]]/upload:flex"
          role="status"
        >
          <span class="loading loading-spinner loading-sm"></span>
          {t('garment.PHOTO_UPLOADING')}
        </p>
      </div>
      {props.garment.photo && (
        <RotateButtons
          action={garmentUrl(
            props.garment.id,
            props.viewOwner,
            '/photo/rotate',
          )}
        />
      )}
      <RedoCutout
        garment={props.garment}
        viewOwner={props.viewOwner}
        cutoutsEnabled={props.cutoutsEnabled}
      />
      <div class="modal-action mt-0">
        <SheetCancel />
      </div>
    </Sheet>
  );
}

/**
 * One way in to the sheet: a button-styled label over its file input
 * (`relative`: the sr-only input must not escape the sheet, see Gotchas),
 * in a form of its own, so an empty input never posts beside the chosen
 * one. Disabled offline, like every PostForm.
 */
function PhotoSource(props: { action: string; source: 'camera' | 'library' }) {
  const camera = props.source === 'camera';
  const Icon = camera ? CameraIcon : PhotoLibraryIcon;
  return (
    <PostForm action={props.action} multipart>
      <label
        class="relative btn btn-outline w-full justify-start gap-3"
        data-photo-source={props.source}
      >
        <Icon class="size-5" />
        {t(camera ? 'garment.PHOTO_CAMERA' : 'garment.PHOTO_LIBRARY')}
        <input
          type="file"
          id={camera ? 'photoCaptureInput' : 'photoInput'}
          name="photo"
          accept={PHOTO_ACCEPT}
          capture={camera ? 'environment' : undefined}
          class="sr-only"
          {...photoPick()}
        />
      </label>
    </PostForm>
  );
}

/**
 * ↺ and ↻ (#199): one native post whose submitter names the direction
 * (submit-once disables the buttons a tick after the submit, so its
 * `direction` still posts), 303 back to the page with the turned photo
 * and this sheet open again (?photoRotated=1, REOPEN_PHOTO_SHEET).
 * "Rotating…" while it submits (submit-once's `data-submitting` on the
 * form, the `rotate` group). Disabled offline.
 */
function RotateButtons(props: { action: string }) {
  const turns = [
    { direction: 'left', glyph: '↺', label: t('garment.ROTATE_LEFT') },
    { direction: 'right', glyph: '↻', label: t('garment.ROTATE_RIGHT') },
  ] as const;
  return (
    <PostForm action={props.action} class="group/rotate flex flex-col gap-3">
      <div class="flex gap-3">
        {turns.map((turn) => (
          <button
            type="submit"
            name="direction"
            value={turn.direction}
            class="btn btn-outline flex-1 gap-2"
            data-rotate={turn.direction}
          >
            <span aria-hidden="true" class="text-lg leading-none">
              {turn.glyph}
            </span>
            {turn.label}
          </button>
        ))}
      </div>
      <p
        class="hidden items-center gap-2 text-sm group-data-submitting/rotate:flex"
        role="status"
      >
        <span class="loading loading-spinner loading-sm"></span>
        {t('garment.PHOTO_ROTATING')}
      </p>
    </PostForm>
  );
}

/** The two brushes, erase first and pressed: the module flips `aria-pressed`. */
const MASK_BRUSHES = [
  { id: 'erase', label: 'MASK_BRUSH_ERASE', pressed: true },
  { id: 'restore', label: 'MASK_BRUSH_RESTORE', pressed: false },
] as const;

/** The brush radius in screen pixels, from a fine edge to a wide sweep. */
const MASK_BRUSH_SIZE = { min: '4', max: '80', value: '20' } as const;

/**
 * The mask editor (views/assets/page/mask-editor.ts), opened by the pencil
 * on the photo. The brushes are toggles whose `aria-pressed` the module
 * keeps; the canvas takes no touch gestures, so a stroke paints rather than
 * scrolling the sheet.
 */
function MaskEditorDialog() {
  const ids = MASK_EDITOR_IDS;
  return (
    <Sheet
      id={ids.dialog}
      kind="dialog"
      labelledBy="mask-editor-title"
      gap={4}
      boxClass="w-full max-w-lg p-4"
      dismiss="close"
    >
      <h3 id="mask-editor-title" class="font-bold text-lg">
        {t('MASK_EDITOR_TITLE')}
      </h3>
      <div class="flex flex-wrap items-center gap-3">
        <div class="join">
          {MASK_BRUSHES.map((brush) => (
            <button
              type="button"
              id={ids[brush.id]}
              class={`join-item btn btn-sm${brush.pressed ? ' btn-active' : ''}`}
              aria-pressed={String(brush.pressed)}
            >
              {t(brush.label)}
            </button>
          ))}
        </div>
        <label class="flex items-center gap-2 flex-1 min-w-32">
          <span class="text-xs text-muted shrink-0">
            {t('MASK_BRUSH_SIZE')}
          </span>
          <input
            id={ids.size}
            class="range range-xs flex-1"
            type="range"
            {...MASK_BRUSH_SIZE}
          />
        </label>
      </div>
      <div class="flex flex-wrap gap-3">
        <button id={ids.undo} type="button" class="btn btn-sm" disabled>
          {t('MASK_EDITOR_UNDO')}
        </button>
        <button id={ids.showWhole} type="button" class="btn btn-sm">
          {t('MASK_EDITOR_SHOW_WHOLE')}
        </button>
        <div class="flex gap-3">
          <button id={ids.zoomIn} type="button" class="btn btn-sm">
            {t('MASK_EDITOR_ZOOM_IN')}
          </button>
          <button id={ids.zoomOut} type="button" class="btn btn-sm" disabled>
            {t('MASK_EDITOR_ZOOM_OUT')}
          </button>
        </div>
      </div>
      <div class="rounded-box border border-base-300 bg-base-200 overflow-auto">
        <canvas
          id={ids.canvas}
          class="mask-checkerboard block max-w-full mx-auto cursor-crosshair touch-none"
        ></canvas>
      </div>
      <p
        id={ids.error}
        role="alert"
        class="text-error text-sm empty:hidden"
        {...maskEditorTexts({
          failed: t('MASK_EDITOR_FAILED'),
          gone: t('MASK_EDITOR_GONE'),
          notSaved: t('MASK_EDITOR_NOT_SAVED'),
          notOpened: t('MASK_EDITOR_NOT_OPENED'),
          discardQuestion: t('MASK_EDITOR_DISCARD_QUESTION'),
          discard: t('MASK_EDITOR_DISCARD'),
        })}
      ></p>
      <div class="modal-action mt-0">
        <button id={ids.skip} type="button" class="btn btn-ghost btn-sm">
          {t('MASK_EDITOR_SKIP')}
        </button>
        <button id={ids.accept} type="button" class="btn btn-primary btn-sm">
          <span
            id={ids.busy}
            class="loading loading-spinner loading-xs"
            aria-hidden="true"
            hidden
          ></span>
          {t('MASK_EDITOR_ACCEPT')}
        </button>
      </div>
    </Sheet>
  );
}
