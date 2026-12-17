import { type IsoDate, todayIn } from '../../calendar-date';
import {
  DISMISS_REASON_MAX,
  type HousekeepingAction,
  type ItemDecision,
  type MergedPair,
  type ProposalReading,
} from '../../wardrobe/housekeeping';
import { AgentBadge } from '../agent-badge';
import { PROFILE_PATH } from '../auth/urls';
import { Card } from '../card';
import { relativeDay } from '../date-labels';
import { PostForm } from '../form';
import { FormField } from '../form-field';
import { t, type Translated } from '../i18n';
import { PageShell } from '../layout/page-shell';
import { EmptyState, GarmentThumb } from '../layout/parts';
import type { ViewContext } from '../view-context';
import { categoryLabel, priceLabel } from '../wardrobe/garment';
import { BoughtItLink } from '../wishlist/bought-it';
import { garmentUrl, mergeUrl, wardrobeUrl } from '../wardrobe/urls';
import type { ProposalItemRow, ProposalRow } from './queries';
import { HOUSEKEEPING_PATH, olderProposalsUrl, proposalUrl } from './urls';

/**
 * The agent's housekeeping proposals (#1384): GET /housekeeping (Profile's
 * app bar until #1384's PR B puts the pending ones on Today), newest
 * first, and GET /housekeeping/:id, one proposal: the agent and its
 * reason, its garments live (a thumb each, ticked by default while
 * pending and still in the closet), Archive ticked and Dismiss with an
 * optional word; once decided, what became of each. A merge proposal
 * lists its pairs instead, each with Review, the merge's own confirm step
 * for that pair (merge-page.tsx), and the pairs merged so far. A bought
 * proposal shows its wishlist item and the purchase proposed, with
 * "Review and buy", "Bought it"'s own form prefilled from it (bought-page.tsx,
 * `?proposal=`), which posts to the proposal. Every write
 * is a native post, disabled offline (PostForm's data-needs-network). The
 * owner's alone (proposal-actions.ts).
 */

const STATUS_WORD: Readonly<Record<ProposalReading, () => Translated>> = {
  pending: () => t('housekeeping.status.PENDING'),
  expired: () => t('housekeeping.status.EXPIRED'),
  confirmed: () => t('housekeeping.status.CONFIRMED'),
  dismissed: () => t('housekeeping.status.DISMISSED'),
};

/** Waiting stands out (there is a decision to make); the rest is history. */
const QUIET_BADGE = 'badge-ghost';
const STATUS_BADGE: Readonly<Record<ProposalReading, string>> = {
  pending: 'badge-soft badge-warning',
  expired: QUIET_BADGE,
  confirmed: QUIET_BADGE,
  dismissed: QUIET_BADGE,
};

const TITLE: Readonly<Record<HousekeepingAction, () => Translated>> = {
  archive: () => t('housekeeping.ONE_TITLE'),
  merge: () => t('housekeeping.MERGE_TITLE'),
  bought: () => t('housekeeping.BOUGHT_TITLE'),
};

const DECISION_WORD: Readonly<Record<ItemDecision, () => Translated>> = {
  done: () => t('housekeeping.item.DONE'),
  unticked: () => t('housekeeping.item.UNTICKED'),
  not_in_closet: () => t('housekeeping.item.NOT_IN_CLOSET'),
  refused_wishlist: () => t('housekeeping.item.REFUSED_WISHLIST'),
  refused_category: () => t('housekeeping.item.REFUSED_CATEGORY'),
  refused_notes: () => t('housekeeping.item.REFUSED_NOTES'),
};

function StatusBadge({ status }: { status: ProposalReading }) {
  return (
    <span
      class={`badge badge-sm shrink-0 ${STATUS_BADGE[status]}`}
      data-proposal-status={status}
    >
      {STATUS_WORD[status]()}
    </span>
  );
}

/** A bought's decisions in its own words: the item bought, or no longer on the wishlist. */
const BOUGHT_DECISION_WORD: Partial<
  Readonly<Record<ItemDecision, () => Translated>>
> = {
  done: () => t('housekeeping.item.BOUGHT'),
  not_in_closet: () => t('housekeeping.item.NOT_ON_WISHLIST'),
};

function decisionWord(row: ProposalRow, decision: ItemDecision): Translated {
  const bought =
    row.action === 'bought' ? BOUGHT_DECISION_WORD[decision] : undefined;
  return (bought ?? DECISION_WORD[decision])();
}

/** "Archive 3 garments", "Merge 2 duplicates" or "Mark 1 item bought", the list row's summary: what the agent proposed. */
function countWords(row: ProposalRow): Translated {
  if (row.action === 'bought') return t('housekeeping.BOUGHT_COUNT_ONE');
  if (row.action === 'merge') {
    const count = row.items.length + mergedPairs(row).length;
    return count === 1
      ? t('housekeeping.MERGE_COUNT_ONE')
      : t('housekeeping.MERGE_COUNT', { count });
  }
  const count = row.items.length;
  return count === 1
    ? t('housekeeping.COUNT_ONE')
    : t('housekeeping.COUNT', { count });
}

/** A merge's pairs merged so far (their items gone with the duplicates). */
function mergedPairs(row: ProposalRow): MergedPair[] {
  return row.outcome && 'merged' in row.outcome ? row.outcome.merged : [];
}

/** The day it was proposed, in the household's zone: "today", "yesterday", "Tue, Sep 29". */
function proposedOn(row: ProposalRow, timeZone: string, today: IsoDate) {
  return t('housekeeping.PROPOSED', {
    day: relativeDay(todayIn(timeZone, new Date(row.createdAt)), today),
  });
}

export function ProposalsPage(props: {
  ctx: ViewContext;
  rows: ProposalRow[];
  /** The next page's keyset, when there is one. */
  before: number | undefined;
  timeZone: string;
  now: Date;
}) {
  const today = todayIn(props.timeZone, props.now);
  return (
    <PageShell
      ctx={props.ctx}
      name="housekeeping"
      bar={{ title: t('housekeeping.TITLE'), back: PROFILE_PATH }}
      body={{ gap: 3 }}
    >
      {props.rows.length === 0 ? (
        <EmptyState message={t('housekeeping.EMPTY')}>
          <a href={wardrobeUrl(undefined)} class="btn btn-outline btn-sm">
            {t('WARDROBE')}
          </a>
        </EmptyState>
      ) : (
        <ul class="flex flex-col gap-2" data-proposals="">
          {props.rows.map((row) => (
            <li>
              <Card
                as="a"
                variant="content"
                class="hover:bg-base-200 transition-colors"
                bodyClass="p-3 gap-1"
                href={proposalUrl(row.id)}
                data-proposal={String(row.id)}
              >
                <div class="flex items-center gap-2">
                  <p class="flex-1 min-w-0 text-sm font-medium truncate">
                    {countWords(row)}
                  </p>
                  <StatusBadge status={row.status} />
                </div>
                <p class="text-sm text-muted line-clamp-2 break-words">
                  {row.reason}
                </p>
                <p class="text-xs text-muted">
                  {proposedOn(row, props.timeZone, today)}
                </p>
              </Card>
            </li>
          ))}
        </ul>
      )}
      {props.before !== undefined && (
        <a href={olderProposalsUrl(props.before)} class="btn btn-ghost btn-sm">
          {t('housekeeping.OLDER')}
        </a>
      )}
    </PageShell>
  );
}

export function ProposalPage(props: {
  ctx: ViewContext;
  row: ProposalRow;
  timeZone: string;
  now: Date;
}) {
  const { row } = props;
  const today = todayIn(props.timeZone, props.now);
  return (
    <PageShell
      ctx={props.ctx}
      name="housekeeping-proposal"
      bar={{
        title: TITLE[row.action](),
        back: HOUSEKEEPING_PATH,
      }}
      body={{ gap: 4 }}
    >
      <Card
        as="article"
        variant="content"
        bodyClass="p-4 gap-3"
        data-proposal={String(row.id)}
      >
        <div class="flex items-center gap-2">
          <AgentBadge agent={row.agent} />
          <StatusBadge status={row.status} />
        </div>
        <p class="whitespace-pre-line break-words">{row.reason}</p>
        <p class="text-xs text-muted">
          {proposedOn(row, props.timeZone, today)}
        </p>
        {row.dismissReason !== null && (
          <p class="text-sm break-words" data-dismiss-reason="">
            <span class="text-muted">{t('housekeeping.DISMISS_REASON')}</span>{' '}
            {row.dismissReason}
          </p>
        )}
        <ProposalItems row={row} today={today} />
      </Card>
    </PageShell>
  );
}

/**
 * A merge's pairs; a bought's item and purchase; an archive's forms while
 * pending, else what became of each garment.
 */
function ProposalItems({ row, today }: { row: ProposalRow; today: IsoDate }) {
  if (row.action === 'merge') return <MergePairs row={row} />;
  if (row.action === 'bought')
    return <BoughtProposal row={row} today={today} />;
  if (row.status === 'pending') return <PendingForms row={row} />;
  return (
    <ul class="flex flex-col divide-y divide-base-300">
      {row.items.map((item) => (
        <LinkedItem row={row} item={item} />
      ))}
    </ul>
  );
}

/**
 * A bought proposal: its wishlist item and the purchase proposed; while
 * pending, "Review and buy" ("Bought it"'s form, prefilled, which the
 * owner may correct) when the item is still on the wishlist, and Dismiss.
 * Its item gone (deleted) leaves only Dismiss.
 */
function BoughtProposal({ row, today }: { row: ProposalRow; today: IsoDate }) {
  const [item] = row.items;
  const purchase = row.status === 'pending' ? item?.purchase : null;
  return (
    <>
      {item && (
        <ul class="flex flex-col divide-y divide-base-300">
          <LinkedItem row={row} item={item} />
        </ul>
      )}
      {item && purchase && (
        <>
          <PurchaseLines purchase={purchase} today={today} />
          {item.garmentStatus === 'wishlist' ? (
            <BoughtItLink
              href={garmentUrl(item.garmentId, undefined, '/bought', {
                proposal: row.id,
              })}
              class="btn btn-primary self-start min-h-11"
              noteClass="text-sm"
            >
              {t('housekeeping.BOUGHT_REVIEW')}
            </BoughtItLink>
          ) : (
            <p class="text-sm text-muted">
              {t('housekeeping.item.NOT_ON_WISHLIST')}
            </p>
          )}
        </>
      )}
      {row.status === 'pending' && <DismissForm row={row} />}
    </>
  );
}

/** What the agent proposed: the price and the day, and the replaced garment's archive when asked. */
function PurchaseLines(props: {
  purchase: NonNullable<ProposalItemRow['purchase']>;
  today: IsoDate;
}) {
  const { purchase } = props;
  const day = purchase.boughtOn
    ? relativeDay(purchase.boughtOn, props.today)
    : t('housekeeping.BOUGHT_DAY_UNSAID');
  const replaced = purchase.archiveReplaced ? purchase.replaces : null;
  return (
    <div class="flex flex-col gap-1 text-sm" data-proposed-purchase="">
      <p>
        {purchase.pricePaid === null
          ? t('housekeeping.BOUGHT_ON', { day })
          : t('housekeeping.BOUGHT_FOR', {
              price: priceLabel(
                purchase.pricePaid,
                purchase.paidCurrency ?? undefined,
              ),
              day,
            })}
      </p>
      {replaced && (
        <p data-archive-replaced="">
          {t('housekeeping.BOUGHT_ARCHIVES', {
            name: replaced.name ?? categoryLabel(replaced.category),
          })}
        </p>
      )}
    </div>
  );
}

/**
 * A merge proposal's pairs: each still waiting with Review (the merge's
 * confirm step, which posts the pair), each the merge refused with why,
 * then those merged; Dismiss sets aside the ones still waiting.
 */
function MergePairs({ row }: { row: ProposalRow }) {
  const pending = row.status === 'pending';
  const merged = mergedPairs(row);
  return (
    <>
      {pending && row.items.some((item) => item.decision === null) && (
        <p class="text-sm text-muted">{t('housekeeping.MERGE_HINT')}</p>
      )}
      <ul class="flex flex-col divide-y divide-base-300">
        {row.items.map((item) => (
          <MergePairItem proposalId={row.id} item={item} pending={pending} />
        ))}
        {merged.map((pair) => (
          <li
            class="flex items-center gap-3 py-2"
            data-proposal-garment={String(pair.garmentId)}
            data-decision="done"
          >
            <span class="flex-1 min-w-0 truncate">
              {pair.name ??
                t('refusal.housekeeping.garmentUnnamed', {
                  id: pair.garmentId,
                })}
            </span>
            <span class={`badge badge-sm shrink-0 ${QUIET_BADGE}`}>
              {t('housekeeping.item.MERGED')}
            </span>
          </li>
        ))}
      </ul>
      {pending && <DismissForm row={row} />}
    </>
  );
}

/** One pair: the duplicate's thumb, "<duplicate> into <kept>", and Review or what became of it. */
function MergePairItem(props: {
  proposalId: number;
  item: ProposalItemRow;
  pending: boolean;
}) {
  const { item } = props;
  const into = item.into;
  const words = t('housekeeping.MERGE_PAIR', {
    drop: garmentName(item),
    keep: into ? (into.name ?? categoryLabel(into.category)) : '',
  });
  return (
    <li
      class="flex items-center gap-3 py-2"
      data-proposal-garment={String(item.garmentId)}
      data-decision={item.decision ?? undefined}
    >
      <GarmentThumb garment={item} class="rounded-box shrink-0" decorative />
      <span class="flex-1 min-w-0 line-clamp-2 break-words">{words}</span>
      {item.decision !== null ? (
        <span class={`badge badge-sm shrink-0 ${QUIET_BADGE}`}>
          {DECISION_WORD[item.decision]()}
        </span>
      ) : (
        props.pending &&
        item.intoGarmentId !== null && (
          <a
            href={mergeUrl(item.garmentId, item.intoGarmentId, {
              proposal: props.proposalId,
              item: item.position,
            })}
            class="btn btn-sm btn-outline shrink-0 min-h-11"
            data-review-pair={String(item.position)}
          >
            {t('housekeeping.REVIEW')}
          </a>
        )
      )}
    </li>
  );
}

/**
 * Archive ticked (the confirm, every garment still in the closet ticked
 * at first) and Dismiss with its optional word: two native posts. A
 * garment no longer in the closet is shown unticked, without a box.
 */
function PendingForms({ row }: { row: ProposalRow }) {
  return (
    <>
      <PostForm
        action={proposalUrl(row.id, '/confirm')}
        class="flex flex-col gap-3"
      >
        <p class="text-sm text-muted">{t('housekeeping.HINT')}</p>
        <ul class="flex flex-col divide-y divide-base-300">
          {row.items.map((item) => (
            <PendingItem item={item} />
          ))}
        </ul>
        <button type="submit" class="btn btn-primary self-start">
          {t('housekeeping.CONFIRM')}
        </button>
      </PostForm>
      <DismissForm row={row} />
    </>
  );
}

/** Dismiss with its optional word: sets aside whatever still waits. */
function DismissForm({ row }: { row: ProposalRow }) {
  const dismissId = `proposal-${row.id}-reason`;
  return (
    <PostForm
      action={proposalUrl(row.id, '/dismiss')}
      class="flex flex-col gap-2"
    >
      <FormField id={dismissId} label={t('housekeeping.DISMISS_LABEL')}>
        <textarea
          id={dismissId}
          name="reason"
          class="textarea textarea-bordered w-full"
          rows={2}
          maxlength={DISMISS_REASON_MAX}
        ></textarea>
      </FormField>
      <button type="submit" class="btn btn-outline btn-sm self-start">
        {t('housekeeping.DISMISS')}
      </button>
    </PostForm>
  );
}

function garmentName(item: ProposalItemRow): string {
  return item.name ?? categoryLabel(item.category);
}

/** A garment to tick: the whole row is its label (a 44 px target and more). */
function PendingItem({ item }: { item: ProposalItemRow }) {
  const inCloset = item.garmentStatus === 'closet';
  return (
    <li data-proposal-garment={String(item.garmentId)}>
      <label class="flex items-center gap-3 py-2">
        {inCloset ? (
          <input
            type="checkbox"
            class="checkbox"
            name="garmentIds"
            value={String(item.garmentId)}
            checked
          />
        ) : (
          <span class="size-6 shrink-0" aria-hidden="true"></span>
        )}
        <GarmentThumb garment={item} class="rounded-box shrink-0" decorative />
        <span class="flex-1 min-w-0 flex flex-col">
          <span class="truncate">{garmentName(item)}</span>
          {!inCloset && (
            <span class="text-xs text-muted">
              {t('housekeeping.item.NOT_IN_CLOSET')}
            </span>
          )}
        </span>
      </label>
    </li>
  );
}

/** A garment of a decided or expired proposal (a bought's item at any time), linked, with what became of it once decided. */
function LinkedItem({
  row,
  item,
}: {
  row: ProposalRow;
  item: ProposalItemRow;
}) {
  return (
    <li
      class="flex items-center gap-3 py-2"
      data-proposal-garment={String(item.garmentId)}
      data-decision={item.decision ?? undefined}
    >
      <a
        href={garmentUrl(item.garmentId, undefined)}
        class="flex flex-1 min-w-0 items-center gap-3 no-underline"
      >
        <GarmentThumb garment={item} class="rounded-box shrink-0" decorative />
        <span class="truncate">{garmentName(item)}</span>
      </a>
      {item.decision !== null && (
        <span class={`badge badge-sm shrink-0 ${QUIET_BADGE}`}>
          {decisionWord(row, item.decision)}
        </span>
      )}
    </li>
  );
}
