-- Ask your agent about an outfit: agent_request gains outfit_id, and the one-subject check is
-- recreated with it. A soft reference with no foreign key, as garment_id: outfits are deleted by
-- several paths, some plain bulk deletes, and a set null would write a synced row without its
-- owner's lock. No row is written: the column is added null.
--
-- The ALTERs take agent_request's ACCESS EXCLUSIVE lock until the boot's migration transaction
-- commits; the check and the index each scan the (household-sized) table once; behind a long
-- reader they give up after 5 s and the boot fails and is retried (as 0051). Rollback: the
-- previous image ignores the column: a request naming an outfit reads as having no subject, and
-- its asks never set one. The inverse is dropping the column (its index goes with it) and
-- recreating the check without it.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
ALTER TABLE "agent_request" DROP CONSTRAINT "agent_request_one_subject_check";--> statement-breakpoint
ALTER TABLE "agent_request" ADD COLUMN "outfit_id" integer;--> statement-breakpoint
CREATE INDEX "agent_request_outfit_id_index" ON "agent_request" USING btree ("outfit_id");--> statement-breakpoint
ALTER TABLE "agent_request" ADD CONSTRAINT "agent_request_one_subject_check" CHECK (num_nonnulls("agent_request"."garment_id", "agent_request"."trip_id", "agent_request"."option_group_id", "agent_request"."session_id", "agent_request"."outfit_id") <= 1);