-- #1454: who made a capsule. set_capsule_membership's capsuleName creates one, stamped with
-- the owner's agent token (null: the person). ON DELETE SET NULL needs no owner-lock mark:
-- tokens are revoked (revoked_at), never deleted, so it runs only in an account's deletion,
-- whose cascade the sync triggers let pass.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
ALTER TABLE "capsule" ADD COLUMN "added_by_token_id" integer;--> statement-breakpoint
ALTER TABLE "capsule" ADD CONSTRAINT "capsule_added_by_token_id_foreign" FOREIGN KEY ("added_by_token_id") REFERENCES "public"."personal_access_token"("id") ON DELETE set null ON UPDATE cascade;--> statement-breakpoint
CREATE INDEX "capsule_added_by_token_id_index" ON "capsule" USING btree ("added_by_token_id");
