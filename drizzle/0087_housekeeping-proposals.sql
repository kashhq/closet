-- #1384 PR A: the agent's housekeeping proposals (archive now, merge with PR C), two new
-- tables, not synced (no triggers). The ALTERs add foreign keys onto user, personal_access_token
-- and garment, which take a SHARE ROW EXCLUSIVE lock on each until the boot's migration
-- transaction commits; behind a long writer they give up after 5 s and the boot is retried.
-- Rollback: the older image never reads them; drop both tables to undo.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
CREATE TABLE "housekeeping_proposal" (
	"id" serial PRIMARY KEY NOT NULL,
	"owner_id" integer NOT NULL,
	"token_id" integer,
	"action" text NOT NULL,
	"reason" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"dismiss_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"decided_at" timestamp with time zone,
	"outcome" jsonb,
	CONSTRAINT "housekeeping_proposal_id_action_unique" UNIQUE("id","action"),
	CONSTRAINT "housekeeping_proposal_action_check" CHECK ("housekeeping_proposal"."action" in ('archive', 'merge')),
	CONSTRAINT "housekeeping_proposal_status_check" CHECK ("housekeeping_proposal"."status" in ('pending', 'confirmed', 'dismissed')),
	CONSTRAINT "housekeeping_proposal_reason_check" CHECK (length(trim("housekeeping_proposal"."reason")) > 0 and char_length("housekeeping_proposal"."reason") <= 500),
	CONSTRAINT "housekeeping_proposal_dismiss_reason_check" CHECK ("housekeeping_proposal"."dismiss_reason" is null or ("housekeeping_proposal"."status" = 'dismissed' and length(trim("housekeeping_proposal"."dismiss_reason")) > 0 and char_length("housekeeping_proposal"."dismiss_reason") <= 500)),
	CONSTRAINT "housekeeping_proposal_state_check" CHECK (("housekeeping_proposal"."status" = 'pending') = ("housekeeping_proposal"."decided_at" is null) and ("housekeeping_proposal"."outcome" is null or "housekeeping_proposal"."status" = 'confirmed'))
);
--> statement-breakpoint
CREATE TABLE "housekeeping_proposal_item" (
	"proposal_id" integer NOT NULL,
	"action" text NOT NULL,
	"position" smallint NOT NULL,
	"garment_id" integer NOT NULL,
	"into_garment_id" integer,
	"decision" text,
	CONSTRAINT "housekeeping_proposal_item_pkey" PRIMARY KEY("proposal_id","position"),
	CONSTRAINT "housekeeping_proposal_item_proposal_id_garment_id_unique" UNIQUE("proposal_id","garment_id"),
	CONSTRAINT "housekeeping_proposal_item_into_check" CHECK (("housekeeping_proposal_item"."action" = 'merge') = ("housekeeping_proposal_item"."into_garment_id" is not null) and "housekeeping_proposal_item"."into_garment_id" is distinct from "housekeeping_proposal_item"."garment_id"),
	CONSTRAINT "housekeeping_proposal_item_decision_check" CHECK ("housekeeping_proposal_item"."decision" is null or "housekeeping_proposal_item"."decision" in ('done', 'unticked', 'not_in_closet'))
);
--> statement-breakpoint
ALTER TABLE "housekeeping_proposal" ADD CONSTRAINT "housekeeping_proposal_owner_id_foreign" FOREIGN KEY ("owner_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE "housekeeping_proposal" ADD CONSTRAINT "housekeeping_proposal_token_id_foreign" FOREIGN KEY ("token_id") REFERENCES "public"."personal_access_token"("id") ON DELETE set null ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE "housekeeping_proposal_item" ADD CONSTRAINT "housekeeping_proposal_item_proposal_foreign" FOREIGN KEY ("proposal_id","action") REFERENCES "public"."housekeeping_proposal"("id","action") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE "housekeeping_proposal_item" ADD CONSTRAINT "housekeeping_proposal_item_garment_id_foreign" FOREIGN KEY ("garment_id") REFERENCES "public"."garment"("id") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE "housekeeping_proposal_item" ADD CONSTRAINT "housekeeping_proposal_item_into_garment_id_foreign" FOREIGN KEY ("into_garment_id") REFERENCES "public"."garment"("id") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
CREATE INDEX "housekeeping_proposal_owner_id_status_created_at_index" ON "housekeeping_proposal" USING btree ("owner_id","status","created_at");--> statement-breakpoint
CREATE INDEX "housekeeping_proposal_token_id_index" ON "housekeeping_proposal" USING btree ("token_id");--> statement-breakpoint
CREATE INDEX "housekeeping_proposal_item_garment_id_index" ON "housekeeping_proposal_item" USING btree ("garment_id");--> statement-breakpoint
CREATE INDEX "housekeeping_proposal_item_into_garment_id_index" ON "housekeeping_proposal_item" USING btree ("into_garment_id");