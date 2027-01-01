# Deployment

What applies to any install: the env, permissions, health, recovery and publishing. The owner's production (the production host in the homelab, its hosts, paths, DNS, proxies and the public MCP host) is documented in the private homelab repo, `stacks/closet/README.md`, never here: this repo is public (2026-11-12, "Homelab topology lives in the homelab repo"; devkit's docs-check and devkit-check refuse it).

| Piece      | Value                                                                                                                                                       |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| URL        | `SITE_URL`, HTTPS: the PWA (service worker, push) needs a secure context. A plain-HTTP twin serves pages but no service worker                              |
| Image      | `ghcr.io/kashhq/closet:latest`, amd64, published by the owner's publisher (CI and publishing) once main is green and the image boots                        |
| Container  | port 3000, uid 1000 (Permissions), about 5 GB of memory (the model child's native memory is outside Node's heap)                                            |
| Database   | PostgreSQL 18, one database and role for closet (`DATABASE_*`, README Configuration)                                                                        |
| Photos     | `DATA_PATH`, a host mount writable by uid 1000; a network share works (production's is NFS)                                                                 |
| Model      | `MODELS_PATH`, local disk (BiRefNet 512, downloaded and checksum-verified at first boot)                                                                    |
| Public MCP | optional: a reverse proxy that forwards only `POST /mcp` and 404s everything else (README, Connect your Claude). The personal access token is the only gate |

The env, as production sets it (values never in this repo or printed; the file is mode 600):

```
SITE_URL=https://<host>
REGISTRATION=closed                # accounts are added with user:add (Adding a household member)
ACCESS_TOKEN_SECRET=<openssl rand -hex 32>        # required, 32+ chars
PUBLIC_VAPID_KEY=<npx web-push generate-vapid-keys>   # required when PWA_ENABLED=true
PRIVATE_VAPID_KEY=<same>
CLOSET_DB_HOST=<postgres host>
CLOSET_DB_PORT=<postgres port>
CLOSET_DB_PASSWORD=<the closet role's password>
CLOSET_DATA_DIR=<host directory for DATA_PATH>
CLOSET_MODELS_DIR=<host directory for MODELS_PATH>
CLOSET_WEB_NETWORK=<the reverse proxy's Docker network>
TRUSTED_PROXIES=<that network's subnet>   # the proxy is the edge, so X-Forwarded-For is the real client
ALLOWED_HOSTS=<the plain-HTTP twin>,<the MCP gate's public host>,closet:3000   # every Host but SITE_URL's: else a 421 (#702)
METRICS_ENABLED=true               # GET /metrics on the Docker network; src/metrics/AGENTS.md
SENTRY_DSN=http://<key>@<bugsink host>/<project id>   # unset or empty: error tracking off
ORDER_MAIL_JMAP_TOKEN=<Fastmail API token, Email read-only>   # order email import (#25); unset or empty: off
ORDER_MAIL_SENDERS=<the owner's addresses, comma-separated>
ORDER_MAIL_OWNER=<the owner's closet sign-in email>
# ORDER_MAIL_POLL_MINUTES defaults to 5
# APP_TIMEZONE defaults to America/New_York in the compose file
```

**Database connection.** `DATABASE_SSL` is `verify` (with `DATABASE_SSL_CA` for a private CA), `no-verify` (encrypted, any certificate accepted: a trusted network only) or `off` (README Configuration). Connect directly or through a session-mode pooler: a transaction-mode pooler (PgBouncer `pool_mode=transaction`) is unsupported, since the migrations' advisory lock, the cutout listener's LISTEN and the session timeouts all need a session.

**Error tracking.** `SENTRY_DSN` is the DSN of closet's project in a Bugsink (Sentry-compatible; Bugsink shows it on the project's page). The container must reach its host: the boot log says `Error tracking: on (<host>, release <sha7>, environment production)`, and a `Could not send an event to Bugsink` warning (logger `ErrorTracking`) means it cannot. Each event's `release` is the image's `APP_VERSION`, the bare 7-char sha: the publisher passes it as a build arg, the Dockerfile's final stage bakes it in as env and as the `org.opencontainers.image.version` label, and `src/build-info.ts` resolves it once at boot (`BuildInfo.release`), so `/health/ready` and every event report the same release, the one the image tag `sha-<7>` names with its prefix. A page's script error adds the static build that page loaded, the tag `page_asset_version` (`staticId` in the image's `public/build.json`; the boot log's `static cache key`). Its `environment` is `APP_ENV`: `production` by default, `gate` in the smoke test, `dev` for `npm run start:dev` and the tests. Compose never sets it. A local `npm run build` names its release from `git rev-parse HEAD` (`public/build.json`); without either (`start:dev`, the tests) it is `dev`. What is captured and how it is scrubbed: `src/metrics/AGENTS.md`, Error tracking.

**Order email import** (#25; `src/web/wardrobe/order-mail.md`). Off until the token is set. The owner's steps, once:

1. Create a Fastmail account used for nothing else (the order address). Closet only ever reads it.
2. In that account, Settings › Privacy & Security › Manage API tokens › New API token ([Fastmail's help](https://www.fastmail.help/hc/en-us/articles/5254602856719-API-tokens)). Give it **Email** access only, tick **Read-only access**, and leave every other scope (contacts, calendars, sending, masked email) unticked. Copy the token (`fmu1-…`): Fastmail shows it once.
3. Put the token and the owner's addresses in `closet.env` (above): `ORDER_MAIL_SENDERS` lists every address the owner forwards from, and `ORDER_MAIL_OWNER` is the email the owner signs in to closet with. That account must exist before the redeploy: the first boot with the token adopts it as the order mail's owner and stores its id (#976), and from then on the owner is that account, whatever happens to the address (an email change in the app moves nothing; a newcomer registering an old address gets nothing). When the address names no account the app still boots with only the order mail off, logging one `OrderMail` error and marking the optional `order_mail_owner` readiness check down ([Health](#health)). To move the owner to another account later, set `ORDER_MAIL_OWNER` to its email, run `docker exec closet npm run order-mail:bind-owner -- --confirm` and restart the container. The homelab compose file must pass the three variables through to the container. Redeploy.
4. Forward an order confirmation **by hand** to the order address (an auto-forward rule keeps the retailer as From and is ignored). Within `ORDER_MAIL_POLL_MINUTES` its products show under Wardrobe › ⋯ › From your orders.

The boot log says `Order mail: on (Fastmail, every 5 min, N trusted senders)`; each poll logs one line (logger `OrderMail`), and each ignored email says why (`untrusted (sender-not-allowed, from <domain>)`). A failing poll (a revoked token is `JMAP session refused (http-status 401)`) counts as `job_duration_seconds{name="order_mail",outcome="failure"}` and reaches Bugsink; the token never appears in logs or events. To turn it off, unset the token and redeploy; the review list's rows stay. To rotate, create a new token, swap it in, redeploy, then revoke the old one in Fastmail.

**Demo login.** `docker exec closet npm run seed -- --persona demo --share-with <owner email>` seeds Theo (a random password, printed once; registration stays disabled, the CLI inserts the user) and shares his wardrobe with the owner's account. `--reset` (with `--share-with` again) after the bible changes; `--persona demo --remove` takes it out, and `npm run maintenance:reconcile -- --dry-run` then reports nothing. The hourly autoupdate never reseeds. A forgotten password: `user:set-password -- demo@closet.invalid`.

**The order mail's stored owner (#976), once.** After the deploy that adds `order_mail_owner` (0071), an install whose order mail fetched emails but never made an item is refused adoption (one `OrderMail` error naming the command): run `docker exec closet npm run order-mail:bind-owner -- --confirm` with `ORDER_MAIL_OWNER` set to the owner's email, then `docker restart closet`.

**Trimmed thumbs (#373), once.** After the deploy that trims new cutouts' thumbs to the garment, on the host: `docker exec closet npm run maintenance:retrim-thumbs -- --dry-run` (counts the thumbs `due`), then without `--dry-run`. Each photo with a ready or edited cutout gets its trimmed thumb under a new variant key, so phones fetch it; the replaced files go with the swap. A second run reports them `current`. Exit 1 names failed photos in warn lines (logger `ThumbRetrim`); run it again. src/maintenance/reference.md, Commands.

**Adding a household member.** On the host: `docker exec -it closet npm run user:add -- partner@example.com` asks for their password twice without echoing it (or reads it from piped stdin), applies the registration rules and prints the new user's id. It works in every `REGISTRATION` mode and changes none, so nothing is redeployed and sign-up stays as it was. They sign in with that password and change it in Profile; with SSO, link their identity too (`docs/sso.md`, Operator commands). An address already in use exits 1 and changes nothing. The alternative, when they should choose their first password themselves: set `REGISTRATION=open` in `closet.env`, redeploy, let them create their account, then set `closed` and redeploy again. While open, anyone who reaches the site can register. With `first-user`, sign-up stays closed even if every account is later deleted, until the next restart (the gate remembers per process: `src/web/auth/registration.ts`). Until homelab's compose replaces `DISABLE_REGISTRATION` with `REGISTRATION`, set only one of the two: a disagreeing pair stops the boot, naming both.

**Locked out.** There is no email reset. On the host: `docker exec -it closet npm run user:set-password -- <email>` asks for the new password twice without echoing it (or reads it from piped stdin), applies the registration rules, and signs out every session of that account (its access tokens and push subscriptions revoked with them). An unknown email exits 1 and changes nothing, and so does a database the running build has not migrated yet (it never migrates).

**One container at a time.** `container_name: closet` makes `docker compose up -d` stop and remove the old container before the new one starts, so two builds never serve or write photos together (the new one migrates at boot). **Rolling back past #141** (the variant-key cutouts, `drizzle/0027`) is not free: the older build serves only unkeyed cutout names, and every cutout made or edited since was stored keyed with its unkeyed predecessor deleted, so those photos show their original until cut again; a mask edit the older build saves bumps the version without touching `variant_key`, so the newer build, back again, serves the key's older mask. After such a round trip, `docker exec closet npm run maintenance:repoint-cutout -- <photo> unkeyed` for each photo edited meanwhile (src/maintenance/reference.md, Commands), then re-cut or re-edit them.

**Rotating the secret.** Set a new `ACCESS_TOKEN_SECRET` (`openssl rand -hex 32`) in `closet.env`, redeploy, then `docker exec closet npm run push:revoke-all`: the rotation signed everyone out, and a device left closed would otherwise keep receiving its account's reminders until it next opened the app (the login page drops its browser subscription then). After the restart, not before: a session still open re-sends its subscription on its next page. Everyone signs in again and re-enables notifications and reminders on the profile. Personal access tokens are unaffected (Request security, Session revocation).

**Rolling back past 0057 (#678).** 0057 keys the weather caches by zone, and an image from before it upserts on `(latitude, longitude)`, which no longer has a unique constraint: its forecasts would fail to save. Before starting the older image, on the database (the caches refill on the next asks), after rolling back every later migration the same way (Migrations and rollback, below):

```sql
BEGIN;
SET LOCAL lock_timeout = '5s';
TRUNCATE weather_forecast, weather_normals;
ALTER TABLE weather_forecast DROP CONSTRAINT weather_forecast_pkey, DROP COLUMN time_zone,
  ADD CONSTRAINT weather_forecast_pkey PRIMARY KEY (latitude, longitude);
ALTER TABLE weather_normals DROP CONSTRAINT weather_normals_pkey, DROP COLUMN time_zone,
  ADD CONSTRAINT weather_normals_pkey PRIMARY KEY (latitude, longitude);
ALTER TABLE trip DROP CONSTRAINT trip_time_zone_check, DROP COLUMN time_zone;
-- 0057's row (its journal when): without this the older image refuses to boot (#651).
DELETE FROM drizzle.__drizzle_migrations WHERE created_at = 1794628538738;
COMMIT;
```

Rolling forward again is a plain deploy: 0057 runs again on the next boot.

**No deploy overlap for 0057.** Until an old container stops, its forecast and normals upserts would fail against the new keys, but there is no such window: `container_name: closet` makes `docker compose up -d` stop and remove the old container before the new one starts and migrates (One container at a time, above). That is this repo's documented behaviour; the compose file itself is homelab's (`stacks/closet/README.md`) and is not readable from here, so a change there to start-before-stop would bring the window back: the old build's saves fail (logged, the caches refill) until it stops, nothing else is lost.

**Rolling back past 0072 (#960).** 0072 drops `file.shareable_id`, which nothing has read since #669 keyed the share preview by the shared item's own id. An older image still inserts a minted UUID into it and never selects it for anything but the row it just wrote (`newPhotoRow`), so a nullable column is enough: its inserts fill it, the rows made since 0072 hold null, and nothing queries by it. The old unique index is not needed (no query upserts or conflicts on it; the UUIDs never collide) and is not recreated. The dropped values are not restored; they were random and unused. After rolling back every later migration the same way (Migrations and rollback, below):

```sql
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE file ADD COLUMN shareable_id varchar(255);
-- 0072's row (its journal when): without this the older image refuses to boot (#651).
DELETE FROM drizzle.__drizzle_migrations WHERE created_at = 1795629611349;
COMMIT;
```

Rolling forward again is a plain deploy: 0072 runs again and drops the column.

**Rolling back past 0086 (#1453)** is the pre-migration dump. 0086 drops `garment.price`, the contract step of 0084 (#1441), which had copied it into `listed_price` (a wishlist row's) and `price_paid` (an owned row's), so an older image would find no column to read; there are no down steps for 0086 or 0084.

**Rolling back past 0094 (#1535)** needs no dump. The older image refuses to boot until 0094's row is gone, like any image behind its database; these steps put its schema back. What was found (`found`, a reason it does not know) is looked for again, no outfit is moved, and the needs' links to their pieces are lost. Run against the build before it (`15295497c`) on a scratch database holding such rows: it boots, serves the Wishlist, the needs, the pieces and their outfits, and buys an option, without the swap. After rolling back every later migration the same way (Migrations and rollback, below), with the container stopped:

```sql
BEGIN;
SET LOCAL lock_timeout = '5s';
-- The sync triggers refuse a garment write whose owner is not locked (0052).
SELECT set_config('closet.locked_owners', ',' || string_agg(id::text, ',') || ',', true)
FROM (SELECT id FROM "user" ORDER BY id FOR UPDATE) AS owners;
UPDATE garment SET dismissed_at = NULL, dismissed_reason = NULL, dismissed_note = NULL
  WHERE dismissed_reason = 'found';
ALTER TABLE garment DROP CONSTRAINT garment_dismissed_reason_check,
  ADD CONSTRAINT garment_dismissed_reason_check CHECK (dismissed_reason IN ('too_pricey', 'colour', 'style', 'already_have', 'fit_size', 'not_now', 'chose_another', 'returned', 'withdrawn'));
ALTER TABLE option_group DROP COLUMN looking_for_garment_id;
-- 0094's row (its journal when): without this the older image refuses to boot (#651).
DELETE FROM drizzle.__drizzle_migrations WHERE created_at = 1798440551842;
COMMIT;
```

Rolling forward again is a plain deploy: 0094 runs again, with no need linked to a piece.

Deploy now, data fixes and production's paths: homelab `stacks/closet/README.md`.

## SSO

Sign-in through an OIDC identity provider: turning it on, the client to register, linking each
account, break-glass and troubleshooting are [docs/sso.md](sso.md). Every session ends 30 days
after it began (SSO or password); one opened through SSO signs in again through the provider,
usually without a prompt. **Break-glass** when the provider is down or lost, on the host:
`docker exec closet npm run --silent user:break-glass -- <email>`.

## Migrations and rollback

The boot migrates (Changing the schema in `AGENTS.md`), and drizzle records each migration in `drizzle.__drizzle_migrations` by its journal `when` (`created_at`). Since #651 the boot, the CLIs and readiness compare that history with the image's own `drizzle/` journal (`schemaState`, `src/db/migrate.ts`):

- **Behind** (the image has newer migrations): the server applies them at boot; the CLIs exit 1 (`The database is N migration(s) behind this build`) until it has.
- **Ahead** (the database's newest row is a migration the image does not have): the image is older than the database, typically a rollback to a previous `sha-` tag after a deploy that migrated. The boot refuses with the fatal line `The database's newest migration (journal when <ms>, generated <date>) is not in this build: the image is older than the database...`, before writing anything; the container restarts in a loop until fixed. The CLIs exit 1 with the same line, and a running server whose database a newer build migrated reads `migrations` down (`schema: "ahead"`). The `when` names the migration: find it in the newer build's `drizzle/meta/_journal.json`.

**Rolling back to an older image** is therefore one of two things. Either restore the pre-migration dump (below), the simple and complete one, losing what was written since; or, for each migration newer than the older image's newest, newest first, run its documented down steps (Rolling back past 0057 is one) and delete its row from `drizzle.__drizzle_migrations`. Once the newest row is one the older image knows, it is current to it and boots; the next deploy of the newer image applies the deleted ones again. Deleting a row without undoing its schema change is never a rollback: the older image then boots on a schema it does not know, which is what the refusal exists to prevent. A migration without written down steps is rolled back only by the dump.

**A deploy with pending migrations takes a dump first.** Whenever the incoming image has migrations the database has not applied (its `drizzle/meta/_journal.json` has a `when` newer than `select max(created_at) from drizzle.__drizzle_migrations`), the deploy runs `pg_dump -Fc closet_db` into a dated file before starting the new container, and keeps it until the next deploy with migrations replaces it. Several migrations are destructive (0041 drops `muse_look`, 0045 six plan tables) and the hourly autoupdater applies them with nobody present, so the dump is the rollback the night's cluster-wide dumpall is too coarse and too old for. Restore it with `pg_restore --clean --if-exists -d closet_db <file>` with the container stopped, then start the older image. The deploy script lives in homelab: this rule is tracked in homelab.

## Permissions

The image runs as `node`, **uid/gid 1000** (the Dockerfile's `USER`), never root. It writes exactly two directories, both host mounts in production, and a mount keeps the host's ownership, so both must be writable by uid 1000 on the host:

| In the container              | What writes it                                                                                                                       |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `/app/data` (`DATA_PATH`)     | photos, `.incoming/`, `.closet-storage`, `.closet-probe/` (the storage check's probe files), `.trash/` (reconciliation's quarantine) |
| `/app/models` (`MODELS_PATH`) | the model's download at first boot, `.closet-probe/`                                                                                 |

The opt-in `LOG_FILE` is not a third path the image owns: it must point into a mount you provide that uid 1000 can write (never under `DATA_PATH`). It never creates a directory; one that is missing or unwritable ends in a single `error` line on stdout and a file-less run, the console log unaffected.

A fix (`/health/ready`'s `storage`, the boot's fatal line) names a directory by its config key, `DATA_PATH` or `MODELS_PATH`, never by its path: the readiness body is public (#1090). The key's host directory is the mount whose destination is that variable's value in the container:

```bash
# On the host: the host directory mounted at a key's value in the container.
mount_of() { docker inspect closet --format '{{json .Mounts}}' | jq -r --arg d "$(docker exec closet printenv "$1")" '.[] | select(.Destination == $d) | .Source'; }
DATA_DIR=$(mount_of DATA_PATH)
MODELS_DIR=$(mount_of MODELS_PATH)
# As root: give uid 1000 both directories (a root-owned one is what the root image's download left).
# A network share that squashes every client user may refuse the chown and not need it.
sudo chown -R 1000:1000 "$DATA_DIR" "$MODELS_DIR"
# Prove both as uid 1000 with the image itself:
docker run --rm --user 1000:1000 -v "$DATA_DIR":/d -v "$MODELS_DIR":/m --entrypoint sh \
  ghcr.io/kashhq/closet:latest -c 'for d in /d /m; do touch $d/.probe && rm $d/.probe || exit 1; done; echo writable'
```

A container whose boot was refused is not running for `docker exec`: set `DATA_DIR` and `MODELS_DIR` from the compose file's `volumes:` instead (the sources mounted at `/app/data` and `/app/models`).

**The symptom** of a directory uid 1000 cannot write: a root-owned `/app/data` ends the boot (the container restarts in a loop) with the fatal line `DATA_PATH /app/data is not writable by this process (EACCES): chown -R 1000:1000 the host directory mounted at DATA_PATH; docs/operations.md#permissions`, before anything else is logged. A root-owned `/app/models` boots and serves pages, but `/health/ready` answers 503 with `storage` down and that chown, for `MODELS_PATH`, as its `fix`, the container goes unhealthy (marked only: production runs no autoheal, see Health) and stays up, and the model download fails (`Downloading BiRefNet 512x512 failed`, `EACCES`). A directory that stops being writable later (the NFS share remounted read-only) shows the same `storage` check within 5 s. `docker exec closet ...` runs as uid 1000 too (`npm` caches under `/home/node`).

## Backup and restore

Closet keeps no backup of its own. A backup is the operator's database dump plus the photo share (`DATA_PATH`, `.closet-storage` and `.trash` included), taken as a pair (see the README's upgrade notes). Profile's garment-list export (CSV/JSON) is a spreadsheet of garments only: no photo files, outfits, calendar, wears, washes, capsules, trips, sizes, style profile, selfies or saved looks, and it is no substitute. Where the household's dumps and share live is the deployment's business (homelab), not this doc's.

**A consistent pair** is the dump first, then the photos copied right after it: a photo written between the two is an orphan the next night quarantines, never a row without its file. `pg_dump -Fc <db>` is read-only and needs no downtime; copy the share with `rsync -a` (mtimes kept: reconciliation leaves anything younger than a day alone, by mtime, and a copy that resets them hides a day of orphans).

**Restoring closet alone** from a dump of the whole cluster (`pg_dumpall`): never replay the whole file, which overwrites every other app's roles and databases. Take closet's block out of it, from `\connect <db>` to the `\unrestrict` line after its `-- PostgreSQL database dump complete` (the dumpall's per-database `\restrict` keys pair up inside it), and replay that into an empty database owned by closet's role; the roles it grants to must exist first (`CREATE ROLE ... NOLOGIN` for the ones closet does not log in as). A `-Fc` dump restores with `pg_restore -d <db> --exit-on-error`, its roles likewise existing. Then:

1. Stop closet; restore the database into an empty one (above); `rsync -a` the photo copy into `DATA_PATH` if the share is lost too, `.closet-storage` included (Photo storage marker).
2. Start closet: it migrates an older dump forward at boot, and refuses a share whose marker is not this database's (Photo storage marker, Which database it belongs to).
3. `maintenance:after-restore` (below) and read its JSON: `missingOriginals` lists garments whose photo the copy lacks; `reconciliation.orphanedSetsQuarantined` (a dry run's count) the photos newer than the dump.
4. The next nightly quarantines those orphans, unless **the deletion guard** refuses: it counts the orphaned sets together with superseded variants and orphaned rows, and a run over 25 of them, or over a fifth of the stored sets, deletes and quarantines nothing (`refused` in the report, exit 3 by hand). At the household's pace that is a dump about a week older than its photos (the drill's dump eight days old left 22 of 189). Then run `maintenance:reconcile -- --dry-run`, and only once its counts are what the restore explains, `-- --force`: orphaned sets still go to `.trash`, but **superseded variants and orphaned rows are deleted outright** under `--force`, so check those two counts first (a cutout made after the dump, of a photo the dump has, is a superseded variant).

**The drill** (#655, `docs/reports/2026-12-23-restore-drill.md`): both cases above, run against scratch copies with the production image: a consistent pair (0 orphaned sets, 0 missing originals) and the oldest daily dump under newer photos (22 quarantined, nothing deleted, the content hashes before and after identical). The commands are there, each step in seconds at today's size (a 340 KB dump, 22 MB of photos).

## Photo storage marker

`DATA_PATH` carries a `.closet-storage` file (JSON: a random `installId` and `createdAt`), so the app never reads a bare mountpoint (the NFS share not mounted, or the wrong host directory) as "every photo is gone" (#650). The boot writes it only when it can prove the directory is the household's: the `file` table is empty (a first boot; with `APP_ENV=production`, only while the database is not yet paired with a share: below, #850), or the directory holds the photos of at least 90% of the table's rows (an existing share from before the marker, adopted at the first boot after the deploy, logged at warn as `adopted an unmarked directory holding the photos of N of M rows`). A few stray uploads left on a bare mountpoint never pass that. It is never served by `/file/**` and never counted by reconciliation. Copy it with the photos in any backup.

**The symptom** of an unmounted share, or a `DATA_PATH` pointing at the wrong directory, with photo rows in the database: the boot ends (the container restarts in a loop) with the fatal line `DATA_PATH has no .closet-storage marker: the photo share is not mounted, or DATA_PATH is the wrong directory (docs/operations.md#photo-storage-marker)`, and the marker is not written there (the warn line before it says how many rows' photos it found). A marker that cannot be read (a stale NFS handle, `EIO`, `EACCES`, or content that is not a marker) refuses the boot and turns `storage` down the same way, as `DATA_PATH storage unreadable: <code>`; a marker that is not one is never overwritten: check it, then delete it to let the boot adopt. The CLIs (`maintenance:reconcile`, `retrim-thumbs`, `seed`) exit 1 with the same line. A share unmounted, or another install's share mounted, under a running server turns `/health/ready`'s `storage` check down (pointing here) within 5 s, and the nightly reconciliation refuses and deletes nothing, pending photos included; so does a run that finds `file` rows and not one stored photo set, marker or not. `--force` overrides none of these.

**Recovery.** Mount the share (check `mount` and the host directory behind `CLOSET_DATA_DIR`) and restart the container; nothing is to be fixed in the app. After restoring a share from a backup that lacks the marker, put the backup's `.closet-storage` back if you have it; otherwise the first boot adopts the restored directory as long as it holds the photos of 90% of the rows. A restored directory holding the photos of fewer than 90% of the rows is refused on purpose: restore the photos, or, if the household really lost them, re-adopt by hand (below) or remove the rows (`file` and what references them) before the boot. To re-adopt by hand (only once you have checked the directory is the right one), as uid 1000: `docker run --rm --user 1000:1000 -v <data dir>:/d --entrypoint sh ghcr.io/kashhq/closet:latest -c 'printf "{\"installId\":\"%s\",\"createdAt\":\"%s\"}\n" $(cat /proc/sys/kernel/random/uuid) $(date -u +%FT%TZ) > /d/.closet-storage'`, then pair it (below) and restart. A running server compares the marker with the one it booted with, so restart after any change to it.

**Which database it belongs to** (#833). The database records the marker's install id in its one-row `install` table, written by the claim that writes or adopts the marker; a deploy of #833 over a marked share writes it at its first boot from the marker already there (`Photo storage <id> paired with this database`). From then on a marker whose install id is not the database's (another household's or a staging copy's share mounted, or the database restored from another install's dump) refuses the boot and the CLIs with `DATA_PATH holds the .closet-storage of another install than the one this database belongs to: ...` (the warn line before it names both install ids), and the nightly reconciliation refuses, `--force` or not, when the database was restored or repointed under a running server. Readiness's `storage` check does not read the row (it compares the marker with the id the boot claimed and paired, in memory), so a database out of reach is only the `database` check. **Enforced only with `APP_ENV=production`**: in `dev` and `gate` (worktrees sharing pgvault-dev, each with its own `DATA_PATH`) a mismatch is one warn line, `Using photo storage <id>: this database belongs to install <id> (not refused outside APP_ENV production)`, and the boot goes on; the marker rules above apply in every environment. A marker the boot writes on an adopted, unmarked share carries the database's install id, so a share restored without its marker and re-adopted at 90% pairs by itself. An unmarked `DATA_PATH` with no photo rows beside a paired database proves nothing (a bare mountpoint of a household that has no photos yet looks the same, #850): production refuses it with the `has no .closet-storage marker` line (the warn line before it, `Refusing an unmarked DATA_PATH with no photo rows`, names the install the database belongs to), and elsewhere it is marked as new storage with an id of its own, so mounting the real share over it later turns `storage` down instead of passing unseen. To start a paired database on new, empty storage on purpose: re-adopt by hand (Recovery, above), then re-pair (below).

**Re-pairing** after a deliberate restore onto new storage, a re-adoption by hand, or a database moved to another share on purpose: first check that `DATA_PATH` is the right share and that the database is the household's, then pair the database with the marker the share holds now. The container is in a restart loop, so run it as a one-off container with the service's environment and mounts: `docker compose run --rm --no-deps closet npm run maintenance:reconcile -- --repair-storage-identity --confirm` (from the stack's directory), then restart. Without `--confirm` it only says what it would do and exits 2; it prints `{"paired": "<install id>"}` and exits 0, or refuses with exit 3 when `DATA_PATH` has no marker or an unreadable one (it never writes a marker, so an unmounted share is never paired). The warn line `Storage identity repaired: the database now belongs to photo storage <new> (was <old>)` is the record.

**Orphaned markers** (#1049). Two `DATA_PATH`s claiming one fresh database at once (the real share and a bare mountpoint, say) race to pair it; the loser moves its marker aside as `.closet-storage.orphan-<install id>-<random>`, never deletes it, and so does the next boot when the loser crashed first (`Photo storage <id>: a claim of this database wrote this marker and lost the pairing ...; moving it aside as an orphan`). If the loser was the real share, its boot is then refused with `has no .closet-storage marker`, and the repair command without `--orphan` refuses too, listing the orphans it found (`"orphans": [{"installId": ..., "createdAt": ...}]`). Once you have checked that `DATA_PATH` is the right share, put the orphan back and pair it in one step: `... npm run maintenance:reconcile -- --repair-storage-identity --confirm --orphan <install id>`, then restart. It never puts one over a marker that is there.

**An orphan from before migration 0070** is not healed by the boot: the database has no record of the claim that wrote it, so it reads as another install's, `DATA_PATH holds the .closet-storage of another install than the one this database belongs to`, and stays the marker (not an `.orphan-` file). Once you have checked `DATA_PATH` is the right share, either pair the database with it as it is (the repair command above, without `--orphan`), or re-adopt by hand: delete `.closet-storage`, write a new one (Recovery, above) and re-pair.

## After a database restore

Once the database is restored from a dump and the server is up again: `docker exec closet npm run maintenance:after-restore` (#653; src/maintenance/reference.md, Commands). It bumps the sync epoch (every device re-syncs in full), ends every session (the household signs in again) and revokes every agent and device token (each owner re-issues theirs: Agent Access, a native app's sign-in) and every push subscription (each device turns notifications on again; #908), releases cutout leases a dead process held, and reconciles as a dry run: it deletes and marks nothing, and its JSON lists the garments whose original is missing (`missingOriginals`: garment id, name, owner). The next nightly reconciliation then quarantines the photos added since the dump (below; unless the deletion guard refuses: Backup and restore) and marks the photos with nothing left in storage, which every page shows as the garment's placeholder until the bytes are back. A row pointing at an older cutout than the newest on disk (`Keeping variant key <k> of <photo>`) is pointed back with `maintenance:repoint-cutout -- <photo> <k>`. Never write a synced table by hand without the owner lock (src/db/reference.md, Writing by hand). A restore also brings back the old password hashes: anyone who changed a password after the dump was taken must change it again. The command signs everyone out and revokes tokens, so nobody keeps a session on a password the restore reverted.

## Photo quarantine

The nightly reconciliation never deletes a photo set that has no `file` row: it moves it into `DATA_PATH/.trash/<YYYY-MM-DD>/<uuid>.webp/` (a rename on the same filesystem; the day is `APP_TIMEZONE`'s) and deletes a day directory once it is more than 30 days old (#649). After restoring the database from a dump older than the photos, the photos added since land there the next night (log lines `Quarantined orphaned ...`, the report's `orphanedSetsQuarantined`). To put one back: `docker exec closet npm run maintenance:reconcile -- --restore-from-trash <uuid>.webp` (or `<day>/<entry>` when it was quarantined twice); it refuses when a live set of that name exists. Restore its `file` row too, or the next night quarantines it again. Keep `.trash` with the photos in a backup to keep those 30 days too.

## Allowed hosts

Closet answers only requests addressed to `SITE_URL`'s host, an `ALLOWED_HOSTS` entry or loopback; any other Host, or none, is a 421 whose plain-text body names `ALLOWED_HOSTS` and `SITE_URL` (DNS rebinding, #702; Request security). A reverse proxy passes the client's Host on (Caddy's `reverse_proxy` does by default), so every name anyone reaches the server by is an entry: the plain-HTTP twin, the MCP gate's public host, and the metrics scraper's `closet:3000` (a port other than 80 or 443 is part of the entry). The boot logs `Allowed hosts: ...`; a refused name is one `Security` warning, `Refused a request for host "<host>" with 421`. **Fix:** add it to `ALLOWED_HOSTS` and redeploy.

**Upgrading an install from before #702:** one left on the default `SITE_URL` (`http://localhost:3000`) and opened by a LAN address or `.local` name now answers that browser 421 (`This server does not answer for this host name`), and a production boot warns `SITE_URL is a localhost URL and ALLOWED_HOSTS is empty`. Set `SITE_URL` to the address the household opens, or list every name and address in `ALLOWED_HOSTS` (`closet.local,192.0.2.20:3000`; a port other than 80 or 443 is part of the entry).

## Trusted proxies

`TRUSTED_PROXIES` must include the address every reverse proxy connects from: Caddy's Docker network, and `closet_mcp` (172.16.53.0/24) where closet-mcp-gate runs (Request security). Without it, every visitor reads as the proxy's address: the sign-in and credential rate limits (`SIGN_IN_LIMIT`, `BEARER_REFUSAL_LIMIT`) become household-wide, so one person's typos lock everyone out.

Closet notices the mistake itself: the first request carrying `X-Forwarded-For` from a peer outside the list logs one warning per boot (logger `Security`, `<peer> sent X-Forwarded-For but is not in TRUSTED_PROXIES`, naming the peer) and turns `/health/ready`'s optional `trusted_proxies` check down (readiness stays 200). **Fix:** add the peer's network (a subnet, e.g. `172.23.0.0/16`) to `TRUSTED_PROXIES` in the stack's `.env` and redeploy; the check is up again after the restart. The boot log line `Trusted proxies: ...` shows the list in force, and a rate-limit hit's `for <ip>` warning must name the client, not the proxy. A direct caller can send the header too, so a down check is a prompt to look at the list, not proof of an attack.

## Health

`GET /health/live` checks nothing (the phones' connectivity heartbeat). `GET /health/ready` (alias `/healthz`) is what the image's `HEALTHCHECK` (every 30 s, 60 s start period), the smoke boot and devkit's contract probe read: 200 `{"status": "up", "version": "<sha7>", "checks": {...}}`, or 503 `"down"` when a required check is down. It is limited to 60 a minute per address. Each down check names this section as its `fix`, and the log line (logger `Health`, `Readiness: ...`) says why:

- **`database`** (required): the pool's one statement did not answer in 3 s or failed. Check the Postgres server and `CLOSET_DB_HOST`; the app recovers by itself once it answers.
- **`migrations`** (required): `schema: "behind"`, the database's newest Drizzle migration is older than this build's, so it was restored or repointed after the boot: restart the container, the boot migrates. `schema: "ahead"`, a newer build migrated the database under this one: deploy that build, or roll the schema back (Migrations and rollback).
- **`storage`** (required): a directory the process writes (`DATA_PATH`, `MODELS_PATH`) refused a create and unlink as uid 1000; its `fix` is the chown, naming the key and never the path (Permissions maps it to the host directory), and the log line names the key and the error code. Or `DATA_PATH` lost the marker the boot claimed, or holds another install's: its `fix` points to Photo storage marker (no database statement: the pairing is checked at boot). Probed at most once every 5 s: see Permissions.
- **`cron_jobs`** (optional): a timer's run has been in flight over 30 minutes (`stuck` names it). Its last `cron-` lines in Loki say where it hangs; a restart starts it afresh.
- **`cutout_queue`** (optional): `CUTOUT_ENABLED=false` reports it `up` with `"disabled": true` (the operator's choice: no model is fetched or run, uploads keep their original). Otherwise it is down when the background-removal queue is not running (in production, the process is shutting down), or it waits for a model it cannot have: `reason` says why and `fix` what to do (`download`: huggingface.co refused or unreachable; `checksum`: the file in `MODELS_PATH` is not the pinned model, `npm run cutout:fetch-model`; `permission`: see Permissions; `binding`: onnxruntime-node has no native binding for this platform, the image must be linux/amd64; `other`: the `Cutout queue waiting for the model` log line). Photos stay pending meanwhile (the garment page stops polling after 2 minutes and says it will finish later) and are cut out as soon as the model loads, without a restart; `cutout_queue_oldest_age_seconds` shows how long they have waited.

- **`trusted_proxies`** (optional): down when a peer outside `TRUSTED_PROXIES` has sent `X-Forwarded-For` since the boot: its `fix` points to Trusted proxies.
- **`order_mail_owner`** (optional): down when the order mail has no owner (#976): never bound and `ORDER_MAIL_OWNER` names no account, never bound and that account owns none of the order mail's earlier items (an address re-registered after the owner's deletion is never adopted), or the stored owner's account was deleted (at boot, or while the app ran). Only the order mail is off (no poll, no review list); readiness stays 200, `order_mail_owner_missing` is 1, and one `OrderMail` error says which. **Fix:** an address no account has: create the account or correct `ORDER_MAIL_OWNER`, then restart. Otherwise set `ORDER_MAIL_OWNER` to the email of the account that should own the order mail, run `docker exec closet npm run order-mail:bind-owner -- --confirm`, and restart; the boot never looks the owner up by email once one is stored. A warning (not a down check) says when `ORDER_MAIL_OWNER` no longer matches the stored owner's email: the owner stays that account.

Optional checks never make the app down: every page still serves while one is down, and a restart loop would cost the household the app. Compose inherits the image's `HEALTHCHECK`, and **production runs no restarter** (no `autoheal` container, no orchestrator): an unhealthy container is only marked, never restarted, so do not wait for a self-heal during an incident, restart it by hand (`docker restart closet`). This is deliberate: every check that can fail without the database being down is optional and a page-serving app beats a restart loop, and a restart does not fix what they report (an unwritable models directory). Docker's own restart policy still covers a crash or a refused boot.

## CI and publishing

- **No pre-merge gate; main is proven at deploy** (devkit 2026-11-02): a PR merges on its author's evidence and green local checks (`docs/workflow.md` step 3), with `gh pr merge <n> --squash --delete-branch --match-head-commit <sha>` (devkit 2026-12-15). The publisher below runs every job of `scripts/ci/gate_plan.sh` on main (`devkit/bin/check_tree.sh`: the Makefile's `ci-quick`, `ci-db`, `ci-e2e`, `ci-image` and `ci-smoke`, each on its own throwaway Postgres 18 container) before it ships. The browser job runs with the PWA on, as production does; specs sign in through `test/support/e2e-session.ts`. `ci.yml`'s one manual job (`workflow_dispatch`, its only trigger) runs `make ci-quick` without devkit; the tests and the browser run need devkit, so only the publisher runs them (decisions 2026-12-16).
- **The publisher host publishes** (2026-10-28, one fleet publisher; devkit README "Publish"): homelab's `devkit-publish@closet.timer` runs `make publish` (`devkit/bin/publish.sh`) against a clone kept at `main`. At most once per 3 h window, when main moved, check_tree runs the whole plan on a clean worktree; a red commit files a `main-red` issue and never ships. A green commit that touches no image input (the plan's IMAGE group: `scripts/ci/gate_plan.sh`'s `GATE_IMAGE_EXCLUDE_PATHS`, docs) is recorded as checked, with no push and no tag. Otherwise it builds the newest green `main` (`make ci-image`, native amd64; it refuses any other host), boots it (`make ci-smoke`), pushes `sha-<7>` and points `latest` at the same digest, creates the git tag `ship-<YYYY-MM-DD>-<sha7>` (`devkit/bin/ship_tag.sh`; idempotent, refuses a sha not on `main`) and prunes GHCR to the 10 newest `sha-*` images (`devkit/bin/registry_prune.sh`; never the one `latest` names, never a release-tagged one). Pushing `latest` is the deploy, so the publisher alone moves it, and never backward. Never publish from the Mac (an arm64 image cannot run on the production host); the owner's urgent path on the publisher host is `devkit/bin/publish.sh . --recheck origin/main`, or `--ungated '<reason>'`. Semver image builds (`tag-release.yml`, `release/X.Y.Z` branches, a `v*` trigger) and date image tags are retired (2026-10-13); a release is a name for a shipped commit, cut by `make release` (Release identity, below). Until 2026-10-28 `ci.yml`'s `publish` job did this on Actions. Merging to main is deploying: the homelab autoupdater redeploys within the hour.
- **The image is booted before it is pushed** (#181). The publisher builds it once into the publisher host's Docker (`make ci-image`), runs `scripts/smoke-image.sh` on it against a throwaway Postgres 18 (`make ci-smoke`), then `docker push` sends those exact bytes; a failed smoke test publishes nothing. The script starts it as production does (`node dist/main.js`, NODE_ENV=production, the PWA on, host network) and fails unless `/health/ready` answers 2xx within 60 s with `version` equal to the build's `APP_VERSION` (`BOOT_EXPECT_VERSION`), it runs as uid 1000 with node as PID 1, the boot log says `Applied N Drizzle migration(s)` (so it needs an empty database), `/auth/login` renders in the app shell with `/bundle.css` and `/modules/htmx.min.js` served, and `docker stop` ends it with exit 0 after `SIGTERM: shutting down`. Both directories are Docker volumes owned by uid 1000, as production's chowned mounts; then two more boots prove the Permissions symptoms: a root-owned data volume ends the boot naming the chown, a root-owned models volume leaves `/health/ready` 503 with `storage` down and the chown as its fix. On failure it prints the container's log. A placeholder model file stands in (refused on its checksum, logged as an error), so the boot never downloads 940 MB; the queue waits for a model, as in production when one cannot be had. It adds about a minute to a publish. Run it locally with `make ci-image ci-smoke CI_BUILD_VERSION=<v>`: a throwaway Postgres 18 (`devkit/bin/throwaway_pg.sh`), torn down after.
- **Nightly (`nightly.yml`)**: the page audit (against `docs/perf/baseline.json`) and Lighthouse, and `real cutout model`: the BiRefNet model cached by `actions/cache` under its pinned checksum (fetched or re-verified by the image's own `npm run cutout:fetch-model`), `scripts/smoke-image.sh` with `MODELS_DIR` (the image cuts out one uploaded photo with its own onnxruntime-node and sharp: what a dependency bump or a Dockerfile change breaks and the per-merge smoke test never loads), then a notice in place of `test/integration/cutout-model.spec.ts` (vitest's config imports devkit, which Actions cannot read: decisions 2026-12-16), and `webkit`: the whole Playwright suite in the `webkit` and `Mobile Safari` projects (#179; the owner's iPhone is WebKit, the main check Chromium only), one job per project with the PWA on, one retry; its `webkit tracking issue` job (the only one with `issues: write`) opens or updates the one issue titled "Nightly WebKit / Mobile Safari run is failing" with the failing specs and the run's link, and closes it on a green run (`scripts/webkit-nightly-issue.sh`; running WebKit locally and what its skips mean: `docs/testing-webkit.md`). About 15 minutes a project, run side by side. Nothing nightly gates a deploy: a red run is a signal to fix the next merge.

## Deployment as the root AGENTS.md stated it before #723

Moved here verbatim from the root `AGENTS.md` by #723 (the root now keeps a one-line form of each rule); the root wins where they differ.

#### Deployment

Production runs on the homelab and merging to `main` deploys it: the publisher host's `make publish` (never the Mac: arm64) pushes the image and the hourly autoupdater pulls it. The env, the demo login, locked-out recovery, rotating the secret, publishing: `docs/operations.md`. Production's topology: homelab's `stacks/closet/README.md` only (devkit's docs-check and devkit-check).

- **Release identity: `APP_VERSION` is the bare 7-char sha** (`docs/decisions.md` 2026-10-13), passed once by the publisher; `/health/ready` `version`, /about, MCP and the error tracker's release all read it. Only the image _tag_ says `sha-<7>`. Compose and `.env` never set it (`make release-check`). **Only the publisher moves `latest`** (the deploy), then tags `ship-<YYYY-MM-DD>-<sha7>`. A release is a pointer: `make release VERSION=x.y.z [SHA=] [DRY_RUN=1]`, run by the owner, tags a shipped commit `v<x.y.z>` and its image `<x.y.z>` and `<x.y>` (no rebuild, kept by the prune), and opens a GitHub Release; `package.json` stays `0.0.0` (2026-11-25). Cutting a release: (1) `make release VERSION=x.y.z DRY_RUN=1`, then without `DRY_RUN`; (2) once `docker manifest inspect ghcr.io/kashhq/closet:<x.y>` answers, a PR moves README's quick start from `:latest` to `:<x.y>` and its pinning paragraph to the release tags (`<x.y>` follows that line's patches, `<x.y.z>` stays on one release, both kept for good). Never pin README to a tag before it exists: a stranger following main gets `manifest unknown`, and `scripts/smoke-image.sh` swaps the image line by pattern, so the smoke test cannot see it.
