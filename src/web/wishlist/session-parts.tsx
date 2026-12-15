import type {
  OwnerSessionEvent,
  SessionState,
} from '../../wardrobe/styling-sessions';
import { t, type Translated } from '../i18n';
import { PostForm } from '../form';
import { AskAgent } from '../requests/ask-sheet';
import { sessionOutfitsUrl } from '../outfits/urls';
import { sessionUrl } from '../wardrobe/urls';
import { type SessionSummary, sessionWaits } from './sessions';

/**
 * What the inbox's session sections (inbox-page.tsx) and a session's own
 * page (session-page.tsx) share (#1359, plan sections 6.1 to 6.3): the
 * session's facts, its open questions and its one move. Every move is a
 * PostForm (disabled offline with the app's reason: a verdict on a whole
 * session is not an outbox kind) posting to its route in inbox-routes.tsx
 * with the page to come back to; the owner's alone, so a caller renders it
 * only for them.
 */

/**
 * "4 needs · 2 still looking · 3 outfits · 1 ready to buy": what the
 * session holds that still asks something of the owner, each part only
 * when there is some. The outfits link to Outfits filtered to the session,
 * where they are decided (owner decision 2; a grantee reads the count alone: From the agent is
 * the owner's).
 */
export function SessionFacts(props: {
  session: SessionSummary;
  /** Outfits is the owner's: a grantee gets the count without the link. */
  linkOutfits: boolean;
}) {
  const { needsOpen, stillLooking, readyToBuy, outfitsWaiting } =
    props.session.counts;
  const outfits =
    outfitsWaiting === 1
      ? t('agent.round.OUTFITS_ONE')
      : t('agent.round.OUTFITS', { count: outfitsWaiting });
  const parts = [
    needsOpen > 0 &&
      (needsOpen === 1
        ? t('agent.session.NEEDS_ONE')
        : t('agent.session.NEEDS', { count: needsOpen })),
    stillLooking > 0 && t('agent.session.LOOKING', { count: stillLooking }),
    outfitsWaiting > 0 &&
      (props.linkOutfits ? (
        <a
          href={sessionOutfitsUrl(props.session.id)}
          class="link link-hover"
          data-session-outfits=""
        >
          {outfits}
        </a>
      ) : (
        outfits
      )),
    readyToBuy > 0 && t('agent.session.READY', { count: readyToBuy }),
  ].filter(Boolean);
  if (parts.length === 0) return null;
  return (
    <p class="text-sm text-muted" data-session-facts="">
      {parts.map((part, index) => (
        <>
          {index > 0 && ' · '}
          {part}
        </>
      ))}
    </p>
  );
}

/**
 * The agent's open questions, its latest round's (at most
 * SESSION_QUESTIONS_MAX), behind a tap: answered through Ask your agent
 * with the session as the subject (SessionAsk).
 */
export function SessionQuestions({
  questions,
}: {
  questions: readonly string[] | null | undefined;
}) {
  if (!questions?.length) return null;
  return (
    <details class="text-sm" data-session-questions="">
      <summary class="link link-hover text-muted">
        {questions.length === 1
          ? t('agent.session.QUESTIONS_ONE')
          : t('agent.session.QUESTIONS', { count: questions.length })}
      </summary>
      <ul class="list-disc pl-5 pt-1 flex flex-col gap-1">
        {questions.map((question) => (
          <li class="break-words">{question}</li>
        ))}
      </ul>
    </details>
  );
}

/**
 * The session's one move (plan section 2.2): Set aside while something of
 * it waits, Done once nothing does, so the page offers exactly the move the
 * machine takes; a past session's Undo. One tap, no confirm: the landing
 * toast's Undo is the safety (decision 1). Named for a screen reader by
 * the session, since a page may hold several.
 */
export function SessionAction(props: {
  session: SessionSummary;
  returnTo: string;
  /**
   * "Set aside the whole session": the session page's, where the move sits
   * under the needs it would take with it (#1393), so it names its noun.
   */
  whole?: boolean;
}) {
  const { session } = props;
  const { move, label, ariaLabel, primary } = sessionMove(session);
  // Its visible words name the session already, and are the whole name
  // (label in name): the page holds one session's move.
  const whole = props.whole === true && move === 'set-aside';
  const shown = whole ? t('agent.session.SET_ASIDE_WHOLE') : label;
  return (
    <PostForm action={sessionUrl(session.id, undefined, `/${move}`)}>
      <input type="hidden" name="returnTo" value={props.returnTo} />
      <button
        type="submit"
        class={`btn btn-sm ${primary ? 'btn-primary' : 'btn-outline'}`}
        aria-label={whole ? undefined : ariaLabel}
        data-session-move={move}
      >
        {shown}
      </button>
    </PostForm>
  );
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

/** The move SessionAction offers, and how it is worded. */
function sessionMove(session: SessionSummary): {
  move: OwnerSessionEvent;
  label: string;
  ariaLabel: string;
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
  // Done is the section's one primary: nothing else waits on a tap there.
  return sessionWaits(session.counts)
    ? {
        move: 'set-aside',
        label: t('agent.session.SET_ASIDE'),
        ariaLabel: t('agent.session.SET_ASIDE_LABEL', title),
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
 * Ask your agent about the session (plan section 9, decision 12.5): how the
 * owner answers its open questions. The owner's alone, as a need's: a
 * request is its asker's, about their own session. Static markup (the
 * sheet's), so the inbox stays a byte-stable tab root.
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
