import { type IsoDate, todayIn } from '../../calendar-date';
import { dateLabel } from '../date-labels';
import { t } from '../i18n';
import { SESSION_REVIEW, SESSION_REVIEW_SIDE } from '../layout/columns';
import { PageShell } from '../layout/page-shell';
import { SessionOutfits } from '../outfits/agent-cards';
import { SESSION_OUTFITS_ID } from '../outfits/urls';
import { requestUrl } from '../requests/urls';
import type { ViewContext } from '../view-context';
import { sessionUrl, wardrobeUrl, WISHLIST_PATH } from '../wardrobe/urls';
import { Collapsed } from './inbox-page';
import { reviewList } from './review';
import { ReviewNeeds, ReviewProgress } from './review-list';
import type { SessionView } from './session-actions';
import { SessionAction, SessionAsk, verdictText } from './session-parts';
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
 * questions with Ask your agent (the owner's), then every need in the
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
  const questions = session.latestRound?.questions ?? [];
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
          list={list}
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
          {(questions.length > 0 || isOwner) && (
            <section
              class="flex flex-col gap-2"
              aria-labelledby={
                questions.length > 0 ? 'session-questions' : undefined
              }
              data-session-questions=""
            >
              {questions.length > 0 && (
                <>
                  <h2 id="session-questions" class="font-semibold">
                    {t('agent.session.QUESTIONS_HEADING')}
                  </h2>
                  <ul class="list-disc pl-5 flex flex-col gap-1 text-sm">
                    {questions.map((question) => (
                      <li class="break-words">{question}</li>
                    ))}
                  </ul>
                </>
              )}
              {isOwner && <SessionAsk session={session} />}
            </section>
          )}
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
          <Rounds session={session} dayOf={dayOf} />
          {isOwner && (
            <footer
              class="flex border-t border-base-300 pt-4"
              data-session-foot=""
            >
              <SessionAction session={session} returnTo={self} whole />
            </footer>
          )}
        </div>
      </div>
    </PageShell>
  );
}

/**
 * An instant's household day, said on its own ("Tue, Nov 28"): the day is
 * APP_TIMEZONE's, and only the year comes from today, so the page names
 * no relative day.
 */
function dayLabeller(timeZone: string, now: Date): (instant: string) => string {
  const today: IsoDate = todayIn(timeZone, now);
  return (instant) => dateLabel(todayIn(timeZone, new Date(instant)), today);
}

/** Every round the agent reported, newest first: the session's history. */
function Rounds(props: {
  session: SessionDetail;
  dayOf: (instant: string) => string;
}) {
  const { rounds } = props.session;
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
          </li>
        ))}
      </ol>
    </section>
  );
}
