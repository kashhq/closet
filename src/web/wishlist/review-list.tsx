import { PostForm } from '../form';
import { imageUrl } from '../files/image-url';
import { t, type Translated } from '../i18n';
import { HangerIcon } from '../layout/parts';
import { categoryLabel, priceLabel } from '../wardrobe/garment';
import { needUrl } from '../wardrobe/urls';
import { type AgentLabel, suggestingAgentName } from '../write-origin';
import { type AgentPick, isOpenPick, type Need } from './inbox';
import {
  agentPick,
  chosenPick,
  firstLine,
  needStanding,
  type NeedStanding,
  type ReviewList,
  type ReviewPlace,
} from './review';
import { reasonText, setAsideText } from './suggestion-parts';

/**
 * A session's review list (#1393, plan sections 4.1 and 4.3): one row per
 * need in the agent's order, each a link to the need's page, saying where
 * it stands, its budget, its options' thumbs and the agent's pick with
 * the first line of its note. The session page's body on every width, and
 * the need page's `<nav>` beside the detail from lg (PageShell's `review`
 * layout): one component, so the two never drift.
 */

/** Options' thumbs a row shows; more are on the need's page. */
const ROW_THUMBS = 5;

/** Waiting on the owner stands out; settled reads as done; the rest stays quiet. */
const QUIET_BADGE = 'badge-ghost';
const DONE_BADGE = 'badge-soft badge-success';
const STANDING_BADGE: Readonly<Record<NeedStanding, string>> = {
  'to-decide': 'badge-soft badge-primary',
  looking: QUIET_BADGE,
  chosen: DONE_BADGE,
  bought: DONE_BADGE,
  'set-aside': QUIET_BADGE,
  withdrawn: QUIET_BADGE,
};

/** The options a row shows: the chosen one, else those still to choose between. */
function rowThumbs(
  standing: NeedStanding,
  open: readonly AgentPick[],
  chosen: AgentPick | undefined,
): readonly AgentPick[] {
  if (chosen) return [chosen];
  return standing === 'to-decide' ? open.slice(0, ROW_THUMBS) : [];
}

function standingText(standing: NeedStanding): Translated {
  return t(`agent.review.standing.${standing}`);
}

function pickName(pick: { name: string | null; category: string }): string {
  return pick.name ?? categoryLabel(pick.category);
}

export function ReviewNeeds(props: {
  list: ReviewList;
  viewOwner: number | undefined;
  /** The need whose page this is (`aria-current`): the need page's nav. */
  current?: number;
  /**
   * Where a still-looking row's one-tap Not now comes back to: the session
   * page's, for the owner; none in the need page's nav.
   */
  notNowReturnTo?: string;
}) {
  return (
    <ol class="flex flex-col divide-y divide-base-300" data-review-needs="">
      {props.list.needs.map((need) => (
        <NeedRow
          need={need}
          viewOwner={props.viewOwner}
          current={need.id === props.current}
          notNowReturnTo={props.notNowReturnTo}
        />
      ))}
    </ol>
  );
}

function NeedRow(props: {
  need: Need;
  viewOwner: number | undefined;
  current: boolean;
  notNowReturnTo: string | undefined;
}) {
  const { need } = props;
  const standing = needStanding(need);
  const open = need.picks.filter(isOpenPick);
  const chosen = chosenPick(need);
  const thumbs = rowThumbs(standing, open, chosen);
  return (
    <li
      class="flex items-start gap-2"
      data-need={String(need.id)}
      data-standing={standing}
    >
      <a
        href={needUrl(need.id, props.viewOwner)}
        class={`flex min-w-0 flex-1 flex-col gap-1.5 rounded-box px-2 py-3 no-underline hover:bg-base-200${props.current ? ' bg-base-200' : ''}`}
        aria-current={props.current ? 'page' : undefined}
      >
        <span class="flex items-start justify-between gap-2">
          <span class="font-semibold break-words min-w-0">{need.name}</span>
          <span class={`badge badge-sm shrink-0 ${STANDING_BADGE[standing]}`}>
            {standingText(standing)}
          </span>
        </span>
        {need.budget && (
          <span class="text-sm text-muted">
            {t('agent.UP_TO', { price: priceLabel(need.budget) })}
          </span>
        )}
        {thumbs.length > 0 && (
          <span class="flex gap-1.5" aria-hidden="true">
            {thumbs.map((pick) => (
              <RowThumb pick={pick} />
            ))}
          </span>
        )}
        <RowLine need={need} standing={standing} open={open} chosen={chosen} />
      </a>
      {props.notNowReturnTo !== undefined && standing === 'looking' && (
        <PostForm
          action={needUrl(need.id, undefined, '/dismiss')}
          class="py-3 pr-2"
        >
          <input type="hidden" name="returnTo" value={props.notNowReturnTo} />
          <button
            type="submit"
            name="reason"
            value="not_now"
            class="btn btn-ghost btn-sm"
            aria-label={t('agent.NOT_NOW_NEED', { need: need.name })}
          >
            {t('agent.review.NOT_NOW')}
          </button>
        </PostForm>
      )}
    </li>
  );
}

/** An option's photo, small, on the plinth: the row is the link, so the thumb says nothing to a reader. */
function RowThumb({ pick }: { pick: AgentPick }) {
  return (
    <span class="size-12 shrink-0 rounded-field bg-base-200 p-1 flex items-center justify-center">
      {pick.photo ? (
        <img
          src={imageUrl(pick.photo, 'thumb')}
          alt=""
          class="max-h-full max-w-full object-contain"
          width="48"
          height="48"
          loading="lazy"
          decoding="async"
        />
      ) : (
        <HangerIcon class="size-5 text-faint" strokeWidth="1" />
      )}
    </span>
  );
}

/**
 * The row's line of reasoning: the agent's pick and the first line of its
 * note while there is something to choose, else what settled the need.
 */
function RowLine(props: {
  need: Need;
  standing: NeedStanding;
  open: readonly AgentPick[];
  chosen: AgentPick | undefined;
}) {
  const { need, standing } = props;
  switch (standing) {
    case 'to-decide': {
      const pick = agentPick(props.open);
      if (!pick) return null;
      const reason = firstLine(pick.note);
      return (
        <span
          class="flex flex-col gap-0.5 text-sm"
          data-row-pick={String(pick.id)}
        >
          <span class="break-words">
            {t('agent.review.PICKED_BY', {
              agent: suggestingAgentName(need.agent),
            })}{' '}
            <span class="font-medium">{pickName(pick)}</span>
          </span>
          {reason && (
            <span class="text-muted line-clamp-2 break-words">{reason}</span>
          )}
        </span>
      );
    }
    case 'chosen':
      return props.chosen ? (
        <span class="text-sm break-words">
          {t('agent.review.YOU_CHOSE', { name: pickName(props.chosen) })}
        </span>
      ) : null;
    case 'bought':
      return need.resolver ? (
        <span class="text-sm break-words">
          {t('agent.BOUGHT', { name: pickName(need.resolver) })}
        </span>
      ) : null;
    case 'set-aside':
      return (
        <span class="text-sm text-muted break-words">
          {need.withdrawnBy
            ? setAsideText(need)
            : reasonText(need.dismissedReason)}
        </span>
      );
    case 'looking':
      return <span class="text-sm text-muted">{lookingText(need.agent)}</span>;
    case 'withdrawn':
      return null;
  }
}

function lookingText(agent: AgentLabel | null): Translated {
  return t('agent.review.LOOKING', { agent: suggestingAgentName(agent) });
}

/**
 * "3 of 12 needs decided, 15 outfits to look at": how far the review has
 * come, the outfits a link to where they are decided for the owner (the
 * page's own outfits, #1395), with a bar for the eye. Outfits needing a
 * replacement are the agent's, never counted (agentOutfitWaiting). The
 * session page's, over its review list, and the inbox's session card's
 * (#1397), over inboxSessionsSql's counts of the same rule.
 */
export function ReviewProgress(props: {
  /** Needs settled by the owner's word, of `total` (ReviewList's rule). */
  decided: number;
  total: number;
  outfitsWaiting: number;
  /** The page's outfits section: the owner's alone (a grantee reads the count). */
  outfitsHref: string | undefined;
}) {
  const { decided, total, outfitsWaiting } = props;
  if (total === 0 && outfitsWaiting === 0) return null;
  const outfits =
    outfitsWaiting === 1
      ? t('agent.review.OUTFITS_ONE')
      : t('agent.review.OUTFITS', { count: outfitsWaiting });
  return (
    <div class="flex flex-col gap-1.5" data-review-progress="">
      <p class="text-sm">
        <span data-decided={`${decided}/${total}`}>
          {total === 1
            ? t('agent.review.PROGRESS_ONE', { decided })
            : t('agent.review.PROGRESS', { decided, total })}
        </span>
        {outfitsWaiting > 0 && (
          <>
            {', '}
            {props.outfitsHref ? (
              <a
                href={props.outfitsHref}
                class="link link-hover"
                data-session-outfits=""
              >
                {outfits}
              </a>
            ) : (
              outfits
            )}
          </>
        )}
      </p>
      {total > 0 && (
        <progress
          class="progress progress-primary h-1.5 w-full"
          value={decided}
          max={total}
          aria-hidden="true"
        ></progress>
      )}
    </div>
  );
}

/** "4 of 12" between the previous and the next need's links: the need page's way through the list. */
export function ReviewSteps(props: {
  place: ReviewPlace;
  viewOwner: number | undefined;
}) {
  const { place, viewOwner } = props;
  return (
    <nav
      class="flex items-center justify-between gap-2"
      aria-label={t('agent.review.STEPS_LABEL')}
      data-review-steps=""
    >
      <StepLink
        need={place.previous}
        viewOwner={viewOwner}
        label={t('agent.review.PREVIOUS')}
        rel="prev"
      />
      <span class="text-sm text-muted" data-review-position="">
        {t('agent.review.POSITION', {
          position: place.position,
          total: place.total,
        })}
      </span>
      <StepLink
        need={place.next}
        viewOwner={viewOwner}
        label={t('agent.review.NEXT')}
        rel="next"
      />
    </nav>
  );
}

/** A step to a neighbour need, its place kept when there is none so "4 of 12" stays centred. */
function StepLink(props: {
  need: Need | undefined;
  viewOwner: number | undefined;
  label: string;
  rel: 'prev' | 'next';
}) {
  const arrow = props.rel === 'prev' ? '←' : '→';
  const text =
    props.rel === 'prev'
      ? `${arrow} ${props.label}`
      : `${props.label} ${arrow}`;
  if (!props.need) {
    return (
      <span class="btn btn-ghost btn-sm invisible" aria-hidden="true">
        {text}
      </span>
    );
  }
  return (
    <a
      href={needUrl(props.need.id, props.viewOwner)}
      class="btn btn-ghost btn-sm"
      rel={props.rel}
      aria-label={`${props.label}: ${props.need.name}`}
    >
      {text}
    </a>
  );
}
