-- The code's password stamp goes; the epoch (0091) replaces it. A code not yet exchanged (two
-- minutes' worth) is deleted rather than trusted without its stamp: its client retries.
-- Every ALTER TABLE below takes its table's ACCESS EXCLUSIVE lock until the boot's migration
-- transaction commits; behind a long writer it gives up after 5 s and the boot fails and is
-- retried (as 0051).
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
DELETE FROM "oauth_authorization_code" WHERE "used_at" IS NULL;
--> statement-breakpoint
ALTER TABLE "oauth_authorization_code" DROP COLUMN "password_fingerprint";