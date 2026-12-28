import type { Child } from 'hono/jsx';
import { Card } from '../card';
import { needUndoIsOwners } from '../../wardrobe/suggestions';
import { t } from '../i18n';
import { suggestingAgentName } from '../write-origin';
import { categoryLabel } from '../wardrobe/garment';
import type { GarmentDetail } from '../wardrobe/queries';
import { garmentUrl, needUrl } from '../wardrobe/urls';
import { BoughtItLink } from './bought-it';
import { isOpenPick, type AgentPick, type SuggestionContext } from './inbox';
import {
  ChooseForm,
  FromAgent,
  NeedLink,
  NotForMe,
  PriceAgainstBudget,
  ProductPhoto,
  reasonText,
  setAsideText,
  UndoForm,
} from './suggestion-parts';
import { THUMB_ROW_WIDE } from '../layout/columns';

/** Where a suggestion stands, as its page says it (data-suggestion-state). */
const STATE = {
  open: 'open',
  chosen: 'chosen',
  setAside: 'set-aside',
  needSetAside: 'need-set-aside',
  bought: 'bought',
  returned: 'returned',
} as const;
type SuggestionState = (typeof STATE)[keyof typeof STATE];

function stateOf(
  garment: GarmentDetail,
  suggestion: SuggestionContext,
): SuggestionState {
  const { need } = suggestion;
  if (garment.status !== 'wishlist') {
    return suggestion.dismissedReason === 'returned'
      ? STATE.returned
      : STATE.bought;
  }
  if (garment.dismissedAt !== null) {
    // Withdrawn with its need, it comes back with the need's Undo (#1358).
    return suggestion.withdrawnWithNeed ? STATE.needSetAside : STATE.setAside;
  }
  if (need?.status === 'dismissed') return STATE.needSetAside;
  if (need?.status === 'resolved' && need.resolvedGarmentId === garment.id) {
    return STATE.chosen;
  }
  return STATE.open;
}

function pickName(pick: { name: string | null; category: string }): string {
  return pick.name ?? categoryLabel(pick.category);
}

/**
 * A suggestion's part of its garment page (#333; doc section 4 F), in the
 * summary above the chips (#1399: its decision on a phone's first screen): "From the agent" and where it stands, its need (a link to the
 * decision screen) and price against the need's budget, the agent's note, the
 * owner's decisions by state (open: **This one**; chosen: **Bought it**;
 * set aside: **Undo**, each the one primary), and the need's other
 * options. A grantee reads it without the decisions (a MANAGE grantee keeps
 * the page's own Bought it). Every decision comes back here.
 */
export function SuggestionSection(props: {
  garment: GarmentDetail;
  suggestion: SuggestionContext;
  isOwner: boolean;
  canEdit: boolean;
  viewOwner: number | undefined;
}) {
  const { garment, suggestion, viewOwner } = props;
  const { need } = suggestion;
  const state = stateOf(garment, suggestion);
  const self = garmentUrl(garment.id, viewOwner);
  return (
    <Card
      as="section"
      variant="content"
      bodyClass="p-4 gap-3"
      aria-label={t('agent.FROM', {
        agent: suggestingAgentName(suggestion.agent),
      })}
      data-suggestion-state={state}
    >
      <div class="flex flex-wrap items-center gap-2">
        <FromAgent agent={suggestion.agent} />
        <StateBadge state={state} suggestion={suggestion} />
      </div>
      {need && <NeedLink name={need.name} href={needUrl(need.id, viewOwner)} />}
      {garment.status === 'wishlist' && (
        <PriceAgainstBudget
          listedPrice={props.garment.listedPrice}
          regularPrice={props.garment.regularPrice}
          currency={props.garment.currency}
          budget={need?.budget ?? null}
        />
      )}
      {suggestion.note && (
        // Clamped to three lines; a tap opens the rest in place.
        <details class="group text-sm" data-suggestion-note="">
          <summary class="list-none cursor-pointer">
            <p class="line-clamp-3 group-open:line-clamp-none whitespace-pre-line">
              {suggestion.note}
            </p>
          </summary>
        </details>
      )}
      {props.isOwner && garment.status === 'wishlist' && (
        <Decisions
          garment={garment}
          suggestion={suggestion}
          state={state}
          self={self}
          canEdit={props.canEdit}
        />
      )}
      {need && (
        <OtherOptions
          picks={need.picks.filter(
            (pick) => pick.id !== garment.id && isOpenPick(pick),
          )}
          compare={needUrl(need.id, viewOwner)}
          viewOwner={viewOwner}
        />
      )}
    </Card>
  );
}

function StateBadge(props: {
  state: SuggestionState;
  suggestion: SuggestionContext;
}) {
  const { state, suggestion } = props;
  switch (state) {
    case STATE.chosen:
      return (
        <span class="badge badge-soft badge-success">{t('agent.CHOSEN')}</span>
      );
    case STATE.setAside:
      return (
        <span class="badge badge-soft badge-neutral">
          {suggestion.withdrawnBy
            ? setAsideText(suggestion)
            : t('agent.SET_ASIDE_REASON', {
                reason: reasonText(suggestion.dismissedReason),
              })}
        </span>
      );
    case STATE.needSetAside:
      return (
        <span class="badge badge-soft badge-neutral">
          {suggestion.need?.withdrawnBy
            ? setAsideText(suggestion.need)
            : t('agent.NEED_SET_ASIDE', {
                reason: reasonText(suggestion.need?.dismissedReason ?? null),
              })}
        </span>
      );
    case STATE.returned:
      return (
        <span class="badge badge-soft badge-neutral">
          {reasonText('returned')}
        </span>
      );
    default:
      return null;
  }
}

/** The owner's decisions on a pick still on the wishlist, by where it stands. */
function Decisions(props: {
  garment: GarmentDetail;
  suggestion: SuggestionContext;
  state: SuggestionState;
  self: string;
  canEdit: boolean;
}) {
  const { garment, suggestion, state, self } = props;
  const { need } = suggestion;
  const bought = garmentUrl(garment.id, undefined, '/bought');
  switch (state) {
    case STATE.open:
      return (
        <div class="flex flex-col gap-2" data-suggestion-actions="">
          {need ? (
            <ChooseForm
              action={garmentUrl(garment.id, undefined, '/choose')}
              returnTo={self}
            />
          ) : (
            <BoughtIt href={bought} primary />
          )}
          <div class="flex flex-wrap items-start gap-1">
            {need && <BoughtIt href={bought} />}
            <NotForMe
              action={garmentUrl(garment.id, undefined, '/dismiss')}
              returnTo={self}
              subject={garment.name ?? undefined}
            />
          </div>
        </div>
      );
    case STATE.chosen:
      return (
        <div class="flex flex-col gap-2" data-suggestion-actions="">
          <BoughtIt href={bought} primary />
          <div class="flex flex-wrap items-start gap-1">
            {need && (
              <UndoForm
                action={needUrl(need.id, undefined, '/undo')}
                returnTo={self}
                label={t('agent.UNDO_CHOICE')}
              />
            )}
          </div>
        </div>
      );
    case STATE.setAside:
      // A pick comes back only into an open need (or none): a choice is
      // undone on the need's screen first.
      return !need || need.status === 'open' ? (
        <UndoForm
          action={garmentUrl(garment.id, undefined, '/undo')}
          returnTo={self}
          primary
        />
      ) : null;
    case STATE.needSetAside:
      // A need set aside with its session comes back with its session's
      // Undo, its own only once that kept it (needUndoIsOwners).
      return need && needUndoIsOwners(need) ? (
        <UndoForm
          action={needUrl(need.id, undefined, '/undo')}
          returnTo={self}
          primary
        />
      ) : null;
    default:
      return null;
  }
}

/** "Bought it", to the purchase form: the one primary, or beside This one. */
function BoughtIt(props: { href: string; primary?: boolean }) {
  return (
    <BoughtItLink
      href={props.href}
      class={
        props.primary ? 'btn btn-primary btn-block' : 'btn btn-ghost btn-sm'
      }
      noteClass={props.primary ? undefined : 'basis-full'}
    />
  );
}

/** The need's other open options, each to its own page, and the way to compare them. */
export function OtherOptions(props: {
  /** What the row is; default: the need's other options. */
  title?: Child;
  picks: readonly AgentPick[];
  compare: string;
  viewOwner: number | undefined;
}) {
  if (props.picks.length === 0) return null;
  return (
    <div class="flex flex-col gap-2 border-t border-base-300 pt-3">
      <p class="text-sm font-medium">
        {props.title ?? t('agent.OTHER_OPTIONS')}
      </p>
      <ul class={THUMB_ROW_WIDE} data-other-options="">
        {props.picks.map((pick) => (
          <li>
            <a
              href={garmentUrl(pick.id, props.viewOwner)}
              class="flex flex-col gap-1 no-underline"
              data-option={String(pick.id)}
            >
              <ProductPhoto
                photo={pick.photo}
                category={pick.category}
                alt={pickName(pick)}
              />
              <span class="text-xs truncate">{pickName(pick)}</span>
            </a>
          </li>
        ))}
      </ul>
      <a href={props.compare} class="btn btn-outline btn-sm self-start">
        {t('agent.COMPARE')}
      </a>
    </div>
  );
}
