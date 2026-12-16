import type { RequestStatus } from '../../wardrobe/agent-requests';
import { t, type Translated } from '../i18n';
import { NoAgentLine } from './parts';
import type { TodayRequest, TodayRequests } from './queries';
import { REQUESTS_PATH, requestUrl } from './urls';

/**
 * Today's requests (#1286, plan section 3.6; one-line rows since #1397,
 * docs/plans/2026-12-15-session-review.md section 8): a part of Today's
 * agent block (today-page.tsx), one row per request that is open, claimed,
 * or answered but not seen yet, newest first, at most TODAY_REQUESTS, then
 * "N more" to the list. A row is the question, one line, leading to its
 * page, where the answer is read and Got it takes it off Today, and a word
 * on where it stands. A withdrawn or seen one has left Today. Nothing while
 * there are none: the Ask button under the block is how one starts.
 */
export function TodayRequestsSection({
  requests,
}: {
  requests: TodayRequests;
}) {
  const { shown, count, waiting, connected } = requests;
  if (shown.length === 0) return null;
  return (
    <section
      class="flex flex-col gap-1"
      aria-labelledby="today-requests-title"
      data-today-requests={String(count)}
    >
      <h3
        id="today-requests-title"
        class="text-xs font-semibold uppercase tracking-wide text-muted"
      >
        {t('requests.TODAY_TITLE')}
      </h3>
      <ul class="flex flex-col divide-y divide-base-300">
        {shown.map((request) => (
          <TodayRequestRow request={request} />
        ))}
      </ul>
      {!connected && waiting && <NoAgentLine />}
      {count > shown.length && (
        <a href={REQUESTS_PATH} class="link text-sm self-start">
          {t('requests.MORE', { count: count - shown.length })}
        </a>
      )}
    </section>
  );
}

/** Answered stands out (there is something to read); the rest waits quietly. */
const QUIET_BADGE = 'badge-ghost';
const STATUS_BADGE: Readonly<Record<RequestStatus, string>> = {
  open: QUIET_BADGE,
  claimed: QUIET_BADGE,
  answered: 'badge-soft badge-success',
  withdrawn: QUIET_BADGE,
};

/** The row's one word on where a request stands (the page says who and what). */
function statusWord(status: RequestStatus): Translated {
  switch (status) {
    case 'open':
      return t('requests.today.OPEN');
    case 'claimed':
      return t('requests.today.CLAIMED');
    case 'answered':
      return t('requests.status.ANSWERED');
    case 'withdrawn':
      return t('requests.status.WITHDRAWN');
  }
}

function TodayRequestRow({ request }: { request: TodayRequest }) {
  return (
    <li
      class="flex items-center gap-2"
      data-request={String(request.id)}
      data-request-status={request.status}
    >
      {/* The link is the row's text and its whole height (py-3: 44 px, the
          touch target, padding on the link, never the row); the inner span
          truncates, as a clipping control loses its area
          (views/assets/AGENTS.md). */}
      <a
        href={requestUrl(request.id)}
        class="flex-1 min-w-0 text-sm py-3 no-underline"
      >
        <span class="block truncate">{request.body}</span>
      </a>
      <span class={`badge badge-sm shrink-0 ${STATUS_BADGE[request.status]}`}>
        {statusWord(request.status)}
      </span>
    </li>
  );
}
