# Restore drill, 2026-12-23 (#655)

A restore of closet alone, run once against scratch copies before the 0.1 tag. The owner chose option (b): the existing nightly cluster dumps, no off-NAS copy (a dead NAS volume loses both halves of the pair). Production was read only: one `pg_dump`, one `rsync` read of the share, nothing restarted, nothing written. The runbook is `docs/operations.md#backup-and-restore`.

## Setup

- **Image**: the one production ran, by image id (`APP_VERSION` 5a0302f).
- **Scratch**: a throwaway `postgres:18` container on its own Docker network, bound to loopback; two databases, `drill_new` and `drill_old`, owned by a `closet_user` role with a fresh password; the roles the dumps grant to (`ai_user`, `reader`, and the cluster admin named by `ALTER DEFAULT PRIVILEGES`) created `NOLOGIN`. A first `pg_restore` stopped at `role "<admin>" does not exist`: the runbook now says to create every role the dump names first.
- **App env** (both scratch apps): `APP_ENV=production` (so the marker pairing is enforced as in production), `SITE_URL=http://localhost:390x`, `ALLOWED_HOSTS` the same, `DATABASE_*` at the scratch container, `DATABASE_SSL=false`, a fresh `ACCESS_TOKEN_SECRET`, `MAINTENANCE_ENABLED=false`, `CUTOUT_ENABLED=false`, `WEATHER_ENABLED=false`, `PWA_ENABLED=false` (it needs an https `SITE_URL`), `METRICS_ENABLED=false`, `REGISTRATION=closed`, `APP_TIMEZONE`/`TZ=America/New_York`. Unset: VAPID keys, `SSO_*`, `MCP_PUBLIC_URL`, `ORDER_MAIL_*`, `SENTRY_DSN`. Runs as uid 1000, no models mount.

## A. A consistent pair

`pg_dump -Fc closet_db` through the database server's own container (340 KB, 1 s), then `rsync -a` of the share (22 MB, 557 files plus the marker and `.incoming`) into a scratch `DATA_PATH`, file list identical to the share's; a second copy of it for D (11 s for both).

## B. Restore and boot

`pg_restore --exit-on-error` into `drill_new`: 1 s, 189 `file` rows, 93 migrations recorded. Boot: ready in 2 s, `storage` up, the restored database paired with the copied marker (`Photo storage dba49522-…`).

## C. after-restore on the consistent pair (1 s)

```json
{"accessTokensRevoked": {"mcp": 3, "device": 0}, "pushDevicesRevoked": 1, "cutoutLeasesReleased": 0,
 "reconciliation": {"dryRun": true, "storedObjects": 557, "storedPhotoSets": 189,
  "orphanedSetsQuarantined": 0, "orphanedRowsDeleted": 0, "missingOriginals": 0,
  "supersededVariantsDeleted": 0, "pendingPhotosDeleted": 0},
 "missingOriginals": []}
```

**0 orphaned sets, 0 missing originals.**

## D. The oldest daily dump under newer photos

The oldest daily cluster dump (2026-12-15 03:00, eight days older than the photos). Closet's block was taken out on the NAS with `awk` (from `\connect closet_db` to the `\unrestrict` after its `dump complete`; one `\connect`, one `\restrict`/`\unrestrict` pair, the database name otherwise only in its four `ON DATABASE` grants, renamed with it) and streamed into `drill_old` with `psql -v ON_ERROR_STOP=1`; no other app's data left the NAS and nothing was written there. 1 s, 167 `file` rows, 83 migrations.

- **Boot** against the second photo copy: `Applied 10 Drizzle migration(s) in 68 ms`, ready in 2 s, paired.
- **after-restore** (dry run): `orphanedSetsQuarantined: 22`, `missingOriginals: 0`, `supersededVariantsDeleted: 0`, `orphanedRowsDeleted: 0`.
- **`maintenance:reconcile`**, no `--dry-run`, no `--force` (the nightly's `reconcileStorage` pass): exit 0, `22 orphaned photo sets quarantined, 0 quarantined sets purged, 0 orphaned rows deleted, 0 rows missing their original, ... 0 superseded variant files deleted`, 24 ms, 22 `Quarantined orphaned` lines.
- **Nothing deleted**: 558 files before and after; the sorted sha256 list of every file before and after identical; 60 files (22 sets) under `.trash/2026-12-23/`, and the 22 set names exactly the 22 originals on the share newer than the dump.
- A second pass quarantined 0.

**The guard finding.** 22 orphaned sets against the guard's 25 (and 12% against its fifth): this dump was close to the line. A dump much older than a week, at this household's pace, is refused by the nightly (`refused`, nothing quarantined), and `--force` then deletes superseded variants and orphaned rows outright while it quarantines the orphaned sets. The runbook says so, and to check those two counts in a dry run before `--force`.

## E. 390 px in a browser

Chromium at 390 × 844 through an SSH tunnel (a browser tab: a PWA does not install over plain http). Each account's password set in the scratch database only with `user:set-password` (stdin; the policy wants capitals, small letters and a digit). All pages answered 200 with every image in view loaded and no horizontal overflow: the wardrobe grid, an outfit, a saved look with its photo, and a calendar week holding an outfit selfie (selfies have no page of their own; the selfie's thumbnail loaded). One console error, on a wrong first guess at a selfie URL (`/selfies/:id` is the API's delete route), not on a page. Three garments drew their placeholder: they have no photo in the database either.

## F. Timings and cleanup

Machine time per step, all in seconds: dump 1, photo copies 11, scratch Postgres up and restore 1 + 1, boot 2, after-restore 1, dump extract and replay 1, old boot (10 migrations) 2, reconcile under 1. About four minutes end to end with the operator's checks between steps; the newest production dump was 23 hours old.

Removed afterwards: the three scratch containers, the scratch volume and network, the scratch directory (the fresh dump, both photo copies, the throwaway secrets). Production afterwards: healthy, 557 files on the share, no `.trash`.
