-- Styling sessions (#1359, PR B1; docs/plans/2026-11-30-styling-sessions.md sections 2.5 and 3):
-- every need and round now names its session, so option_group.session_id and
-- agent_round.session_id become NOT NULL; and a session's Set aside writes the app's reason
-- `session_set_aside` on its needs and outfits, so option_group's and outfit's reason checks are
-- recreated with it (garment's is unchanged: a Set aside never writes a pick). outfit gains
-- set_aside_from, where the Set aside found a proposal (proposed, revise, loved), so its Undo
-- restores exactly that; set exactly while declined `session_set_aside`, which no row holds yet.
--
-- First, any row still without a session (only an image rolled back past 0079 writes one: A1
-- and A2 always set it) is filed into its owner's open "Earlier suggestions" session, one made
-- when the owner has none (open while a filed row waits, as 0079's), with a proposal of the
-- same kind; outfit's under the owner lock mark, as 0079's (its triggers stamp each, so the
-- owner's revision moves once). Production has none: the steps then write nothing.
--
-- The ALTERs take agent_round's, option_group's and outfit's ACCESS EXCLUSIVE locks until the
-- boot's migration transaction commits; SET NOT NULL and the checks scan each table once
-- (household-sized); behind a long reader they give up after 5 s and the boot fails and is
-- retried (as 0051). Rollback: the previous image (A2) writes every session id, so NOT NULL
-- holds there; it reads a `session_set_aside` row as set aside with a reason it does not
-- know, and only its Undo of such a need (refused here) would reopen it. It knows nothing of
-- set_aside_from, so its reaction write on an outfit set aside with its session (its Undo, a
-- save of its garments) clears dismissed_reason, leaves the column set and fails
-- outfit_set_aside_from_check: a 500 that stores nothing wrong. Accepted, as with 0078: no
-- back-compat before a client ships. The inverse is dropping NOT NULL, the set_aside_from check
-- and column, and recreating the two checks without the reason, once no row holds it.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
-- The agent rows with no session, as (owner, token, when, whether it waits on the owner): a
-- need, a proposal, a round.
CREATE TEMPORARY TABLE "unfiled_session_rows" ON COMMIT DROP AS
SELECT "owner_id", "suggested_by_token_id" AS "token_id", "created_at" AS "at", "status" = 'open' AS "waits"
FROM "option_group"
WHERE "session_id" IS NULL
UNION ALL
SELECT f."owner_id", f."proposed_by_token_id", f."proposed_at",
  f."reaction" <> 'declined'
  -- Loved while complete is the owner's own outfit, not waiting (agentOutfitWaiting).
  AND NOT (
    f."reaction" = 'loved' AND NOT EXISTS (
      SELECT 1 FROM "outfit_slot" s
      JOIN "garment" g ON g."id" = s."garment_id"
      WHERE s."outfit_id" = f."id" AND g."status" = 'wishlist'
    )
  )
FROM "outfit" f
WHERE f."proposed_at" IS NOT NULL AND f."session_id" IS NULL
UNION ALL
SELECT "owner_id", "token_id", "finished_at", false
FROM "agent_round"
WHERE "session_id" IS NULL;--> statement-breakpoint
-- An Earlier session for each such owner without an open one (the open-title index allows one).
INSERT INTO "styling_session" ("owner_id", "token_id", "title", "state", "decided_at", "created_at")
SELECT
  o."owner_id",
  (
    SELECT r."token_id"
    FROM "unfiled_session_rows" r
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
  SELECT "owner_id", min("at") AS "oldest", bool_or("waits") AS "waits"
  FROM "unfiled_session_rows"
  GROUP BY "owner_id"
) o
WHERE NOT EXISTS (
  SELECT 1 FROM "styling_session" s
  WHERE s."owner_id" = o."owner_id" AND s."state" = 'open' AND lower(s."title") = 'earlier suggestions'
)
ORDER BY o."owner_id";--> statement-breakpoint
-- Each such owner's Earlier session: the open one, else the one just made (the newest).
CREATE TEMPORARY TABLE "earlier_session" ON COMMIT DROP AS
SELECT DISTINCT ON (s."owner_id") s."owner_id", s."id"
FROM "styling_session" s
WHERE s."owner_id" IN (SELECT "owner_id" FROM "unfiled_session_rows")
  AND lower(s."title") = 'earlier suggestions'
ORDER BY s."owner_id", s."state" = 'open' DESC, s."id" DESC;--> statement-breakpoint
UPDATE "option_group" g
SET "session_id" = e."id"
FROM "earlier_session" e
WHERE e."owner_id" = g."owner_id" AND g."session_id" IS NULL;--> statement-breakpoint
UPDATE "agent_round" r
SET "session_id" = e."id"
FROM "earlier_session" e
WHERE e."owner_id" = r."owner_id" AND r."session_id" IS NULL;--> statement-breakpoint
-- outfit is synced: ownerLockSelect's statement written out, as 0079's, for the owners with a
-- proposal to file (none: no row is locked or marked).
SELECT "owner_row"."id",
  set_config(
    'closet.locked_owners',
    coalesce(current_setting('closet.locked_owners', true), '') || ',' || "owner_row"."id" || ',',
    true
  ) AS "marked"
FROM (
  SELECT "id" FROM "user"
  WHERE "id" IN (SELECT "owner_id" FROM "outfit" WHERE "proposed_at" IS NOT NULL AND "session_id" IS NULL)
  ORDER BY "id"
  FOR NO KEY UPDATE OF "user"
) AS "owner_row";--> statement-breakpoint
UPDATE "outfit" f
SET "session_id" = e."id"
FROM "earlier_session" e
WHERE e."owner_id" = f."owner_id" AND f."proposed_at" IS NOT NULL AND f."session_id" IS NULL;--> statement-breakpoint
-- Every row was filed above; one left is corruption to surface, not to skip.
DO $$
DECLARE
  unfiled integer;
BEGIN
  SELECT
    (SELECT count(*) FROM "option_group" WHERE "session_id" IS NULL)
    + (SELECT count(*) FROM "agent_round" WHERE "session_id" IS NULL)
    + (SELECT count(*) FROM "outfit" WHERE "proposed_at" IS NOT NULL AND "session_id" IS NULL)
  INTO unfiled;
  IF unfiled > 0 THEN
    RAISE EXCEPTION 'styling_session: % agent row(s) were left without a session. Find the need, round or proposal with a null session_id, then boot again.', unfiled;
  END IF;
END $$;--> statement-breakpoint
ALTER TABLE "option_group" DROP CONSTRAINT "option_group_dismissed_reason_check";--> statement-breakpoint
ALTER TABLE "outfit" DROP CONSTRAINT "outfit_dismissed_reason_check";--> statement-breakpoint
ALTER TABLE "agent_round" ALTER COLUMN "session_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "option_group" ALTER COLUMN "session_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "option_group" ADD CONSTRAINT "option_group_dismissed_reason_check" CHECK ("option_group"."dismissed_reason" is null or ("option_group"."status" = 'dismissed' and "option_group"."dismissed_reason" in ('too_pricey', 'colour', 'style', 'already_have', 'fit_size', 'not_now', 'chose_another', 'returned', 'withdrawn', 'session_set_aside')));--> statement-breakpoint
ALTER TABLE "outfit" ADD CONSTRAINT "outfit_dismissed_reason_check" CHECK ("outfit"."dismissed_reason" is null or ("outfit"."reaction" = 'declined' and "outfit"."dismissed_reason" in ('too_pricey', 'colour', 'style', 'already_have', 'not_now', 'session_set_aside')));--> statement-breakpoint
ALTER TABLE "outfit" ADD COLUMN "set_aside_from" text;--> statement-breakpoint
ALTER TABLE "outfit" ADD CONSTRAINT "outfit_set_aside_from_check" CHECK (("outfit"."set_aside_from" is not null) = ("outfit"."dismissed_reason" is not distinct from 'session_set_aside') and ("outfit"."set_aside_from" is null or "outfit"."set_aside_from" in ('proposed', 'revise', 'loved')));
