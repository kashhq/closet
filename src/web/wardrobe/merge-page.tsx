import { nearDuplicates } from '../../wardrobe/goes-with';
import { t } from '../i18n';
import { FormPage } from '../layout/form-page';
import { PageShell } from '../layout/page-shell';
import { GarmentThumb } from '../layout/parts';
import { pairReviewPostUrl, proposalUrl } from '../housekeeping/urls';
import type { ViewContext } from '../view-context';
import { categoryLabel } from './garment';
import type { MergeCandidate, MergeReach } from './merge';
import type { GarmentDetail } from './queries';
import { garmentUrl, mergeUrl, type ProposalPair } from './urls';

/**
 * "Merge into…" (#1439), from the duplicate's ⋯ menu, owner only: the
 * picker (GET /wardrobe/:id/merge) lists the garments it may merge into,
 * then the confirm step (`?into=`) shows the pair and what moves, and posts
 * the merge (a PostForm: disabled offline, never queued). The page the
 * owner starts on is the one that goes; the garment they pick is kept.
 */

function garmentName(garment: { name: string | null; category: string }) {
  return garment.name ?? categoryLabel(garment.category);
}

/**
 * The picker: the near-duplicates first (the lookalike rule, #20, with the
 * brand), then the rest of the category, each a link to the confirm step.
 */
export function MergePickPage(props: {
  ctx: ViewContext;
  drop: GarmentDetail;
  candidates: MergeCandidate[];
}) {
  const { ctx, drop, candidates } = props;
  const alike = new Set(
    nearDuplicates(
      { ...drop, colors: drop.colors ?? [] },
      candidates.map((candidate) => ({
        ...candidate,
        colors: candidate.colors ?? [],
      })),
      { sameBrand: true },
    ).map((candidate) => candidate.id),
  );
  const first = candidates.filter((candidate) => alike.has(candidate.id));
  const rest = candidates.filter((candidate) => !alike.has(candidate.id));
  return (
    <PageShell
      ctx={ctx}
      name="merge"
      bar={{
        title: t('merge.PICK_TITLE'),
        back: garmentUrl(drop.id, undefined),
      }}
      body={{ gap: 4 }}
    >
      <p class="text-muted">
        {t('merge.PICK_INTRO', { name: garmentName(drop) })}
      </p>
      {candidates.length === 0 && (
        <p data-merge-none="">
          {t('merge.PICK_NONE', { category: categoryLabel(drop.category) })}
        </p>
      )}
      {first.length > 0 && (
        <CandidateList
          heading={t('merge.PICK_ALIKE')}
          dropId={drop.id}
          candidates={first}
        />
      )}
      {rest.length > 0 && (
        <CandidateList
          heading={
            first.length > 0
              ? t('merge.PICK_OTHERS')
              : categoryLabel(drop.category)
          }
          dropId={drop.id}
          candidates={rest}
        />
      )}
    </PageShell>
  );
}

function CandidateList(props: {
  heading: string;
  dropId: number;
  candidates: MergeCandidate[];
}) {
  return (
    <section class="flex flex-col gap-2">
      {/* first-letter: a custom category is stored lower case (as the
          garment page's capitalize), a sentence heading keeps its case. */}
      <h2 class="font-medium first-letter:uppercase">{props.heading}</h2>
      <ul class="flex flex-col gap-2">
        {props.candidates.map((candidate) => (
          <li>
            <a
              href={mergeUrl(props.dropId, candidate.id)}
              class="flex items-center gap-3 rounded-box p-2 hover:bg-base-200"
              data-merge-candidate={String(candidate.id)}
            >
              <GarmentThumb
                garment={candidate}
                class="rounded-box shrink-0"
                decorative
              />
              <GarmentLines garment={candidate} />
            </a>
          </li>
        ))}
      </ul>
    </section>
  );
}

function GarmentLines(props: {
  garment: {
    name: string | null;
    category: string;
    brand: string | null;
    size: string | null;
    status: GarmentDetail['status'];
  };
}) {
  const { garment } = props;
  const facts = [garment.brand, garment.size].filter(
    (fact): fact is string => fact !== null,
  );
  return (
    <div class="flex-1 min-w-0">
      <p class="font-medium truncate">{garmentName(garment)}</p>
      {facts.length > 0 && (
        <p class="text-sm text-muted truncate">{facts.join(' · ')}</p>
      )}
      {garment.status === 'archived' && (
        <p class="text-sm text-muted">{t('merge.ARCHIVED')}</p>
      )}
    </div>
  );
}

/**
 * The confirm step: the duplicate and the garment kept, what moves, and
 * whose photo the kept garment shows when both have one (the kept one's
 * by default). From an agent's merge proposal (`review`, #1384) it comes
 * back to the proposal and posts to its pair, which names the garments.
 */
export function MergeConfirmPage(props: {
  ctx: ViewContext;
  drop: GarmentDetail;
  keep: GarmentDetail;
  reach: MergeReach;
  review?: ProposalPair;
}) {
  const { ctx, drop, keep, reach, review } = props;
  const names = { drop: garmentName(drop), keep: garmentName(keep) };
  return (
    <FormPage
      ctx={ctx}
      title={t('merge.CONFIRM_TITLE')}
      back={review ? proposalUrl(review.proposal) : mergeUrl(drop.id)}
      action={
        review
          ? pairReviewPostUrl(review.proposal, review.item)
          : garmentUrl(drop.id, undefined, '/merge')
      }
      submitLabel={t('merge.SUBMIT')}
      intro={<p class="text-muted">{t('merge.CONFIRM_INTRO', names)}</p>}
    >
      {!review && <input type="hidden" name="into" value={String(keep.id)} />}
      <dl class="flex flex-col gap-3">
        <PairRow label={t('merge.REMOVED')} garment={drop} />
        <PairRow label={t('merge.KEPT')} garment={keep} />
      </dl>
      <p data-merge-reach="">
        {t('merge.REACH', {
          outfits: reach.outfits,
          days: reach.wornDays,
          capsules: reach.capsules,
        })}
      </p>
      {drop.photo && keep.photo && (
        <fieldset class="fieldset">
          <legend class="fieldset-legend">{t('merge.PHOTO')}</legend>
          <PhotoChoice value="keep" garment={keep} checked />
          <PhotoChoice value="drop" garment={drop} />
        </fieldset>
      )}
    </FormPage>
  );
}

function PairRow(props: { label: string; garment: GarmentDetail }) {
  const { garment } = props;
  return (
    <div class="flex items-center gap-3">
      <GarmentThumb garment={garment} class="rounded-box shrink-0" decorative />
      <div class="flex-1 min-w-0">
        <dt class="text-sm text-muted">{props.label}</dt>
        <dd>
          <GarmentLines garment={garment} />
        </dd>
      </div>
    </div>
  );
}

function PhotoChoice(props: {
  value: 'keep' | 'drop';
  garment: GarmentDetail;
  checked?: boolean;
}) {
  const { garment } = props;
  return (
    <label class="label flex items-center gap-3 min-h-11">
      <input
        type="radio"
        name="photo"
        value={props.value}
        class="radio"
        checked={props.checked}
      />
      <GarmentThumb garment={garment} class="rounded-box shrink-0" decorative />
      <span>{t('merge.PHOTO_OF', { name: garmentName(garment) })}</span>
    </label>
  );
}
