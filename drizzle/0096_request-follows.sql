-- Replying to an agent's answer: agent_request gains follows_id, the answered request of the
-- same asker this one replies to (the ask's statement checks both). No ON DELETE action, as
-- session_id: requests go only with their owner's account, and a set null would write a synced
-- row without its owner's lock. No row is written: the column is added null.
--
-- The ALTERs take agent_request's ACCESS EXCLUSIVE lock until the boot's migration transaction
-- commits; the index scans the (household-sized) table once; behind a long reader they give up
-- after 5 s and the boot fails and is retried (as 0051). Rollback: the previous image ignores the
-- column (a follow-up reads as a plain request about its subject) and never sets it. The inverse
-- is dropping the index, the key and the column.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
ALTER TABLE "agent_request" ADD COLUMN "follows_id" integer;--> statement-breakpoint
ALTER TABLE "agent_request" ADD CONSTRAINT "agent_request_follows_id_foreign" FOREIGN KEY ("follows_id") REFERENCES "public"."agent_request"("id") ON DELETE no action ON UPDATE cascade;--> statement-breakpoint
CREATE INDEX "agent_request_follows_id_index" ON "agent_request" USING btree ("follows_id");