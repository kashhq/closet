import { type IsoDate, todayIn } from '../../calendar-date';
import { dateLabel } from '../date-labels';
import type {
  OwnerSessionEvent,
  SessionState,
} from '../../wardrobe/styling-sessions';
import { t, type Translated } from '../i18n';
import { PostForm } from '../form';
import { AskAgent } from '../requests/ask-sheet';
import { sessionUrl } from '../wardrobe/urls';
import { type SessionSummary, sessionWaits } from './sessions';

/**
 * What the inbox's session cards (inbox-page.tsx) and a session's own page
 * (session-page.tsx) share (#1359, plan sections 6.1 to 6.3): the
 * session's one move, its verdict's words and its Ask. Every move is a
 * PostForm (disabled offline with the app's reason: a verdict on a whole
 * session is not an outbox kind) posting to its route in inbox-routes.tsx
 * with the page to come back to; the owner's alone, so a caller renders it
 * only for them.
 */

/**
 * The session's one move (plan section 2.2): Set aside while something of
 * it waits, Done once nothing does, so the page offers exactly the move the
 * machine takes; a past session's Undo. One tap, no confirm: the landing
 * toast's Undo is the safety (decision 1). Set aside is the session page's
 * alone ("Set aside the whole session", under the needs it takes with it,
 * #1393); the inbox's card offers only Done (#1397), named for a screen
 * reader by its session, since the inbox holds several.
 */
export function SessionAction(props: {
  session: SessionSummary;
  returnTo: string;
}) {
  const { session } = props;
  const { move, label, ariaLabel, primary } = sessionMove(session);
  return (
    <PostForm action={sessionUrl(session.id, undefined, `/${move}`)}>
      <input type="hidden" name="returnTo" value={props.returnTo} />
      <button
        type="submit"
        class={`btn btn-sm ${primary ? 'btn-primary' : 'btn-outline'}`}
        aria-label={ariaLabel}
        data-session-move={move}
      >
        {label}
      </button>
    </PostForm>
  );
}

/**
 * An instant's household day, said on its own ("Tue, Nov 28"): the day is
 * APP_TIMEZONE's, and only the year comes from today, so the page names
 * no relative day.
 */
export function dayLabeller(
  timeZone: string,
  now: Date,
): (instant: string) => string {
  const today: IsoDate = todayIn(timeZone, now);
  return (instant) => dateLabel(todayIn(timeZone, new Date(instant)), today);
}

/**
 * A past session's verdict and its day ("Set aside on Tue, Nov 28"), as
 * its page and the past list say it; a withdrawal is the agent's (#1383).
 */
export function verdictText(
  state: Exclude<SessionState, 'open'>,
  day: string,
): Translated {
  switch (state) {
    case 'done':
      return t('agent.session.VERDICT_DONE', { day });
    case 'set_aside':
      return t('agent.session.VERDICT_SET_ASIDE', { day });
    case 'withdrawn':
      return t('agent.session.VERDICT_WITHDRAWN', { day });
  }
}

/**
 * The move SessionAction offers, and how it is worded: the accessible name
 * only where the visible words do not name the session already.
 */
function sessionMove(session: SessionSummary): {
  move: OwnerSessionEvent;
  label: string;
  ariaLabel: string | undefined;
  primary: boolean;
} {
  const title = { title: session.title };
  if (session.state !== 'open') {
    return {
      move: 'undo',
      label: t('agent.UNDO'),
      ariaLabel: t('agent.session.UNDO_LABEL', title),
      primary: false,
    };
  }
  // Done is the one primary where it shows: nothing else waits on a tap.
  return sessionWaits(session.counts)
    ? {
        move: 'set-aside',
        label: t('agent.session.SET_ASIDE_WHOLE'),
        ariaLabel: undefined,
        primary: false,
      }
    : {
        move: 'done',
        label: t('agent.session.DONE'),
        ariaLabel: t('agent.session.DONE_LABEL', title),
        primary: true,
      };
}

/**
 * Ask your agent about the session (plan section 9, decision 12.5): its
 * page's one Ask, under the questions (session-questions.tsx). The owner's
 * alone, as a need's: a request is its asker's, about their own session.
 * Static markup (the sheet's), so a cached page stays byte-stable.
 */
export function SessionAsk({ session }: { session: SessionSummary }) {
  return (
    <AskAgent
      subject={{ kind: 'session', id: session.id }}
      label={session.title}
      class="self-start"
    />
  );
}
