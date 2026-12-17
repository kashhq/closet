-- #1441: a garment's structured details, as columns instead of free text in notes: the
-- listed and regular price with their currency, the price paid with its own, when the
-- listing was read, the retailer, style code, the maker's colour name, size fit, rating
-- and review count. The expand step of an expand-and-contract: `price` stays, unread and
-- unwritten, and #1453 drops it once this has deployed (rolling back: docs/operations.md).
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
ALTER TABLE "garment" ADD COLUMN "listed_price" numeric(10, 2);--> statement-breakpoint
ALTER TABLE "garment" ADD COLUMN "regular_price" numeric(10, 2);--> statement-breakpoint
ALTER TABLE "garment" ADD COLUMN "currency" text;--> statement-breakpoint
ALTER TABLE "garment" ADD COLUMN "price_paid" numeric(10, 2);--> statement-breakpoint
ALTER TABLE "garment" ADD COLUMN "paid_currency" text;--> statement-breakpoint
ALTER TABLE "garment" ADD COLUMN "price_checked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "garment" ADD COLUMN "retailer" text;--> statement-breakpoint
ALTER TABLE "garment" ADD COLUMN "style_code" text;--> statement-breakpoint
ALTER TABLE "garment" ADD COLUMN "color_name" text;--> statement-breakpoint
ALTER TABLE "garment" ADD COLUMN "size_fit" text;--> statement-breakpoint
ALTER TABLE "garment" ADD COLUMN "rating" numeric(3, 2);--> statement-breakpoint
ALTER TABLE "garment" ADD COLUMN "review_count" integer;--> statement-breakpoint
ALTER TABLE "garment" ADD CONSTRAINT "garment_listed_price_check" CHECK ("garment"."listed_price" >= 0);--> statement-breakpoint
ALTER TABLE "garment" ADD CONSTRAINT "garment_regular_price_check" CHECK ("garment"."regular_price" >= 0);--> statement-breakpoint
ALTER TABLE "garment" ADD CONSTRAINT "garment_price_paid_check" CHECK ("garment"."price_paid" >= 0);--> statement-breakpoint
ALTER TABLE "garment" ADD CONSTRAINT "garment_currency_check" CHECK ("garment"."currency" ~ '^[A-Z]{3}$');--> statement-breakpoint
ALTER TABLE "garment" ADD CONSTRAINT "garment_paid_currency_check" CHECK ("garment"."paid_currency" ~ '^[A-Z]{3}$');--> statement-breakpoint
ALTER TABLE "garment" ADD CONSTRAINT "garment_price_currency_check" CHECK (("garment"."currency" is not null or num_nonnulls("garment"."listed_price", "garment"."regular_price") = 0) and ("garment"."paid_currency" is not null or "garment"."price_paid" is null));--> statement-breakpoint
ALTER TABLE "garment" ADD CONSTRAINT "garment_price_checked_at_check" CHECK ("garment"."price_checked_at" is null or "garment"."listed_price" is not null);--> statement-breakpoint
ALTER TABLE "garment" ADD CONSTRAINT "garment_size_fit_check" CHECK ("garment"."size_fit" in ('runs_small', 'true_to_size', 'runs_large'));--> statement-breakpoint
ALTER TABLE "garment" ADD CONSTRAINT "garment_rating_check" CHECK ("garment"."rating" between 0 and 5);--> statement-breakpoint
ALTER TABLE "garment" ADD CONSTRAINT "garment_review_count_check" CHECK ("garment"."review_count" >= 0);--> statement-breakpoint
-- `price` meant the listing on a wishlist row and what one copy cost on an owned one
-- ("Bought it" overwrote it with the price paid), every one in the household's dollars.
-- The updates are synced writes, refused by the sync triggers (0052) without the owner
-- lock's mark: ownerLockSelect's statement written out (0073's form), every owner with a
-- priced garment locked in one statement, in id order. Through the triggers each row gets
-- a new revision, so the changes feed resends it with its new prices.
-- Boot safety: the first ALTER holds garment's ACCESS EXCLUSIVE lock to the commit, so no
-- other session writes a garment between the lock select and the updates; even so, each
-- update touches only the owners the select marked (the triggers' own test, 0052), so no
-- row it did not lock can be refused. The CHECKs pass for an old image still serving after
-- the commit: it writes only `price`, and every new column it leaves null satisfies them.
SELECT "owner_row"."id",
  set_config(
    'closet.locked_owners',
    coalesce(current_setting('closet.locked_owners', true), '') || ',' || "owner_row"."id" || ',',
    true
  ) AS "marked"
FROM (
  SELECT "id" FROM "user"
  WHERE "id" IN (SELECT "owner_id" FROM "garment" WHERE "price" IS NOT NULL)
  ORDER BY "id"
  FOR NO KEY UPDATE OF "user"
) AS "owner_row";--> statement-breakpoint
UPDATE "garment" SET "listed_price" = "price", "currency" = 'USD'
WHERE "price" IS NOT NULL AND "status" = 'wishlist'
  AND position(',' || "owner_id" || ',' IN coalesce(current_setting('closet.locked_owners', true), '')) > 0;--> statement-breakpoint
UPDATE "garment" SET "price_paid" = "price", "paid_currency" = 'USD'
WHERE "price" IS NOT NULL AND "status" <> 'wishlist'
  AND position(',' || "owner_id" || ',' IN coalesce(current_setting('closet.locked_owners', true), '')) > 0;
