import type { CapsuleProgress } from '../capsules/ref';
import { t } from '../i18n';
import { SESSION_REVIEW, SESSION_REVIEW_SIDE } from '../layout/columns';
import { PageShell } from '../layout/page-shell';
import { SessionOutfits } from '../outfits/agent-cards';
import { SESSION_OUTFITS_ID } from '../outfits/urls';
import type { QuestionAnswer } from '../requests/queries';
import { requestUrl } from '../requests/urls';
import type { ViewContext } from '../view-context';
import {
  capsuleUrl,
  sessionUrl,
  wardrobeUrl,
  WISHLIST_PATH,
} from '../wardrobe/urls';
import { Collapsed } from './inbox-page';
import { reviewList } from './review';
import { ReviewNeeds, ReviewProgress } from './review-list';
import type { SessionView } from './session-actions';
import { dayLabeller, SessionAction, verdictText } from './session-parts';
import {
  askingRound,
  PastRoundQuestions,
  SessionQuestionList,
} from './session-questions';
import type { SessionDetail } from './sessions';
import {
  type DecisionToastState,
  DecisionToastView,
  FromAgent,
} from './suggestion-parts';

export interface SessionPageModel {
  view: SessionView;
  viewOwner: number | undefined;
  /** The session's move and decisions: the owner's alone. */
  isOwner: boolean;
  toast: DecisionToastState | undefined;
  /** APP_TIMEZONE and the request's instant: a round's and the verdict's day. */
  timeZone: string;
  now: Date;
}

/**
 * GET /wardrobe/wishlist/sessions/:id, a styling session's page: the
 * session reviewed as one list (#1393; docs/plans/2026-12-15-session-
 * review.md, section 4.1). Top to bottom: the agent, the brief, the
 * request it answers (the owner's link back), how far the review has come
 * ("3 of 12 needs decided, 15 outfits to look at"), the agent's open
 * questions, each answered in place, with Ask your agent (the owner's,
 * #1396: SessionQuestionList), then every need in the
 * agent's order, each row where it stands, its options and the agent's
 * pick with its reason, leading to the need's page; its outfits (#1395:
 * waiting, needing a replacement, set aside; the owner's alone, beside the
 * needs from lg, SESSION_REVIEW); what the agent withdrew, every round's
 * summary (its history), and last the session's own move: Set aside the
 * whole session while something waits, Done once nothing does, a past
 * one's verdict with Undo. Read by whoever reads the wishlist; a grantee
 * gets no forms and no outfits.
 */
export function SessionPage(props: {
  ctx: ViewContext;
  model: SessionPageModel;
}) {
  const { ctx, model } = props;
  const { session, inbox, outfits } = model.view;
  const { viewOwner, isOwner } = model;
  const self = sessionUrl(session.id, viewOwner);
  const dayOf = dayLabeller(model.timeZone, model.now);
  const list = reviewList(inbox.needs);
  return (
    <PageShell
      ctx={ctx}
      name="session"
      bar={{
        title: session.title,
        back: wardrobeUrl(viewOwner, {}, WISHLIST_PATH),
      }}
      width="agenda"
      body={{ gap: 6 }}
      overlays={<DecisionToastView toast={model.toast} returnTo={self} />}
    >
      <header class="flex flex-col gap-3" data-session={String(session.id)}>
        <div class="flex flex-wrap items-center gap-2">
          <FromAgent agent={session.agent} />
          {session.state !== 'open' && session.decidedAt !== null && (
            <span
              class="badge badge-soft badge-neutral"
              data-session-verdict={session.state}
            >
              {verdictText(session.state, dayOf(session.decidedAt))}
            </span>
          )}
        </div>
        {session.brief && (
          <p class="text-sm whitespace-pre-line break-words">{session.brief}</p>
        )}
        {/* Whoever reads the session reads the wardrobe's capsules too. */}
        {session.capsule && (
          <div class="flex flex-wrap items-baseline gap-x-3 text-sm">
            <a
              href={capsuleUrl(session.capsule.id, viewOwner)}
              class="link link-hover min-w-0 break-words"
              data-session-capsule={String(session.capsule.id)}
            >
              {t('agent.session.BUILDS_CAPSULE', {
                name: session.capsule.name,
              })}
            </a>
            <span class="text-muted" data-session-capsule-progress="">
              {capsuleProgressText(session.capsule)}
            </span>
          </div>
        )}
        {/* A request is its asker's alone: a grantee gets no link. */}
        {isOwner && session.requestId !== null && (
          <a
            href={requestUrl(session.requestId)}
            class="link link-hover text-sm self-start"
            data-session-request={String(session.requestId)}
          >
            {t('agent.session.ANSWERS_REQUEST')}
          </a>
        )}
        <ReviewProgress
          decided={list.decided}
          total={list.needs.length}
          outfitsWaiting={session.counts.outfitsWaiting}
          outfitsHref={
            outfits.length > 0 ? `#${SESSION_OUTFITS_ID}` : undefined
          }
        />
      </header>
      {/* No outfits (a grantee's read, or none proposed): one column, the
          needs at the page's width rather than beside an empty one. */}
      <div class={outfits.length > 0 ? SESSION_REVIEW : 'flex flex-col gap-6'}>
        <div class="flex flex-col gap-6">
          <SessionQuestionList
            session={session}
            answers={model.view.answers}
            isOwner={isOwner}
          />
          {list.needs.length > 0 && (
            <section aria-labelledby="session-needs">
              <h2 id="session-needs" class="font-semibold">
                {t('agent.review.NEEDS_HEADING')}
              </h2>
              <ReviewNeeds
                list={list}
                viewOwner={viewOwner}
                notNowReturnTo={isOwner ? self : undefined}
              />
            </section>
          )}
        </div>
        {/* Outfits are their owner's alone: a grantee reads the count above. */}
        {outfits.length > 0 && (
          <div class={SESSION_REVIEW_SIDE}>
            <SessionOutfits outfits={outfits} returnTo={self} />
          </div>
        )}
        <div class="flex flex-col gap-6">
          <Collapsed
            rows={inbox.withdrawn}
            section="withdrawn"
            summary={(count) =>
              count === 1
                ? t('agent.WITHDRAWN_ONE')
                : t('agent.WITHDRAWN_COUNT', { count })
            }
            isOwner={isOwner}
            viewOwner={viewOwner}
            returnTo={self}
          />
          <Rounds
            session={session}
            dayOf={dayOf}
            answers={model.view.answers}
            isOwner={isOwner}
          />
          {isOwner && (
            <footer
              class="flex border-t border-base-300 pt-4"
              data-session-foot=""
            >
              <SessionAction session={session} returnTo={self} />
            </footer>
          )}
        </div>
      </div>
    </PageShell>
  );
}

/** "12 owned · 3 to buy · 2 needs open": a zero part but owned is left out. */
function capsuleProgressText({
  owned,
  toBuy,
  openNeeds,
}: CapsuleProgress): string {
  return [
    t('agent.session.CAPSULE_OWNED', { count: owned }),
    toBuy > 0 && t('agent.session.CAPSULE_TO_BUY', { count: toBuy }),
    openNeeds === 1 && t('CAPSULE_SESSION_NEEDS_OPEN_ONE'),
    openNeeds > 1 && t('CAPSULE_SESSION_NEEDS_OPEN', { count: openNeeds }),
  ]
    .filter(Boolean)
    .join(' · ');
}

/**
 * Every round the agent reported, newest first: the session's history; an
 * round's questions under its summary, each at its anchor with what the
 * owner answered (#1419: PastRoundQuestions; the asking round's are
 * SessionQuestionList's, above).
 */
function Rounds(props: {
  session: SessionDetail;
  dayOf: (instant: string) => string;
  answers: readonly QuestionAnswer[];
  isOwner: boolean;
}) {
  const { rounds } = props.session;
  const asking = askingRound(rounds);
  if (rounds.length === 0) return null;
  return (
    <section aria-labelledby="session-rounds" class="flex flex-col gap-2">
      <h2 id="session-rounds" class="font-semibold">
        {t('agent.session.ROUNDS')}
      </h2>
      <ol class="flex flex-col gap-3" data-session-rounds="">
        {rounds.map((round) => (
          <li class="flex flex-col gap-0.5 text-sm">
            <span class="text-xs text-muted">
              {props.dayOf(round.finishedAt)}
            </span>
            <p class="break-words">
              {round.summary ?? (
                <span class="text-muted">
                  {t('agent.session.ROUND_NO_SUMMARY')}
                </span>
              )}
            </p>
            {round.id !== asking?.id && (
              <PastRoundQuestions
                round={round}
                answers={props.answers}
                isOwner={props.isOwner}
              />
            )}
          </li>
        ))}
      </ol>
    </section>
  );
}
