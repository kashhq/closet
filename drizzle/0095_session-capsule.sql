SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TABLE "styling_session" ADD COLUMN "capsule_id" integer;--> statement-breakpoint
ALTER TABLE "styling_session" ADD CONSTRAINT "styling_session_capsule_id_foreign" FOREIGN KEY ("capsule_id") REFERENCES "public"."capsule"("id") ON DELETE set null ON UPDATE cascade;--> statement-breakpoint
CREATE INDEX "styling_session_capsule_id_index" ON "styling_session" USING btree ("capsule_id");
