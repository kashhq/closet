-- Styling sessions (#1359, PR A1; docs/plans/2026-11-30-styling-sessions.md section 3): the
-- styling_session table, and session_id on option_group, outfit (a proposal's only) and
-- agent_round, with agent_round.questions. Then one "Earlier suggestions" session per owner
-- with any need, proposal or round, every such row filed into it.
--
-- The new columns are nullable on purpose: an image rolled back past this one inserts needs
-- and rounds without a session, and NOT NULL here would fail every create_option_group,
-- finish_round and the minute's quiet close there. The plan's PR B1 files any null row into
-- Earlier and sets NOT NULL. The ALTERs take agent_round's, option_group's and outfit's
-- ACCESS EXCLUSIVE locks until the boot's migration transaction commits; behind a long reader
-- they give up after 5 s and the boot fails and is retried (as 0051). Rollback: the previous
-- image boots on it (additive) and ignores the columns; the inverse is dropping the three
-- foreign keys, the four columns and the table.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
CREATE TABLE "styling_session" (
	"id" serial PRIMARY KEY NOT NULL,
	"owner_id" integer NOT NULL,
	"token_id" integer,
	"title" text NOT NULL,
	"brief" text,
	"request_id" integer,
	"state" text DEFAULT 'open' NOT NULL,
	"decided_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "styling_session_state_check" CHECK ("styling_session"."state" in ('open', 'set_aside', 'done')),
	CONSTRAINT "styling_session_title_check" CHECK (length(trim("styling_session"."title")) > 0 and char_length("styling_session"."title") <= 80),
	CONSTRAINT "styling_session_brief_check" CHECK ("styling_session"."brief" is null or (length(trim("styling_session"."brief")) > 0 and char_length("styling_session"."brief") <= 1000)),
	CONSTRAINT "styling_session_decided_at_check" CHECK (("styling_session"."state" = 'open') = ("styling_session"."decided_at" is null))
);
--> statement-breakpoint
ALTER TABLE "agent_round" ADD COLUMN "session_id" integer;--> statement-breakpoint
ALTER TABLE "agent_round" ADD COLUMN "questions" text[];--> statement-breakpoint
ALTER TABLE "option_group" ADD COLUMN "session_id" integer;--> statement-breakpoint
ALTER TABLE "outfit" ADD COLUMN "session_id" integer;--> statement-breakpoint
ALTER TABLE "styling_session" ADD CONSTRAINT "styling_session_owner_id_foreign" FOREIGN KEY ("owner_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE "styling_session" ADD CONSTRAINT "styling_session_token_id_foreign" FOREIGN KEY ("token_id") REFERENCES "public"."personal_access_token"("id") ON DELETE set null ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE "styling_session" ADD CONSTRAINT "styling_session_request_id_foreign" FOREIGN KEY ("request_id") REFERENCES "public"."agent_request"("id") ON DELETE set null ON UPDATE cascade;--> statement-breakpoint
CREATE INDEX "styling_session_owner_id_state_index" ON "styling_session" USING btree ("owner_id","state");--> statement-breakpoint
CREATE UNIQUE INDEX "styling_session_owner_id_lower_title_unique" ON "styling_session" USING btree ("owner_id",lower("title")) WHERE "styling_session"."state" = 'open';--> statement-breakpoint
CREATE INDEX "styling_session_token_id_index" ON "styling_session" USING btree ("token_id");--> statement-breakpoint
CREATE INDEX "styling_session_request_id_index" ON "styling_session" USING btree ("request_id");--> statement-breakpoint
ALTER TABLE "agent_round" ADD CONSTRAINT "agent_round_session_id_foreign" FOREIGN KEY ("session_id") REFERENCES "public"."styling_session"("id") ON DELETE no action ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE "option_group" ADD CONSTRAINT "option_group_session_id_foreign" FOREIGN KEY ("session_id") REFERENCES "public"."styling_session"("id") ON DELETE no action ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE "outfit" ADD CONSTRAINT "outfit_session_id_foreign" FOREIGN KEY ("session_id") REFERENCES "public"."styling_session"("id") ON DELETE no action ON UPDATE cascade;--> statement-breakpoint
CREATE INDEX "agent_round_session_id_finished_at_index" ON "agent_round" USING btree ("session_id","finished_at");--> statement-breakpoint
CREATE INDEX "option_group_session_id_status_index" ON "option_group" USING btree ("session_id","status");--> statement-breakpoint
CREATE INDEX "outfit_session_id_index" ON "outfit" USING btree ("session_id");--> statement-breakpoint
ALTER TABLE "agent_round" ADD CONSTRAINT "agent_round_questions_check" CHECK ("agent_round"."questions" is null or (array_lower("agent_round"."questions", 1) = 1 and cardinality("agent_round"."questions") between 1 and 3 and array_position("agent_round"."questions", null) is null and ("agent_round"."questions"[1] is null or (length(trim("agent_round"."questions"[1])) > 0 and char_length("agent_round"."questions"[1]) <= 200)) and ("agent_round"."questions"[2] is null or (length(trim("agent_round"."questions"[2])) > 0 and char_length("agent_round"."questions"[2]) <= 200)) and ("agent_round"."questions"[3] is null or (length(trim("agent_round"."questions"[3])) > 0 and char_length("agent_round"."questions"[3]) <= 200))));--> statement-breakpoint
ALTER TABLE "outfit" ADD CONSTRAINT "outfit_session_check" CHECK ("outfit"."session_id" is null or "outfit"."proposed_at" is not null);--> statement-breakpoint
-- The agent rows of every owner, as (owner, token, when): a need's creation, a proposal's
-- instant, a round's end. A pick is its need's (it carries no session of its own).
CREATE TEMPORARY TABLE "earlier_session_rows" ON COMMIT DROP AS
SELECT "owner_id", "suggested_by_token_id" AS "token_id", "created_at" AS "at"
FROM "option_group"
UNION ALL
SELECT "owner_id", "proposed_by_token_id", "proposed_at"
FROM "outfit"
WHERE "proposed_at" IS NOT NULL
UNION ALL
SELECT "owner_id", "token_id", "finished_at"
FROM "agent_round";--> statement-breakpoint
-- One Earlier session per owner: started by the newest row's token that still exists (each
-- of the three is a foreign key ON DELETE SET NULL, so a non-null one does; the join says it
-- anyway), created at the oldest row's time, open while anything of it waits on the owner
-- (an open need, with options or still looking; or a proposal the From the agent cards hold:
-- agentOutfitWaiting, written out), else done now. The title is stored data, the app being
-- English only (EARLIER_SESSION_TITLE, src/wardrobe/styling-sessions.ts).
INSERT INTO "styling_session" ("owner_id", "token_id", "title", "state", "decided_at", "created_at")
SELECT
  o."owner_id",
  (
    SELECT r."token_id"
    FROM "earlier_session_rows" r
    JOIN "personal_access_token" t ON t."id" = r."token_id"
    WHERE r."owner_id" = o."owner_id"
    ORDER BY r."at" DESC, r."token_id" DESC
    LIMIT 1
  ),
  'Earlier suggestions',
  CASE WHEN o."waits" THEN 'open' ELSE 'done' END,
  CASE WHEN o."waits" THEN NULL ELSE now() END,
  o."oldest"
FROM (
  SELECT
    r."owner_id",
    min(r."at") AS "oldest",
    EXISTS (
      SELECT 1 FROM "option_group" g
      WHERE g."owner_id" = r."owner_id" AND g."status" = 'open'
    ) OR EXISTS (
      SELECT 1 FROM "outfit" f
      WHERE f."owner_id" = r."owner_id"
        AND f."proposed_at" IS NOT NULL
        AND f."reaction" <> 'declined'
        -- Loved while complete is the owner's own outfit, not waiting.
        AND NOT (
          f."reaction" = 'loved' AND NOT EXISTS (
            SELECT 1 FROM "outfit_slot" s
            JOIN "garment" g ON g."id" = s."garment_id"
            WHERE s."outfit_id" = f."id" AND g."status" = 'wishlist'
          )
        )
    ) AS "waits"
  FROM "earlier_session_rows" r
  GROUP BY r."owner_id"
) o
ORDER BY o."owner_id";--> statement-breakpoint
-- Each owner has exactly one session at this point, so the owner is the whole join.
UPDATE "option_group" g
SET "session_id" = s."id"
FROM "styling_session" s
WHERE s."owner_id" = g."owner_id";--> statement-breakpoint
UPDATE "agent_round" r
SET "session_id" = s."id"
FROM "styling_session" s
WHERE s."owner_id" = r."owner_id";--> statement-breakpoint
-- outfit is synced: the sync triggers (0052) refuse its update without the owner lock's
-- mark. ownerLockSelect's statement written out, as 0053's: the owners with proposals locked
-- in id order, each marked ",<id>," above the lock rows (the lock_timeout is the header's).
-- The triggers then stamp each outfit, so each owner's revision moves once and a device's
-- next sync resends its agent outfits with their session.
SELECT "owner_row"."id",
  set_config(
    'closet.locked_owners',
    coalesce(current_setting('closet.locked_owners', true), '') || ',' || "owner_row"."id" || ',',
    true
  ) AS "marked"
FROM (
  SELECT "id" FROM "user"
  WHERE "id" IN (SELECT "owner_id" FROM "outfit" WHERE "proposed_at" IS NOT NULL)
  ORDER BY "id"
  FOR NO KEY UPDATE OF "user"
) AS "owner_row";--> statement-breakpoint
UPDATE "outfit" f
SET "session_id" = s."id"
FROM "styling_session" s
WHERE s."owner_id" = f."owner_id" AND f."proposed_at" IS NOT NULL;--> statement-breakpoint
-- No app path leaves an agent row without its session or files one into another owner's,
-- so either is corruption to surface, not to skip: the batch rolls back and the boot fails
-- naming it. A pick follows its need, so a pick of one owner under another owner's need
-- would land in another owner's session too.
DO $$
DECLARE
  unfiled integer;
  crossed integer;
BEGIN
  SELECT
    (SELECT count(*) FROM "option_group" WHERE "session_id" IS NULL)
    + (SELECT count(*) FROM "agent_round" WHERE "session_id" IS NULL)
    + (SELECT count(*) FROM "outfit" WHERE "proposed_at" IS NOT NULL AND "session_id" IS NULL)
  INTO unfiled;
  IF unfiled > 0 THEN
    RAISE EXCEPTION 'styling_session: % agent row(s) were left without a session. Find the need, round or proposal with a null session_id, then boot again.', unfiled;
  END IF;
  SELECT
    (SELECT count(*) FROM "option_group" g JOIN "styling_session" s ON s."id" = g."session_id" WHERE s."owner_id" <> g."owner_id")
    + (SELECT count(*) FROM "agent_round" r JOIN "styling_session" s ON s."id" = r."session_id" WHERE s."owner_id" <> r."owner_id")
    + (SELECT count(*) FROM "outfit" f JOIN "styling_session" s ON s."id" = f."session_id" WHERE s."owner_id" <> f."owner_id")
    + (SELECT count(*) FROM "garment" p JOIN "option_group" g ON g."id" = p."suggestion_group_id" WHERE g."owner_id" <> p."owner_id")
  INTO crossed;
  IF crossed > 0 THEN
    RAISE EXCEPTION 'styling_session: % agent row(s) would be in another owner''s session (a pick under another owner''s need, or a row filed across owners). Fix those rows, then boot again.', crossed;
  END IF;
END $$;
