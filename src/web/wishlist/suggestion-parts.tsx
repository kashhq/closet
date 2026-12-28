import type { IsoDate } from '../../calendar-date';
import type { OutfitCount } from '../../wardrobe/goes-with';
import {
  budgetFit,
  type DismissReason,
  OWNER_DISMISS_REASONS,
  type OwnerDismissReason,
} from '../../wardrobe/suggestions';
import { OfflineNote, PostForm } from '../form';
import { needsNetwork } from '../page-contract';
import { FormField } from '../form-field';
import { Sheet, SheetCancel, sheetOpener } from '../layout/sheet';
import { imageUrl, type SignablePhotoRef } from '../files/image-url';
import { unlocksText } from '../gallery/goes-with';
import { t, type Translated } from '../i18n';
import {
  type AgentLabel,
  agentName,
  suggestingAgentName,
} from '../write-origin';
import { GarmentSilhouette, SavedToast, StripFlags } from '../layout/parts';
import { priceLabel } from '../wardrobe/garment';
import { ListedPrice } from '../wardrobe/listed-price';
import { garmentUrl, needUrl, sessionUrl } from '../wardrobe/urls';
import { outfitUrl } from '../outfits/urls';
import { lenientRowId } from '../schemas';

/**
 * What the agent inbox (inbox-page.tsx), a need's decision screen
 * (group-page.tsx) and a suggestion's own page (suggestion-section.tsx)
 * share: the decision forms, each a native PostForm posting to the one
 * writer's routes (suggestion-routes.tsx) with the page to come back to,
 * and the lines that say where a pick stands. Every form needs the
 * network: offline it is disabled with the app's reason, never queued.
 */

/** The flag a decision's 303 carries back, read once for its toast (StripFlags). */
export const DECISION_FLAG = 'decided';

/**
 * `?subject=`: the id of what the decision took (a pick, a need, an outfit,
 * a session), its toast's Undo target (#1394). Which of the four the toast
 * says (UNDO_OF), so one flag serves every landing page.
 */
export const SUBJECT_FLAG = 'subject';

const DECISION_TOASTS = [
  'choose',
  'love',
  'love-chose',
  'change',
  'save',
  'dismiss',
  'dismiss-need',
  'dismiss-outfit',
  'undo',
  'returned',
  'look-again',
  'boughtFor',
  'session-set-aside',
  'session-done',
  'session-undo',
] as const;
export type DecisionToast = (typeof DECISION_TOASTS)[number];

/** What a decision's Undo posts to: each has an `/undo` route. */
export type UndoKind = 'pick' | 'need' | 'outfit' | 'session';

/**
 * The decisions whose toast carries their Undo (plan sections 6.3 and 7,
 * "every decision's toast carries its Undo"), and what it undoes: This one
 * is its need's (undo-group restores the options it set aside), Not for
 * me on an option the pick's, Not this need the need's, an outfit's Not
 * for me the outfit's (reconsider), a session's Set aside and Done the
 * session's. Used by the routes, to say which id `?subject=` carries.
 */
const UNDO_OF: Partial<Record<DecisionToast, UndoKind>> = {
  choose: 'need',
  dismiss: 'pick',
  'dismiss-need': 'need',
  'dismiss-outfit': 'outfit',
  'session-set-aside': 'session',
  'session-done': 'session',
};

export function undoKindOf(toast: DecisionToast): UndoKind | undefined {
  return UNDO_OF[toast];
}

/** The `/undo` route of what a decision took. */
function undoAction({ kind, id }: { kind: UndoKind; id: number }): string {
  switch (kind) {
    case 'pick':
      return garmentUrl(id, undefined, '/undo');
    case 'need':
      return needUrl(id, undefined, '/undo');
    case 'outfit':
      return `${outfitUrl(id)}/undo`;
    case 'session':
      return sessionUrl(id, undefined, '/undo');
  }
}

/**
 * The toast a page's `?decided=` and `?subject=` ask for (URL state, so
 * anything else is no toast, and a malformed subject no Undo, never a
 * 400), with its Undo when the decision has one (UNDO_OF): one tap, no
 * confirm, the Undo is the safety. The owner alone decides, so only the
 * owner lands here with one.
 */
export interface DecisionToastState {
  toast: DecisionToast;
  undo: { kind: UndoKind; id: number } | undefined;
}

export function decisionToastOf(
  flag: string | undefined,
  subject?: string,
): DecisionToastState | undefined {
  const toast = DECISION_TOASTS.find((known) => known === flag);
  if (!toast) return undefined;
  const kind = UNDO_OF[toast];
  const id = lenientRowId(subject);
  return {
    toast,
    undo: kind === undefined || id === undefined ? undefined : { kind, id },
  };
}

/** Why something was set aside, as the owner reads it; null for one the plans' review set aside before #337 (its words are the note). */
export function reasonText(reason: DismissReason | null): Translated {
  return t(`agent.reason.${reason ?? 'none'}`);
}

/**
 * What took a row off the list, as the owner reads it: "Withdrawn by
 * <agent>" (#1358, the label the reader may see, "Agent" once its token is
 * gone), else the owner's or the app's reason.
 */
export function setAsideText(row: {
  dismissedReason: DismissReason | null;
  withdrawnBy: AgentLabel | null;
}): Translated {
  return row.withdrawnBy
    ? t('agent.WITHDRAWN_BY', { agent: agentName(row.withdrawnBy) })
    : reasonText(row.dismissedReason);
}

/**
 * The page a decision comes back to, checked again by the route
 * (safeReturnTo). None: the route leads on to the session's next need
 * still waiting (the need page's This one and Not for me, #1393).
 */
function ReturnTo({ path }: { path: string | undefined }) {
  if (path === undefined) return null;
  return <input type="hidden" name="returnTo" value={path} />;
}

/** "This one": the card's one primary action. */
export function ChooseForm(props: { action: string; returnTo?: string }) {
  return (
    <PostForm action={props.action} offlineNote={t('agent.DECIDE_OFFLINE')}>
      <ReturnTo path={props.returnTo} />
      <button type="submit" class="btn btn-primary btn-block">
        {t('agent.THIS_ONE')}
      </button>
    </PostForm>
  );
}

/**
 * "Not for me" (or "Not this need right now"): a button opening the
 * decision in the app's `form` Sheet (a bottom sheet on a phone, the right
 * panel from lg, as Ask your agent), never in place: an option card's
 * rows are aligned with its neighbours' (a subgrid), so a form opened
 * inside one would open the same height of blank space in each of them
 * (#1394). The sheet: the reasons first, as one required choice (radio
 * chips), the note under them, optional, then one Send (plan section 7).
 * Two taps, so a stray tap on a reason sends nothing; the route still 400s
 * a post without one. The note is a textarea so Enter never sends. The
 * dialog sits in the card but shows in the top layer, so the carousel
 * keeps it. Its id comes from `action`, one form per action on a page.
 */
export function NotForMe(props: {
  action: string;
  returnTo?: string;
  /** The opener's and the sheet's words: "Not for me" unless said. */
  label?: string;
  /** The opener reads "× Not for me" (an outfit's: a way out, not a verdict). */
  crossed?: boolean;
  /** What is turned down (the option's, need's or outfit's name), under the sheet's title. */
  subject?: string;
  /** The reasons offered: the owner's for a pick or a need; OUTFIT_DISMISS_REASONS for an outfit. */
  reasons?: readonly OwnerDismissReason[];
}) {
  const id = `not-for-me${props.action.replace(/[^a-z0-9]+/gi, '-')}`;
  const titleId = `${id}-title`;
  const noteId = `${id}-note`;
  const subjectId = `${id}-subject`;
  const title = props.label ?? t('agent.NOT_FOR_ME');
  return (
    <div data-not-for-me="">
      {/* Disabled offline with its reason beside it (R7a's rule), like
          This one: no sheet is filled in only to find Send disabled. */}
      <button
        type="button"
        class="btn btn-ghost btn-sm"
        {...sheetOpener(id)}
        {...needsNetwork()}
      >
        {props.crossed ? `× ${title}` : title}
      </button>
      <OfflineNote text={t('agent.DECIDE_OFFLINE')} />
      <Sheet
        id={id}
        kind="form"
        labelledBy={titleId}
        describedBy={props.subject ? subjectId : undefined}
        gap={4}
        dismiss="close"
      >
        <header class="flex flex-col gap-1">
          <h2 id={titleId} class="font-semibold text-lg">
            {title}
          </h2>
          {props.subject && (
            <p id={subjectId} class="text-sm text-muted break-words">
              {props.subject}
            </p>
          )}
        </header>
        <PostForm action={props.action} class="flex flex-col gap-4">
          <ReturnTo path={props.returnTo} />
          <fieldset class="flex flex-col gap-1">
            <legend class="text-sm text-muted pb-1">
              {t('agent.NOT_FOR_ME_REASON')}
            </legend>
            <div class="chip-row">
              {(props.reasons ?? OWNER_DISMISS_REASONS).map((reason) => (
                <input
                  type="radio"
                  name="reason"
                  value={reason}
                  required
                  class="btn btn-sm rounded-full"
                  aria-label={reasonText(reason)}
                />
              ))}
            </div>
          </fieldset>
          <FormField id={noteId} label={t('agent.NOTE_LABEL')}>
            <textarea
              id={noteId}
              name="note"
              rows={2}
              maxlength={500}
              class="textarea textarea-bordered w-full"
            ></textarea>
          </FormField>
          <div class="modal-action mt-0">
            <SheetCancel />
            <button type="submit" class="btn btn-primary">
              {t('agent.NOT_FOR_ME_SEND')}
            </button>
          </div>
        </PostForm>
      </Sheet>
    </div>
  );
}

/** Undo: the set-aside list's rows, and the primary of a need or pick set aside. */
export function UndoForm(props: {
  action: string;
  returnTo: string;
  label?: string;
  primary?: boolean;
  /** Says what is undone to a screen reader, where the row's text is not beside it. */
  ariaLabel?: string;
}) {
  return (
    <PostForm action={props.action}>
      <ReturnTo path={props.returnTo} />
      <button
        type="submit"
        class={props.primary ? 'btn btn-primary' : 'btn btn-ghost btn-sm'}
        aria-label={props.ariaLabel}
      >
        {props.label ?? t('agent.UNDO')}
      </button>
    </PostForm>
  );
}

/** A found piece looked for again (#1535): the owner's, on the Wishlist and the piece's page. */
export function LookAgainForm(props: {
  pieceId: number;
  returnTo: string;
  ariaLabel?: string;
}) {
  return (
    <UndoForm
      action={garmentUrl(props.pieceId, undefined, '/look-again')}
      returnTo={props.returnTo}
      label={t('wishlist.LOOK_AGAIN')}
      ariaLabel={props.ariaLabel}
    />
  );
}

/**
 * "$280 · Within budget": the listed price, in its currency (on a sale the
 * regular price struck through beside it, ListedPrice), against the need's
 * budget (budgetFit: a price in another currency is not judged); nothing
 * when unpriced. `compact` (a thumb's line) says only "Over budget", the
 * exception worth a word in a small space.
 */
export function PriceAgainstBudget(props: {
  /** All absent for a reader without `private` (#680): nothing shows. */
  listedPrice?: string | null;
  regularPrice?: string | null;
  currency?: string | null;
  /** "as of <day>" after the price (ListedPrice); the need page's option card passes it. */
  checkedOn?: IsoDate | null;
  budget: string | null;
  class?: string;
  compact?: boolean;
}) {
  const { listedPrice: price, currency, budget } = props;
  if (!price || !currency) return null;
  const fit = budgetFit(price, currency, budget);
  const said = props.compact ? fit === 'over' : fit !== 'unknown';
  return (
    <p class={props.class ?? 'text-sm'} data-budget={fit}>
      <ListedPrice
        listedPrice={price}
        regularPrice={props.regularPrice}
        currency={currency}
        checkedOn={props.checkedOn}
        class="font-medium"
      />
      {said && (
        <span class={fit === 'over' ? 'text-warning' : 'text-success'}>
          {' · '}
          {t(fit === 'over' ? 'agent.OVER_BUDGET' : 'agent.WITHIN_BUDGET')}
        </span>
      )}
    </p>
  );
}

const REVIEW_COUNT_FORMAT = new Intl.NumberFormat('en-US');

/**
 * "4.7 out of 5 · 1,203 reviews": an option's rating at its shop and how
 * many reviews it rests on (#1452), either alone when the other is
 * unknown; nothing with neither. Not private (#680): a grantee reads it.
 */
export function OptionRating(props: {
  /** numeric(3, 2) as text ('4.70'). */
  rating: string | null;
  reviewCount: number | null;
}) {
  const { rating, reviewCount } = props;
  const parts = [
    rating !== null && t('agent.RATING', { rating: String(Number(rating)) }),
    reviewCount !== null &&
      (reviewCount === 1
        ? t('agent.REVIEWS_ONE')
        : t('agent.REVIEWS', {
            count: REVIEW_COUNT_FORMAT.format(reviewCount),
          })),
  ].filter(Boolean);
  if (parts.length === 0) return null;
  return (
    <p class="text-sm text-muted" data-option-rating="">
      {parts.join(' · ')}
    </p>
  );
}

/**
 * "Up to $300 · 3 options", and "Unlocks 50+ outfits each" when every
 * option unlocks the same (sharedUnlocks): a need's budget, how many
 * options are open, and the count once instead of on each option.
 */
export function NeedFacts(props: {
  budget: string | null;
  options: number;
  unlocks?: OutfitCount;
  class?: string;
}) {
  const { unlocks } = props;
  const facts = [
    props.budget && t('agent.UP_TO', { price: priceLabel(props.budget) }),
    props.options === 1
      ? t('agent.OPTIONS_ONE')
      : t('agent.OPTIONS', { count: props.options }),
    unlocks &&
      (props.options === 1
        ? unlocksText(unlocks)
        : t('agent.EACH', { unlocks: unlocksText(unlocks) })),
  ].filter(Boolean);
  return (
    <p
      class={props.class ?? 'text-sm text-muted'}
      data-unlocks-each={
        unlocks && `${unlocks.outfits}${unlocks.capped ? '+' : ''}`
      }
    >
      {facts.join(' · ')}
    </p>
  );
}

/**
 * The need a product is for: a muted label, then its name as a link to its
 * decision screen (a need's name is a phrase of its own, "A navy blazer",
 * never spliced into a sentence).
 */
export function NeedLink(props: {
  /** What the link is to; default: the need. */
  label?: string;
  name: string;
  href: string;
}) {
  return (
    <p class="text-xs" data-need-link="">
      <span class="text-muted uppercase tracking-wide">
        {props.label ?? t('agent.NEED')}
      </span>{' '}
      <a href={props.href} class="link link-hover break-words">
        {props.name}
      </a>
    </p>
  );
}

/**
 * A product's photo on the plinth, contained (a shop's photo, or its
 * cutout), or without one its role's silhouette: square at any width.
 */
export function ProductPhoto(props: {
  photo: SignablePhotoRef | null;
  category: string;
  alt: string;
  eager?: boolean;
}) {
  return (
    <span class="aspect-square w-full rounded-box bg-base-200 flex items-center justify-center p-2">
      {props.photo ? (
        <img
          src={imageUrl(props.photo, 'thumb')}
          alt={props.alt}
          class="max-h-full max-w-full object-contain"
          width="400"
          height="400"
          loading={props.eager ? undefined : 'lazy'}
          decoding="async"
        />
      ) : (
        <GarmentSilhouette
          category={props.category}
          class="size-10 text-faint"
          strokeWidth="1"
        />
      )}
    </span>
  );
}

/**
 * "From the agent": a suggestion's provenance, by its agent as the reader may
 * see it; null where none is (an own item's lone suggestion, 0040's rows).
 */
export function FromAgent({ agent }: { agent: AgentLabel | null }) {
  return (
    <span class="badge badge-soft badge-secondary" data-from-agent="">
      {t('agent.FROM', { agent: suggestingAgentName(agent) })}
    </span>
  );
}

/**
 * The toast a decision's 303 asks for, with its Undo (UNDO_OF) posted
 * through htmx (public/js/toast.js): the undo route answers it with its own
 * navigation and toast. `returnTo`: the page it lands on, without the
 * flags, where the Undo comes back to. The garment page says it among its
 * own toasts, so it strips the flags with its own list.
 */
export function DecisionToastMessage({
  toast,
  returnTo,
}: {
  toast: DecisionToastState | undefined;
  returnTo: string;
}) {
  if (!toast) return null;
  const { undo } = toast;
  return (
    <SavedToast
      id="decision-toast"
      text={t(`agent.toast.${toast.toast}`)}
      undo={
        undo && {
          label: t('agent.UNDO'),
          action: undoAction(undo),
          fields: { returnTo },
        }
      }
    />
  );
}

/** A landing page's decision toast, and the script that drops its flags. */
export function DecisionToastView(props: {
  toast: DecisionToastState | undefined;
  returnTo: string;
}) {
  return (
    <>
      <DecisionToastMessage {...props} />
      <StripFlags names={[DECISION_FLAG, SUBJECT_FLAG]} />
    </>
  );
}
