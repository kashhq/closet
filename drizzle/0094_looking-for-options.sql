-- #1535: a need may be for a piece the owner is looking for (option_group.looking_for_garment_id,
-- one open need a piece), and that piece is dismissed 'found' once something is bought for it.
-- The column is nullable with no default, so no table rewrite; both tables are household-sized, so
-- the check's scan and the plain index builds are instant. ALTER TABLE's ACCESS EXCLUSIVE lock is
-- given up after 5 s rather than queueing requests behind it (as 0051).
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
ALTER TABLE "garment" DROP CONSTRAINT "garment_dismissed_reason_check";--> statement-breakpoint
ALTER TABLE "option_group" ADD COLUMN "looking_for_garment_id" integer;--> statement-breakpoint
ALTER TABLE "option_group" ADD CONSTRAINT "option_group_looking_for_garment_id_foreign" FOREIGN KEY ("looking_for_garment_id") REFERENCES "public"."garment"("id") ON DELETE set null ON UPDATE cascade;--> statement-breakpoint
CREATE INDEX "option_group_looking_for_garment_id_index" ON "option_group" USING btree ("looking_for_garment_id");--> statement-breakpoint
CREATE UNIQUE INDEX "option_group_looking_for_garment_id_open_unique" ON "option_group" USING btree ("looking_for_garment_id") WHERE "option_group"."status" = 'open';--> statement-breakpoint
ALTER TABLE "garment" ADD CONSTRAINT "garment_dismissed_reason_check" CHECK ("garment"."dismissed_reason" in ('too_pricey', 'colour', 'style', 'already_have', 'fit_size', 'not_now', 'chose_another', 'returned', 'withdrawn', 'found'));