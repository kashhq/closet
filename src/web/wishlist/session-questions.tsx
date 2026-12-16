import { REQUEST_BODY_MAX } from '../../wardrobe/agent-requests';
import { requestTarget } from '../../offline-writes';
import { PostForm } from '../form';
import { FormField, inputAttributes } from '../form-field';
import { t } from '../i18n';
import { OutboxPending, outboxRegion } from '../outbox';
import type { QuestionAnswer } from '../requests/queries';
import { REQUESTS_PATH, requestUrl } from '../requests/urls';
import { sessionQuestionId } from '../wardrobe/urls';
import { SessionAsk } from './session-parts';
import type { SessionDetail } from './sessions';

/**
 * A session page's questions (#1396; docs/plans/2026-12-15-session-
 * review.md section 6): its latest round's, open, each answered in place.
 * For the owner, a question takes a short answer and Send: an ask about
 * the session that names the round and the question (`answersRound`,
 * `answersQuestion`), queued offline as any ask (the outbox's `request`
 * kind, a region per question, so its "Waiting to sync" shows under it
 * alone), landing back here at the question. Once answered the field gives
 * way to the answer and where it stands ("Sent, waiting for your agent",
 * then the agent's reply), linked to its request; a withdrawn answer is
 * not read, so the field comes back. A second answer to the same question
 * is allowed (the API may send one, and the page lists each), never
 * offered here: a follow-up is a new ask. Then the session's own Ask. A
 * grantee reads the questions alone: a request is its asker's.
 */
export function SessionQuestionList(props: {
  session: SessionDetail;
  answers: readonly QuestionAnswer[];
  isOwner: boolean;
}) {
  const { session, isOwner } = props;
  const round = session.latestRound;
  const questions = round?.questions ?? [];
  if (questions.length === 0 && !isOwner) return null;
  return (
    <section
      class="flex flex-col gap-3"
      aria-labelledby={questions.length > 0 ? 'session-questions' : undefined}
      data-session-questions=""
    >
      {round && questions.length > 0 && (
        <>
          <h2 id="session-questions" class="font-semibold">
            {t('agent.session.QUESTIONS_HEADING')}
          </h2>
          <ol class="flex flex-col gap-4">
            {questions.map((question, index) => {
              const position = index + 1;
              const answers = props.answers.filter(
                (answer) =>
                  answer.roundId === round.id && answer.question === position,
              );
              return (
                <li
                  id={sessionQuestionId({
                    roundId: round.id,
                    question: position,
                  })}
                  class="flex flex-col gap-2 scroll-mt-20"
                  data-question={String(position)}
                >
                  <p
                    id={`${sessionQuestionId({ roundId: round.id, question: position })}-text`}
                    class="text-sm break-words"
                  >
                    {question}
                  </p>
                  {isOwner &&
                    (answers.length > 0 ? (
                      <ul class="flex flex-col gap-2">
                        {answers.map((answer) => (
                          <SentAnswer answer={answer} />
                        ))}
                      </ul>
                    ) : (
                      <AnswerForm
                        sessionId={session.id}
                        roundId={round.id}
                        position={position}
                        label={session.title}
                      />
                    ))}
                </li>
              );
            })}
          </ol>
        </>
      )}
      {isOwner && <SessionAsk session={session} />}
    </section>
  );
}

/** A question's answer field: an ask about the session naming the question. */
function AnswerForm(props: {
  sessionId: number;
  roundId: number;
  position: number;
  /** What the outbox's notices name the ask by. */
  label: string;
}) {
  const { sessionId, roundId, position } = props;
  const anchor = sessionQuestionId({ roundId, question: position });
  const fieldId = `${anchor}-answer`;
  const subject = { kind: 'session', id: sessionId } as const;
  return (
    <div
      {...outboxRegion(
        requestTarget(subject, { roundId, question: position }),
        props.label,
      )}
      class="flex flex-col gap-1"
      data-answer-form={String(position)}
    >
      <PostForm
        action={REQUESTS_PATH}
        offlineQueue="request"
        class="flex flex-col gap-1"
      >
        <input type="hidden" name="clientId" value="" />
        <input type="hidden" name="subjectKind" value={subject.kind} />
        <input type="hidden" name="subjectId" value={String(sessionId)} />
        <input type="hidden" name="answersRound" value={String(roundId)} />
        <input type="hidden" name="answersQuestion" value={String(position)} />
        {/* One line beside its Send: a short answer, the question its
            description; a longer thought is the session's Ask. */}
        <FormField id={fieldId} label={t('agent.session.ANSWER_LABEL')}>
          <div class="join w-full">
            <input
              type="text"
              name="body"
              maxlength={REQUEST_BODY_MAX}
              required
              {...inputAttributes(fieldId, 'join-item flex-1 min-w-0')}
              aria-describedby={`${anchor}-text`}
            />
            <button type="submit" class="btn btn-primary join-item">
              {t('agent.session.ANSWER_SEND')}
            </button>
          </div>
        </FormField>
        <OutboxPending class="self-start" />
      </PostForm>
    </div>
  );
}

/** An answer sent: the owner's words, where it stands, the request it is. */
function SentAnswer({ answer }: { answer: QuestionAnswer }) {
  return (
    <li
      class="flex flex-col gap-1 border-l-2 border-base-300 pl-3 text-sm"
      data-answer={String(answer.id)}
      data-answer-status={answer.status}
    >
      <p class="break-words whitespace-pre-line">{answer.body}</p>
      {answer.status === 'answered' && answer.answer !== null ? (
        <>
          <span class="text-xs text-muted">
            {t('agent.session.ANSWER_REPLIED')}
          </span>
          <p class="break-words whitespace-pre-line">{answer.answer}</p>
        </>
      ) : (
        <span class="text-xs text-muted">{t('agent.session.ANSWER_SENT')}</span>
      )}
      <a
        href={requestUrl(answer.id)}
        class="link link-hover text-xs self-start"
      >
        {t('agent.session.ANSWER_VIEW')}
      </a>
    </li>
  );
}
