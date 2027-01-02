-- user_device gains gone_at: when the push service said the endpoint is gone while the device had a
-- reminder or the agent's rounds on. The row is then kept (90 days) for the subscription that
-- replaces it, where it was deleted before. No row is written: the column is added null.
--
-- The ALTER takes user_device's ACCESS EXCLUSIVE lock until the boot's migration transaction
-- commits; behind a long reader it gives up after 5 s and the boot fails and is retried (as 0051).
-- Rollback: the previous image ignores the column: it sends to a gone device once more, is told 410
-- and deletes it. The inverse is deleting the rows with gone_at set, then dropping the column.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
ALTER TABLE "user_device" ADD COLUMN "gone_at" timestamp with time zone;
