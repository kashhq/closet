-- An agent withdraws its own open suggestions (#1358): the app's dismissal reason `withdrawn`
-- on garment and option_group (both reason checks recreated with it), and on each the token
-- that withdrew, withdrawn_by_token_id (a foreign key to personal_access_token, ON DELETE SET
-- NULL, indexed), allowed only beside that reason.
--
-- Two nullable columns with no default: no rewrite, no backfill; the checks validate every row,
-- and no row holds the new reason yet. The ALTERs take garment's and option_group's ACCESS
-- EXCLUSIVE locks for a moment; behind a long reader they give up after 5 s and the boot fails
-- and is retried. Rollback: the previous image boots on it (additive); a withdrawn row reads
-- there as set aside, and its Undo there fails the withdrawn check (a refused write, nothing
-- stored wrong: docs/decisions.md 2026-11-29). Dropping the constraints and the columns is the
-- inverse, once no row holds `withdrawn`.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
ALTER TABLE "garment" DROP CONSTRAINT "garment_dismissed_reason_check";--> statement-breakpoint
ALTER TABLE "option_group" DROP CONSTRAINT "option_group_dismissed_reason_check";--> statement-breakpoint
ALTER TABLE "garment" ADD COLUMN "withdrawn_by_token_id" integer;--> statement-breakpoint
ALTER TABLE "option_group" ADD COLUMN "withdrawn_by_token_id" integer;--> statement-breakpoint
ALTER TABLE "garment" ADD CONSTRAINT "garment_withdrawn_by_token_id_foreign" FOREIGN KEY ("withdrawn_by_token_id") REFERENCES "public"."personal_access_token"("id") ON DELETE set null ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE "option_group" ADD CONSTRAINT "option_group_withdrawn_by_token_id_foreign" FOREIGN KEY ("withdrawn_by_token_id") REFERENCES "public"."personal_access_token"("id") ON DELETE set null ON UPDATE cascade;--> statement-breakpoint
CREATE INDEX "garment_withdrawn_by_token_id_index" ON "garment" USING btree ("withdrawn_by_token_id");--> statement-breakpoint
CREATE INDEX "option_group_withdrawn_by_token_id_index" ON "option_group" USING btree ("withdrawn_by_token_id");--> statement-breakpoint
ALTER TABLE "garment" ADD CONSTRAINT "garment_withdrawn_check" CHECK ("garment"."withdrawn_by_token_id" is null or "garment"."dismissed_reason" = 'withdrawn');--> statement-breakpoint
ALTER TABLE "garment" ADD CONSTRAINT "garment_dismissed_reason_check" CHECK ("garment"."dismissed_reason" in ('too_pricey', 'colour', 'style', 'already_have', 'fit_size', 'not_now', 'chose_another', 'returned', 'withdrawn'));--> statement-breakpoint
ALTER TABLE "option_group" ADD CONSTRAINT "option_group_withdrawn_check" CHECK ("option_group"."withdrawn_by_token_id" is null or "option_group"."dismissed_reason" = 'withdrawn');--> statement-breakpoint
ALTER TABLE "option_group" ADD CONSTRAINT "option_group_dismissed_reason_check" CHECK ("option_group"."dismissed_reason" is null or ("option_group"."status" = 'dismissed' and "option_group"."dismissed_reason" in ('too_pricey', 'colour', 'style', 'already_have', 'fit_size', 'not_now', 'chose_another', 'returned', 'withdrawn')));