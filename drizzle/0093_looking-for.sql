-- #1535: "Looking for", a wishlist item not yet a product, and what the owner would pay for it.
-- Two nullable columns with no default, so no table rewrite; the checks scan garment, which is
-- household-sized. ALTER TABLE takes garment's ACCESS EXCLUSIVE lock, given up after 5 s rather
-- than queueing requests behind it (as 0051).
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
ALTER TABLE "garment" ADD COLUMN "looking_for_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "garment" ADD COLUMN "looking_for_budget" numeric(10, 2);--> statement-breakpoint
ALTER TABLE "garment" ADD CONSTRAINT "garment_looking_for_check" CHECK ("garment"."looking_for_at" is null or "garment"."suggested_at" is null);--> statement-breakpoint
ALTER TABLE "garment" ADD CONSTRAINT "garment_looking_for_budget_check" CHECK ("garment"."looking_for_budget" is null or ("garment"."looking_for_budget" >= 0 and "garment"."looking_for_at" is not null));