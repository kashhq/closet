import { type IsoDate, todayIn } from '../../calendar-date';
import { needUndoIsOwners } from '../../wardrobe/suggestions';
import { dateLabel } from '../date-labels';
import { t } from '../i18n';
import { PAIR_GRID } from '../layout/columns';
import { PageShell } from '../layout/page-shell';
import { requestUrl } from '../requests/urls';
import type { ViewContext } from '../view-context';
import { categoryLabel } from '../wardrobe/garment';
import {
  garmentUrl,
  needUrl,
  sessionUrl,
  wardrobeUrl,
  WISHLIST_PATH,
} from '../wardrobe/urls';
import type { Need, SetAsideRow } from './inbox';
import {
  Collapsed,
  GroupCards,
  ReadyToBuy,
  SectionHeading,
  StillLooking,
} from './inbox-page';
import type { SessionView } from './session-actions';
import {
  SessionAction,
  SessionAsk,
  SessionFacts,
  SessionQuestions,
} from './session-parts';
import type { SessionDetail } from './sessions';
import {
  type DecisionToastState,
  DecisionToastView,
  FromAgent,
} from './suggestion-parts';

export interface SessionPageModel {
  view: SessionView;
  viewOwner: number | undefined;
  /** The session's move, decisions and unlocks: the owner's alone. */
  isOwner: boolean;
  /** "Bought it" on a chosen pick: the owner and a MANAGE grantee. */
  canEdit: boolean;
  toast: DecisionToastState | undefined;
  /** APP_TIMEZONE and the request's instant: a round's and the verdict's day. */
  timeZone: string;
  now: Date;
}

/**
 * GET /wardrobe/wishlist/sessions/:id, a styling session's page (#1359,
 * docs/plans/2026-11-30-styling-sessions.md, section 6.2): the session's
 * agent, what it holds, its brief, the request it answers (the owner's
 * link back, plan section 9), its one move (Set aside or Done; a past
 * session's verdict, its day and Undo), the open questions with Ask your
 * agent about the session (the owner's), then its needs
 * in the inbox's sections scoped to it (Ready to buy, its picks paged with
 * the sentinel, still looking, bought, set aside, withdrawn and set aside
 * with the session), and every round's summary, newest first (its
 * history). Read by whoever reads the wishlist; a grantee gets no forms
 * and no unlocks.
 */
export function SessionPage(props: {
  ctx: ViewContext;
  model: SessionPageModel;
}) {
  const { ctx, model } = props;
  const { session, inbox } = model.view;
  const { viewOwner, isOwner } = model;
  const self = sessionUrl(session.id, viewOwner);
  const dayOf = dayLabeller(model.timeZone, model.now);
  return (
    <PageShell
      ctx={ctx}
      name="session"
      bar={{
        title: session.title,
        back: wardrobeUrl(viewOwner, {}, WISHLIST_PATH),
      }}
      width="wide"
      body={{ gap: 6 }}
      overlays={<DecisionToastView toast={model.toast} returnTo={self} />}
    >
      <header class="flex flex-col gap-2" data-session={String(session.id)}>
        <div class="flex flex-wrap items-center gap-x-2 gap-y-1">
          <FromAgent agent={session.agent} />
          <SessionFacts session={session} linkOutfits={isOwner} />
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
        <Verdict
          session={session}
          isOwner={isOwner}
          self={self}
          dayOf={dayOf}
        />
        <SessionQuestions questions={session.latestRound?.questions} />
        {isOwner && <SessionAsk session={session} />}
      </header>
      <ReadyToBuy
        rows={inbox.readyToBuy}
        brandSizes={inbox.brandSizes}
        viewOwner={viewOwner}
        canBuy={model.canEdit}
      />
      {inbox.groups.length > 0 && (
        <section aria-labelledby="session-picks">
          <SectionHeading id="session-picks" text={t('agent.PICKS')} />
          <ul class={PAIR_GRID} data-inbox-section="groups">
            <GroupCards
              groups={inbox.groups}
              page={1}
              viewOwner={viewOwner}
              moreHref={sessionMoreHref(session.id, viewOwner)}
            />
          </ul>
        </section>
      )}
      <StillLooking
        needs={inbox.stillLooking}
        isOwner={isOwner}
        returnTo={self}
      />
      <Bought needs={inbox.bought} viewOwner={viewOwner} />
      <Collapsed
        rows={inbox.setAside}
        section="set-aside"
        summary={(count) =>
          count === 1
            ? t('agent.SET_ASIDE_ONE')
            : t('agent.SET_ASIDE_COUNT', { count })
        }
        isOwner={isOwner}
        viewOwner={viewOwner}
        returnTo={self}
      />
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
      {/* Back with the session's Undo; one its Undo kept is the owner's own. */}
      <Collapsed
        rows={inbox.sessionSetAside.map(
          (need): SetAsideRow => ({ kind: 'need', need }),
        )}
        section="session-set-aside"
        summary={(count) =>
          count === 1
            ? t('agent.session.WITH_SESSION_ONE')
            : t('agent.session.WITH_SESSION_COUNT', { count })
        }
        isOwner={isOwner}
        viewOwner={viewOwner}
        returnTo={self}
        undoable={(row) => row.kind === 'need' && needUndoIsOwners(row.need)}
      />
      <Rounds session={session} dayOf={dayOf} />
    </PageShell>
  );
}

/** The sentinel's next page of the session's need cards. */
export function sessionMoreHref(
  sessionId: number,
  viewOwner: number | undefined,
): (page: number) => string {
  return (page) => sessionUrl(sessionId, viewOwner, '/more', { page });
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

/**
 * The session's one move for the owner: an open one's Set aside or Done,
 * a past one's verdict, its day and Undo (plan section 6.3: the verdict
 * line carries the Undo for as long as the session is past).
 */
function Verdict(props: {
  session: SessionDetail;
  isOwner: boolean;
  self: string;
  dayOf: (instant: string) => string;
}) {
  const { session } = props;
  const action = props.isOwner && (
    <SessionAction session={session} returnTo={props.self} />
  );
  if (session.state === 'open' || session.decidedAt === null) {
    return action ? <div class="flex">{action}</div> : null;
  }
  const day = props.dayOf(session.decidedAt);
  return (
    <div
      class="flex flex-wrap items-center gap-2"
      data-session-verdict={session.state}
    >
      <span class="badge badge-soft badge-neutral">
        {session.state === 'done'
          ? t('agent.session.VERDICT_DONE', { day })
          : t('agent.session.VERDICT_SET_ASIDE', { day })}
      </span>
      {action}
    </div>
  );
}

/** Needs settled by a purchase: the session's history, each with what was bought. */
function Bought(props: {
  needs: readonly Need[];
  viewOwner: number | undefined;
}) {
  if (props.needs.length === 0) return null;
  return (
    <section aria-labelledby="session-bought">
      <SectionHeading id="session-bought" text={t('agent.session.BOUGHT')} />
      <ul
        class="flex flex-col divide-y divide-base-300"
        data-inbox-section="bought"
      >
        {props.needs.map((need) => (
          <li class="py-2 text-sm" data-bought={String(need.id)}>
            <a
              href={needUrl(need.id, props.viewOwner)}
              class="link link-hover font-medium break-words"
            >
              {need.name}
            </a>
            {need.resolver && (
              <p class="text-xs text-muted">
                <a
                  href={garmentUrl(need.resolver.id, props.viewOwner)}
                  class="link link-hover"
                >
                  {t('agent.BOUGHT', {
                    name:
                      need.resolver.name ??
                      categoryLabel(need.resolver.category),
                  })}
                </a>
              </p>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

/** Every round the agent reported, newest first: the session's history. */
function Rounds(props: {
  session: SessionDetail;
  dayOf: (instant: string) => string;
}) {
  const { rounds } = props.session;
  if (rounds.length === 0) return null;
  return (
    <section aria-labelledby="session-rounds">
      <SectionHeading id="session-rounds" text={t('agent.session.ROUNDS')} />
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
