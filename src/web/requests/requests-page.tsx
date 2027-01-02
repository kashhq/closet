import type { RequestSubject } from '../../wardrobe/agent-requests';
import { type IsoDate, todayIn } from '../../calendar-date';
import { PROFILE_PATH } from '../auth/urls';
import { Card } from '../card';
import { relativeDay } from '../date-labels';
import { t } from '../i18n';
import { outfitUrl } from '../outfits/urls';
import { PageShell } from '../layout/page-shell';
import { EmptyState } from '../layout/parts';
import { tripUrl } from '../trips/urls';
import type { ViewContext } from '../view-context';
import { categoryLabel } from '../wardrobe/garment';
import {
  garmentUrl,
  needUrl,
  sessionQuestionUrl,
  sessionUrl,
} from '../wardrobe/urls';
import { AskAgent } from './ask-sheet';
import {
  AnswerPreview,
  AnswerView,
  firstLine,
  GotItForm,
  NoAgentLine,
  ReplyForm,
  RequestStatusLine,
  WithdrawForm,
} from './parts';
import type { SessionLink } from '../wishlist/sessions';
import type {
  AgentRequestRow,
  EarlierExchange,
  Reply,
  SubjectView,
} from './queries';
import { olderRequestsUrl, REQUESTS_PATH, requestUrl } from './urls';

/**
 * "Ask your agent"'s pages (#1286, plan section 3.6): GET /requests (the
 * Profile row's, Today's "N more"), every request newest first, and GET
 * /requests/:id, one request with its subject linked, where it stands, the
 * answer with its agent, the styling sessions the agent opened for it
 * (#1359: "Opened <title>", each linking to its page), and Withdraw (open, claimed) or, once
 * answered, Reply (a link to the reply once there is one) and Got it (not seen yet). A reply shows
 * above its words the exchange it follows. The asker's alone: anyone else's id is the unknown id's
 * 404 (request-actions.ts).
 */

/** Whether a request still waits on an agent: the no-agent line's case. */
const waits = (row: AgentRequestRow) =>
  row.status === 'open' || row.status === 'claimed';

export function RequestsPage(props: {
  ctx: ViewContext;
  rows: AgentRequestRow[];
  /** The next page's keyset, when there is one. */
  before: number | undefined;
  connected: boolean;
  timeZone: string;
  now: Date;
}) {
  const { ctx, rows } = props;
  const today = todayIn(props.timeZone, props.now);
  const title = t('requests.TITLE');
  return (
    <PageShell
      ctx={ctx}
      name="requests"
      bar={{ title, back: PROFILE_PATH }}
      body={{ gap: 3 }}
    >
      {!props.connected && rows.some(waits) && <NoAgentLine />}
      {rows.length === 0 ? (
        <EmptyState message={t('requests.EMPTY')}>
          <AskAgent subject={null} label={title} />
        </EmptyState>
      ) : (
        <>
          {/* The list's own way to ask (#1399), Today's sheet: no subject. */}
          <AskAgent subject={null} label={title} />
          <RequestList rows={rows} timeZone={props.timeZone} today={today} />
        </>
      )}
      {props.before !== undefined && (
        <a href={olderRequestsUrl(props.before)} class="btn btn-ghost btn-sm">
          {t('requests.OLDER')}
        </a>
      )}
    </PageShell>
  );
}

/** Newest first; an answered request's card follows its status with the answer's first line. */
function RequestList(props: {
  rows: AgentRequestRow[];
  timeZone: string;
  today: IsoDate;
}) {
  return (
    <ul class="flex flex-col gap-2" data-requests="">
      {props.rows.map((row) => (
        <li>
          <Card
            as="a"
            variant="content"
            class="hover:bg-base-200 transition-colors"
            bodyClass="p-3 gap-1"
            href={requestUrl(row.id)}
            data-request={String(row.id)}
          >
            <p class="text-sm font-medium line-clamp-2 break-words">
              {row.body}
            </p>
            <RequestStatusLine status={row.status} claimedBy={row.claimedBy} />
            {row.status === 'answered' && row.answer !== null && (
              <AnswerPreview answer={row.answer} />
            )}
            <p class="text-xs text-muted">
              {t('requests.ASKED', {
                day: askedOn(row, props.timeZone, props.today),
              })}
            </p>
          </Card>
        </li>
      ))}
    </ul>
  );
}

export function RequestPage(props: {
  ctx: ViewContext;
  row: AgentRequestRow;
  /** The styling sessions the agent opened to answer it (start_session's requestId). */
  sessions: readonly SessionLink[];
  /** What it follows, oldest first. */
  earlier: readonly EarlierExchange[];
  /** The asker's reply to it, once there is one. */
  reply: Reply | null;
  connected: boolean;
  timeZone: string;
  now: Date;
}) {
  const { ctx, row } = props;
  const today = todayIn(props.timeZone, props.now);
  return (
    <PageShell
      ctx={ctx}
      name="request"
      bar={{ title: t('requests.ONE_TITLE'), back: REQUESTS_PATH }}
      body={{ gap: 4 }}
    >
      <Card
        as="article"
        variant="content"
        bodyClass="p-4 gap-3"
        data-request={String(row.id)}
        data-status={row.status}
      >
        <EarlierExchanges exchanges={props.earlier} />
        <AnsweredQuestion row={row} />
        <p class="whitespace-pre-line break-words">{row.body}</p>
        {row.subject && row.subjectView && (
          <SubjectLink subject={row.subject} view={row.subjectView} />
        )}
        <p class="text-xs text-muted">
          {t('requests.ASKED', { day: askedOn(row, props.timeZone, today) })}
        </p>
        {row.status === 'answered' && row.answer !== null ? (
          <AnswerView answer={row.answer} answeredBy={row.answeredBy} />
        ) : (
          <RequestStatusLine status={row.status} claimedBy={row.claimedBy} />
        )}
        <RequestSessions sessions={props.sessions} />
        {row.status === 'answered' &&
          (props.reply ? (
            <RepliedLine reply={props.reply} />
          ) : (
            <ReplyForm id={row.id} label={firstLine(row.body)} />
          ))}
        {!props.connected && waits(row) && <NoAgentLine />}
        {waits(row) && <WithdrawForm id={row.id} />}
        {row.status === 'answered' && row.answerSeenAt === null && (
          <GotItForm id={row.id} returnTo={requestUrl(row.id)} />
        )}
      </Card>
    </PageShell>
  );
}

/** What a reply follows: the owner's words and the agent's answer, each linked to its request. */
function EarlierExchanges(props: { exchanges: readonly EarlierExchange[] }) {
  if (props.exchanges.length === 0) return null;
  return (
    <ol
      class="flex flex-col gap-3 border-l-2 border-base-300 pl-3 text-sm text-muted"
      data-request-earlier=""
    >
      {props.exchanges.map((exchange) => (
        <li class="flex flex-col gap-1" data-exchange={String(exchange.id)}>
          <a
            href={requestUrl(exchange.id)}
            class="link block whitespace-pre-line break-words"
          >
            {exchange.body}
          </a>
          <p class="whitespace-pre-line break-words">{exchange.answer}</p>
        </li>
      ))}
    </ol>
  );
}

/** "You replied: And in brown?", linked: in the field's place, so nothing is sent twice. */
function RepliedLine({ reply }: { reply: Reply }) {
  return (
    <p class="text-sm break-words" data-request-reply={String(reply.id)}>
      {t('requests.YOU_REPLIED')}{' '}
      <a href={requestUrl(reply.id)} class="link">
        {firstLine(reply.body)}
      </a>
    </p>
  );
}

/** "Your agent asked: Wool or cotton?", linked to the question on its session's page (#1396). */
function AnsweredQuestion({ row }: { row: AgentRequestRow }) {
  if (!row.answers || row.subject?.kind !== 'session') return null;
  return (
    <p class="text-sm text-muted break-words" data-request-answers="">
      {t('requests.ANSWERS')}{' '}
      <a href={sessionQuestionUrl(row.subject.id, row.answers)} class="link">
        {row.answers.text}
      </a>
    </p>
  );
}

/** "Your agent opened Autumn office layers": each session start_session opened for the request, linked. */
function RequestSessions(props: { sessions: readonly SessionLink[] }) {
  if (props.sessions.length === 0) return null;
  return (
    <ul class="flex flex-col gap-1 text-sm" data-request-sessions="">
      {props.sessions.map((session) => (
        <li>
          {t('requests.OPENED')}{' '}
          <a
            href={sessionUrl(session.id, undefined)}
            class="link break-words"
            data-request-session={String(session.id)}
          >
            {session.title}
          </a>
        </li>
      ))}
    </ul>
  );
}

/** "About: Navy chinos", linked: a shared garment through its wardrobe's `?ownerId=`. */
function SubjectLink(props: { subject: RequestSubject; view: SubjectView }) {
  const { subject, view } = props;
  return (
    <p class="text-sm" data-request-subject={subject.kind}>
      {t('requests.ABOUT')}{' '}
      <a href={subjectHref(subject, view)} class="link">
        {subjectName(subject, view)}
      </a>
    </p>
  );
}

/** An unnamed outfit or garment is worded, as on its own page. */
function subjectName(subject: RequestSubject, view: SubjectView): string {
  if (subject.kind === 'outfit') return view.name || t('UNTITLED_OUTFIT');
  return view.name ?? (view.category ? categoryLabel(view.category) : '');
}

function subjectHref(subject: RequestSubject, view: SubjectView): string {
  switch (subject.kind) {
    case 'garment':
      return garmentUrl(subject.id, view.ownerId ?? undefined);
    case 'trip':
      return tripUrl(subject.id);
    case 'need':
      return needUrl(subject.id, undefined);
    case 'session':
      return sessionUrl(subject.id, undefined);
    case 'outfit':
      return outfitUrl(subject.id);
  }
}

/** The day it was asked, in the household's zone: "today", "yesterday", "Tue, Sep 29". */
function askedOn(row: AgentRequestRow, timeZone: string, today: IsoDate) {
  return relativeDay(todayIn(timeZone, row.createdAt), today);
}
