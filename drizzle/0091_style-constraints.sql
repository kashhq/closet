-- #1385: the style profile's constraints, three nullable columns (null for none) and their checks.
-- ALTER TABLE takes style_profile's ACCESS EXCLUSIVE lock (one row per user, so the checks scan in
-- milliseconds), given up after 5 s rather than queueing requests behind it (as 0051).
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
ALTER TABLE "style_profile" ADD COLUMN "avoided_materials" text[];--> statement-breakpoint
ALTER TABLE "style_profile" ADD COLUMN "warmth_tendency" text;--> statement-breakpoint
ALTER TABLE "style_profile" ADD COLUMN "category_budgets" jsonb;--> statement-breakpoint
ALTER TABLE "style_profile" ADD CONSTRAINT "style_profile_avoided_materials_check" CHECK ("style_profile"."avoided_materials" <@ array['cotton', 'linen', 'wool', 'merino', 'cashmere', 'silk', 'denim', 'leather', 'suede', 'polyester', 'nylon', 'fleece', 'down', 'knit', 'synthetic']::text[] and cardinality("style_profile"."avoided_materials") > 0);--> statement-breakpoint
ALTER TABLE "style_profile" ADD CONSTRAINT "style_profile_warmth_tendency_check" CHECK ("style_profile"."warmth_tendency" in ('runs-hot', 'runs-cold'));--> statement-breakpoint
ALTER TABLE "style_profile" ADD CONSTRAINT "style_profile_category_budgets_check" CHECK (jsonb_typeof("style_profile"."category_budgets") = 'object' and "style_profile"."category_budgets" <> '{}'::jsonb and "style_profile"."category_budgets" - array['accessories', 'bags', 'outerwear', 'dresses', 'tops', 'bottoms', 'footwear']::text[] = '{}'::jsonb and not "style_profile"."category_budgets" @? '$.* ? (@.type() != "string" || !(@ like_regex "^[0-9]{1,8}[.][0-9]{2}$") || @ like_regex "^0+[.]00$")');