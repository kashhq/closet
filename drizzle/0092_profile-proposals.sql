-- #1492: profile proposals. A new table for a proposal's profile and brand-size lines, and the
-- action check widened to `profile`. ALTER TABLE takes housekeeping_proposal's ACCESS EXCLUSIVE
-- lock (household-sized), given up after 5 s rather than queueing requests behind it (as 0051).
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
CREATE TABLE "housekeeping_proposal_line" (
	"proposal_id" integer NOT NULL,
	"action" text NOT NULL,
	"position" smallint NOT NULL,
	"field" text NOT NULL,
	"subject" text,
	"op" text,
	"value" text,
	"ceiling" numeric(10, 2),
	"brand" text,
	"size" text,
	"note" text,
	"decision" text,
	CONSTRAINT "housekeeping_proposal_line_pkey" PRIMARY KEY("proposal_id","position"),
	CONSTRAINT "housekeeping_proposal_line_action_check" CHECK ("housekeeping_proposal_line"."action" = 'profile'),
	CONSTRAINT "housekeeping_proposal_line_position_check" CHECK ("housekeeping_proposal_line"."position" >= 0 and "housekeeping_proposal_line"."position" < 12),
	CONSTRAINT "housekeeping_proposal_line_field_check" CHECK ("housekeeping_proposal_line"."field" in ('styles', 'palette', 'avoidedMaterials', 'budget', 'warmthTendency', 'notes', 'categoryBudget', 'brandSize')),
	CONSTRAINT "housekeeping_proposal_line_set_check" CHECK (("housekeeping_proposal_line"."field" in ('styles', 'palette', 'avoidedMaterials')) = ("housekeeping_proposal_line"."op" is not null) and ("housekeeping_proposal_line"."op" is null or "housekeeping_proposal_line"."op" in ('add', 'remove')) and ("housekeeping_proposal_line"."field" <> 'styles' or "housekeeping_proposal_line"."subject" in ('elevated-basics', 'smart-casual', 'minimal', 'classic', 'workwear', 'outdoor-technical', 'streetwear', 'athleisure')) and ("housekeeping_proposal_line"."field" <> 'palette' or "housekeeping_proposal_line"."subject" in ('red', 'pink', 'orange', 'yellow', 'green', 'blue', 'purple', 'black', 'white', 'grey', 'beige', 'brown', 'gold', 'silver', 'pattern', 'other')) and ("housekeeping_proposal_line"."field" <> 'avoidedMaterials' or "housekeeping_proposal_line"."subject" in ('cotton', 'linen', 'wool', 'merino', 'cashmere', 'silk', 'denim', 'leather', 'suede', 'polyester', 'nylon', 'fleece', 'down', 'knit', 'synthetic'))),
	CONSTRAINT "housekeeping_proposal_line_value_check" CHECK (("housekeeping_proposal_line"."field" in ('budget', 'warmthTendency', 'notes')) = ("housekeeping_proposal_line"."subject" is null) and ("housekeeping_proposal_line"."value" is null or "housekeeping_proposal_line"."field" in ('budget', 'warmthTendency', 'notes')) and ("housekeeping_proposal_line"."field" <> 'budget' or "housekeeping_proposal_line"."value" in ('budget', 'mid', 'premium', 'luxury')) and ("housekeeping_proposal_line"."field" <> 'warmthTendency' or "housekeeping_proposal_line"."value" in ('runs-hot', 'runs-cold')) and ("housekeeping_proposal_line"."field" <> 'notes' or (length(trim("housekeeping_proposal_line"."value")) > 0 and char_length("housekeeping_proposal_line"."value") <= 2000))),
	CONSTRAINT "housekeeping_proposal_line_ceiling_check" CHECK (("housekeeping_proposal_line"."ceiling" is null or "housekeeping_proposal_line"."field" = 'categoryBudget') and ("housekeeping_proposal_line"."field" <> 'categoryBudget' or "housekeeping_proposal_line"."subject" in ('accessories', 'bags', 'outerwear', 'dresses', 'tops', 'bottoms', 'footwear')) and "housekeeping_proposal_line"."ceiling" > 0),
	CONSTRAINT "housekeeping_proposal_line_brand_check" CHECK (("housekeeping_proposal_line"."field" = 'brandSize') = ("housekeeping_proposal_line"."brand" is not null) and ("housekeeping_proposal_line"."field" = 'brandSize' or num_nonnulls("housekeeping_proposal_line"."size", "housekeeping_proposal_line"."note") = 0) and ("housekeeping_proposal_line"."brand" is null or (length(trim("housekeeping_proposal_line"."brand")) > 0 and num_nonnulls("housekeeping_proposal_line"."size", "housekeeping_proposal_line"."note") > 0)) and char_length("housekeeping_proposal_line"."brand") <= 100 and char_length("housekeeping_proposal_line"."size") <= 40 and char_length("housekeeping_proposal_line"."note") <= 200),
	CONSTRAINT "housekeeping_proposal_line_decision_check" CHECK ("housekeeping_proposal_line"."decision" is null or "housekeeping_proposal_line"."decision" in ('done', 'unticked', 'already_set'))
);
--> statement-breakpoint
ALTER TABLE "housekeeping_proposal" DROP CONSTRAINT "housekeeping_proposal_action_check";--> statement-breakpoint
ALTER TABLE "housekeeping_proposal_line" ADD CONSTRAINT "housekeeping_proposal_line_proposal_foreign" FOREIGN KEY ("proposal_id","action") REFERENCES "public"."housekeeping_proposal"("id","action") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
CREATE UNIQUE INDEX "housekeeping_proposal_line_proposal_id_field_subject_unique" ON "housekeeping_proposal_line" USING btree ("proposal_id","field",coalesce("subject", ''));--> statement-breakpoint
ALTER TABLE "housekeeping_proposal" ADD CONSTRAINT "housekeeping_proposal_action_check" CHECK ("housekeeping_proposal"."action" in ('archive', 'merge', 'bought', 'profile'));