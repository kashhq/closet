-- Styling sessions (#1359, PR C; docs/plans/2026-11-30-styling-sessions.md sections 9 and 12.5):
-- a request to the agent may be about one of the asker's styling sessions, which is how the
-- owner answers a session's open questions. agent_request gains session_id (no ON DELETE
-- action, as every session_id: a session goes only with its owner's account, and
-- start_session's prune of empty sessions skips one a request names), and the one-subject
-- check is recreated with it. No row is written: the column is added null.
--
-- The ALTERs take agent_request's ACCESS EXCLUSIVE lock until the boot's migration
-- transaction commits; the check scans the table once (household-sized); behind a long reader
-- they give up after 5 s and the boot fails and is retried (as 0051). Rollback: the previous
-- image (B2) ignores the column: a request naming a session reads as having no subject, and
-- its asks never set one. Its start_session prune does not know the new reference, so one
-- empty session a request names would fail the prune's foreign key (a 500, nothing written)
-- until a session holds a row again; only a session whose one outfit was deleted can be both.
-- The inverse is dropping the column and recreating the check without it.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
ALTER TABLE "agent_request" DROP CONSTRAINT "agent_request_one_subject_check";--> statement-breakpoint
ALTER TABLE "agent_request" ADD COLUMN "session_id" integer;--> statement-breakpoint
ALTER TABLE "agent_request" ADD CONSTRAINT "agent_request_session_id_foreign" FOREIGN KEY ("session_id") REFERENCES "public"."styling_session"("id") ON DELETE no action ON UPDATE cascade;--> statement-breakpoint
CREATE INDEX "agent_request_session_id_index" ON "agent_request" USING btree ("session_id");--> statement-breakpoint
ALTER TABLE "agent_request" ADD CONSTRAINT "agent_request_one_subject_check" CHECK (num_nonnulls("agent_request"."garment_id", "agent_request"."trip_id", "agent_request"."option_group_id", "agent_request"."session_id") <= 1);
