-- withdraw_session (#1383): a styling session the agent withdrew is `withdrawn`, and an agent
-- outfit it withdrew (its session withdrawn, or a piece of it withdrawn) is declined
-- `withdrawn`, remembering where it was in set_aside_from as a session's Set aside does, so
-- its Undo restores it exactly. The three checks are recreated with the new values; no row is
-- written, and every stored row passes the new checks (they only widen).
--
-- The ALTERs take outfit's and styling_session's ACCESS EXCLUSIVE locks until the boot's
-- migration transaction commits; each check scans its table once (household-sized); behind a
-- long reader they give up after 5 s and the boot fails and is retried (as 0051). Rollback:
-- the previous image reads a withdrawn session as past (state <> 'open') with no verdict
-- words of its own, and a withdrawn outfit as declined with an unknown reason; the inverse is
-- restoring those rows first (the sessions open, the outfits proposed) and recreating the old
-- checks.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
ALTER TABLE "outfit" DROP CONSTRAINT "outfit_dismissed_reason_check";--> statement-breakpoint
ALTER TABLE "outfit" DROP CONSTRAINT "outfit_set_aside_from_check";--> statement-breakpoint
ALTER TABLE "styling_session" DROP CONSTRAINT "styling_session_state_check";--> statement-breakpoint
ALTER TABLE "outfit" ADD CONSTRAINT "outfit_dismissed_reason_check" CHECK ("outfit"."dismissed_reason" is null or ("outfit"."reaction" = 'declined' and "outfit"."dismissed_reason" in ('too_pricey', 'colour', 'style', 'already_have', 'not_now', 'withdrawn', 'session_set_aside')));--> statement-breakpoint
ALTER TABLE "outfit" ADD CONSTRAINT "outfit_set_aside_from_check" CHECK (("outfit"."set_aside_from" is not null) = coalesce("outfit"."dismissed_reason" in ('withdrawn', 'session_set_aside'), false) and ("outfit"."set_aside_from" is null or "outfit"."set_aside_from" in ('proposed', 'revise', 'loved')));--> statement-breakpoint
ALTER TABLE "styling_session" ADD CONSTRAINT "styling_session_state_check" CHECK ("styling_session"."state" in ('open', 'set_aside', 'done', 'withdrawn'));