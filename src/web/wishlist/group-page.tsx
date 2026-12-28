import { Card } from '../card';
import type { BestOutfits, OutfitCount } from '../../wardrobe/goes-with';
import { needUndoIsOwners } from '../../wardrobe/suggestions';
import { PhotoSet, viewerTrigger, enlargeLabel } from '../files/photo-viewer';
import type { ClosetGarment } from '../gallery/queries';
import { unlocksText } from '../gallery/goes-with';
import { ideaName } from '../gallery/ideas';
import { t } from '../i18n';
import { suggestingAgentName } from '../write-origin';
import { PageShell } from '../layout/page-shell';
import { AskAgent } from '../requests/ask-sheet';
import { OutfitCollage } from '../outfits/collage';
import { type AgentOutfit, standingOf } from '../outfits/proposals';
import { BrandSizeNote } from '../sizes/views';
import { SnapStrip, SnapStripsInit, snapItem } from '../strip/snap-strip';
import type { ViewContext } from '../view-context';
import { categoryLabel } from '../wardrobe/garment';
import { priceCheckedOn } from '../wardrobe/listed-price';
import { garmentUrl, needUrl, sessionUrl, wardrobeUrl } from '../wardrobe/urls';
import { BoughtItLink } from './bought-it';
import { type AgentPick, type NeedDetail, sharedUnlocks } from './inbox';
import { reviewList, reviewPlace } from './review';
import { ReviewNeeds, ReviewSteps } from './review-list';
import {
  ChooseForm,
  type DecisionToastState,
  DecisionToastView,
  FromAgent,
  NeedFacts,
  NeedLink,
  NotForMe,
  OptionRating,
  PriceAgainstBudget,
  ProductPhoto,
  reasonText,
  setAsideText,
  UndoForm,
} from './suggestion-parts';
import { THUMB_ROW } from '../layout/columns';

export interface NeedPageModel {
  detail: NeedDetail;
  viewOwner: number | undefined;
  /** Every decision, unlocks and best outfits: the owner's alone. */
  isOwner: boolean;
  /** "Bought it" on the chosen pick: the owner and a MANAGE grantee. */
  canEdit: boolean;
  /** `?option=`: the option centred first (a thumb tapped in the inbox). */
  option: number | undefined;
  toast: DecisionToastState | undefined;
}

const PHOTO_SET = 'need-options';

/** The viewer's set: the options' photos in strip order. */
function viewerPhotos(options: readonly AgentPick[]) {
  return options.flatMap((pick) =>
    pick.photo
      ? [
          {
            photo: pick.photo,
            alt: pickName(pick),
            variant: 'original' as const,
          },
        ]
      : [],
  );
}

function pickName(pick: { name: string | null; category: string }): string {
  return pick.name ?? categoryLabel(pick.category);
}

/** The chosen pick alone; else an open need's options; else none. */
function shownPicks(
  { need, options }: NeedDetail,
  chosen: AgentPick | undefined,
): NeedDetail['options'] {
  if (chosen) return [chosen];
  return need.status === 'open' ? options : [];
}

/**
 * GET /wardrobe/wishlist/needs/:id, a need's decision screen (#333; the
 * review queue's detail since #1393, docs/plans/2026-12-15-session-
 * review.md, sections 4.2 and 4.3): the need, its budget and the agent's
 * reasoning in full, its place in its session ("4 of 12" between the
 * previous and the next need), then its options in the agent's order. On
 * a phone a snap strip, one card centred with the next peeking; from `lg`
 * the session's needs as the list on the left (PageShell's `review`
 * layout, the session page's own list) and the options side by side. Each
 * card: the photo (the shared viewer), the agent's pick marked on its rank
 * 1, price against the budget, the size to buy, Unlocks N (only where the
 * options differ), the brand size note, the agent's note in full, **This
 * one** (the card's one primary), then View product, Details and Not for
 * me in place, and its best outfits with the closet under it. A chosen
 * need shows its pick with Bought it; a need set aside, Undo. This one,
 * Not for me and Not this need send no `returnTo`, so the route leads on
 * to the session's next need still waiting (decided(), inbox-routes.tsx);
 * an Undo comes back here.
 */
export function NeedPage(props: { ctx: ViewContext; model: NeedPageModel }) {
  const { ctx, model } = props;
  const { need, options, setAside, sessionNeeds } = model.detail;
  const self = needUrl(need.id, model.viewOwner);
  const chosen =
    need.status === 'resolved'
      ? need.picks.find((pick) => pick.id === need.resolvedGarmentId)
      : undefined;
  const shown = shownPicks(model.detail, chosen);
  // The same count on every option (zero included) decides nothing: none shown.
  const shared = sharedUnlocks(shown, model.detail.judged);
  const list = reviewList(sessionNeeds);
  const place = reviewPlace(list, need.id);
  return (
    <PageShell
      ctx={ctx}
      name="need"
      bar={{
        title: need.name,
        back: sessionUrl(need.sessionId, model.viewOwner),
      }}
      layout="review"
      aside={
        <ReviewNeeds
          list={list}
          viewOwner={model.viewOwner}
          current={need.id}
        />
      }
      asideLabel={t('agent.review.LIST_LABEL', { title: need.sessionTitle })}
      body={{ gap: 5 }}
      overlays={<DecisionToastView toast={model.toast} returnTo={self} />}
    >
      <header class="flex flex-col gap-2 pointer-coarse:gap-3">
        <div class="flex flex-wrap items-center gap-2">
          <FromAgent agent={need.agent} />
          <NeedState model={model} chosen={chosen} />
        </div>
        {need.lookingFor && (
          <NeedLink
            label={t('mark.LOOKING_FOR')}
            name={pickName(need.lookingFor)}
            href={garmentUrl(need.lookingFor.id, model.viewOwner)}
          />
        )}
        <NeedFacts budget={need.budget} options={options.length} />
        {need.note && (
          <p class="text-sm whitespace-pre-line break-words" data-need-note="">
            {need.note}
          </p>
        )}
        {place && <ReviewSteps place={place} viewOwner={model.viewOwner} />}
        {/* The need's one Ask (#1396: the inbox's per-card ones went); a
            request is its asker's, about their own need. */}
        {model.isOwner && (
          <AskAgent
            subject={{ kind: 'need', id: need.id }}
            label={need.name}
            class="self-start"
          />
        )}
      </header>
      {shown.length > 0 && (
        <>
          <PhotoSet id={PHOTO_SET} photos={viewerPhotos(shown)} />
          <SnapStrip
            size="peek"
            label={t('agent.OPTIONS_LABEL', { need: need.name })}
            listbox={false}
            desktop="grid"
            tapThrough
            class="pb-2"
            attributes={{ 'data-need-options': '' }}
          >
            {shown.map((pick, index) => (
              <OptionCard
                model={model}
                pick={pick}
                chosen={pick === chosen}
                selected={
                  model.option === undefined
                    ? index === 0
                    : pick.id === model.option
                }
                self={self}
                showUnlocks={!shared}
                timeZone={ctx.timeZone}
              />
            ))}
          </SnapStrip>
          <SnapStripsInit />
        </>
      )}
      {need.status === 'open' && options.length === 0 && (
        <p class="text-sm text-muted" data-no-options="">
          {t('agent.NO_OPTIONS_LEFT')}
        </p>
      )}
      <SetAsidePicks model={model} picks={setAside} self={self} />
      {model.isOwner && need.status === 'open' && (
        <footer class="flex flex-wrap items-start gap-2 border-t border-base-300 pt-4">
          <BoughtDifferent needId={need.id} />
          <NotForMe
            action={needUrl(need.id, undefined, '/dismiss')}
            label={t('agent.NOT_THIS_NEED')}
            subject={need.name}
          />
        </footer>
      )}
    </PageShell>
  );
}

/**
 * "Bought a different one": the closet form for this need (`?forNeed=`).
 * The need's, so on C only: in its foot while open, beside Bought it once
 * a pick is chosen.
 */
function BoughtDifferent({ needId }: { needId: number }) {
  return (
    <a
      href={wardrobeUrl(undefined, { forNeed: needId }, '/wardrobe/new')}
      class="btn btn-ghost btn-sm self-start"
    >
      {t('agent.BOUGHT_DIFFERENT')}
    </a>
  );
}

/** Where the need stands when it is not open: chosen, bought, set aside or withdrawn (with Undo). */
/** "Unlocks 23 outfits": the owner's closet decides between options; nothing for a grantee. */
function Unlocks({ count }: { count: OutfitCount | undefined }) {
  if (!count) return null;
  return (
    <span
      class="text-xs text-muted"
      data-unlocks={`${count.outfits}${count.capped ? '+' : ''}`}
    >
      {unlocksText(count)}
    </span>
  );
}

function NeedState(props: {
  model: NeedPageModel;
  chosen: AgentPick | undefined;
}) {
  const { model, chosen } = props;
  const { need } = model.detail;
  const self = needUrl(need.id, model.viewOwner);
  if (need.status === 'dismissed') {
    return (
      <div
        class="flex flex-wrap items-center gap-2 w-full"
        data-need-state="dismissed"
      >
        <span class="badge badge-soft badge-neutral">
          {need.withdrawnBy
            ? setAsideText(need)
            : t('agent.NEED_SET_ASIDE', {
                reason: reasonText(need.dismissedReason),
              })}
        </span>
        {/* Set aside with its session: its session's Undo brings it back. */}
        {model.isOwner && needUndoIsOwners(need) && (
          <UndoForm
            action={needUrl(need.id, undefined, '/undo')}
            returnTo={self}
            primary
          />
        )}
      </div>
    );
  }
  if (need.status !== 'resolved') return null;
  if (chosen) {
    return (
      <span class="badge badge-soft badge-success" data-need-state="chosen">
        {t('agent.CHOSEN')}
      </span>
    );
  }
  // Settled by a purchase: the garment bought, a pick or a different one.
  return need.resolver ? (
    <a
      href={garmentUrl(need.resolver.id, model.viewOwner)}
      class="badge badge-soft badge-success"
      data-need-state="bought"
    >
      {t('agent.BOUGHT', { name: pickName(need.resolver) })}
    </a>
  ) : null;
}

function OptionCard(props: {
  model: NeedPageModel;
  pick: AgentPick;
  chosen: boolean;
  selected: boolean;
  self: string;
  showUnlocks: boolean;
  timeZone: string;
}) {
  const { model, pick, chosen, self } = props;
  const { need, judged, brandSizes } = model.detail;
  const best = judged?.get(pick.id);
  return (
    <Card
      as="article"
      variant="content"
      bodyClass="p-3 gap-2 flex-1"
      {...snapItem({
        value: String(pick.id),
        selected: props.selected,
        size: 'peek',
        listbox: false,
        desktop: 'grid',
      })}
      data-option={String(pick.id)}
    >
      {pick.photo ? (
        <button
          type="button"
          class="block w-full"
          aria-label={enlargeLabel(pick.name)}
          {...viewerTrigger(PHOTO_SET, pick.photo, 'original')}
        >
          <ProductPhoto
            photo={pick.photo}
            category={pick.category}
            alt={pickName(pick)}
            eager={props.selected}
          />
        </button>
      ) : (
        <ProductPhoto photo={null} category={pick.category} alt="" />
      )}
      {pick.rank === 1 && !chosen && (
        <span
          class="badge badge-soft badge-primary self-start"
          data-agent-pick=""
        >
          {t('agent.review.PICK_BADGE', {
            agent: suggestingAgentName(need.agent),
          })}
        </span>
      )}
      <div>
        <h2 class="font-semibold break-words">{pickName(pick)}</h2>
        {pick.brand && <p class="text-sm text-muted">{pick.brand}</p>}
      </div>
      <PriceAgainstBudget
        listedPrice={pick.listedPrice}
        regularPrice={pick.regularPrice}
        currency={pick.currency}
        checkedOn={priceCheckedOn(pick.priceCheckedAt, props.timeZone)}
        budget={need.budget}
      />
      <OptionRating rating={pick.rating} reviewCount={pick.reviewCount} />
      {pick.size && (
        <p class="text-sm" data-pick-size="">
          {t('agent.review.SIZE', { size: pick.size })}
        </p>
      )}
      {model.isOwner && props.showUnlocks && <Unlocks count={best} />}
      {brandSizes && (
        <BrandSizeNote note={brandSizes(pick.brand)} size="text-xs" clamp />
      )}
      {pick.note && (
        <p class="text-sm whitespace-pre-line break-words" data-pick-note="">
          {pick.note}
        </p>
      )}
      {/* At the card's foot, so This one lines up across the columns. */}
      <div class="mt-auto flex flex-col gap-2">
        <OptionActions model={model} pick={pick} chosen={chosen} self={self} />
        {model.detail.sessionOutfits && (
          <InSessionOutfits
            outfits={model.detail.sessionOutfits}
            pickId={pick.id}
            sessionId={need.sessionId}
          />
        )}
        {best && <BestOutfitRows best={best} pickId={pick.id} />}
      </div>
    </Card>
  );
}

/**
 * The card's one primary (This one, or Bought it once chosen) and its
 * secondaries in a row: the product, its page, and Not for me in place.
 * A VIEW grantee reads; a MANAGE grantee may buy the chosen one.
 */
function OptionActions(props: {
  model: NeedPageModel;
  pick: AgentPick;
  chosen: boolean;
  self: string;
}) {
  const { model, pick, chosen, self } = props;
  const { need } = model.detail;
  return (
    <div class="flex flex-col gap-2 pointer-coarse:gap-3 pt-1">
      {model.isOwner && !chosen && (
        <ChooseForm action={garmentUrl(pick.id, undefined, '/choose')} />
      )}
      {chosen && model.canEdit && (
        <BoughtItLink
          href={garmentUrl(pick.id, model.viewOwner, '/bought')}
          class="btn btn-primary btn-block"
        />
      )}
      {chosen && model.isOwner && <BoughtDifferent needId={need.id} />}
      <div class="flex flex-wrap items-start gap-1 pointer-coarse:gap-y-2.5">
        {pick.sourceUrl && (
          <a
            href={pick.sourceUrl}
            target="_blank"
            rel="noopener noreferrer"
            class="btn btn-ghost btn-sm"
          >
            {t('VIEW_PRODUCT')} ↗
          </a>
        )}
        <a
          href={garmentUrl(pick.id, model.viewOwner)}
          class="btn btn-ghost btn-sm"
        >
          {t('agent.DETAILS')}
        </a>
        {model.isOwner && !chosen && (
          <NotForMe
            action={garmentUrl(pick.id, undefined, '/dismiss')}
            subject={pickName(pick)}
          />
        )}
        {model.isOwner && chosen && (
          <UndoForm
            action={needUrl(need.id, undefined, '/undo')}
            returnTo={self}
            label={t('agent.UNDO_CHOICE')}
          />
        )}
      </div>
    </div>
  );
}

/**
 * "In 2 of this session's outfits" (#1395, plan section 4.2): the agent's
 * outfits of the need's session holding this option, set-aside ones left
 * out, joined in memory on `pieces[].id`; each thumb links to its card on
 * the session's page. The owner's alone.
 */
function InSessionOutfits(props: {
  outfits: readonly AgentOutfit[];
  pickId: number;
  /** The need's session: whose page the thumbs open (the owner's own). */
  sessionId: number;
}) {
  const holding = props.outfits.filter(
    (item) =>
      standingOf(item) !== 'set-aside' &&
      item.pieces.some((piece) => piece.id === props.pickId),
  );
  if (holding.length === 0) return null;
  return (
    <div class="flex flex-col gap-1 pt-1" data-in-session-outfits="">
      <p class="text-xs text-muted">
        {holding.length === 1
          ? t('outfits.agent.IN_OUTFITS_ONE')
          : t('outfits.agent.IN_OUTFITS', { count: holding.length })}
      </p>
      <ul class={THUMB_ROW}>
        {holding.map((item) => (
          <li>
            <a
              href={`${sessionUrl(props.sessionId, undefined)}#agent-outfit-${item.id}`}
              aria-label={item.name || t('UNTITLED_OUTFIT')}
              data-in-session-outfit={String(item.id)}
            >
              <OutfitCollage
                size="cell"
                decorative
                garments={item.pieces.map((piece) =>
                  piece.id === props.pickId
                    ? { ...piece, marks: ['to-buy' as const] }
                    : { ...piece, marks: [] },
                )}
              />
            </a>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Its best outfits with the closet, the pick marked to buy: rows under the card. */
function BestOutfitRows(props: {
  best: BestOutfits<ClosetGarment>;
  pickId: number;
}) {
  if (props.best.best.length === 0) return null;
  return (
    <div class="flex flex-col gap-1 pt-1">
      <p class="text-xs text-muted">{t('agent.BEST_LABEL')}</p>
      <ul class={THUMB_ROW} data-best-outfits="">
        {props.best.best.map((idea) => (
          <li title={ideaName(idea.garments)}>
            <OutfitCollage
              size="cell"
              garments={idea.garments.map((garment) =>
                garment.id === props.pickId
                  ? { ...garment, marks: ['to-buy' as const] }
                  : garment,
              )}
            />
          </li>
        ))}
      </ul>
    </div>
  );
}

/** The need's picks set aside, each with its reason, and Undo while the need is open. */
function SetAsidePicks(props: {
  model: NeedPageModel;
  picks: readonly AgentPick[];
  self: string;
}) {
  const { model, picks, self } = props;
  if (picks.length === 0) return null;
  const open = model.detail.need.status === 'open';
  return (
    <details
      class="collapse collapse-arrow bg-base-100 border border-base-300"
      data-need-set-aside=""
    >
      <summary class="collapse-title text-sm font-medium">
        {picks.length === 1
          ? t('agent.SET_ASIDE_ONE')
          : t('agent.SET_ASIDE_COUNT', { count: picks.length })}
      </summary>
      <ul class="collapse-content flex flex-col divide-y divide-base-300">
        {picks.map((pick) => (
          <li
            class="flex items-center gap-3 py-2"
            data-set-aside={`pick:${pick.id}`}
          >
            <div class="min-w-0 flex-1">
              <a
                href={garmentUrl(pick.id, model.viewOwner)}
                class="link link-hover text-sm font-medium break-words"
              >
                {pickName(pick)}
              </a>
              <p class="text-xs text-muted">
                {setAsideText(pick)}
                {pick.dismissedNote && ` · ${pick.dismissedNote}`}
              </p>
            </div>
            {model.isOwner && open && (
              <UndoForm
                action={garmentUrl(pick.id, undefined, '/undo')}
                returnTo={self}
                ariaLabel={`${t('agent.UNDO')}: ${pickName(pick)}`}
              />
            )}
          </li>
        ))}
      </ul>
    </details>
  );
}
