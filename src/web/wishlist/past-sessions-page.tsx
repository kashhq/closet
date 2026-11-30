import { todayIn } from '../../calendar-date';
import { dateLabel } from '../date-labels';
import { t } from '../i18n';
import { PageShell } from '../layout/page-shell';
import type { ViewContext } from '../view-context';
import {
  SESSIONS_PATH,
  sessionUrl,
  wardrobeUrl,
  WISHLIST_PATH,
} from '../wardrobe/urls';
import { agentName } from '../write-origin';
import type { PastSession, SessionOutcome } from './sessions';

export interface PastSessionsModel {
  sessions: readonly PastSession[];
  /** `before` for the next page; null at the end. */
  next: number | null;
  viewOwner: number | undefined;
  /** APP_TIMEZONE and the request's instant: each verdict's day. */
  timeZone: string;
  now: Date;
}

/**
 * GET /wardrobe/wishlist/sessions, the past styling sessions (#1359,
 * docs/plans/2026-11-30-styling-sessions.md, section 6.4): set aside and
 * done ones, newest verdict first, a page at a time (`?before=`, a plain
 * link: the list is short and read rarely). Each row: its title (a link to
 * its page, where its Undo is), its agent, the verdict and its day, and
 * what became of its needs. Read by whoever reads the wishlist.
 */
export function PastSessionsPage(props: {
  ctx: ViewContext;
  model: PastSessionsModel;
}) {
  const { ctx, model } = props;
  const { viewOwner } = model;
  const today = todayIn(model.timeZone, model.now);
  const dayOf = (instant: string) =>
    dateLabel(todayIn(model.timeZone, new Date(instant)), today);
  return (
    <PageShell
      ctx={ctx}
      name="past-sessions"
      bar={{
        title: t('agent.session.PAST_TITLE'),
        back: wardrobeUrl(viewOwner, {}, WISHLIST_PATH),
      }}
      body={{ gap: 4 }}
    >
      {model.sessions.length === 0 ? (
        <p class="text-sm text-muted">{t('agent.session.PAST_EMPTY')}</p>
      ) : (
        <ul
          class="flex flex-col divide-y divide-base-300"
          data-past-sessions-list=""
        >
          {model.sessions.map((session) => (
            <li
              class="py-3 flex flex-col gap-0.5"
              data-session-row={String(session.id)}
            >
              <a
                href={sessionUrl(session.id, viewOwner)}
                class="link link-hover font-medium break-words"
              >
                {session.title}
              </a>
              <p class="text-xs text-muted">
                {[
                  session.agent && agentName(session.agent),
                  session.decidedAt &&
                    t(
                      session.state === 'done'
                        ? 'agent.session.VERDICT_DONE'
                        : 'agent.session.VERDICT_SET_ASIDE',
                      { day: dayOf(session.decidedAt) },
                    ),
                  outcomeText(session.outcome),
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </p>
            </li>
          ))}
        </ul>
      )}
      {model.next !== null && (
        <a
          href={wardrobeUrl(viewOwner, { before: model.next }, SESSIONS_PATH)}
          class="btn btn-ghost btn-sm self-center"
        >
          {t('agent.session.OLDER')}
        </a>
      )}
    </PageShell>
  );
}

/** "2 bought · 1 chosen · 3 set aside", each only when there is some. */
function outcomeText(outcome: SessionOutcome): string {
  const parts = [
    outcome.bought > 0 &&
      t('agent.session.BOUGHT_COUNT', { count: outcome.bought }),
    outcome.chosen > 0 && t('agent.session.CHOSEN', { count: outcome.chosen }),
    outcome.setAside > 0 &&
      t('agent.session.SET_ASIDE_COUNT', { count: outcome.setAside }),
  ].filter(Boolean);
  return parts.length > 0
    ? parts.join(' · ')
    : t('agent.session.NOTHING_DECIDED');
}
