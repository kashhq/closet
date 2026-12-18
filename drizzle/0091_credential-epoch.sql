-- The credential epoch (#1484): every account, token and code starts at 0, so every grant and
-- token in force stays in force (the backfill is the default).
-- Every ALTER TABLE below takes its table's ACCESS EXCLUSIVE lock until the boot's migration
-- transaction commits; behind a long writer it gives up after 5 s and the boot fails and is
-- retried (as 0051).
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
ALTER TABLE "oauth_authorization_code" ADD COLUMN "credential_epoch" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "personal_access_token" ADD COLUMN "credential_epoch" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "user" ADD COLUMN "credential_epoch" integer DEFAULT 0 NOT NULL;