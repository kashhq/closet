-- #1384 PR C1: merge proposals' decisions (the pairs the merge rule refused at the owner's review),
-- a merge's outcome written pair by pair while pending, and the `bought` action with its item
-- columns (price paid, currency, day, archive the replaced garment), so PR C2 needs no migration.
-- Nullable columns and swapped checks on two small unsynced tables; every existing row passes.
-- Rollback: the older image refuses merge proposals and never reads the new columns; to undo,
-- delete the merge proposals, drop the four columns and three new checks, restore 0087's three.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
ALTER TABLE "housekeeping_proposal" DROP CONSTRAINT "housekeeping_proposal_action_check";--> statement-breakpoint
ALTER TABLE "housekeeping_proposal" DROP CONSTRAINT "housekeeping_proposal_state_check";--> statement-breakpoint
ALTER TABLE "housekeeping_proposal_item" DROP CONSTRAINT "housekeeping_proposal_item_decision_check";--> statement-breakpoint
ALTER TABLE "housekeeping_proposal_item" ADD COLUMN "price_paid" numeric(10, 2);--> statement-breakpoint
ALTER TABLE "housekeeping_proposal_item" ADD COLUMN "paid_currency" text;--> statement-breakpoint
ALTER TABLE "housekeeping_proposal_item" ADD COLUMN "bought_on" date;--> statement-breakpoint
ALTER TABLE "housekeeping_proposal_item" ADD COLUMN "archive_replaced" boolean;--> statement-breakpoint
ALTER TABLE "housekeeping_proposal" ADD CONSTRAINT "housekeeping_proposal_action_check" CHECK ("housekeeping_proposal"."action" in ('archive', 'merge', 'bought'));--> statement-breakpoint
ALTER TABLE "housekeeping_proposal" ADD CONSTRAINT "housekeeping_proposal_state_check" CHECK (("housekeeping_proposal"."status" = 'pending') = ("housekeeping_proposal"."decided_at" is null) and ("housekeeping_proposal"."outcome" is null or "housekeeping_proposal"."status" = 'confirmed' or "housekeeping_proposal"."action" = 'merge'));--> statement-breakpoint
ALTER TABLE "housekeeping_proposal_item" ADD CONSTRAINT "housekeeping_proposal_item_bought_check" CHECK (("housekeeping_proposal_item"."action" = 'bought') = ("housekeeping_proposal_item"."archive_replaced" is not null) and ("housekeeping_proposal_item"."action" = 'bought' or num_nonnulls("housekeeping_proposal_item"."price_paid", "housekeeping_proposal_item"."paid_currency", "housekeeping_proposal_item"."bought_on") = 0) and ("housekeeping_proposal_item"."paid_currency" is not null or "housekeeping_proposal_item"."price_paid" is null));--> statement-breakpoint
ALTER TABLE "housekeeping_proposal_item" ADD CONSTRAINT "housekeeping_proposal_item_price_paid_check" CHECK ("housekeeping_proposal_item"."price_paid" >= 0);--> statement-breakpoint
ALTER TABLE "housekeeping_proposal_item" ADD CONSTRAINT "housekeeping_proposal_item_paid_currency_check" CHECK ("housekeeping_proposal_item"."paid_currency" ~ '^[A-Z]{3}$');--> statement-breakpoint
ALTER TABLE "housekeeping_proposal_item" ADD CONSTRAINT "housekeeping_proposal_item_decision_check" CHECK ("housekeeping_proposal_item"."decision" is null or "housekeeping_proposal_item"."decision" in ('done', 'unticked', 'not_in_closet', 'refused_wishlist', 'refused_category', 'refused_notes'));