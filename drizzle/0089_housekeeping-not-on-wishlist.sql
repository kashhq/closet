-- #1384 PR C2: a bought proposal's item bought meanwhile (no longer on the wishlist) gets its own
-- decision, not_on_wishlist, rather than not_in_closet. A swapped check on a small unsynced table;
-- every existing row passes.
-- Rollback: the older image has no word for not_on_wishlist on the proposal's page; to undo,
-- update those rows to not_in_closet and restore 0088's check.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
ALTER TABLE "housekeeping_proposal_item" DROP CONSTRAINT "housekeeping_proposal_item_decision_check";--> statement-breakpoint
ALTER TABLE "housekeeping_proposal_item" ADD CONSTRAINT "housekeeping_proposal_item_decision_check" CHECK ("housekeeping_proposal_item"."decision" is null or "housekeeping_proposal_item"."decision" in ('done', 'unticked', 'not_in_closet', 'not_on_wishlist', 'refused_wishlist', 'refused_category', 'refused_notes'));
