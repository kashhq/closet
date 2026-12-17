-- #1453, the contract step of 0084 (#1441): drop garment.price, whose values 0084 copied into
-- listed_price (a wishlist row's) and price_paid (an owned row's). No image since 0084 reads
-- or writes it. The older image's Drizzle selects still name the column, but it never runs
-- against this schema: one container at a time (docs/operations.md), and rolling back past
-- this is the pre-migration dump. A DROP COLUMN writes no row, so no owner lock is needed.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
ALTER TABLE "garment" DROP CONSTRAINT "garment_price_check";--> statement-breakpoint
ALTER TABLE "garment" DROP COLUMN "price";
