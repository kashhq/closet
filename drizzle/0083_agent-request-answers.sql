-- Session review R5 (#1396; docs/plans/2026-12-15-session-review.md section 6): a request about
-- a styling session may answer one of its round's questions. agent_request gains
-- answers_round_id and answers_question (the question's 1-based position), both or neither,
-- only beside session_id, the position within SESSION_QUESTIONS_MAX (3), by a check; the round
-- is the request's own session's by a composite key onto agent_round (id, session_id), whose
-- unique constraint is added first (a foreign key needs it). No ON DELETE action, as every
-- session_id: a round goes only with its owner's account. No row is written: the columns are
-- added null, and every stored request answers nothing.
--
-- The ALTERs take agent_request's and agent_round's ACCESS EXCLUSIVE locks until the boot's
-- migration transaction commits; the unique index and the check scan their (household-sized)
-- tables once; behind a long reader they give up after 5 s and the boot fails and is retried
-- (as 0051). Rollback: the previous image ignores both columns (an answer reads as a plain
-- request about its session, which it also is) and never sets them. The inverse is dropping
-- the check, the key, the index, the two columns and the unique constraint.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
ALTER TABLE "agent_round" ADD CONSTRAINT "agent_round_id_session_id_unique" UNIQUE("id","session_id");--> statement-breakpoint
ALTER TABLE "agent_request" ADD COLUMN "answers_round_id" integer;--> statement-breakpoint
ALTER TABLE "agent_request" ADD COLUMN "answers_question" smallint;--> statement-breakpoint
ALTER TABLE "agent_request" ADD CONSTRAINT "agent_request_answers_round_foreign" FOREIGN KEY ("answers_round_id","session_id") REFERENCES "public"."agent_round"("id","session_id") ON DELETE no action ON UPDATE cascade;--> statement-breakpoint
CREATE INDEX "agent_request_answers_round_id_answers_question_index" ON "agent_request" USING btree ("answers_round_id","answers_question");--> statement-breakpoint
ALTER TABLE "agent_request" ADD CONSTRAINT "agent_request_answers_check" CHECK (("agent_request"."answers_round_id" is null) = ("agent_request"."answers_question" is null) and ("agent_request"."answers_round_id" is null or ("agent_request"."session_id" is not null and "agent_request"."answers_question" between 1 and 3)));
